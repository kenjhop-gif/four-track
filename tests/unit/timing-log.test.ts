import { describe, expect, it } from 'vitest';
import { judge } from '../../src/timing-log';
import type { Entry } from '../../src/timing-log';

const rec = (worstMs: number, seconds = 15, endMs = worstMs, found = 29): Entry => ({
  kind: 'recording', at: '', session: 'a', device: 'd', seconds, expected: 29, found,
  medianMs: worstMs, worstMs, startMs: 0, endMs, delayMs: 100, nudgeMs: 0, micKeptOpen: false, dropouts: 0,
});
const states = (log: Entry[]) => Object.fromEntries(judge(log, 'd').map((c) => [c.id, c.state]));

describe('phone checks', () => {
  it('starts with everything to do', () => {
    expect(states([])).toEqual({ recordings: 'todo', long: 'todo', tone: 'todo' });
  });
  it('needs three clear recordings within 10 ms, early or late', () => {
    expect(states([1, -9, 9.9].map((v) => rec(v))).recordings).toBe('pass');
    expect(states([1, -11, 3].map((v) => rec(v))).recordings).toBe('fail');
    expect(states([rec(1), rec(1), rec(1, 15, 1, 5)]).recordings).toBe('fail');
  });
  it('needs a tone without skips', () => {
    const t = (skips: number[], heard = true): Entry => ({ kind: 'tone', at: '', session: 'a', device: 'd', heard, level: 0.1, skips, wanderMs: 5 });
    expect(states([t([])]).tone).toBe('pass');
    expect(states([t([3.2])]).tone).toBe('fail');
    expect(states([t([], false)]).tone).toBe('fail');
  });
  it('judges the long recording by its end', () => {
    expect(states([rec(3, 180, 3)]).long).toBe('pass');
    expect(states([rec(14, 180, 14)]).long).toBe('fail');
  });
  it('keeps devices apart', () => {
    expect(judge([rec(1), rec(1), rec(1)], 'other')[0].state).toBe('todo');
  });
});
