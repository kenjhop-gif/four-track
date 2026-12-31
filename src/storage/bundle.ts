/** Song files: a zip with song.json and one WAV per track. No browser APIs beyond Blob. */

import { MAX_ECHO_MS, MAX_REPEATS } from '../audio/mixer-core';
import { MAX_SECONDS } from '../audio/tape-core';
import { parseHex } from '../theme/colour';
import { MAX_BPM, MIN_BPM, newSong, parseSong, RATE } from './songs';
import type { Song } from './songs';

const LIMIT = MAX_SECONDS * RATE;
export const trackFile = (i: number) => `track${i + 1}.wav`;

/** A file name that every system accepts. */
export function safeName(name: string): string {
  return name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\.{2,}/g, '.').replace(/\s+/g, ' ').replace(/^[ .]+|[ .]+$/g, '') || 'Song';
}

/** What goes into song.json. Undo stays behind, because the audio it needs does too. */
export function songForExport(song: Song): string {
  const tracks = song.tracks.map((t, i) => ({ ...t, file: t.file && trackFile(i) }));
  return JSON.stringify({ ...song, tracks, undo: null, backedUpAt: null }, null, 1);
}

/**
 * Reads the settings from a song file. They came from outside the app, so nothing is taken as it
 * is: unknown settings are dropped and every number is brought into range. The tracks still name
 * the files inside the zip.
 */
export function importSettings(text: string): Song | null {
  let from: Song | null;
  try {
    from = parseSong(text);
  } catch {
    return null;
  }
  if (!from) return null;
  const words = (v: unknown, most: number, otherwise: string) => (typeof v === 'string' && v.trim().slice(0, most).trim()) || otherwise;
  const num = (v: unknown, lo: number, hi: number, otherwise: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : otherwise);
  const whole = (v: unknown, lo: number, hi: number, otherwise: number) => Math.round(num(v, lo, hi, otherwise));
  const colour = (v: unknown) => (typeof v === 'string' ? parseHex(v) : null);
  const date = (v: unknown, otherwise: string) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : otherwise);

  const song = newSong(words(from.name, 60, 'Song'));
  song.createdAt = date(from.createdAt, song.createdAt);
  song.speed = num(from.speed, 0.5, 2, 1);
  song.background = colour(from.background);
  song.lines = colour(from.lines);
  song.bookmark = from.bookmark === null ? null : whole(from.bookmark, 0, LIMIT, 0);
  const start = whole(from.loop?.start, 0, LIMIT, 0);
  const end = whole(from.loop?.end, start, LIMIT, start);
  song.loop = { on: from.loop?.on === true && end - start >= RATE / 4, start, end };
  const { click } = song;
  song.click = {
    on: from.click?.on === true,
    bpm: whole(from.click?.bpm, MIN_BPM, MAX_BPM, click.bpm),
    beats: whole(from.click?.beats, 2, 7, click.beats),
    countInBars: whole(from.click?.countInBars, 0, 2, click.countInBars) as 0 | 1 | 2,
    level: num(from.click?.level, 0, 1, click.level),
  };
  const { level, echo, reverb } = from.master;
  const m = song.master;
  song.master = {
    level: num(level, 0, 1.25, m.level),
    echo: {
      level: num(echo.level, 0, 1, m.echo.level), pan: num(echo.pan, -1, 1, 0), timeMs: num(echo.timeMs, 60, MAX_ECHO_MS, m.echo.timeMs),
      feedback: num(echo.feedback, 0, 1, m.echo.feedback), bass: num(echo.bass, -12, 12, 0), treble: num(echo.treble, -12, 12, 0),
      head: whole(echo.head, 1, 4, m.echo.head),
    },
    reverb: { level: num(reverb.level, 0, 1, m.reverb.level), pan: num(reverb.pan, -1, 1, 0) },
  };
  song.tracks = song.tracks.map((base, i) => {
    const t = from.tracks[i];
    return {
      name: words(t.name, 30, base.name), file: typeof t.file === 'string' ? t.file : null, length: 0,
      mute: t.mute === true, solo: t.solo === true, nudgeMs: num(t.nudgeMs, -50, 50, 0),
      level: num(t.level, 0, 1.25, base.level), pan: num(t.pan, -1, 1, 0), hpf: num(t.hpf, 0, 1, 0),
      lo: num(t.lo, -12, 12, 0), mid: num(t.mid, -12, 12, 0), hi: num(t.hi, -12, 12, 0), freq: num(t.freq, 0, 1, 0.5),
      comp: num(t.comp, 0, 1, 0), drive: num(t.drive, 0, 1, 0), char: num(t.char, 0, 1, 0),
      echo: { amount: num(t.echo.amount, 0, 1, 0), timeMs: num(t.echo.timeMs, 40, MAX_ECHO_MS, base.echo.timeMs), repeats: whole(t.echo.repeats, 1, MAX_REPEATS, base.echo.repeats) },
      reverb: num(t.reverb, 0, 1, 0), send: num(t.send, 0, 1, 0),
    };
  });
  return song;
}

/** Keeps the name, or numbers it if there is already a song called that. */
export function unusedName(name: string, taken: string[]): string {
  for (let n = 2, next = name; ; n++) {
    if (!taken.includes(next)) return next;
    next = `${name.slice(0, 55)} (${n})`;
  }
}
