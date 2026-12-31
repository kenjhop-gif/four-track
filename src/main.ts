import './ui/style.css';
import { registerSW } from 'virtual:pwa-register';
import { prefs } from './prefs';
import { explain, Recorder } from './recorder';
import { newSong, nextName, songLength } from './storage/songs';
import type { Song } from './storage/songs';
import { openStorage } from './storage/storage';
import { Google } from './sync/google';
import { Sync } from './sync/sync';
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
/** Set from the moment a song is chosen until its screen is left. */
let opened: string | null = null;

const sync = new Sync(storage, new Google(String(import.meta.env.VITE_GOOGLE_CLIENT_ID ?? '')), {
  openSong: () => (opened ? rec.song ?? songs.find((s) => s.id === opened) ?? null : null),
  recording: () => rec.mode === 'recording' || rec.locked,
  changed: async () => {
    if (!opened) await drawSongs();
  },
  outdated: (song) => rec.onNotice('outdated', `${song.name} was changed on your other device. Go back to the song list to get that version.`),
  message: (text) => message(text),
});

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

const syncText = h('p', { attrs: { role: 'status' } });
const syncButton = h('button', { type: 'button' });
const syncRow = h('div', { className: 'sync' }, syncText, syncButton);
syncButton.onclick = () => void syncNow();
sync.onChange = () => {
  const { connected } = sync.google;
  syncText.textContent = sync.text || 'Keep your songs the same on your phone and laptop.';
  syncButton.textContent = connected ? 'Sync' : 'Set up sync';
  syncButton.disabled = sync.state === 'working';
};
sync.onChange();

async function syncNow(): Promise<void> {
  if (!sync.google.connected) {
    void sync.google.prepare().catch(() => {});
    const answer = await ask('Sync with Google Drive', 'Your songs are copied to a Four-Track folder in your own Google Drive, and from there to any other device you set up in the same way. The app can only see files it made itself. Recording still works without signing in. A full song can be over 200 MB, so Wi-Fi is best.', [
      { key: 'go', label: 'Continue with Google', kind: 'main' },
    ]);
    if (answer !== 'go') return;
  }
  await sync.run(true);
  if (!opened) await drawSongs();
}

/** Syncs without being asked, whenever that needs nothing from the person. */
const syncQuietly = () => {
  if (document.hidden || !sync.google.connected || sync.state === 'working') return;
  const before = sync.changes;
  void sync.run().then(() => (opened || before === sync.changes ? undefined : drawSongs()));
};
window.addEventListener('online', syncQuietly);
setInterval(syncQuietly, 60_000);

/** What Settings says about Google Drive. */
function syncSettings(): Node[] {
  if (!sync.google.connected) return [];
  const off = h('button', { type: 'button', textContent: 'Disconnect Google Drive' });
  off.onclick = () => {
    sync.disconnect();
    off.closest('dialog')?.close();
    if (!opened) void drawSongs();
  };
  return [h('h3', { textContent: 'Google Drive' }), h('p', { className: 'hint', textContent: `Syncing with ${sync.google.email || 'your Google account'}. Disconnecting deletes nothing here or in Drive.` }), off];
}

async function showSongs(): Promise<void> {
  await rec.close();
  opened = null;
  rec.onChange = rec.onTick = rec.onLevels = () => {};
  rec.onNotice = (_, text) => text && message(text);
  await drawSongs();
  if (sync.google.connected && !sync.google.token() && navigator.onLine) void sync.google.prepare().catch(() => {});
  syncQuietly();
  if (asking) return;
  asking = true;
  await attempt(offerRecovery);
  asking = false;
}

async function drawSongs(): Promise<void> {
  await attempt(async () => {
    songs = await storage.list();
  });
  if (opened) return;
  paint();
  const scrolled = app.querySelector('.song-list')?.scrollTop ?? 0;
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
      await storage.update(song.id, { name, updatedAt: new Date().toISOString() });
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
      const answer = await ask(`Delete ${song.name}?`, sync.google.connected
        ? 'This deletes the song from this device and from Google Drive, and from your other device when it next syncs. Drive keeps it in its trash for 30 days.'
        : 'This deletes the song and all its recordings from this device. It cannot be undone.', [
        { key: 'delete', label: 'Delete song', kind: 'danger' },
        { key: '', label: 'Keep it' },
      ]);
      if (answer !== 'delete') return;
      await storage.remove(song.id);
      sync.deleted(song.id);
      await showSongs();
    }),
    settings: () => void settingsSheet(rec, () => {
      paint();
      void showSongs();
    }, syncSettings()),
  }, sync.google.available ? syncRow : null, sync.google.connected ? (song) => sync.isSynced(song) : null));
  app.querySelector('.song-list')?.scrollTo(0, scrolled);
}

async function showSong(chosen: Song): Promise<void> {
  opened = chosen.id;
  await rec.close();
  // Read again, because syncing may have replaced it since the list was drawn.
  const song = (await storage.list()).find((s) => s.id === chosen.id);
  if (opened !== chosen.id) return;
  if (!song) return showSongs();
  songs = songs.map((s) => (s.id === song.id ? song : s));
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
      if (answer === 'settings') await settingsSheet(rec, () => { paint(); view.update(); }, syncSettings());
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
  if (!document.hidden) return syncQuietly();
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
    // Counts as open, so syncing leaves the song alone, and is read again in case it already changed.
    opened = song.id;
    const now = (await storage.list()).find((s) => s.id === song.id) ?? song;
    await rec.recover(now, take);
    await showSongs();
    message(`The recording is in ${now.name}, which is now ${Math.round(songLength(now) / 48000)} seconds long.`);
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
