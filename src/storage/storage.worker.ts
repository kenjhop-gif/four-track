import type { Reply, Request, StorageApi } from './protocol';
import { renderMono } from '../audio/render';
import { filesInUse, mergeTake, newSong, parseSong, peaksOf, RATE } from './songs';
import type { PendingTake, Song } from './songs';

/**
 * Layout, inside the browser's private storage:
 *   songs/<song id>/song.json      settings, and which file each track uses
 *   songs/<song id>/<name>.f32     audio, 32-bit mono. Never changed once written.
 *   take/take.json, take/take.f32  the recording in progress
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

const api: Async<StorageApi> = {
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

  async remove(id) {
    await (await songsDir).removeEntry(id, { recursive: true });
  },

  async duplicate(id, name) {
    const from = await songDir(id);
    const song = parseSong((await readText(from, 'song.json')) ?? '');
    if (!song) throw new Error('This song could not be read');
    const fresh = newSong(name);
    const copy: Song = { ...song, id: fresh.id, name, createdAt: fresh.createdAt, updatedAt: fresh.updatedAt, undo: null };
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
let queue: Promise<unknown> = Promise.resolve();
self.onmessage = (e: MessageEvent<Request>) => {
  const { id, op, args } = e.data;
  queue = queue.then(async () => {
    let reply: Reply;
    try {
      const value = await (api[op] as (...a: unknown[]) => Promise<unknown>)(...args);
      reply = { id, ok: true, value };
    } catch (err) {
      const e = err as Error;
      reply = { id, ok: false, name: e.name, message: e.message };
    }
    self.postMessage(reply, { transfer: reply.ok ? buffers(reply.value) : [] });
  });
};
