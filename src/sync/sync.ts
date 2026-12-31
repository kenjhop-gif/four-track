import { DEVICE } from '../device';
import { trackFile, unusedName } from '../storage/bundle';
import type { Storage } from '../storage/storage';
import { StorageError } from '../storage/storage';
import { songLength } from '../storage/songs';
import type { Song } from '../storage/songs';
import { Drive, DriveError } from './drive';
import type { DriveFile } from './drive';
import { SignInError } from './google';
import type { Google } from './google';
import { decide } from './plan';
import type { Known, Version } from './plan';

const KEY = 'four-track-sync-v1';

/** What the rest of the app tells, and hears from, syncing. */
export interface SyncHost {
  /** The song on screen. Its files are never replaced while it is there. */
  openSong(): Song | null;
  recording(): boolean;
  /** Songs on this device changed. */
  changed(): Promise<void>;
  /** The open song has a newer version in Drive. */
  outdated(song: Song): void;
  message(text: string): void;
}

export type SyncState = 'off' | 'signedOut' | 'working' | 'done' | 'waiting' | 'failed';

/** The song changed while it was being synced, so it is left for the next time. */
class ChangedMeanwhile extends Error {}

/** Drive's files, sorted by what they are for. */
class Shelf {
  constructor(readonly files: DriveFile[]) {}
  private find(kind: string, song?: string, file?: string): DriveFile | undefined {
    return this.files.find((f) => !f.trashed && f.appProperties?.kind === kind && f.appProperties.song === song && f.appProperties.file === file);
  }
  root = () => this.find('root');
  folder = (song: string) => this.find('song', song);
  audio = (song: string, file: string) => this.find('audio', song, file);
  allAudio = (song: string) => this.files.filter((f) => !f.trashed && f.appProperties?.kind === 'audio' && f.appProperties.song === song);

  /** A song's settings file, which stands for the whole song. */
  settings(song: string): DriveFile | undefined {
    const all = this.files.filter((f) => f.appProperties?.kind === 'settings' && f.appProperties.song === song)
      .sort((a, b) => (b.modifiedTime ?? '').localeCompare(a.modifiedTime ?? ''));
    // Someone may have binned it in Drive by hand. Only the app's own deletions count as deleting a song.
    return all.find((f) => !f.trashed) ?? all.find((f) => f.appProperties?.deleted);
  }
  songs(): string[] {
    return this.files.flatMap((f) => (f.appProperties?.kind === 'settings' && f.appProperties.song ? [f.appProperties.song] : []));
  }
}

const versionOf = (f: DriveFile): Version => ({ rev: f.appProperties?.rev ?? '', at: f.appProperties?.at ?? '' });

export class Sync {
  state: SyncState = 'off';
  text = '';
  /** Goes up whenever a song's standing changes. */
  changes = 0;
  /** Newer versions the person has been told about. */
  private readonly told = new Set<string>();
  onChange: () => void = () => {};
  private readonly drive: Drive;
  private known: Record<string, Known> = {};
  private gone: Record<string, string> = {};
  private running: Promise<void> | null = null;

  constructor(private readonly storage: Storage, readonly google: Google, private readonly host: SyncHost) {
    this.drive = new Drive(() => google.token());
    try {
      const saved = JSON.parse(localStorage.getItem(KEY) ?? '{}') as { known?: Record<string, Known>; gone?: Record<string, string> };
      this.known = saved.known ?? {};
      this.gone = saved.gone ?? {};
    } catch {
      // Without its notes, syncing compares the songs themselves.
    }
    if (google.connected) this.rest();
  }

  private save(): void {
    this.changes++;
    localStorage.setItem(KEY, JSON.stringify({ known: this.known, gone: this.gone }));
  }

  private set(state: SyncState, text: string): void {
    this.state = state;
    this.text = text;
    this.onChange();
  }

  private rest(): void {
    if (this.google.token()) this.set('done', 'Google Drive is connected.');
    else this.set('signedOut', 'Tap Sync to sign in to Google Drive again.');
  }

  isSynced(song: Song): boolean {
    return this.known[song.id]?.at === song.updatedAt;
  }

  /** Call when a song is deleted here, so it is deleted from Drive too. */
  deleted(id: string): void {
    const k = this.known[id];
    if (!k) return;
    this.gone[id] = k.rev;
    delete this.known[id];
    this.save();
  }

  disconnect(): void {
    this.google.signOut();
    this.known = {};
    this.gone = {};
    this.save();
    this.set('off', '');
  }

  /** Syncs quietly if it can. With `asked`, it may open the sign-in window and use mobile data. */
  run(asked = false): Promise<void> {
    if (!this.google.available || (!asked && !this.google.connected)) return Promise.resolve();
    this.running ??= this.attempt(asked).finally(() => (this.running = null));
    return this.running;
  }

  private async attempt(asked: boolean): Promise<void> {
    try {
      if (!this.google.token()) {
        if (!asked) return this.rest();
        this.set('working', 'Signing in to Google.');
        await this.google.signIn();
      }
      if (!navigator.onLine) throw new DriveError('offline', '');
      const { connection } = navigator as { connection?: { type?: string; saveData?: boolean } };
      if (!asked && (connection?.type === 'cellular' || connection?.saveData)) {
        this.set('waiting', 'Waiting for Wi-Fi. Tap Sync to use mobile data.');
        return;
      }
      if (this.host.recording()) return;
      this.set('working', 'Checking Google Drive.');
      if (!this.google.email) this.google.email = await this.drive.email();
      const left = await this.everything();
      const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(new Date());
      if (left) this.set('waiting', `${left} ${left === 1 ? 'song is' : 'songs are'} still to sync.`);
      else this.set('done', `Everything is synced, as of ${time}.`);
    } catch (e) {
      this.failed(e);
    }
  }

  private failed(e: unknown): void {
    if (e instanceof SignInError) this.set(this.google.connected ? 'signedOut' : 'off', e.message);
    else if (e instanceof DriveError) {
      if (e.kind === 'signedOut') {
        this.google.expire();
        this.rest();
      } else {
        this.set(e.kind === 'offline' ? 'waiting' : 'failed', {
          offline: 'No connection. Your songs are safe here and will sync later.',
          full: 'Your Google Drive is full. Free some space there, then tap Sync.',
          notSetUp: 'The Google Drive API is not turned on for this app yet. Turn it on in the Google setup, wait a few minutes, then tap Sync.',
          missing: 'Something was moved in Drive during the sync. Tap Sync to try again.',
          other: `Google Drive could not finish that. Tap Sync to try again. (${e.message})`,
        }[e.kind]);
      }
    } else if (e instanceof StorageError && e.full) this.set('failed', `This ${DEVICE} has run out of space, so some songs could not be downloaded.`);
    else this.set('failed', `Syncing stopped. Tap Sync to try again. (${e instanceof Error ? e.message : String(e)})`);
  }

  /** Returns how many songs had to be left for next time. */
  private async everything(): Promise<number> {
    const shelf = new Shelf(await this.drive.list());
    const here = new Map((await this.storage.list()).map((s) => [s.id, s]));
    const open = this.host.openSong();
    // Changes to the open song may not have reached storage yet.
    if (open) here.set(open.id, structuredClone(open));
    let left = 0;
    let moved = false;
    try {
      for (const id of new Set([...here.keys(), ...shelf.songs()])) {
        if (this.host.recording()) return left + 1;
        try {
          moved = (await this.one(id, here.get(id) ?? null, shelf)) || moved;
        } catch (e) {
          if (!(e instanceof ChangedMeanwhile)) throw e;
          left++;
        }
      }
    } finally {
      if (moved) await this.host.changed();
    }
    return left;
  }

  /** Returns true if this device's songs changed. */
  private async one(id: string, song: Song | null, shelf: Shelf): Promise<boolean> {
    const settings = shelf.settings(id);
    const step = decide({
      here: song?.updatedAt ?? null,
      there: settings ? { ...versionOf(settings), deleted: !!settings.trashed } : null,
      known: this.known[id] ?? null,
      gone: this.gone[id] ?? null,
    });
    switch (step) {
      case 'nothing':
        return false;
      case 'note':
        this.note(id, versionOf(settings!));
        return false;
      case 'upload':
        // An empty song has nothing to move yet.
        if (songLength(song!) || settings) await this.upload(song!, shelf);
        return false;
      case 'removeThere': {
        await this.drive.change(settings!.id, { appProperties: { deleted: '1' } });
        await this.drive.change(shelf.folder(id)?.id ?? settings!.id, { trashed: true });
        delete this.gone[id];
        this.save();
        return false;
      }
      case 'removeHere':
        this.mustBeClosed(song!, versionOf(settings!).rev);
        if (!(await this.storage.removeIf(id, song!.updatedAt))) throw new ChangedMeanwhile();
        delete this.known[id];
        this.save();
        return true;
      case 'download':
      case 'both': {
        if (song) this.mustBeClosed(song, versionOf(settings!).rev);
        const next = await this.fetchSong(id, settings!, shelf);
        if (song) this.mustBeClosed(song, versionOf(settings!).rev);
        let copy: Song | null = null;
        if (step === 'both') {
          const names = (await this.storage.list()).map((s) => s.name);
          copy = await this.storage.duplicate(id, unusedName(`${song!.name.slice(0, 40)} (this ${DEVICE})`, names));
        }
        if (!(await this.storage.adopt(next.song, next.sounds, song?.updatedAt ?? null))) {
          if (copy) await this.storage.remove(copy.id);
          throw new ChangedMeanwhile();
        }
        delete this.gone[id];
        this.note(id, versionOf(settings!));
        if (copy) {
          this.host.message(`${song!.name} was changed on both devices, so both versions are kept. The one from here is called ${copy.name}.`);
          await this.host.changed();
          await this.upload(copy, shelf);
        }
        return true;
      }
    }
  }

  private note(id: string, v: Version): void {
    // Deleted here while it was on its way, so that version is the one to delete there.
    if (id in this.gone) {
      this.gone[id] = v.rev;
      delete this.known[id];
    } else this.known[id] = v;
    this.save();
  }

  private mustBeClosed(song: Song, rev: string): void {
    if (this.host.openSong()?.id !== song.id) return;
    if (!this.told.has(rev)) this.host.outdated(song);
    this.told.add(rev);
    throw new ChangedMeanwhile();
  }

  private async upload(song: Song, shelf: Shelf): Promise<void> {
    const add = (f: DriveFile) => {
      shelf.files.push(f);
      return f;
    };
    const root = shelf.root() ?? add(await this.drive.folder('Four-Track', { kind: 'root' }));
    const folder = shelf.folder(song.id) ?? add(await this.drive.folder(song.name, { kind: 'song', song: song.id }, root.id));
    const files = song.tracks.flatMap((t, i) => (t.file ? [{ file: t.file, i }] : []));
    for (const { file, i } of files) {
      if (shelf.audio(song.id, file)) continue;
      if (this.host.recording()) throw new ChangedMeanwhile();
      this.set('working', `Uploading ${song.name}, ${song.tracks[i].name}. Keep the app open.`);
      const sound = await this.storage.sound(song.id, file).catch(() => {
        throw new ChangedMeanwhile();
      });
      add(await this.drive.writeSound(folder.id, trackFile(i), { kind: 'audio', song: song.id, file }, sound));
    }
    // The settings go last and all at once, so the other device never sees half a song.
    const settings = shelf.settings(song.id);
    const live = settings && !settings.trashed ? settings : null;
    if (live) {
      const now = await this.drive.get(live.id);
      if (now.trashed || versionOf(now).rev !== versionOf(live).rev) throw new ChangedMeanwhile();
    }
    const next: Version = { rev: crypto.randomUUID(), at: song.updatedAt };
    this.known[song.id] = { ...(this.known[song.id] ?? { rev: '', at: '' }), next };
    this.save();
    const text = JSON.stringify({ ...song, undo: null, backedUpAt: null });
    const written = await this.drive.writeText(live ? { id: live.id } : { parent: folder.id }, 'song.json', { kind: 'settings', song: song.id, ...next }, text);
    if (live) Object.assign(live, written);
    else add(written);
    this.note(song.id, next);
    if (folder.name !== song.name) await this.drive.change(folder.id, { name: song.name });
    const used = new Set(files.map((f) => f.file));
    // Old sound goes to Drive's own trash, where it stays for 30 days.
    for (const f of shelf.allAudio(song.id)) if (!used.has(f.appProperties?.file ?? '')) Object.assign(f, await this.drive.change(f.id, { trashed: true }));
  }

  private async fetchSong(id: string, settings: DriveFile, shelf: Shelf): Promise<{ song: Song; sounds: { file: string; data: Blob }[] }> {
    const song = await this.storage.readSettings(id, await (await this.drive.read(settings.id)).text());
    if (song.updatedAt !== settings.appProperties?.at) throw new ChangedMeanwhile();
    const sounds: { file: string; data: Blob }[] = [];
    for (const file of await this.storage.missing(id, song.tracks.flatMap((t) => t.file ?? []))) {
      if (this.host.recording()) throw new ChangedMeanwhile();
      const there = shelf.audio(id, file);
      if (!there) throw new DriveError('other', `${song.name} is missing some of its sound in Drive`);
      this.set('working', `Downloading ${song.name}. Keep the app open.`);
      sounds.push({ file, data: await this.drive.read(there.id) });
    }
    return { song, sounds };
  }
}
