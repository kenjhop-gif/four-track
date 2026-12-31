/** The song format, and changes to it. No browser APIs. */

import { NEUTRAL_MASTER, NEUTRAL_STRIP } from '../audio/mixer-core';
import type { MasterSettings, StripSettings } from '../audio/mixer-core';

export const RATE = 48000;
export const TRACK_COUNT = 4;

/** Level, pan and effects are described with StripSettings. */
export interface Track extends Omit<StripSettings, 'audible'> {
  name: string;
  /** File name inside the song's folder, or null when empty. */
  file: string | null;
  /** In samples. */
  length: number;
  mute: boolean;
  solo: boolean;
  nudgeMs: number;
}

/** What tracks held before the last recording, clear or merge. */
export interface Undo {
  label: string;
  tracks: UndoTrack[];
}

export interface UndoTrack {
  track: number;
  file: string | null;
  length: number;
  /** Settings to put back too. Only a merge changes any. */
  settings?: Partial<Track>;
}

export interface Song {
  version: 1;
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  sampleRate: 48000;
  speed: number;
  /** Master level, shared echo and reverb. */
  master: MasterSettings;
  /** null means use the app's default colour. */
  background: string | null;
  /** Colour of outlines and waveforms. null means use the app's choice. */
  lines: string | null;
  /** A place to come back to, in samples. */
  bookmark: number | null;
  loop: { on: boolean; start: number; end: number };
  click: { on: boolean; bpm: number; beats: number; countInBars: 0 | 1 | 2; level: number };
  tracks: Track[];
  undo: Undo | null;
  /** The value of `updatedAt` when a song file was last saved elsewhere. null if never. */
  backedUpAt: string | null;
}

/** A recording that has not been merged into its song yet. */
export interface PendingTake {
  songId: string;
  track: number;
  /** Place on the tape where recording began, in samples. */
  start: number;
  startedAt: string;
}

/** A track's sound with nothing done to it. */
function cleanSound(): Omit<StripSettings, 'audible'> {
  const { audible: _, ...rest } = structuredClone(NEUTRAL_STRIP);
  return rest;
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
    master: structuredClone(NEUTRAL_MASTER),
    background: null,
    lines: null,
    bookmark: null,
    loop: { on: false, start: 0, end: 0 },
    click: { on: false, bpm: 120, beats: 4, countInBars: 1, level: 0.7 },
    tracks: Array.from({ length: TRACK_COUNT }, (_, i) => ({
      name: `Track ${i + 1}`,
      file: null,
      length: 0,
      mute: false,
      solo: false,
      nudgeMs: 0,
      ...cleanSound(),
      level: 0.8,
    })),
    undo: null,
    backedUpAt: null,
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

export function stripOf(song: Song, track: number): StripSettings {
  const { level, pan, hpf, lo, mid, hi, freq, comp, drive, char, echo, reverb, send } = song.tracks[track];
  return { level, pan, hpf, lo, mid, hi, freq, comp, drive, char, echo, reverb, send, audible: isAudible(song, track) };
}

/** Swaps in new audio for a track and remembers the old audio for Undo. */
export function replaceTrack(song: Song, track: number, file: string | null, length: number, label: string): void {
  const t = song.tracks[track];
  song.undo = { label, tracks: [{ track, file: t.file, length: t.length }] };
  t.file = file;
  t.length = length;
}

export function undo(song: Song): Undo | null {
  const u = song.undo;
  if (!u) return null;
  for (const { track, file, length, settings } of u.tracks) Object.assign(song.tracks[track], { file, length }, settings);
  song.undo = null;
  return u;
}

/** Tracks that can go into a merge: anything with sound on it that is not muted. */
export function canMerge(t: Track): boolean {
  return !!t.file && !t.mute;
}

/** Moves the merged audio into `to` and empties the other sources. Undo puts all of it back. */
export function applyMerge(song: Song, from: number[], to: number, file: string, length: number): void {
  const touched = [...new Set([...from, to])];
  song.undo = {
    label: `Merged ${from.length} tracks`,
    tracks: touched.map((track) => {
      const { name: _, ...before } = structuredClone(song.tracks[track]);
      return { track, file: before.file, length: before.length, settings: before };
    }),
  };
  for (const i of touched) Object.assign(song.tracks[i], { file: null, length: 0, nudgeMs: 0, solo: false });
  // Levels and effects are already in the audio, so the result plays as it is.
  Object.assign(song.tracks[to], cleanSound(), { file, length, mute: false });
}

export const MIN_BPM = 40;
export const MAX_BPM = 240;

/** Samples in one beat. */
export function beatLength(song: Song): number {
  return (RATE * 60) / song.click.bpm;
}

/** The nearest beat when the metronome is on, otherwise the nearest tenth of a second. */
export function snap(song: Song, at: number): number {
  const step = song.click.on ? beatLength(song) : RATE / 10;
  return Math.round(Math.round(at / step) * step);
}

/** A first guess at a loop: four bars from the playhead's bar, or without a metronome the whole song. */
export function defaultLoop(song: Song, position: number, limit: number): { start: number; end: number } {
  const length = songLength(song);
  if (!song.click.on && length >= RATE) return { start: 0, end: length };
  const bar = song.click.on ? beatLength(song) * song.click.beats : RATE * 2;
  const first = Math.max(0, Math.min(Math.floor(position / bar), Math.floor(limit / bar) - 4));
  return { start: Math.round(first * bar), end: Math.round((first + 4) * bar) };
}

/** Files the song still needs. Anything else in its folder can go. */
export function filesInUse(song: Song): Set<string> {
  return new Set([...song.tracks.map((t) => t.file), ...(song.undo?.tracks.map((t) => t.file) ?? [])].filter((f): f is string => !!f));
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

/** Songs saved by the first version remember a single track. */
function readUndo(raw: unknown): Undo | null {
  const u = raw as Partial<Undo & UndoTrack> | null | undefined;
  if (!u || typeof u.label !== 'string') return null;
  if (Array.isArray(u.tracks)) return { label: u.label, tracks: u.tracks };
  if (typeof u.track !== 'number') return null;
  return { label: u.label, tracks: [{ track: u.track, file: u.file ?? null, length: u.length ?? 0 }] };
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
    master: {
      level: raw.master?.level ?? base.master.level,
      echo: { ...base.master.echo, ...raw.master?.echo },
      reverb: { ...base.master.reverb, ...raw.master?.reverb },
    },
    tracks: raw.tracks.map((t, i) => ({ ...base.tracks[i], ...t, echo: { ...base.tracks[i].echo, ...t.echo } })),
    undo: readUndo(raw.undo),
  } as Song;
}

export function formatTime(samples: number, tenths = false): string {
  const total = Math.max(0, samples) / RATE;
  const m = Math.floor(total / 60);
  const s = Math.floor(total % 60);
  const base = `${m}:${String(s).padStart(2, '0')}`;
  return tenths ? `${base}.${Math.floor((total * 10) % 10)}` : base;
}
