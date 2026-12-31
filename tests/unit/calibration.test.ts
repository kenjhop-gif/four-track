import { describe, expect, it } from 'vitest';
import { makeTestSignal, measureDelay } from '../../src/audio/calibration';
import { checkClicks, findShifts } from '../../src/audio/timing-check';
import { makeClick } from '../../src/audio/tape-core';
import { Loopback, RATE } from './simulate';

function capture(delay: number, level: number, noise: number): Float32Array {
  const sim = new Loopback(delay, level, noise);
  const signal = makeTestSignal(RATE);
  const out = new Float32Array(signal.length);
  sim.tape.probe(signal, out);
  sim.run(signal.length + 128);
  expect(sim.tape.probeFinished).toBe(true);
  return out;
}

describe('calibration', () => {
  for (const delay of [200, 4801, 14400, 31000]) {
    it(`finds a delay of ${delay} samples`, () => {
      const r = measureDelay(capture(delay, 0.5, 0), RATE);
      expect(r.ok).toBe(true);
      expect(Math.abs(r.delay - delay)).toBeLessThan(0.5);
    });
  }

  it('works in a noisy room and with an upside-down signal', () => {
    const r = measureDelay(capture(9000, -0.08, 0.03), RATE);
    expect(r.ok).toBe(true);
    expect(Math.abs(r.delay - 9000)).toBeLessThan(2);
  });

  it('asks again when it hears nothing, too little, or only noise', () => {
    expect(measureDelay(capture(9000, 0, 0), RATE).problem).toBe('silent');
    expect(measureDelay(capture(9000, 0.002, 0), RATE).problem).toBe('quiet');
    expect(measureDelay(capture(9000, 0, 0.1), RATE).problem).toBe('unclear');
  });

  it('is not fooled by other sounds in the room', () => {
    const beeps = new Float32Array(makeTestSignal(RATE).length);
    for (let i = 0; i < beeps.length; i++) {
      const t = (i / RATE) % 0.47;
      if (t < 0.05) beeps[i] = 0.3 * Math.sin(2 * Math.PI * 1000 * t);
    }
    expect(measureDelay(beeps, RATE).problem).toBe('unclear');
  });

  it('asks again when the delay changes part way through', () => {
    const a = capture(9000, 0.5, 0);
    const b = capture(9400, 0.5, 0); // about 8 ms later
    const half = a.length >> 1;
    a.set(b.subarray(half), half);
    expect(measureDelay(a, RATE).problem).toBe('uneven');
    const each = measureDelay(a, RATE).eachMs;
    expect(each[0]).toBeCloseTo(9000 / 48, 0);
    expect(each.at(-1)).toBeCloseTo(9400 / 48, 0);
  });
});

describe('timing check', () => {
  const CLICK = { on: true, bpm: 120, beats: 4 };
  const recording = (seconds: number, lateAt: (beat: number) => number) => {
    const out = new Float32Array(seconds * RATE);
    for (let i = 0; i < out.length; i++) out[i] = (Math.random() * 2 - 1) * 0.01;
    for (let beat = 0; beat < seconds * 2; beat++) {
      const sound = makeClick(RATE, beat % 4 === 0);
      const at = beat * (RATE / 2) + lateAt(beat);
      for (let i = 0; i < sound.length; i++) if (at + i >= 0 && at + i < out.length) out[at + i] += sound[i] * 0.4;
    }
    return out;
  };

  it('reports how late a recording is', () => {
    const r = checkClicks(recording(15, () => 576), CLICK, RATE);
    expect(r.found).toBe(r.expected);
    expect(r.medianMs).toBeCloseTo(12, 1);
  });

  it('reports drift', () => {
    const r = checkClicks(recording(60, (b) => -b * 4), CLICK, RATE);
    expect(r.endMs - r.startMs).toBeCloseTo((-100 * 4 * 1000) / RATE, 0);
  });

  it('finds the moment the timing jumps', () => {
    const r = checkClicks(recording(15, (b) => (b < 12 ? 0 : 1920)), CLICK, RATE);
    const shifts = findShifts(r.offsets, RATE);
    expect(shifts.map((s) => s.at)).toEqual([0.5, 6]);
    expect(shifts[1].ms).toBeCloseTo(40, 0);
  });

  it('finds no clicks in noise', () => {
    const noise = new Float32Array(15 * RATE).map(() => Math.random() * 0.2 - 0.1);
    expect(checkClicks(noise, CLICK, RATE).found).toBeLessThan(2);
  });
});
