import type { Reply, Request, StorageApi } from './protocol';
import { renderMix, renderMono } from '../audio/render';
import type { RenderPart } from '../audio/render';
import { MAX_SECONDS } from '../audio/tape-core';
import { encode24, findFloatAudio, wavHeader } from '../audio/wav';
import { importSettings, safeName, songForExport, trackFile, unusedName } from './bundle';
import { filesInUse, mergeTake, newSong, parseSong, peaksOf, RATE, stripOf } from './songs';
import type { PendingTake, Song } from './songs';
import { crc32, headerSize, readZip, zipEnd, zipHeader } from './zip';
import type { ZipEntry } from './zip';

/**
 * Layout, inside the browser's private storage:
 *   songs/<song id>/song.json      settings, and which file each track uses
 *   songs/<song id>/<name>.f32     audio, 32-bit mono. Never changed once written.
 *   take/take.json, take/take.f32  the recording in progress
 *   export/<file>                  made for saving or sharing, and cleared at the next start
 *
 * Audio is written first and song.json last, so a crash at any point leaves a usable song.
 */

const BYTES = 4;
type Async<T> = { [K in keyof T]: T[K] extends (...a: infer A) => infer R ? (...a: A) => Promise<R> : never };

const root = navigator.storage.getDirectory();
const songsDir = root.then((r) => r.getDirectoryHandle('songs', { create: true }));
const takeDir = root.then((r) => r.getDirectoryHandle('take', { create: true }));
const songDir = async (id: string, create = false) => (await songsDir).getDirectoryHandle(id, { create });

let takeFile: FileSystemSyncAccessHandle | null = null;
let take: PendingTake | null = null;

async function readText(dir: FileSystemDirectoryHandle, name: string): Promise<string | null> {
  try {
    return await (await (await dir.getFileHandle(name)).getFile()).text();
  } catch {
    return null;
  }
}

/** The browser swaps the new file in only when close() succeeds, so a half-written file is never seen. */
async function writeText(dir: FileSystemDirectoryHandle, name: string, text: string): Promise<void> {
  const out = await (await dir.getFileHandle(name, { create: true })).createWritable();
  await out.write(text);
  await out.close();
}

async function readAudio(dir: FileSystemDirectoryHandle, name: string): Promise<Float32Array> {
  const file = await (await dir.getFileHandle(name)).getFile();
  const buffer = await file.arrayBuffer();
  return new Float32Array(buffer, 0, Math.floor(buffer.byteLength / BYTES));
}

async function writeAudio(dir: FileSystemDirectoryHandle, name: string, audio: Float32Array): Promise<void> {
  const handle = await (await dir.getFileHandle(name, { create: true })).createSyncAccessHandle();
  try {
    const written = handle.write(audio as Float32Array<ArrayBuffer>, { at: 0 });
    if (written !== audio.byteLength) throw new DOMException('Storage is full', 'QuotaExceededError');
    handle.flush();
  } finally {
    handle.close();
  }
}

/**
 * Files made for a song that has not been saved with them yet. A save already on its way, from
 * before the file existed, must not clear them out as unused.
 */
const unclaimed = new Set<string>();

function freshName(track: number): string {
  const name = `track${track + 1}-${crypto.randomUUID().slice(0, 8)}.f32`;
  unclaimed.add(name);
  return name;
}

function closeTake(): void {
  takeFile?.close();
  takeFile = null;
}

// ---- export ----

/** How much audio is read, written or checked at a time. */
const PIECE = RATE * 10;
let running = 0;
let stop = false;

function progress(done: number): void {
  if (stop) throw new DOMException('Cancelled', 'AbortError');
  self.postMessage({ id: running, progress: done } satisfies Reply);
}

const refuse = (message: string) => Object.assign(new Error(message), { name: 'UserError' });

const exportDir = async () => (await root).getDirectoryHandle('export', { create: true });
let made: string[] = [];
let madeBefore: string[] = [];

/** Clears out old exports, except the last one, which the browser may still be copying. */
async function beginExport(): Promise<void> {
  const dir = await exportDir();
  for (const name of madeBefore) await dir.removeEntry(name).catch(() => {});
  madeBefore = made;
  made = [];
}

/** Writes a file piece by piece, then names it for the person who gets it. */
async function makeFile(name: string, type: string, fill: (put: (data: Uint8Array<ArrayBuffer>, at?: number) => void, size: () => number) => Promise<void>): Promise<File> {
  const id = crypto.randomUUID();
  const handle = await (await exportDir()).getFileHandle(id, { create: true });
  made.push(id);
  const out = await handle.createSyncAccessHandle();
  let end = 0;
  try {
    await fill((data, at = end) => {
      if (out.write(data, { at }) !== data.byteLength) throw new DOMException('Storage is full', 'QuotaExceededError');
      end = Math.max(end, at + data.byteLength);
    }, () => end);
    out.flush();
  } finally {
    out.close();
  }
  return new File([await handle.getFile()], name, { type });
}

const shiftOf = (song: Song, i: number) => Math.round((song.tracks[i].nudgeMs / 1000) * RATE);

async function source(song: Song, i: number): Promise<RenderPart> {
  const file = await (await (await songDir(song.id)).getFileHandle(song.tracks[i].file!)).getFile();
  return {
    length: Math.floor(file.size / BYTES), strip: stripOf(song, i), shift: shiftOf(song, i),
    read: async (from, to) => new Float32Array(await file.slice(from * BYTES, to * BYTES).arrayBuffer()),
  };
}

/** Writes a WAV's sound in the form the tape uses. Returns null if it is not one the app made. */
async function unpack(dir: FileSystemDirectoryHandle, file: string, data: Blob): Promise<{ length: number; crc: number } | null> {
  const read = async (from: number, to: number) => new Uint8Array(await data.slice(from, to).arrayBuffer());
  const place = findFloatAudio(await read(0, 4096), data.size, RATE);
  if (!place || place.to - place.from > MAX_SECONDS * RATE * BYTES) return null;
  const out = await (await dir.getFileHandle(file, { create: true })).createSyncAccessHandle();
  try {
    out.truncate(0);
    let crc = crc32(await read(0, place.from));
    for (let at = place.from; at < place.to; at += PIECE * BYTES) {
      const piece = await read(at, Math.min(place.to, at + PIECE * BYTES));
      crc = crc32(piece, crc);
      const audio = new Float32Array(piece.buffer);
      // One value that is not a number would silence the mixer for good.
      for (let n = 0; n < audio.length; n++) if (!Number.isFinite(audio[n])) audio[n] = 0;
      if (out.write(audio, { at: at - place.from }) !== audio.byteLength) throw new DOMException('Storage is full', 'QuotaExceededError');
    }
    out.flush();
    return { length: (place.to - place.from) / BYTES, crc: crc32(await read(place.to, data.size), crc) };
  } finally {
    out.close();
  }
}

/** The song as saved, or null. */
async function current(id: string): Promise<Song | null> {
  const dir = await songDir(id).catch(() => null);
  return dir && parseSong((await readText(dir, 'song.json')) ?? '');
}

const sizeOf = async (dir: FileSystemDirectoryHandle, file: string) => (await (await dir.getFileHandle(file)).getFile()).size;

const filled = (song: Song) => song.tracks.flatMap((t, i) => (t.file ? [i] : []));

const api: Async<StorageApi> = {
  async exportMix(song) {
    await beginExport();
    const parts = await Promise.all(filled(song).map((i) => source(song, i)));
    return [await makeFile(`${safeName(song.name)} mix.wav`, 'audio/wav', async (put) => {
      put(wavHeader(RATE, 2, 0, 'pcm24'));
      const frames = await renderMix(RATE, parts, song.master, song.speed, (l, r) => put(encode24([l, r])), progress);
      put(wavHeader(RATE, 2, frames, 'pcm24'), 0);
    })];
  },

  async exportTracks(song) {
    await beginExport();
    const tracks = filled(song);
    const sources = await Promise.all(tracks.map((i) => source(song, i)));
    const pieces = sources.reduce((n, s) => n + Math.ceil(s.length / PIECE), 0) * 2;
    let done = 0;
    let peak = 0;
    for (const s of sources) {
      for (let at = 0; at < s.length; at += PIECE) {
        for (const v of await s.read(at, Math.min(s.length, at + PIECE))) if (Math.abs(v) > peak) peak = Math.abs(v);
        progress(++done / pieces);
      }
    }
    // A merged track can be louder than a 24-bit file can hold. Turning all of them down keeps the balance.
    const gain = peak > 1 ? 0.99 / peak : 1;
    const files: File[] = [];
    for (const [n, s] of sources.entries()) {
      const i = tracks[n];
      files.push(await makeFile(`${safeName(song.name)} - ${song.tracks[i].name === `Track ${i + 1}` ? '' : `${i + 1} `}${safeName(song.tracks[i].name)}.wav`, 'audio/wav', async (put) => {
        const length = Math.max(0, s.length + s.shift);
        put(wavHeader(RATE, 1, length, 'pcm24'));
        if (s.shift > 0) put(encode24([new Float32Array(s.shift)]));
        for (let at = Math.max(0, -s.shift); at < s.length; at += PIECE) {
          put(encode24([await s.read(at, Math.min(s.length, at + PIECE))], gain));
          progress(Math.min(1, ++done / pieces));
        }
        if (length & 1) put(new Uint8Array(1));
      }));
    }
    return { files, quieter: gain < 1 };
  },

  async exportSong(song) {
    await beginExport();
    const tracks = filled(song);
    return [await makeFile(`${safeName(song.name)} song file.zip`, 'application/zip', async (put, size) => {
      const entries: ZipEntry[] = [];
      const add = async (name: string, contents: (put: (data: Uint8Array<ArrayBuffer>) => void) => Promise<void> | void) => {
        const e: ZipEntry = { name, size: 0, crc: 0, at: size() };
        entries.push(e);
        put(new Uint8Array(headerSize(name)));
        await contents((data) => {
          put(data);
          e.crc = crc32(data, e.crc);
          e.size += data.byteLength;
        });
        put(zipHeader(e), e.at);
      };
      await add('song.json', (put) => put(new TextEncoder().encode(songForExport(song))));
      for (const [n, i] of tracks.entries()) {
        const s = await source(song, i);
        // Kept at full 32-bit quality, so nothing is lost by moving a song back and forth.
        await add(trackFile(i), async (put) => {
          put(wavHeader(RATE, 1, s.length, 'float32'));
          for (let at = 0; at < s.length; at += PIECE) {
            put(new Uint8Array((await s.read(at, Math.min(s.length, at + PIECE))).buffer as ArrayBuffer));
            progress((n + Math.min(1, (at + PIECE) / s.length)) / tracks.length);
          }
        });
      }
      put(zipEnd(entries, size()));
    })];
  },

  async sound(id, file) {
    const audio = await (await (await songDir(id)).getFileHandle(file)).getFile();
    return new File([wavHeader(RATE, 1, Math.floor(audio.size / BYTES), 'float32'), audio], 'sound.wav', { type: 'audio/wav' });
  },

  async readSettings(id, text) {
    const song = importSettings(text);
    if (!song || !/^[\w-]{1,64}$/.test(id)) throw refuse('A song in Drive was made by a newer version of the app. Reload the app to update it.');
    for (const t of song.tracks) if (t.file && !/^[\w-]{1,64}\.f32$/.test(t.file)) throw refuse('A song in Drive has damaged settings.');
    return { ...song, id, updatedAt: String((JSON.parse(text) as Song).updatedAt) };
  },

  async missing(id, files) {
    const dir = await songDir(id).catch(() => null);
    const out: string[] = [];
    for (const f of files) if (!dir || !(await sizeOf(dir, f).catch(() => 0))) out.push(f);
    return out;
  },

  async adopt(song, sounds, expected) {
    if (((await current(song.id))?.updatedAt ?? null) !== expected) return false;
    const dir = await songDir(song.id, true);
    for (const { file, data } of sounds) {
      // Written under another name first, so a file that is cut short is never taken for a whole one.
      const got = await unpack(dir, 'incoming.f32', data);
      if (!got) throw refuse(`The sound of ${song.name} in Drive is damaged, so it was not downloaded.`);
      await (await dir.getFileHandle('incoming.f32') as FileSystemFileHandle & { move(name: string): Promise<void> }).move(file);
    }
    for (const t of song.tracks) t.length = t.file ? Math.floor((await sizeOf(dir, t.file)) / BYTES) : 0;
    await api.save(song);
    return true;
  },

  async removeIf(id, expected) {
    if ((await current(id))?.updatedAt !== expected) return false;
    await api.remove(id);
    return true;
  },

  async importSong(file) {
    const zip = await readZip(file);
    const about = zip?.get('song.json');
    if (!zip || !about || about.data.size > 1e6) throw refuse('That is not a song file from this app, or it is damaged. Choose a file whose name ends in "song file.zip".');
    const damaged = () => refuse('That song file is damaged, so it was not added. Export the song again and try the new file.');
    const text = new Uint8Array(await about.data.arrayBuffer());
    if (crc32(text) !== about.crc) throw damaged();
    const song = importSettings(new TextDecoder().decode(text));
    if (!song) throw refuse('That song file was made by a different version, or its settings are damaged, so it was not added.');
    song.name = unusedName(song.name, (await api.list()).map((s) => s.name));
    const dir = await songDir(song.id, true);
    try {
      for (const [i, t] of song.tracks.entries()) {
        if (!t.file) continue;
        const entry = zip.get(t.file);
        const { data, crc } = entry ?? { data: new Blob(), crc: 0 };
        if (!entry) throw damaged();
        t.file = `track${i + 1}-${crypto.randomUUID().slice(0, 8)}.f32`;
        const got = await unpack(dir, t.file, data);
        if (!got || got.crc !== crc) throw damaged();
        t.length = got.length;
      }
      song.backedUpAt = song.updatedAt;
      await writeText(dir, 'song.json', JSON.stringify(song));
    } catch (e) {
      await api.remove(song.id).catch(() => {});
      throw e;
    }
    return song;
  },

  async list() {
    const out: Song[] = [];
    for await (const entry of (await songsDir).values()) {
      if (entry.kind !== 'directory') continue;
      const song = parseSong((await readText(entry as FileSystemDirectoryHandle, 'song.json')) ?? '');
      if (song) out.push(song);
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  },

  async save(song) {
    const dir = await songDir(song.id, true);
    await writeText(dir, 'song.json', JSON.stringify(song));
    const keep = filesInUse(song);
    const old: string[] = [];
    for await (const name of dir.keys()) if (name.endsWith('.f32') && !keep.has(name) && !unclaimed.has(name)) old.push(name);
    for (const name of old) await dir.removeEntry(name);
    for (const name of keep) unclaimed.delete(name);
  },

  async update(id, change) {
    const song = await current(id);
    if (song) await api.save({ ...song, ...change });
  },

  async remove(id) {
    await (await songsDir).removeEntry(id, { recursive: true });
  },

  async duplicate(id, name) {
    const from = await songDir(id);
    const song = parseSong((await readText(from, 'song.json')) ?? '');
    if (!song) throw new Error('This song could not be read');
    const fresh = newSong(name);
    const copy: Song = { ...song, id: fresh.id, name, createdAt: fresh.createdAt, updatedAt: fresh.updatedAt, undo: null, backedUpAt: null };
    const to = await songDir(copy.id, true);
    for (const file of filesInUse(copy)) await writeAudio(to, file, await readAudio(from, file));
    await writeText(to, 'song.json', JSON.stringify(copy));
    return copy;
  },

  async peaks(id, file) {
    return peaksOf(await readAudio(await songDir(id), file));
  },

  async read(id, file, size) {
    const audio = await readAudio(await songDir(id), file);
    const out: Float32Array[] = [];
    for (let at = 0; at < audio.length; at += size) {
      const block = new Float32Array(size);
      block.set(audio.subarray(at, at + size));
      out.push(block);
    }
    return out;
  },

  async takeStart(next) {
    closeTake();
    const dir = await takeDir;
    const handle = await (await dir.getFileHandle('take.f32', { create: true })).createSyncAccessHandle();
    handle.truncate(0);
    takeFile = handle;
    take = next;
    await writeText(dir, 'take.json', JSON.stringify(next));
  },

  async takeWrite(at, data) {
    if (!takeFile || !take) return;
    // The file begins at the start of the recording, not the start of the song.
    const skip = Math.max(0, take.start - at);
    if (skip >= data.length) return;
    const part = data.subarray(skip) as Float32Array<ArrayBuffer>;
    const written = takeFile.write(part, { at: (at + skip - take.start) * BYTES });
    takeFile.flush();
    if (written !== part.byteLength) throw new DOMException('Storage is full', 'QuotaExceededError');
  },

  async takeMerge(start, end, old) {
    closeTake();
    const info = take ?? (await api.pending());
    if (!info) throw new Error('There is no recording to save');
    const dir = await songDir(info.songId);
    const saved = await readAudio(await takeDir, 'take.f32');
    const fresh = saved.subarray(start - info.start, end - info.start);
    const merged = mergeTake(old ? await readAudio(dir, old) : new Float32Array(0), fresh, start);
    const file = freshName(info.track);
    await writeAudio(dir, file, merged);
    return { file, length: merged.length };
  },

  async takeClear() {
    closeTake();
    take = null;
    const dir = await takeDir;
    for (const name of ['take.json', 'take.f32']) await dir.removeEntry(name).catch(() => {});
  },

  async mix(id, to, parts, master, limit) {
    const dir = await songDir(id);
    const sources = await Promise.all(parts.map(async (p) => {
      const file = await (await dir.getFileHandle(p.file)).getFile();
      return {
        length: Math.floor(file.size / BYTES), strip: p.strip, shift: p.shift,
        read: async (from: number, end: number) => new Float32Array(await file.slice(from * BYTES, end * BYTES).arrayBuffer()),
      };
    }));
    const file = freshName(to);
    const out = await (await dir.getFileHandle(file, { create: true })).createSyncAccessHandle();
    try {
      const length = await renderMono(RATE, sources, master, limit, (audio, at) => {
        const written = out.write(audio as Float32Array<ArrayBuffer>, { at: at * BYTES });
        if (written !== audio.byteLength) throw new DOMException('Storage is full', 'QuotaExceededError');
      });
      out.flush();
      return { file, length };
    } finally {
      out.close();
    }
  },

  async pending() {
    const dir = await takeDir;
    const text = await readText(dir, 'take.json');
    if (!text) return null;
    const info = JSON.parse(text) as PendingTake;
    const size = await dir.getFileHandle('take.f32').then((h) => h.getFile()).then((f) => f.size, () => 0);
    return { ...info, end: info.start + Math.floor(size / BYTES) };
  },
};

function buffers(value: unknown): Transferable[] {
  if (value instanceof Float32Array) return [value.buffer];
  if (Array.isArray(value)) return value.flatMap(buffers);
  return [];
}

// One at a time, in the order asked, so a save can never overtake the write before it.
// Files exported last time the app was open go first.
let queue: Promise<unknown> = root.then((r) => r.removeEntry('export', { recursive: true })).catch(() => {});
self.onmessage = (e: MessageEvent<Request>) => {
  const { id, op, args } = e.data;
  if (op === 'cancel') {
    stop = true;
    return;
  }
  if (op.startsWith('export')) stop = false;
  queue = queue.then(async () => {
    let reply: Reply;
    running = id;
    try {
      const value = await (api[op] as (...a: unknown[]) => Promise<unknown>)(...args);
      reply = { id, ok: true, value };
    } catch (err) {
      const e = err as Error;
      reply = { id, ok: false, name: e.name, message: e.message };
    }
    self.postMessage(reply, { transfer: 'value' in reply ? buffers(reply.value) : [] });
  });
};
