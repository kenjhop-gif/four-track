import { describe, expect, it } from 'vitest';
import { CEILING, MixerCore, NEUTRAL_MASTER, NEUTRAL_STRIP } from '../../src/audio/mixer-core';
import type { MasterSettings, StripSettings } from '../../src/audio/mixer-core';

const RATE = 48000;
type Change = Partial<StripSettings>;
const strip = (s: Change = {}): StripSettings => ({ ...NEUTRAL_STRIP, ...s });
const echoes = (e: Partial<MasterSettings['echo']>): MasterSettings => ({ ...NEUTRAL_MASTER, echo: { ...NEUTRAL_MASTER.echo, ...e } });
const sine = (freq: number, level: number, seconds: number) => new Float32Array(Math.round(seconds * RATE)).map((_, i) => level * Math.sin((2 * Math.PI * freq * i) / RATE));

function run(input: Float32Array, s: Change, master = NEUTRAL_MASTER, seconds = input.length / RATE): { l: Float32Array; r: Float32Array } {
  const m = new MixerCore(RATE, 1);
  m.set([strip(s)], master);
  m.snap();
  const n = Math.round(seconds * RATE);
  const full = new Float32Array(n);
  full.set(input.subarray(0, n));
  const l = new Float32Array(n);
  const r = new Float32Array(n);
  m.process([full], l, r);
  return { l, r };
}

/** Level of one pitch over the last half of the sound. */
function tone(audio: Float32Array, freq: number): number {
  const from = audio.length >> 1;
  let [re, im] = [0, 0];
  for (let i = from; i < audio.length; i++) {
    re += audio[i] * Math.cos((2 * Math.PI * freq * i) / RATE);
    im += audio[i] * Math.sin((2 * Math.PI * freq * i) / RATE);
  }
  return (2 * Math.hypot(re, im)) / (audio.length - from);
}
const db = (v: number) => 20 * Math.log10(v);
const loudest = (a: Float32Array, from = 0, to = a.length) => a.subarray(from, to).reduce((m, v) => Math.max(m, Math.abs(v)), 0);
const gainAt = (freq: number, s: Change) => db(tone(run(sine(freq, 0.1, 1), s).l, freq) / tone(run(sine(freq, 0.1, 1), {}).l, freq));
/** Harmonics compared with the note itself. */
function harmonics(s: Change, level: number): number {
  const { l } = run(sine(200, level, 1), s);
  return Math.hypot(...[2, 3, 4, 5, 6, 7].map((n) => tone(l, 200 * n))) / tone(l, 200);
}

describe('mixer', () => {
  it('changes nothing but level and pan when everything is off', () => {
    const x = sine(440, 0.5, 0.1);
    const { l, r } = run(x, { level: 0.8 });
    for (let i = 0; i < x.length; i += 7) {
      expect(l[i]).toBeCloseTo(x[i] * 0.8 * Math.SQRT1_2, 6);
      expect(r[i]).toBeCloseTo(l[i], 6);
    }
    expect(loudest(run(x, { pan: -1 }).r)).toBeLessThan(1e-6);
    expect(loudest(run(x, { audible: false }).l)).toBe(0);
  });

  it('tone controls act where they should', () => {
    expect(gainAt(50, { lo: 12 })).toBeGreaterThan(10);
    expect(Math.abs(gainAt(2000, { lo: 12 }))).toBeLessThan(0.6);
    expect(gainAt(15000, { hi: -12 })).toBeLessThan(-10);
    expect(Math.abs(gainAt(400, { hi: -12 }))).toBeLessThan(0.6);
    expect(gainAt(1095, { mid: 9, freq: 0.5 })).toBeCloseTo(9, 0);
    expect(gainAt(200, { mid: 9, freq: 0 })).toBeCloseTo(9, 0);
    expect(gainAt(100, { hpf: 1 })).toBeLessThan(-35);
    expect(Math.abs(gainAt(1000, { hpf: 0.2 }))).toBeLessThan(0.3);
  });

  it('the compressor brings loud and quiet closer together', () => {
    const range = (comp: number) => db(tone(run(sine(300, 0.7, 1), { comp }).l, 300) / tone(run(sine(300, 0.03, 1), { comp }).l, 300));
    expect(range(0)).toBeCloseTo(27.4, 0);
    expect(range(0.5)).toBeLessThan(20);
    expect(range(1)).toBeLessThan(range(0.5));
  });

  it('CHAR warms gently, rounds peaks, then distorts, and stays milder than DRIVE', () => {
    const c = [0.15, 0.5, 1].map((char) => harmonics({ char }, 0.4));
    expect(harmonics({}, 0.4)).toBeLessThan(1e-4);
    expect(c[0]).toBeGreaterThan(0.002);
    expect(c[0]).toBeLessThan(0.05);
    expect(c[1]).toBeGreaterThan(c[0]);
    expect(c[2]).toBeGreaterThan(0.2);
    for (const v of [0.15, 0.5]) expect(harmonics({ drive: v }, 0.4)).toBeGreaterThan(harmonics({ char: v }, 0.4) * 2);
    // Turning either up should not make a big jump in volume.
    for (const s of [{ char: 0.3 }, { char: 1 }, { drive: 0.3 }, { drive: 1 }]) {
      const rms = (a: Float32Array) => Math.sqrt(a.reduce((t, v) => t + v * v, 0) / a.length);
      const change = db(rms(run(sine(200, 0.3, 1), s).l) / rms(run(sine(200, 0.3, 1), {}).l));
      expect(Math.abs(change), JSON.stringify(s)).toBeLessThan(6);
    }
  });

  it('distortion adds little that is out of tune', () => {
    // Harmonics of 5 kHz above 24 kHz would fold back to 2, 3, 7, 8 kHz and so on.
    const { l } = run(sine(5000, 0.5, 1), { char: 1 });
    for (const f of [2000, 3000, 7000, 8000]) expect(db(tone(l, f) / tone(l, 5000))).toBeLessThan(-30);
  });

  it("each track's echo repeats at the chosen time, fading and dulling", () => {
    const burst = new Float32Array(RATE * 2);
    burst.set(sine(1000, 0.5, 0.02));
    const { l } = run(burst, { echo: { amount: 1, timeMs: 300, repeats: 5 } });
    const at = (n: number) => loudest(l, (0.3 * n - 0.01) * RATE, (0.3 * n + 0.05) * RATE);
    expect(loudest(l, 0.1 * RATE, 0.28 * RATE)).toBeLessThan(1e-3);
    expect(at(1)).toBeCloseTo(0.5 * Math.SQRT1_2, 1);
    for (const n of [2, 3, 4]) expect(at(n)).toBeLessThan(at(n - 1) * 0.6);
    expect(at(3)).toBeGreaterThan(0.005);
  });

  it('echoes at their maximum never grow, and die away', () => {
    const loud = new Float32Array(60 * RATE).map(() => (Math.random() * 2 - 1) * 1);
    for (const [s, m] of [
      [{ echo: { amount: 1, timeMs: 60, repeats: 99 } }, NEUTRAL_MASTER],
      [{ send: 1 }, echoes({ feedback: 1, level: 1, timeMs: 60, bass: 12, treble: 12 })],
      [{ send: 1 }, echoes({ feedback: 1, level: 1, timeMs: 700, head: 4 })],
    ] as [Change, MasterSettings][]) {
      const core = new MixerCore(RATE, 1);
      core.limiter = false;
      core.set([strip(s)], m);
      core.snap();
      const l = new Float32Array(120 * RATE);
      const input = new Float32Array(120 * RATE);
      input.set(loud);
      core.process([input], l, new Float32Array(l.length));
      expect(loudest(l, 50 * RATE, 60 * RATE)).toBeLessThan(loudest(l, 5 * RATE, 15 * RATE) * 1.3);
      expect(loudest(l)).toBeLessThan(16);
      expect(loudest(l, 118 * RATE)).toBeLessThan(1e-3);
    }
  }, 60_000);

  it('the shared echo uses the chosen head', () => {
    const burst = new Float32Array(RATE);
    burst.set(sine(800, 0.5, 0.02));
    for (const [head, ms] of [[1, 200], [2, 400], [3, 600]]) {
      const { l } = run(burst, { send: 1 }, echoes({ head, timeMs: 600, feedback: 0, level: 1 }));
      let first = 0.03 * RATE;
      while (Math.abs(l[first]) < 0.05) first++;
      expect((first / RATE) * 1000).toBeGreaterThan(ms - 2);
      expect((first / RATE) * 1000).toBeLessThan(ms + 5);
    }
  });

  it('the spring rings on, differs left and right, and fades within a few seconds', () => {
    const burst = new Float32Array(6 * RATE);
    burst.set(sine(600, 0.5, 0.05));
    const { l, r } = run(burst, { reverb: 1 }, NEUTRAL_MASTER);
    const early = loudest(l, 0.1 * RATE, 0.3 * RATE);
    expect(early).toBeGreaterThan(0.02);
    expect(early).toBeLessThan(0.6);
    expect(db(loudest(l, 1 * RATE, 1.2 * RATE) / early)).toBeLessThan(-15);
    expect(db(loudest(l, 1 * RATE, 1.2 * RATE) / early)).toBeGreaterThan(-60);
    expect(db(loudest(l, 5 * RATE) / early)).toBeLessThan(-60);
    let differs = 0;
    for (let i = 0; i < RATE; i++) differs = Math.max(differs, Math.abs(l[i] - r[i]));
    expect(differs).toBeGreaterThan(0.01);
  });

  it('the limiter holds the ceiling, and leaves quieter sound alone', () => {
    const loud = new Float32Array(RATE).map(() => (Math.random() * 2 - 1) * 6);
    const { l, r } = run(loud, {}, { ...NEUTRAL_MASTER, level: 1.25 });
    expect(Math.max(loudest(l), loudest(r))).toBeLessThanOrEqual(CEILING + 1e-6);
    expect(loudest(l)).toBeGreaterThan(0.5);
  });

  it('no setting clicks when it jumps', () => {
    const jumps: Change[] = [
      { level: 0 }, { pan: 1 }, { hpf: 0.5 }, { lo: 12 }, { mid: -12 }, { hi: 12 }, { comp: 1 }, { char: 1 },
      { echo: { amount: 1, timeMs: 200, repeats: 3 } }, { reverb: 1 }, { send: 1 },
    ];
    for (const j of jumps) {
      const m = new MixerCore(RATE, 1);
      m.set([strip()], NEUTRAL_MASTER);
      m.snap();
      const x = sine(150, 0.3, 1);
      const l = new Float32Array(RATE);
      const r = new Float32Array(RATE);
      m.process([x.subarray(0, RATE / 2)], l.subarray(0, RATE / 2), r.subarray(0, RATE / 2));
      m.set([strip(j)], NEUTRAL_MASTER);
      m.process([x.subarray(RATE / 2)], l.subarray(RATE / 2), r.subarray(RATE / 2));
      // A click is a bend in the curve far sharper than anything in the sound before or after.
      const bend = (from: number, to: number) => {
        let worst = 0;
        for (let i = from + 2; i < to; i++) worst = Math.max(worst, Math.abs(l[i] - 2 * l[i - 1] + l[i - 2]));
        return worst;
      };
      const usual = Math.max(bend(1000, RATE / 2), bend(RATE - 9600, RATE));
      expect(bend(RATE / 2 - 10, RATE / 2 + 9600), JSON.stringify(j)).toBeLessThan(usual * 4 + 0.0005);
    }
  });

  it('gives the same result however the sound is cut up', () => {
    const s = strip({ hpf: 0.3, lo: 4, comp: 0.5, char: 0.4, drive: 0.2, echo: { amount: 0.5, timeMs: 130, repeats: 4 }, reverb: 0.4, send: 0.5 });
    const x = sine(330, 0.4, 0.8);
    const go = (size: number) => {
      const m = new MixerCore(RATE, 1);
      m.set([s], NEUTRAL_MASTER);
      m.snap();
      const l = new Float32Array(x.length);
      const r = new Float32Array(x.length);
      for (let i = 0; i < x.length; i += size) m.process([x.subarray(i, i + size)], l.subarray(i, i + size), r.subarray(i, i + size));
      return l;
    };
    expect(go(128)).toEqual(go(38400));
  });

  it('runs far faster than real time with everything on', () => {
    const m = new MixerCore(RATE, 4);
    const s = strip({ hpf: 0.3, lo: 4, mid: 3, hi: 2, comp: 0.5, char: 0.6, drive: 0.6, echo: { amount: 0.5, timeMs: 330, repeats: 6 }, reverb: 0.4, send: 0.5 });
    m.set([s, s, s, s], echoes({ head: 4, bass: 3, treble: 3 }));
    m.snap();
    const x = [0, 1, 2, 3].map((n) => sine(200 + 77 * n, 0.4, 128 / RATE));
    const l = new Float32Array(128);
    const r = new Float32Array(128);
    const started = performance.now();
    for (let i = 0; i < (10 * RATE) / 128; i++) m.process(x, l, r);
    const share = (performance.now() - started) / 10_000;
    console.log(`mixer uses ${(share * 100).toFixed(1)}% of real time on this computer`);
    expect(share).toBeLessThan(0.25);
  });
});
