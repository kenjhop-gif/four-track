import { explain } from '../recorder';
import { StorageError } from '../storage/storage';
import type { Storage } from '../storage/storage';
import type { Song } from '../storage/songs';
import { isAudible } from '../storage/songs';
import { h, sheet } from './dom';

/** Chrome refuses to share more than this at once, and says so only when asked to. */
const MOST_SHARED = 50 * 1024 * 1024;

const size = (n: number) => (n >= 1e6 ? `${Math.round(n / 1e6)} MB` : `${Math.max(1, Math.round(n / 1000))} KB`);

function save(file: File): void {
  const url = URL.createObjectURL(file);
  h('a', { href: url, download: file.name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10 * 60_000);
}

function canShare(files: File[]): boolean {
  // Chrome says yes to any file here and then turns zips away, so only sound is offered.
  return files.every((f) => f.type === 'audio/wav') && files.reduce((n, f) => n + f.size, 0) <= MOST_SHARED && !!navigator.canShare?.({ files });
}

/** Makes files from a song, then offers to save or share them. Resolves when closed. */
export async function exportSheet(song: Song, storage: Storage): Promise<void> {
  const s = sheet('Export and back up');
  let open = true;
  let wake: WakeLockSentinel | null = null;

  const option = (label: string, about: string, disabled: boolean, run: () => void) => {
    const b = h('button', { type: 'button', className: 'export', disabled }, h('span', { textContent: label }), h('span', { className: 'hint', textContent: about }));
    b.onclick = run;
    return b;
  };

  async function make(what: string, run: () => Promise<File[]>, after: { note: string; saved?: () => void }): Promise<void> {
    const bar = h('progress', { max: 1, value: 0, attrs: { 'aria-label': 'Progress' } });
    s.body.replaceChildren(h('p', { textContent: `Making ${what}. Keep the app open.`, attrs: { role: 'status' } }), bar);
    storage.onProgress = (done) => (bar.value = done);
    wake = (await navigator.wakeLock?.request('screen').catch(() => null)) ?? null;
    try {
      const files = await run();
      if (open) finished(files, after);
    } catch (e) {
      if (open && !(e instanceof StorageError && e.kind === 'AbortError')) s.body.replaceChildren(h('p', { textContent: explain(e), attrs: { role: 'alert' } }), again());
    }
    void wake?.release();
    wake = null;
  }

  const again = () => {
    const b = h('button', { type: 'button', textContent: 'Back to export choices' });
    b.onclick = choose;
    return b;
  };

  function finished(files: File[], { note, saved }: { note: string; saved?: () => void }): void {
    const result = h('p', { className: 'result', attrs: { role: 'status' } });
    const share = (some: File[], label: string, name = label) => {
      const b = h('button', { type: 'button', textContent: label, attrs: { 'aria-label': name } });
      b.onclick = () => void navigator.share({ files: some }).then(() => (result.textContent = 'Shared.'), (e: Error) => {
        if (e.name !== 'AbortError') result.textContent = 'Sharing did not work here. Save the file instead, then share it from your files.';
      });
      return b;
    };
    const rows = files.map((f) => {
      const b = h('button', { type: 'button', className: 'main', textContent: 'Save', attrs: { 'aria-label': `Save ${f.name}` } });
      b.onclick = () => {
        save(f);
        saved?.();
        result.textContent = 'Chrome is saving it to your downloads.';
      };
      return h('li', {}, h('span', {}, f.name, h('span', { className: 'hint', textContent: size(f.size) })), h('div', {}, ...(canShare([f]) ? [share([f], 'Share', `Share ${f.name}`)] : []), b));
    });
    s.body.replaceChildren(
      h('ul', { className: 'files' }, ...rows), result,
      ...(files.length > 1 && canShare(files) ? [share(files, 'Share all of them')] : []),
      h('p', { className: 'hint', textContent: note }), again());
  }

  function choose(): void {
    const silent = !song.tracks.some((t, i) => t.file && isAudible(song, i));
    s.body.replaceChildren(
      option('Whole song', 'A backup with every track and setting. Import it here or on another device to carry on working.', false,
        () => void make('the song file', () => storage.exportSong(song), {
          note: 'To open it on another device, copy the file there, open the song list and choose Import song.',
          saved: () => {
            song.backedUpAt = song.updatedAt;
            void storage.update(song.id, { backedUpAt: song.backedUpAt }).catch(() => {});
          },
        })),
      option('Mix', silent ? 'Every track is muted or empty.' : 'One stereo WAV that sounds the way the song plays now, with effects and tape speed.', silent,
        () => void make('the mix', () => storage.exportMix(song), { note: 'Muted tracks and the metronome are left out.' })),
      option('Separate tracks', 'One WAV for each track, without effects, for use in another audio program.', false, () => {
        const after = { note: 'The files all start at the same moment, so they line up when you place them at the start.' };
        void make('the tracks', async () => {
          const { files, quieter } = await storage.exportTracks(song);
          if (quieter) after.note += ' They were too loud for the file format, so all of them are turned down by the same amount.';
          return files;
        }, after);
      }));
  }
  choose();
  await s.closed;
  open = false;
  storage.cancelExport();
}
