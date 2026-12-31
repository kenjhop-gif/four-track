/** The song format, and changes to it. No browser APIs. */

export const RATE = 48000;
export const TRACK_COUNT = 4;

export interface Track {
  name: string;
  /** File name inside the song's folder, or null when empty. */
  file: string | null;
  /** In samples. */
  length: number;
  level: number;
  /** -1 to 1. */
  pan: number;
  mute: boolean;
  solo: boolean;
  nudgeMs: number;
  echo: { amount: number; timeMs: number; repeats: number };
  reverb: number;
}

/** What a track held before the last recording or clear. */
export interface Undo {
  label: string;
  track: number;
  file: string | null;
  length: number;
}

export interface Song {
  version: 1;
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  sampleRate: 48000;
  speed: number;
  /** null means use the app's default colour. */
  background: string | null;
  loop: { on: boolean; start: number; end: number };
  click: { on: boolean; bpm: number; beats: number; countInBars: 0 | 1 | 2; level: number };
  tracks: Track[];
  undo: Undo | null;
}

/** A recording that has not been merged into its song yet. */
export interface PendingTake {
  songId: string;
  track: number;
  /** Place on the tape where recording began, in samples. */
  start: number;
  startedAt: string;
}

export function newSong(name: string, now = new Date()): Song {
  const at = now.toISOString();
  return {
    version: 1,
    id: crypto.randomUUID(),
    name,
    createdAt: at,
    updatedAt: at,
    sampleRate: RATE,
    speed: 1,
    background: null,
    loop: { on: false, start: 0, end: 0 },
    click: { on: false, bpm: 120, beats: 4, countInBars: 1, level: 0.7 },
    tracks: Array.from({ length: TRACK_COUNT }, (_, i) => ({
      name: `Track ${i + 1}`,
      file: null,
      length: 0,
      level: 0.8,
      pan: 0,
      mute: false,
      solo: false,
      nudgeMs: 0,
      echo: { amount: 0, timeMs: 350, repeats: 3 },
      reverb: 0,
    })),
    undo: null,
  };
}

export function songLength(song: Song): number {
  return Math.max(0, ...song.tracks.map((t) => t.length));
}

export function nextName(existing: string[], base = 'Song'): string {
  for (let n = existing.length + 1; ; n++) {
    const name = `${base} ${n}`;
    if (!existing.includes(name)) return name;
  }
}

/** Solo wins over everything except mute. */
export function isAudible(song: Song, track: number): boolean {
  const t = song.tracks[track];
  return !t.mute && (t.solo || !song.tracks.some((o) => o.solo));
}

/** Swaps in new audio for a track and remembers the old audio for Undo. */
export function replaceTrack(song: Song, track: number, file: string | null, length: number, label: string): void {
  const t = song.tracks[track];
  song.undo = { label, track, file: t.file, length: t.length };
  t.file = file;
  t.length = length;
}

export function undo(song: Song): Undo | null {
  const u = song.undo;
  if (!u) return null;
  song.tracks[u.track].file = u.file;
  song.tracks[u.track].length = u.length;
  song.undo = null;
  return u;
}

/** Files the song still needs. Anything else in its folder can go. */
export function filesInUse(song: Song): Set<string> {
  return new Set([...song.tracks.map((t) => t.file), song.undo?.file].filter((f): f is string => !!f));
}

/**
 * Puts `take`, which starts at `start`, over `old`. Where old audio meets new, they cross over
 * for 10 ms so the join does not click. Elsewhere the take's own ends fade for the same reason.
 */
export function mergeTake(old: Float32Array, take: Float32Array, start: number, fade = RATE / 100): Float32Array {
  const end = start + take.length;
  const out = new Float32Array(Math.max(old.length, end));
  out.set(old);
  out.set(take, start);
  const n = Math.min(fade, take.length >> 1);
  for (let i = 0; i < n; i++) {
    const gain = (i + 0.5) / n;
    if (start > 0) out[start + i] = take[i] * gain + (old[start + i] ?? 0) * (1 - gain);
    const j = end - 1 - i;
    out[j] = take[take.length - 1 - i] * gain + (old[j] ?? 0) * (1 - gain);
  }
  return out;
}

/** Samples covered by each step of a drawn waveform: 40 steps a second. */
export const PEAK_STEP = RATE / 40;

export function peaksOf(audio: Float32Array): Float32Array {
  const out = new Float32Array(Math.ceil(audio.length / PEAK_STEP));
  for (let i = 0; i < audio.length; i++) {
    const at = Math.floor(i / PEAK_STEP);
    const v = Math.abs(audio[i]);
    if (v > out[at]) out[at] = v;
  }
  return out;
}

/** Checks a saved song before trusting it. Returns null if it cannot be used. */
export function parseSong(text: string): Song | null {
  let raw: Partial<Song>;
  try {
    raw = JSON.parse(text) as Partial<Song>;
  } catch {
    return null;
  }
  if (!raw || raw.version !== 1 || typeof raw.id !== 'string' || typeof raw.name !== 'string') return null;
  if (!Array.isArray(raw.tracks) || raw.tracks.length !== TRACK_COUNT) return null;
  const base = newSong(raw.name);
  return {
    ...base,
    ...raw,
    tracks: raw.tracks.map((t, i) => ({ ...base.tracks[i], ...t })),
    undo: raw.undo ?? null,
  } as Song;
}

export function formatTime(samples: number, tenths = false): string {
  const total = Math.max(0, samples) / RATE;
  const m = Math.floor(total / 60);
  const s = Math.floor(total % 60);
  const base = `${m}:${String(s).padStart(2, '0')}`;
  return tenths ? `${base}.${Math.floor((total * 10) % 10)}` : base;
}
