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

  it('silences only the track being replaced, until its new audio is ready', () => {
    const tape = new TapeCore(RATE, 2);
    for (const t of [0, 1]) tape.setTrackBlock(t, 0, new Float32Array(tape.blockSize).fill(0.5));
    tape.setTakeBlock(0, new Float32Array(tape.takeBlockSize));
    const out = [new Float32Array(128), new Float32Array(128)];
    tape.play(0);
    tape.record(500, 1);
    tape.process(null, out, new Float32Array(128));
    expect([out[0][5], out[1][5]]).toEqual([0.5, 0]);
    tape.punchOut();
    for (let i = 0; i < 10; i++) tape.process(null, out, new Float32Array(128));
    expect(tape.takeFinished).toBe(true);
    expect([out[0][5], out[1][5]]).toEqual([0.5, 0]);
    tape.release();
    for (let i = 0; i < 10; i++) tape.process(null, out, new Float32Array(128));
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

  it('counts in, then records from exactly the chosen place', () => {
    const sim = new Loopback(7201);
    sim.tape.setClick(CLICK);
    sim.tape.play(2 * BEAT);
    sim.tape.record(7201, 0, { at: 6 * BEAT });
    sim.run(3.9 * BEAT);
    expect(sim.tape.beganAt).toBe(-1);
    sim.run(4 * BEAT);
    expect(sim.tape.beganAt).toBe(6 * BEAT);
    sim.tape.stop();
    sim.run(9600);
    expect(sim.tape.takeStart).toBe(6 * BEAT);
    for (const e of errors(sim.take(8 * BEAT), [6, 7])) expect(Math.abs(e)).toBeLessThan(1);
  });

  it('captures nothing if stopped during the count-in', () => {
    const sim = new Loopback(7201);
    sim.tape.play(-4 * BEAT);
    sim.tape.record(7201, 0, { at: 0 });
    sim.run(2 * BEAT);
    sim.tape.stop();
    sim.run(9600);
    expect([sim.tape.takeFinished, sim.tape.takeEnd, sim.tape.beganAt]).toEqual([true, 0, -1]);
  });

  it('punches in and out with the sound heard at each press', () => {
    const delay = 7201;
    const sim = new Loopback(delay);
    sim.tape.setClick(CLICK);
    sim.tape.play(0);
    sim.run(4 * BEAT);
    const pressedIn = sim.tape.position;
    sim.tape.record(delay, 0, { asHeard: true });
    sim.run(2 * RATE);
    const pressedOut = sim.tape.position;
    sim.tape.punchOut();
    sim.run(1280);
    expect([sim.tape.takeFinished, sim.tape.playing]).toEqual([true, true]);
    expect([sim.tape.takeStart, sim.tape.takeEnd]).toEqual([pressedIn - delay, pressedOut - delay]);
    for (const e of errors(sim.take(8 * BEAT), [4, 5, 6])) expect(Math.abs(e)).toBeLessThan(1);
  });

  it('waits for the loop to come round, then records exactly one pass', () => {
    const delay = 4801;
    const sim = new Loopback(delay);
    sim.tape.setClick(CLICK);
    sim.tape.setLoop({ on: true, start: 2 * BEAT, end: 5 * BEAT });
    sim.tape.play(3 * BEAT);
    sim.run(1280);
    sim.tape.record(delay, 0, { at: 2 * BEAT });
    sim.run(1.8 * BEAT);
    expect(sim.tape.beganAt).toBe(-1);
    sim.run(3.4 * BEAT + delay);
    expect(sim.tape.takeFinished).toBe(true);
    expect([sim.tape.beganAt, sim.tape.takeStart, sim.tape.takeEnd]).toEqual([2 * BEAT, 2 * BEAT, 5 * BEAT]);
    for (const e of errors(sim.take(6 * BEAT), [2, 3, 4])) expect(Math.abs(e)).toBeLessThan(1);
  });

  it('fades the old audio out on a punch-in and the new audio in afterwards', () => {
    const tape = new TapeCore(RATE, 1);
    tape.setTrackBlock(0, 0, new Float32Array(tape.blockSize).fill(0.5));
    tape.setTakeBlock(0, new Float32Array(tape.takeBlockSize));
    const heard: number[] = [];
    const run = (blocks: number) => {
      for (let i = 0; i < blocks; i++) {
        const out = new Float32Array(128);
        tape.process(null, [out], new Float32Array(128));
        heard.push(...out);
      }
    };
    tape.play(0);
    run(20);
    tape.record(500, 0, { asHeard: true });
    run(40);
    expect(heard.at(-1)).toBe(0);
    tape.punchOut();
    run(10);
    tape.release();
    run(20);
    expect(heard.at(-1)).toBe(0.5);
    for (let i = 1; i < heard.length; i++) expect(Math.abs(heard[i] - heard[i - 1])).toBeLessThan(0.002);
  });

  it('loops for five minutes without a click or any drift', () => {
    const tape = new TapeCore(RATE, 1);
    // 220.7 Hz does not fit the loop a whole number of times, so a bare join would jump.
    const step = (2 * Math.PI * 220.7) / RATE;
    const block = new Float32Array(tape.blockSize);
    for (let i = 0; i < block.length; i++) block[i] = Math.sin(i * step);
    tape.setTrackBlock(0, 0, block);
    const start = 1.234 * RATE;
    const end = 3.111 * RATE;
    tape.setLoop({ on: true, start, end });
    tape.setClick({ ...CLICK, on: false });
    tape.play(start);
    const out = new Float32Array(128);
    const click = new Float32Array(128);
    let last = Math.sin(start * step);
    let worst = 0;
    const blocks = (300 * RATE) / 128;
    for (let b = 0; b < blocks; b++) {
      tape.process(null, [out], click);
      for (let i = 0; i < 128; i++) {
        worst = Math.max(worst, Math.abs(out[i] - last));
        last = out[i];
      }
    }
    // No step larger than the sound itself makes, allowing for the two sounds crossing over.
    expect(worst).toBeLessThan(step * 1.2);
    expect(tape.position).toBe(start + ((300 * RATE) % (end - start)));
  });

  it('changes speed in playback without a click', () => {
    const tape = new TapeCore(RATE, 1);
    const block = new Float32Array(tape.blockSize);
    const step = (2 * Math.PI * 300) / RATE;
    for (let i = 0; i < block.length; i++) block[i] = Math.sin(i * step);
    tape.setTrackBlock(0, 0, block);
    tape.setClick({ ...CLICK, on: false });
    tape.play(1000);
    const heard: number[] = [];
    for (const speed of [1, 2, 0.5, 1.3, 1]) {
      tape.setSpeed(speed);
      for (let i = 0; i < 90; i++) {
        const out = new Float32Array(128);
        tape.process(null, [out], new Float32Array(128));
        heard.push(...out);
      }
    }
    let bend = 0;
    for (let i = 2; i < heard.length; i++) bend = Math.max(bend, Math.abs(heard[i] - 2 * heard[i - 1] + heard[i - 2]));
    expect(bend).toBeLessThan((2 * step) ** 2 * 1.3);
  });
});
