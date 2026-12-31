/** Results of the stage 1 phone checks, and whether each check has passed. No browser APIs. */

import { MAX_SPREAD_MS } from './audio/calibration';

export interface CalibrationEntry {
  kind: 'calibration';
  at: string;
  /** Changes each time the app is opened. */
  session: string;
  device: string;
  ok: boolean;
  problem: string | null;
  delayMs: number | null;
  spreadMs: number | null;
  /** Added in version 2, so older entries do not have it. */
  eachMs?: (number | null)[];
  likeness?: number[];
  opening?: number;
  latency?: { outputMs: number | null; inputMs: number | null };
  peak?: number;
}

export interface RecordingEntry {
  kind: 'recording';
  at: string;
  session: string;
  device: string;
  seconds: number;
  expected: number;
  found: number;
  medianMs: number | null;
  worstMs: number | null;
  startMs: number | null;
  endMs: number | null;
  delayMs: number;
  nudgeMs: number;
  micKeptOpen: boolean;
  dropouts: number | null;
  /** Moments the timing moved, and whether an uneven measurement was used. Added in version 2. */
  shifts?: { at: number; ms: number }[];
  roughDelay?: boolean;
  /** The microphone stayed open since the delay was measured. */
  freshDelay?: boolean;
  opening?: number;
  latency?: { outputMs: number | null; inputMs: number | null };
}

export interface ToneEntry {
  kind: 'tone';
  at: string;
  session: string;
  device: string;
  heard: boolean;
  level: number;
  skips: number[];
  wanderMs: number | null;
}

export type Entry = CalibrationEntry | RecordingEntry | ToneEntry;

export interface Check {
  id: 'repeat' | 'reopen' | 'five' | 'long';
  title: string;
  state: 'todo' | 'pass' | 'fail';
  detail: string;
}

export const LONG_SECONDS = 180;
/** Judged from the numbers, so results saved before the limit changed are treated the same way. */
function worked(c: CalibrationEntry): boolean {
  return c.ok || (c.problem === 'uneven' && c.spreadMs !== null && c.spreadMs <= MAX_SPREAD_MS);
}

const ENOUGH_CLICKS = 0.8;

const ms = (v: number) => `${v.toFixed(1)} ms`;

export function heardEnough(r: Pick<RecordingEntry, 'found' | 'expected'>): boolean {
  return r.expected > 0 && r.found >= r.expected * ENOUGH_CLICKS;
}

/** Judges one combination of input and output, because each has its own delay. */
export function judge(all: Entry[], device: string): Check[] {
  const entries = all.filter((e) => e.device === device);
  const calibrations = entries.filter((e) => e.kind === 'calibration');
  const recordings = entries.filter((e) => e.kind === 'recording');
  return [repeat(calibrations), reopen(calibrations), five(recordings), long(recordings)];
}

function repeat(cals: CalibrationEntry[]): Check {
  const base = { id: 'repeat', title: 'Five calibrations in a row agree within 2 ms' } as const;
  const last = cals.slice(-5);
  if (last.length < 5) return { ...base, state: 'todo', detail: `${last.length} of 5 done` };
  const failed = last.filter((c) => !worked(c)).length;
  if (failed) return { ...base, state: 'fail', detail: `${failed} of the last 5 did not work` };
  const spread = range(last.map((c) => c.delayMs!));
  return { ...base, state: spread <= 2 ? 'pass' : 'fail', detail: `They differ by ${ms(spread)}` };
}

function reopen(cals: CalibrationEntry[]): Check {
  const base = { id: 'reopen', title: 'Closing and reopening changes it by less than 5 ms' } as const;
  const good = cals.filter(worked);
  const session = good.at(-1)?.session;
  const first = good.find((c) => c.session === session);
  const before = good.filter((c) => c.session !== session).at(-1);
  if (!first || !before) return { ...base, state: 'todo', detail: 'Close Chrome fully, reopen, calibrate again' };
  const change = Math.abs(first.delayMs! - before.delayMs!);
  return { ...base, state: change < 5 ? 'pass' : 'fail', detail: change < 5 ? `It changed by ${ms(change)}` : `It changed by ${ms(change)}, so measure each time you open the app` };
}

function five(recs: RecordingEntry[]): Check {
  const base = { id: 'five', title: 'Five recordings each land within 10 ms' } as const;
  const last = recs.filter((r) => r.seconds < 60).slice(-5);
  if (last.length < 5) return { ...base, state: 'todo', detail: `${last.length} of 5 done` };
  const unclear = last.filter((r) => !heardEnough(r)).length;
  if (unclear) return { ...base, state: 'fail', detail: `The click was not heard clearly in ${unclear} of the last 5` };
  const worst = Math.max(...last.map((r) => Math.abs(r.worstMs!)));
  return { ...base, state: worst <= 10 ? 'pass' : 'fail', detail: `The furthest click was ${ms(worst)} out` };
}

function long(recs: RecordingEntry[]): Check {
  const base = { id: 'long', title: 'Still within 10 ms after 3 minutes' } as const;
  const last = recs.filter((r) => r.seconds >= LONG_SECONDS - 5).at(-1);
  if (!last) return { ...base, state: 'todo', detail: 'Not done yet' };
  if (!heardEnough(last) || last.endMs === null || last.startMs === null) {
    return { ...base, state: 'fail', detail: 'The click was not heard clearly' };
  }
  const drift = last.endMs - last.startMs;
  return {
    ...base,
    state: Math.abs(last.endMs) <= 10 ? 'pass' : 'fail',
    detail: `${ms(Math.abs(last.endMs))} out at the end, having moved ${ms(Math.abs(drift))}`,
  };
}

function range(values: number[]): number {
  return Math.max(...values) - Math.min(...values);
}
