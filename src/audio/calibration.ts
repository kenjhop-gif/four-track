import { findSound, isHeard, median, peakOf } from './correlate';

export const BURSTS = 12;
const LEAD_SECONDS = 0.6; // lets the microphone settle after it opens
const GAP_SECONDS = 0.8;
const MAX_DELAY_SECONDS = 0.7;
/** The plan said 2 ms. Ken raised it on 2026-12-31, after a phone that wobbled by 4 ms still recorded accurately. */
export const MAX_SPREAD_MS = 6;
const MIN_GOOD = 9;
const QUIET = 0.004;

/** A short rising sweep. Its sharp correlation peak survives headphones and small microphones. */
export function makeSweep(sampleRate: number): Float32Array {
  const length = Math.round(sampleRate * 0.04);
  const out = new Float32Array(length);
  const seconds = length / sampleRate;
  const f0 = 900;
  const f1 = 7000;
  for (let i = 0; i < length; i++) {
    const t = i / sampleRate;
    const window = Math.sin((Math.PI * i) / (length - 1)) ** 2;
    out[i] = 0.7 * window * Math.sin(2 * Math.PI * (f0 * t + ((f1 - f0) * t * t) / (2 * seconds)));
  }
  return out;
}

export function makeTestSignal(sampleRate: number): Float32Array {
  const sweep = makeSweep(sampleRate);
  const out = new Float32Array(Math.round(sampleRate * (LEAD_SECONDS + BURSTS * GAP_SECONDS)));
  for (let b = 0; b < BURSTS; b++) out.set(sweep, burstStart(b, sampleRate));
  return out;
}

function burstStart(burst: number, sampleRate: number): number {
  return Math.round(sampleRate * (LEAD_SECONDS + burst * GAP_SECONDS));
}

export type CalibrationProblem = 'silent' | 'quiet' | 'unclear' | 'uneven';

export interface CalibrationResult {
  ok: boolean;
  problem: CalibrationProblem | null;
  /** Middle value, in samples. */
  delay: number;
  delayMs: number;
  /** Largest minus smallest, in milliseconds. */
  spreadMs: number;
  /** Every chirp in order, in milliseconds. null means it was not heard clearly. */
  eachMs: (number | null)[];
  /** How closely each recorded chirp matched the real one, from 0 to 1. */
  likeness: number[];
  peak: number;
}

export function measureDelay(capture: Float32Array, sampleRate: number): CalibrationResult {
  const sweep = makeSweep(sampleRate);
  const lags = Math.round(sampleRate * MAX_DELAY_SECONDS);
  const guard = Math.round(sampleRate * 0.02);
  const found: number[] = [];
  const eachMs: (number | null)[] = [];
  const likeness: number[] = [];
  for (let b = 0; b < BURSTS; b++) {
    const area = capture.subarray(burstStart(b, sampleRate));
    const match = findSound(area, sweep, lags, guard);
    const heard = isHeard(match);
    likeness.push(Math.round(match.likeness * 100) / 100);
    if (heard) found.push(match.offset);
    eachMs.push(heard ? (match.offset / sampleRate) * 1000 : null);
  }
  const peak = peakOf(capture);
  const delay = median(found);
  const spreadMs = found.length ? ((Math.max(...found) - Math.min(...found)) / sampleRate) * 1000 : NaN;
  let problem: CalibrationProblem | null = null;
  if (peak < 1e-5) problem = 'silent';
  else if (peak < QUIET) problem = 'quiet';
  else if (found.length < MIN_GOOD) problem = 'unclear';
  else if (spreadMs > MAX_SPREAD_MS) problem = 'uneven';
  return { ok: problem === null, problem, delay, delayMs: (delay / sampleRate) * 1000, spreadMs, eachMs, likeness, peak };
}
