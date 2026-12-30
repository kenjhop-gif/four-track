import { makeClick } from './tape-core';
import type { ClickSettings } from './tape-core';
import { findSound, median, MIN_CLARITY } from './correlate';

export interface TimingReport {
  /** Clicks that should be in the recording, and how many were found. */
  expected: number;
  found: number;
  /** Positive means the recording is late. */
  medianMs: number;
  worstMs: number;
  /** Middle value over the first and last ten seconds. The difference is drift. */
  startMs: number;
  endMs: number;
  offsets: { position: number; ms: number }[];
}

/**
 * Compares a recording of the click, picked up from the earpiece, with where the click sits on
 * the tape. No human timing is involved, so this measures only the app and the phone.
 */
export function checkClicks(recording: Float32Array, click: ClickSettings, sampleRate: number): TimingReport {
  const beatLength = (sampleRate * 60) / click.bpm;
  const reach = Math.round(Math.min(0.1 * sampleRate, beatLength * 0.4));
  const sounds = [makeClick(sampleRate, true), makeClick(sampleRate, false)];
  const guard = Math.round(sampleRate * 0.02);
  const offsets: { position: number; ms: number }[] = [];
  let expected = 0;
  // Starts at beat 1, because the search for beat 0 would begin before the song does.
  for (let beat = 1; ; beat++) {
    const at = Math.round(beat * beatLength);
    const from = at - reach;
    const sound = sounds[beat % click.beats === 0 ? 0 : 1];
    if (at + reach + sound.length > recording.length) break;
    expected++;
    const match = findSound(recording.subarray(from), sound, reach * 2 + 1, guard);
    if (match.clarity < MIN_CLARITY) continue;
    offsets.push({ position: at, ms: ((from + match.offset - beat * beatLength) / sampleRate) * 1000 });
  }
  const ms = offsets.map((o) => o.ms);
  const window = 10 * sampleRate;
  return {
    expected,
    found: offsets.length,
    medianMs: median(ms),
    worstMs: ms.reduce((w, v) => (Math.abs(v) > Math.abs(w) ? v : w), ms.length ? 0 : NaN),
    startMs: median(offsets.filter((o) => o.position < window).map((o) => o.ms)),
    endMs: median(offsets.filter((o) => o.position >= recording.length - window).map((o) => o.ms)),
    offsets,
  };
}
