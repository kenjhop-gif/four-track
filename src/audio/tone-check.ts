import { median } from './correlate';

/**
 * Plays a steady tone and follows its phase in the recording. If the phone stretches time gently,
 * the phase drifts smoothly. If it drops or repeats sound, the phase steps, and that can be heard.
 */

const FREQ = 1000;
const SECONDS = 10;
const LEVEL = 0.3;
/** Skips the round-trip delay at the start, and the fade at the end. */
const FROM_SECONDS = 1.2;
const TO_SECONDS = 9.7;
const WINDOW_SECONDS = 0.005;
/** Gentle stretching moves far less than this in one 5 ms window. */
const STEP_MS = 0.12;
const QUIET = 0.002;

export interface ToneReport {
  heard: boolean;
  level: number;
  /** Seconds into the tone at which sound was dropped or repeated. */
  skips: number[];
  /** Total range of the slow drift, in milliseconds, leaving out the skips. */
  wanderMs: number;
}

export function makeTone(sampleRate: number): Float32Array {
  const out = new Float32Array(sampleRate * SECONDS);
  const fade = sampleRate * 0.05;
  for (let i = 0; i < out.length; i++) {
    const edge = Math.min(1, i / fade, (out.length - i) / fade);
    out[i] = LEVEL * edge * Math.sin((2 * Math.PI * FREQ * i) / sampleRate);
  }
  return out;
}

export function checkTone(capture: Float32Array, sampleRate: number): ToneReport {
  const size = Math.round(sampleRate * WINDOW_SECONDS);
  const phases: number[] = [];
  const levels: number[] = [];
  for (let at = Math.round(FROM_SECONDS * sampleRate); at + size <= TO_SECONDS * sampleRate; at += size) {
    let re = 0;
    let im = 0;
    for (let i = at; i < at + size; i++) {
      const a = (2 * Math.PI * FREQ * i) / sampleRate;
      re += capture[i] * Math.sin(a);
      im += capture[i] * Math.cos(a);
    }
    phases.push(Math.atan2(im, re));
    levels.push((2 * Math.hypot(re, im)) / size);
  }
  const level = median(levels);
  const steps = phases.slice(1).map((p, i) => {
    const turn = (p - phases[i]) / (2 * Math.PI);
    return ((turn - Math.round(turn)) * 1000) / FREQ;
  });
  // The tone must hold together from one window to the next, or this is only noise.
  const typical = median(steps.map(Math.abs));
  const heard = level >= QUIET && typical < STEP_MS / 2;
  const skips: number[] = [];
  let now = 0;
  let low = 0;
  let high = 0;
  steps.forEach((step, i) => {
    const seconds = FROM_SECONDS + (i + 1) * WINDOW_SECONDS;
    const broken = Math.abs(step) > STEP_MS || levels[i + 1] < level * 0.5;
    if (broken) {
      // One skip can spoil several windows in a row.
      if (!skips.length || seconds - skips.at(-1)! > 0.03) skips.push(Math.round(seconds * 1000) / 1000);
      return;
    }
    now += step;
    low = Math.min(low, now);
    high = Math.max(high, now);
  });
  return { heard, level, skips: heard ? skips : [], wanderMs: high - low };
}
