import { describe, expect, it } from 'vitest';
import { decide } from '../../src/sync/plan';

const v = (rev: string, at: string, deleted = false) => ({ rev, at, deleted });
const base = { here: null, there: null, known: null, gone: null };

describe('syncing a song', () => {
  it('moves the side that changed', () => {
    const known = v('r1', 'a1');
    expect(decide({ ...base, here: 'a1', there: v('r1', 'a1'), known })).toBe('nothing');
    expect(decide({ ...base, here: 'a2', there: v('r1', 'a1'), known })).toBe('upload');
    expect(decide({ ...base, here: 'a1', there: v('r2', 'a2'), known })).toBe('download');
    expect(decide({ ...base, here: 'a3', there: v('r2', 'a2'), known })).toBe('both');
    expect(decide({ ...base, here: 'a1' })).toBe('upload');
    expect(decide({ ...base, there: v('r1', 'a1') })).toBe('download');
  });
  it('without notes, only calls it a clash if the two really differ', () => {
    expect(decide({ ...base, here: 'a1', there: v('r1', 'a1') })).toBe('note');
    expect(decide({ ...base, here: 'a2', there: v('r1', 'a1') })).toBe('both');
  });
  it('recognises an upload whose answer was lost', () => {
    const known = { rev: 'r1', at: 'a1', next: { rev: 'r2', at: 'a2' } };
    expect(decide({ ...base, here: 'a2', there: v('r2', 'a2'), known })).toBe('note');
    expect(decide({ ...base, here: 'a3', there: v('r2', 'a2'), known })).toBe('upload');
    expect(decide({ ...base, here: 'a2', there: v('r1', 'a1'), known })).toBe('upload');
  });
  it('removes a song only when it was deleted on purpose and has not changed since', () => {
    const known = v('r1', 'a1');
    expect(decide({ ...base, here: 'a1', there: v('r1', 'a1', true), known })).toBe('removeHere');
    expect(decide({ ...base, here: 'a2', there: v('r1', 'a1', true), known })).toBe('upload');
    expect(decide({ ...base, here: 'a1', there: v('r1', 'a1', true) })).toBe('upload');
    expect(decide({ ...base, there: v('r1', 'a1'), gone: 'r1' })).toBe('removeThere');
    expect(decide({ ...base, there: v('r2', 'a2'), gone: 'r1' })).toBe('download');
    // Missing here for a reason nobody chose, or missing there: it comes back.
    expect(decide({ ...base, there: v('r1', 'a1'), known })).toBe('download');
    expect(decide({ ...base, here: 'a1', known })).toBe('upload');
    expect(decide({ ...base, there: v('r1', 'a1', true) })).toBe('nothing');
  });
});
