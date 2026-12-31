import { describe, expect, it } from 'vitest';
import { judge } from '../../src/timing-log';
import type { Entry } from '../../src/timing-log';

const cal = (delayMs: number, session = 'a', ok = true): Entry => ({
  kind: 'calibration', at: '', session, device: 'd', ok, problem: null, delayMs, spreadMs: 0.1,
});
const rec = (worstMs: number, seconds = 15, endMs = worstMs, found = 29): Entry => ({
  kind: 'recording', at: '', session: 'a', device: 'd', seconds, expected: 29, found,
  medianMs: worstMs, worstMs, startMs: 0, endMs, delayMs: 100, nudgeMs: 0, micKeptOpen: false, dropouts: 0,
});
const states = (log: Entry[]) => Object.fromEntries(judge(log, 'd').map((c) => [c.id, c.state]));

describe('phone checks', () => {
  it('starts with everything to do', () => {
    expect(states([])).toEqual({ repeat: 'todo', reopen: 'todo', five: 'todo', long: 'todo' });
  });
  it('compares the last five calibrations', () => {
    expect(states([100, 101, 100.5, 101.9, 100].map((v) => cal(v))).repeat).toBe('pass');
    expect(states([100, 101, 100.5, 102.1, 100].map((v) => cal(v))).repeat).toBe('fail');
    expect(states([cal(100), cal(100), cal(100), cal(100, 'a', false), cal(100)]).repeat).toBe('fail');
  });
  it('accepts earlier results that the new limit allows', () => {
    const old = (spreadMs: number): Entry => ({ ...cal(100, 'a', false), problem: 'uneven', spreadMs }) as Entry;
    expect(states([4, 4, 4, 4, 4].map(old)).repeat).toBe('pass');
    expect(states([4, 4, 40, 4, 4].map(old)).repeat).toBe('fail');
  });
  it('compares the first calibration after reopening with the last before', () => {
    expect(states([cal(100), cal(104, 'b'), cal(140, 'b')]).reopen).toBe('pass');
    expect(states([cal(100), cal(94, 'b')]).reopen).toBe('fail');
  });
  it('needs five clear recordings within 10 ms, early or late', () => {
    expect(states([1, -9, 3, 9.9, 0].map((v) => rec(v))).five).toBe('pass');
    expect(states([1, -11, 3, 2, 0].map((v) => rec(v))).five).toBe('fail');
    expect(states([rec(1), rec(1), rec(1), rec(1), rec(1, 15, 1, 5)]).five).toBe('fail');
  });
  it('judges the long recording by its end', () => {
    expect(states([rec(3, 180, 3)]).long).toBe('pass');
    expect(states([rec(14, 180, 14)]).long).toBe('fail');
  });
  it('keeps devices apart', () => {
    expect(judge([cal(1), cal(1), cal(1), cal(1), cal(1)], 'other')[0].state).toBe('todo');
  });
});
