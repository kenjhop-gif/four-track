import { describe, expect, it } from 'vitest';
import { checkTone, makeTone } from '../../src/audio/tone-check';
import { RATE } from './simulate';

/** Replays the tone, reading from `source(i)` for output sample i, with some noise. */
function heard(source: (i: number) => number, level = 0.2): Float32Array {
  const tone = makeTone(RATE);
  return tone.map((_, i) => {
    const at = source(i);
    const a = Math.floor(at);
    const v = (tone[a] ?? 0) + ((tone[a + 1] ?? 0) - (tone[a] ?? 0)) * (at - a);
    return v * level + (Math.random() - 0.5) * 0.004;
  });
}

describe('tone check', () => {
  it('passes a clean delayed tone', () => {
    const r = checkTone(heard((i) => i - 6700), RATE);
    expect(r.heard).toBe(true);
    expect(r.skips).toEqual([]);
    expect(r.wanderMs).toBeLessThan(0.1);
  });
  it('sees gentle stretching as wander, not skips', () => {
    // 2 ms either way over 3 seconds, as fast as the first phone results showed.
    const r = checkTone(heard((i) => i - 6700 + 96 * Math.sin((2 * Math.PI * i) / (3 * RATE))), RATE);
    expect(r.skips).toEqual([]);
    expect(r.wanderMs).toBeCloseTo(4, 0);
  });
  it('finds dropped and repeated sound', () => {
    const r = checkTone(heard((i) => i - 6700 + (i > 3 * RATE ? 17 : 0) - (i > 6 * RATE ? 30 : 0)), RATE);
    expect(r.skips).toHaveLength(2);
    expect(r.skips[0]).toBeCloseTo(3, 1);
    expect(r.skips[1]).toBeCloseTo(6, 1);
  });
  it('finds a short silence', () => {
    const c = heard((i) => i - 6700);
    c.fill(0, 4 * RATE, 4 * RATE + 960);
    expect(checkTone(c, RATE).skips.length).toBeGreaterThan(0);
  });
  it('does not judge noise or silence', () => {
    expect(checkTone(new Float32Array(10 * RATE), RATE).heard).toBe(false);
    expect(checkTone(new Float32Array(10 * RATE).map(() => Math.random() - 0.5), RATE).heard).toBe(false);
  });
});
