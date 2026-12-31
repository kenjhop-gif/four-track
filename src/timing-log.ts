/** Results of the stage 1 phone checks, and whether each check has passed. No browser APIs. */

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
  missingSound?: number | null;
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
  id: 'recordings' | 'long' | 'tone';
  title: string;
  state: 'todo' | 'pass' | 'fail';
  detail: string;
}

export const LONG_SECONDS = 180;
const ENOUGH_CLICKS = 0.8;

const ms = (v: number) => `${v.toFixed(1)} ms`;

export function heardEnough(r: Pick<RecordingEntry, 'found' | 'expected'>): boolean {
  return r.expected > 0 && r.found >= r.expected * ENOUGH_CLICKS;
}

/** Judges one combination of input and output, because each has its own delay. */
export function judge(all: Entry[], device: string): Check[] {
  const entries = all.filter((e) => e.device === device);
  const tones = entries.filter((e) => e.kind === 'tone');
  const recordings = entries.filter((e) => e.kind === 'recording');
  return [landing(recordings), long(recordings), tone(tones)];
}

function tone(tones: ToneEntry[]): Check {
  const base = { id: 'tone', title: 'No sound is dropped or repeated' } as const;
  const last = tones.at(-1);
  if (!last) return { ...base, state: 'todo', detail: 'Not done yet' };
  if (!last.heard) return { ...base, state: 'fail', detail: 'The tone was not heard clearly' };
  return last.skips.length
    ? { ...base, state: 'fail', detail: `${last.skips.length} skips in ten seconds` }
    : { ...base, state: 'pass', detail: 'No skips in ten seconds' };
}

function landing(recs: RecordingEntry[]): Check {
  const base = { id: 'recordings', title: 'Three recordings each land within 10 ms' } as const;
  const last = recs.filter((r) => r.seconds < 60).slice(-3);
  if (last.length < 3) return { ...base, state: 'todo', detail: `${last.length} of 3 done` };
  const unclear = last.filter((r) => !heardEnough(r)).length;
  if (unclear) return { ...base, state: 'fail', detail: `The click was not heard clearly in ${unclear} of the last 3` };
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
