import { describe, expect, it } from 'vitest';
import { makeClick, TapeCore } from '../../src/audio/tape-core';
import { findSound } from '../../src/audio/correlate';
import { checkClicks } from '../../src/audio/timing-check';
import { Loopback, RATE } from './simulate';

const CLICK = { on: true, bpm: 120, beats: 4 };
const BEAT = RATE / 2;

/** How far, in samples, the recorded click for each beat sits from its place on the tape. */
function errors(take: Float32Array, beats: number[]): number[] {
  return beats.map((beat) => {
    const reach = 500;
    const from = beat * BEAT - reach;
    const area = new Float32Array(reach * 2 + 2000);
    for (let i = 0; i < area.length; i++) area[i] = take[from + i] ?? 0;
    const m = findSound(area, makeClick(RATE, beat % 4 === 0), reach * 2 + 1, 300);
    expect(m.clarity).toBeGreaterThan(6);
    return m.offset - reach;
  });
}

for (const delay of [128, 2400, 4801, 14399, 33601]) {
  for (const speed of [0.5, 0.77, 1, 1.5, 2]) {
    describe(`delay ${delay}, speed ${speed}`, () => {
      it('lands within 1 sample', () => {
        const sim = new Loopback(delay);
        sim.tape.setClick(CLICK);
        sim.tape.setSpeed(speed);
        sim.run(1280);
        sim.tape.play(-BEAT);
        sim.tape.record(delay);
        sim.run((5 * BEAT) / speed);
        sim.tape.stop();
        sim.run(delay + 1280);
        expect(sim.tape.takeFinished).toBe(true);
        expect(sim.tape.lostSamples).toBe(0);
        for (const e of errors(sim.take(5 * BEAT), [0, 1, 2, 3])) expect(Math.abs(e)).toBeLessThan(1);
      });

      it('lands within 1 sample across a loop', () => {
        const sim = new Loopback(delay);
        sim.tape.setClick(CLICK);
        sim.tape.setSpeed(speed);
        // Loop over beats 1.5 to 4.5, starting in the middle, so the take crosses the join.
        const start = 1.5 * BEAT;
        const end = 4.5 * BEAT;
        sim.tape.setLoop({ on: true, start, end });
        sim.run(1280);
        sim.tape.play(3.25 * BEAT);
        // Go round once first, so the delayed input also spans a join.
        sim.run((3 * BEAT) / speed);
        sim.tape.record(delay);
        sim.run((3 * BEAT) / speed + delay + 2560);
        expect(sim.tape.takeFinished).toBe(true);
        expect(sim.tape.playing).toBe(true); // playback carries on after the pass
        expect(sim.tape.takeStart).toBe(start);
        expect(sim.tape.takeEnd).toBe(end);
        for (const e of errors(sim.take(6 * BEAT), [2, 3, 4])) expect(Math.abs(e)).toBeLessThan(1);
      });
    });
  }
}

describe('tape', () => {
  it('returns the recorded samples unchanged at normal speed', () => {
    const sim = new Loopback(3000);
    sim.tape.setClick(CLICK);
    sim.tape.play(0);
    sim.tape.record(3000);
    sim.run(BEAT);
    sim.tape.stop();
    sim.run(4000);
    const sound = makeClick(RATE, true);
    const take = sim.take(BEAT);
    for (let i = 0; i < sound.length - 1; i++) expect(take[i]).toBe(sound[i]);
  });

  it('keeps the end of the take and nothing beyond it', () => {
    const sim = new Loopback(9600);
    sim.tape.play(0);
    sim.tape.record(9600);
    sim.run(48000);
    sim.tape.stop();
    expect(sim.tape.takeActive).toBe(true);
    sim.run(9600 + 256);
    expect(sim.tape.takeFinished).toBe(true);
    expect([sim.tape.takeStart, sim.tape.takeEnd]).toEqual([0, 48000]);
  });

  it('discards anything before the start of the song', () => {
    const sim = new Loopback(500);
    sim.tape.play(-10000);
    sim.tape.record(500);
    sim.run(5120);
    sim.tape.stop();
    sim.run(1280);
    expect(sim.tape.takeFinished).toBe(true);
    expect(sim.tape.takeEnd).toBe(0);
  });

  it('silences only the track being replaced, and only while recording', () => {
    const tape = new TapeCore(RATE, 2);
    for (const t of [0, 1]) tape.setTrackBlock(t, 0, new Float32Array(tape.blockSize).fill(0.5));
    tape.setTakeBlock(0, new Float32Array(tape.takeBlockSize));
    const out = [new Float32Array(128), new Float32Array(128)];
    tape.play(0);
    tape.record(500, 1);
    tape.process(null, out, new Float32Array(128));
    expect([out[0][5], out[1][5]]).toEqual([0.5, 0]);
    tape.stopRecording();
    tape.process(null, out, new Float32Array(128));
    expect([out[0][5], out[1][5]]).toEqual([0.5, 0.5]);
  });

  it('shifts a track later by its offset', () => {
    const tape = new TapeCore(RATE, 1);
    const block = new Float32Array(tape.blockSize);
    block[10] = 1;
    tape.setTrackBlock(0, 0, block);
    tape.setOffset(0, 48);
    const out = new Float32Array(128);
    tape.play(0);
    tape.process(null, [out], new Float32Array(128));
    expect(out.indexOf(1)).toBe(58);
  });

  it('announces each take block once it is full', () => {
    const sim = new Loopback(500);
    sim.tape.play(0);
    sim.tape.record(500);
    sim.run(1.9 * RATE);
    expect(sim.tape.doneBlock).toBe(-1);
    sim.run(0.2 * RATE);
    expect(sim.tape.doneBlock).toBe(0);
    sim.run(2 * RATE);
    expect(sim.tape.doneBlock).toBe(1);
  });

  it('refuses speed and loop changes during a take', () => {
    const sim = new Loopback(500);
    sim.tape.play(0);
    sim.tape.record(500);
    expect(sim.tape.setSpeed(2)).toBe(false);
    expect(sim.tape.setLoop({ on: true, start: 0, end: 1000 })).toBe(false);
  });

  it('reports missing tape memory instead of failing', () => {
    const sim = new Loopback(500);
    sim.tape.setTakeBlock(0, null);
    sim.tape.play(0);
    sim.tape.record(500);
    sim.run(4096);
    expect(sim.tape.lostSamples).toBeGreaterThan(0);
  });

  it('removes sound that would alias at double speed', () => {
    const level = (freq: number) => {
      const sim = new Loopback(500);
      const block = new Float32Array(sim.tape.blockSize);
      for (let i = 0; i < block.length; i++) block[i] = Math.sin((2 * Math.PI * freq * i) / RATE);
      sim.tape.setTrackBlock(0, 0, block);
      sim.tape.setSpeed(2);
      sim.tape.play(1000);
      const out = new Float32Array(4096);
      sim.tape.process(null, [out], new Float32Array(4096));
      return Math.sqrt(out.reduce((s, v) => s + v * v, 0) / out.length);
    };
    expect(level(1000)).toBeCloseTo(Math.SQRT1_2, 2);
    expect(level(17000)).toBeLessThan(0.01);
  });

  it('is still exact after three minutes', () => {
    const sim = new Loopback(7201);
    sim.tape.setClick(CLICK);
    sim.tape.play(-4 * BEAT);
    sim.tape.record(7201);
    sim.run(182 * RATE);
    sim.tape.stop();
    sim.run(9600);
    const report = checkClicks(sim.take(180 * RATE), CLICK, RATE);
    expect(report.found).toBe(report.expected);
    expect(Math.abs(report.worstMs)).toBeLessThan(1000 / RATE);
    expect(Math.abs(report.endMs - report.startMs)).toBeLessThan(0.001);
  }, 60_000);
});
