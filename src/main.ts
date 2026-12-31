import './ui/style.css';
import { registerSW } from 'virtual:pwa-register';
import { prefs } from './prefs';
import { explain, Recorder } from './recorder';
import { newSong, nextName, songLength } from './storage/songs';
import type { Song } from './storage/songs';
import { openStorage } from './storage/storage';
import { applyColours } from './theme/apply';
import { ask, askName, h } from './ui/dom';
import { recorderView } from './ui/recorder-view';
import { exportSheet } from './ui/export-sheet';
import { colourSheet, helpSheet, measureSheet, settingsSheet } from './ui/sheets';
import { shortcut } from './ui/shortcuts';
import { songsView } from './ui/songs-view';

const app = document.getElementById('app')!;
const bar = document.getElementById('bar')!;
const storage = openStorage();
const rec = new Recorder(storage);
let songs: Song[] = [];

const paint = () => applyColours(rec.song?.background ?? prefs.background, rec.song?.lines ?? prefs.lines);
paint();

function message(text: string, action?: { label: string; run: () => void }): void {
  const close = h('button', { type: 'button', className: 'quiet', textContent: action?.label ?? 'OK' });
  close.onclick = () => {
    bar.replaceChildren();
    action?.run();
  };
  bar.replaceChildren(h('div', { className: 'notice' }, h('p', { textContent: text }), close));
}

/** Runs something that touches storage, and explains it if it goes wrong. */
async function attempt(run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (e) {
    message(explain(e));
  }
}

let asking = false;

async function showSongs(): Promise<void> {
  await rec.close();
  rec.onChange = rec.onTick = rec.onLevels = () => {};
  rec.onNotice = (_, text) => text && message(text);
  await attempt(async () => {
    songs = await storage.list();
  });
  paint();
  app.replaceChildren(songsView(songs, prefs.background, {
    open: (song) => go(song),
    create: () => void attempt(async () => {
      const song = newSong(nextName(songs.map((s) => s.name)));
      await storage.save(song);
      // Asked for here because the browser is more willing once there is something to protect.
      void navigator.storage.persist().catch(() => false);
      go(song);
    }),
    rename: (song) => void attempt(async () => {
      const name = await askName('Rename song', song.name);
      if (!name) return;
      song.name = name;
      song.updatedAt = new Date().toISOString();
      await storage.save(song);
      await showSongs();
    }),
    duplicate: (song) => void attempt(async () => {
      await storage.duplicate(song.id, `${song.name} copy`);
      await showSongs();
    }),
    exportSong: (song) => void exportSheet(song, storage).then(showSongs),
    importSong: (file) => void attempt(async () => {
      message('Adding the song.');
      const song = await storage.importSong(file);
      void navigator.storage.persist().catch(() => false);
      await showSongs();
      message(`${song.name} is added to your songs.`);
    }),
    remove: (song) => void attempt(async () => {
      const answer = await ask(`Delete ${song.name}?`, 'This deletes the song and all its recordings from this device. It cannot be undone.', [
        { key: 'delete', label: 'Delete song', kind: 'danger' },
        { key: '', label: 'Keep it' },
      ]);
      if (answer !== 'delete') return;
      await storage.remove(song.id);
      await showSongs();
    }),
    settings: () => void settingsSheet(rec, () => {
      paint();
      void showSongs();
    }),
  }));
  if (asking) return;
  asking = true;
  await attempt(offerRecovery);
  asking = false;
}

async function showSong(song: Song): Promise<void> {
  await rec.close();
  const view = recorderView(rec, {
    help: () => helpSheet(),
    rename: () => void (async () => {
      const name = await askName('Rename song', song.name);
      if (name) rec.edit((s) => (s.name = name));
    })(),
    menu: () => void (async () => {
      const answer = await ask(song.name, '', [{ key: 'songs', label: 'All songs' }, ...(songLength(song) ? [{ key: 'export', label: 'Export and back up' }] : []), { key: 'master', label: 'Speed and master level' }, { key: 'effects', label: 'Shared echo and reverb' }, { key: 'merge', label: 'Merge tracks' }, { key: 'colour', label: 'Colours' }, { key: 'settings', label: 'Settings' }]);
      if (answer === 'songs') history.back();
      if (answer === 'export') {
        await rec.stop();
        await rec.saveNow();
        await exportSheet(song, storage);
      }
      if (answer === 'master' || answer === 'effects' || answer === 'merge') view.mixer(answer);
      if (answer === 'colour') colourSheet(rec, () => { paint(); view.update(); });
      if (answer === 'settings') await settingsSheet(rec, () => { paint(); view.update(); });
    })(),
  });
  rec.onChange = view.update;
  rec.onTick = view.tick;
  rec.onLevels = view.levels;
  rec.onNotice = view.notice;
  rec.askToMeasure = (why) => measureSheet(rec, why);
  app.replaceChildren(view.el);
  const opening = rec.open(song);
  paint();
  await opening;
  view.update();
}

/** Opening a song adds a step to the history, so the phone's back gesture returns to the list. */
function go(song: Song): void {
  history.pushState({ song: song.id }, '');
  void showSong(song);
}

window.addEventListener('popstate', (e: PopStateEvent) => {
  document.querySelectorAll('dialog').forEach((d) => d.close());
  const id = (e.state as { song?: string } | null)?.song;
  const song = songs.find((s) => s.id === id);
  if (song) void showSong(song);
  else void showSongs();
});

document.addEventListener('keydown', shortcut);

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) return;
  if (rec.mode === 'recording') void rec.stop('You left the app, so the recording ended early. Everything up to then is saved.');
  else if (rec.mode === 'idle') rec.engine.closeMic();
  void rec.saveNow();
});

/** Offers back a recording that was cut off when the app closed. */
async function offerRecovery(): Promise<void> {
  const take = await storage.pending();
  if (!take) return;
  const song = songs.find((s) => s.id === take.songId);
  const seconds = Math.round((take.end - take.start) / 48000);
  if (!song || seconds < 1) return storage.takeClear();
  const answer = await ask('Recording recovered', `The app closed while you were recording on ${song.tracks[take.track].name} in ${song.name}. ${seconds} seconds were saved.`, [
    { key: 'keep', label: 'Keep it', kind: 'main' },
    { key: 'discard', label: 'Discard it', kind: 'danger' },
  ]);
  // Dismissing the question decides nothing, so it is asked again when the list next opens.
  if (answer === 'discard') await storage.takeClear();
  if (answer === 'keep') {
    await rec.recover(song, take);
    await showSongs();
    message(`The recording is in ${song.name}, which is now ${Math.round(songLength(song) / 48000)} seconds long.`);
  }
}

const update = registerSW({
  onNeedRefresh: () => {
    // Never interrupts a recording: nothing changes until the button is pressed.
    message('A new version is ready.', { label: 'Update', run: () => void rec.close().then(() => update(true)) });
  },
  onRegisteredSW: (_, registration) => {
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) registration?.update().catch(() => {});
    });
  },
});

if (!('getDirectory' in (navigator.storage ?? {})) || !('AudioWorkletNode' in window)) {
  app.replaceChildren(h('p', { className: 'empty', textContent: 'This browser cannot run the recorder. Open it in an up-to-date Chrome or Edge.' }));
} else {
  history.replaceState(null, '');
  void showSongs();
}
