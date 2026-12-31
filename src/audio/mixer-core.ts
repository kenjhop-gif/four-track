/**
 * The sound path: each track's tone, compression, distortion and echo, then the shared echo, the
 * spring reverb and the limiter. No browser APIs. The same code runs live and when merging, so a
 * merge sounds the same as what was heard.
 *
 * Nothing here delays the direct sound, so effects never put a track out of time.
 * Nothing in process() allocates memory.
 */

export interface StripSettings {
  level: number;
  /** -1 to 1. */
  pan: number;
  audible: boolean;
  /** 0 is off, 1 cuts everything below 1 kHz. */
  hpf: number;
  /** In dB, -12 to 12. */
  lo: number;
  mid: number;
  hi: number;
  /** Where `mid` acts, from 0 (200 Hz) to 1 (6 kHz). */
  freq: number;
  /** The rest run from 0 to 1. */
  comp: number;
  drive: number;
  char: number;
  echo: { amount: number; timeMs: number; repeats: number };
  reverb: number;
  /** Into the shared echo. */
  send: number;
}

export interface MasterSettings {
  level: number;
  echo: {
    level: number;
    pan: number;
    /** Time to the furthest playback head. */
    timeMs: number;
    /** 0 to 1. */
    feedback: number;
    bass: number;
    treble: number;
    /** 1 to 3 use one head each, 4 uses all of them. */
    head: number;
  };
  reverb: { level: number; pan: number };
}

export const NEUTRAL_STRIP: StripSettings = {
  level: 1, pan: 0, audible: true, hpf: 0, lo: 0, mid: 0, hi: 0, freq: 0.5, comp: 0, drive: 0, char: 0,
  echo: { amount: 0, timeMs: 350, repeats: 3 }, reverb: 0, send: 0,
};

export const NEUTRAL_MASTER: MasterSettings = {
  level: 1,
  echo: { level: 0.7, pan: 0, timeMs: 400, feedback: 0.35, bass: 0, treble: 0, head: 3 },
  reverb: { level: 0.7, pan: 0 },
};

export const MAX_ECHO_MS = 1000;
export const MAX_REPEATS = 10;
/** The loudest the mix can be. */
export const CEILING = 0.97;

export const lowCutHz = (v: number) => 20 * 50 ** v;
export const midHz = (v: number) => 200 * 30 ** v;

/** Settings are followed, and filters recalculated, once in this many samples. */
const STEP = 32;
/** Quieter than this counts as silence. */
const SILENT = 1e-6;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const fromDb = (db: number) => 10 ** (db / 20);

/** Moves to a new setting over a few hundredths of a second, so no change clicks. */
class Glide {
  now = 0;
  private to = 0;
  set(v: number): void {
    this.to = v;
  }
  snap(): void {
    this.now = this.to;
  }
  /** Returns true if it moved. */
  step(rate: number): boolean {
    const d = this.to - this.now;
    if (d === 0) return false;
    this.now = Math.abs(d) < 1e-4 * (1 + Math.abs(this.to)) ? this.to : this.now + d * rate;
    return true;
  }
}

/** A value that reaches each new target in a straight line, over one step. */
class Ramp {
  now = 0;
  private to = 0;
  private left = 0;
  set(v: number): void {
    this.to = v;
    this.left = STEP;
  }
  snap(): void {
    this.now = this.to;
    this.left = 0;
  }
  next(): number {
    if (this.left > 0) this.now += (this.to - this.now) / this.left--;
    return this.now;
  }
}

/**
 * A filter that can be adjusted while sound runs through it without crackling. It keeps running
 * when set flat, and then returns its input untouched, so it is ready as soon as it is turned.
 */
class Filter {
  private a1 = 1;
  private a2 = 0;
  private a3 = 0;
  private m0 = 1;
  private m1 = 0;
  private m2 = 0;
  private s1 = 0;
  private s2 = 0;
  /** The mix amounts travel to these in a straight line, over one step. */
  private readonly to = new Float64Array([1, 0, 0]);
  private left = 0;

  run(x: number): number {
    if (this.left > 0) {
      this.m0 += (this.to[0] - this.m0) / this.left;
      this.m1 += (this.to[1] - this.m1) / this.left;
      this.m2 += (this.to[2] - this.m2) / this.left;
      this.left--;
    }
    const v3 = x - this.s2;
    const v1 = this.a1 * this.s1 + this.a2 * v3;
    const v2 = this.s2 + this.a2 * this.s1 + this.a3 * v3;
    this.s1 = 2 * v1 - this.s1;
    this.s2 = 2 * v2 - this.s2;
    return this.m0 * x + this.m1 * v1 + this.m2 * v2;
  }
  /** Silences what is ringing and goes straight to the current setting. */
  clear(): void {
    this.s1 = this.s2 = this.left = 0;
    [this.m0, this.m1, this.m2] = this.to;
  }
  private put(g: number, k: number, m0: number, m1: number, m2: number): void {
    this.a1 = 1 / (1 + g * (g + k));
    this.a2 = g * this.a1;
    this.a3 = g * this.a2;
    this.to[0] = m0;
    this.to[1] = m1;
    this.to[2] = m2;
    this.left = STEP;
  }
  /** `amount` fades the filter in, from 0 to 1. */
  highpass(w: number, amount: number): void {
    this.put(Math.tan(w / 2), Math.SQRT2, 1, -Math.SQRT2 * amount, -amount);
  }
  peak(w: number, q: number, db: number): void {
    const a = 10 ** (db / 40);
    const k = 1 / (q * a);
    this.put(Math.tan(w / 2), k, 1, k * (a * a - 1), 0);
  }
  lowShelf(w: number, db: number): void {
    const a = 10 ** (db / 40);
    this.put(Math.tan(w / 2) / Math.sqrt(a), Math.SQRT2, 1, Math.SQRT2 * (a - 1), a * a - 1);
  }
  highShelf(w: number, db: number): void {
    const a = 10 ** (db / 40);
    this.put(Math.tan(w / 2) * Math.sqrt(a), Math.SQRT2, a * a, Math.SQRT2 * (1 - a) * a, 1 - a * a);
  }
}

const logCosh = (x: number) => {
  const a = Math.abs(x);
  return a + Math.log1p(Math.exp(-2 * a)) - Math.LN2;
};

/**
 * A tanh curve, averaged over the path between one sample and the next. A plain curve would fold
 * the harmonics it makes above 24 kHz back down as harsh whistles. This removes most of that.
 */
class Saturator {
  private x = 0;
  private f = 0;
  clear(): void {
    this.x = this.f = 0;
  }
  run(x: number): number {
    const f = logCosh(x);
    const d = x - this.x;
    const y = Math.abs(d) < 1e-3 ? Math.tanh((x + this.x) / 2) : (f - this.f) / d;
    this.x = x;
    this.f = f;
    return y;
  }
}

/** Delay memory with a moving read point, like a tape head. */
class Line {
  private readonly data: Float32Array;
  private readonly mask: number;
  private at = 0;
  constructor(longest: number) {
    let size = 1;
    while (size < longest + 4) size *= 2;
    this.data = new Float32Array(size);
    this.mask = size - 1;
  }
  read(delay: number): number {
    const whole = Math.floor(delay);
    const frac = delay - whole;
    const a = this.data[(this.at - whole) & this.mask];
    return a + (this.data[(this.at - whole - 1) & this.mask] - a) * frac;
  }
  write(v: number): void {
    this.data[this.at] = v;
    this.at = (this.at + 1) & this.mask;
  }
  clear(): void {
    this.data.fill(0);
  }
}

/** What happens to sound each time it goes round an echo: duller, thinner and slightly saturated. */
class Wear {
  private low = 0;
  private rumble = 0;
  constructor(private readonly dull: number, private readonly thin: number) {}
  run(x: number): number {
    this.low += (x - this.low) * this.dull;
    this.rumble += (this.low - this.rumble) * this.thin;
    return Math.tanh(this.low - this.rumble);
  }
  clear(): void {
    this.low = this.rumble = 0;
  }
}

/** One-pole coefficient for a cutoff in Hz. */
const pole = (hz: number, rate: number) => 1 - Math.exp((-2 * Math.PI * hz) / rate);

/** A little unevenness between the top and bottom of the wave, for warmer even harmonics. */
const AMP_BIAS = 0.35;
const TAPE_BIAS = 0.08;

class Strip {
  readonly level = new Glide();
  readonly left = new Glide();
  readonly right = new Glide();
  private readonly hpf = new Glide();
  private readonly hpfOn = new Glide();
  private readonly lo = new Glide();
  private readonly mid = new Glide();
  private readonly freq = new Glide();
  private readonly hi = new Glide();
  private readonly comp = new Glide();
  private readonly drive = new Glide();
  private readonly char = new Glide();
  readonly echoAmount = new Glide();
  private readonly echoTime = new Glide();
  private readonly echoBack = new Glide();
  readonly reverb = new Glide();
  readonly send = new Glide();
  private readonly tone = [this.hpf, this.hpfOn, this.lo, this.mid, this.freq, this.hi];
  private readonly all = [this.level, this.left, this.right, ...this.tone, this.comp, this.drive, this.char, this.echoAmount, this.echoTime, this.echoBack, this.reverb, this.send];

  private readonly fHpf = new Filter();
  private readonly fLo = new Filter();
  private readonly fMid = new Filter();
  private readonly fHi = new Filter();
  private readonly fBump = new Filter();

  private envelope = 0;
  private gain = 1;
  private gainStep = 0;
  private readonly attack: number;
  private readonly release: number;

  private readonly amp = new Saturator();
  private readonly tape = new Saturator();
  private readonly ampIn = new Ramp();
  private readonly ampOut = new Ramp();
  private readonly ampMix = new Ramp();
  private ampOn = false;
  private tapeOn = false;
  private ampLow = 0;
  private ampDc = 0;
  private ampTone = 0;
  private readonly tapeIn = new Ramp();
  private readonly tapeOut = new Ramp();
  private readonly tapeMix = new Ramp();
  private tapeTop = 1;
  private tapeTone = 0;
  private tapeDc = 0;
  private readonly dc: number;
  private readonly ampTight: number;
  private readonly ampSoft: number;

  private readonly line: Line;
  private readonly wear: Wear;
  private echoLeft = 0;

  constructor(private readonly rate: number) {
    this.attack = 1 - Math.exp(-1 / (0.006 * rate));
    this.release = 1 - Math.exp(-1 / (0.14 * rate));
    this.dc = pole(8, rate);
    this.ampTight = pole(120, rate);
    this.ampSoft = pole(5200, rate);
    this.line = new Line((rate * MAX_ECHO_MS) / 1000);
    this.wear = new Wear(pole(3800, rate), pole(90, rate));
    this.set(NEUTRAL_STRIP);
    this.snap();
  }

  set(s: StripSettings): void {
    this.level.set(s.audible ? Math.max(0, s.level) : 0);
    const angle = ((clamp(s.pan, -1, 1) + 1) * Math.PI) / 4;
    this.left.set(Math.cos(angle));
    this.right.set(Math.sin(angle));
    this.hpf.set(clamp(s.hpf, 0, 1));
    this.hpfOn.set(s.hpf > 0 ? 1 : 0);
    this.lo.set(clamp(s.lo, -12, 12));
    this.mid.set(clamp(s.mid, -12, 12));
    this.hi.set(clamp(s.hi, -12, 12));
    this.freq.set(clamp(s.freq, 0, 1));
    this.comp.set(clamp(s.comp, 0, 1));
    this.drive.set(clamp(s.drive, 0, 1));
    this.char.set(clamp(s.char, 0, 1));
    this.echoAmount.set(clamp(s.echo.amount, 0, 1));
    this.echoTime.set((clamp(s.echo.timeMs, 20, MAX_ECHO_MS) / 1000) * this.rate);
    // The last repeat asked for is 40 dB down. This can never reach 1, so repeats always die away.
    this.echoBack.set(0.01 ** (1 / clamp(s.echo.repeats, 1, MAX_REPEATS)));
    this.reverb.set(clamp(s.reverb, 0, 1));
    this.send.set(clamp(s.send, 0, 1));
  }

  snap(): void {
    for (const g of this.all) g.snap();
    this.tune();
    this.shape();
    for (const r of [this.ampIn, this.ampOut, this.ampMix, this.tapeIn, this.tapeOut, this.tapeMix]) r.snap();
  }

  clear(): void {
    for (const f of [this.fHpf, this.fLo, this.fMid, this.fHi, this.fBump, this.amp, this.tape, this.line, this.wear]) f.clear();
    this.envelope = this.ampLow = this.ampDc = this.ampTone = this.tapeTone = this.tapeDc = this.echoLeft = 0;
    this.gain = 1;
  }

  /** Once every STEP samples. Level, pan and the sends are followed by the mixer. */
  prepare(rate: number): void {
    let toneMoved = false;
    for (const g of this.tone) if (g.step(rate * 0.5)) toneMoved = true;
    if (toneMoved) this.tune();
    const a = this.drive.step(rate * 0.5);
    const b = this.char.step(rate * 0.5);
    if (a || b) this.shape();
    this.comp.step(rate);
    // Echo time moves slowly, and bends the pitch on the way, as a tape echo does.
    this.echoTime.step(rate * 0.12);
    this.echoBack.step(rate);

    const amount = this.comp.now;
    let target = 1;
    if (amount > 0) {
      const threshold = -34 * amount;
      const slope = 1 - 1 / (1 + 6 * amount);
      const over = 20 * Math.log10(this.envelope + 1e-9) - threshold;
      const knee = 8;
      const reduce = over <= -knee / 2 ? 0 : over >= knee / 2 ? over : (over + knee / 2) ** 2 / (2 * knee);
      // Loud parts come down and the whole track comes up, but only half as far, to leave room.
      target = fromDb(-reduce * slope - threshold * slope * 0.5);
    }
    this.gainStep = (target - this.gain) / STEP;
  }

  private tune(): void {
    const w = (hz: number) => (2 * Math.PI * hz) / this.rate;
    this.fHpf.highpass(w(lowCutHz(this.hpf.now)), this.hpfOn.now);
    this.fLo.lowShelf(w(160), this.lo.now);
    this.fMid.peak(w(midHz(this.freq.now)), 0.9, this.mid.now);
    this.fHi.highShelf(w(5000), this.hi.now);
  }

  private shape(): void {
    const d = this.drive.now;
    if (d > 0 && !this.ampOn) {
      this.amp.clear();
      this.ampLow = this.ampTone = 0;
      this.ampDc = Math.tanh(AMP_BIAS);
    }
    this.ampOn = d > 0;
    const push = fromDb(6 + 34 * d);
    this.ampMix.set(Math.min(1, d * 6));
    this.ampIn.set(push);
    this.ampOut.set(0.55 / push ** 0.18);
    const c = this.char.now;
    if (c > 0 && !this.tapeOn) {
      this.tape.clear();
      this.tapeTone = 0;
      this.tapeDc = Math.tanh(TAPE_BIAS);
    }
    this.tapeOn = c > 0;
    const hot = fromDb(26 * c * c + 2 * c);
    this.tapeMix.set(Math.min(1, c * 6));
    this.tapeIn.set(hot);
    // Quiet sound keeps its level at first, then rises as the peaks are rounded off.
    this.tapeOut.set(1 / hot ** 0.6);
    this.tapeTop = pole(19000 - 11500 * c, this.rate);
    this.fBump.lowShelf((2 * Math.PI * 110) / this.rate, 2.5 * Math.min(1, c * 2));
  }

  /** Tone, compression and distortion. */
  run(x: number): number {
    x = this.fHi.run(this.fMid.run(this.fLo.run(this.fHpf.run(x))));

    const size = Math.abs(x);
    this.envelope += (size - this.envelope) * (size > this.envelope ? this.attack : this.release);
    this.gain += this.gainStep;
    x *= this.gain;

    if (this.ampOn) {
      // Like an overdriven amplifier: bass is held back, then clipped hard and unevenly.
      this.ampLow += (x - this.ampLow) * this.ampTight;
      const y = this.amp.run((x - this.ampLow * 0.7) * this.ampIn.next() + AMP_BIAS);
      this.ampDc += (y - this.ampDc) * this.dc;
      this.ampTone += (y - this.ampDc - this.ampTone) * this.ampSoft;
      x += (this.ampTone * this.ampOut.next() - x) * this.ampMix.next();
    }
    if (this.tapeOn) {
      // Like tape recorded hot: a little more bass, rounded peaks, and a softer top.
      const y = this.tape.run(this.fBump.run(x) * this.tapeIn.next() + TAPE_BIAS);
      this.tapeDc += (y - this.tapeDc) * this.dc;
      this.tapeTone += (y - this.tapeDc - this.tapeTone) * this.tapeTop;
      x += (this.tapeTone * this.tapeOut.next() - x) * this.tapeMix.next();
    }
    return x;
  }

  /** This track's own echo. */
  echo(x: number): number {
    if (Math.abs(x) > SILENT) this.echoLeft = this.rate * 1.2;
    else if (this.echoLeft <= 0) return 0;
    const heard = this.line.read(this.echoTime.now);
    this.line.write(x + this.wear.run(heard) * this.echoBack.now);
    if (Math.abs(heard) > SILENT) this.echoLeft = this.rate * 1.2;
    this.echoLeft--;
    return heard;
  }
}

/** Head positions, as fractions of the furthest. */
const HEADS = [1 / 3, 2 / 3, 1];

class SharedEcho {
  private readonly line: Line;
  private readonly wear: Wear;
  private readonly time = new Glide();
  private readonly back = new Glide();
  private readonly heads = HEADS.map(() => new Glide());
  private readonly bass = new Glide();
  private readonly treble = new Glide();
  private readonly fBass = new Filter();
  private readonly fTreble = new Filter();
  private left = 0;
  private readonly all = [this.time, this.back, ...this.heads, this.bass, this.treble];

  constructor(private readonly rate: number) {
    this.line = new Line((rate * MAX_ECHO_MS) / 1000);
    this.wear = new Wear(pole(3200, rate), pole(110, rate));
  }
  set(e: MasterSettings['echo']): void {
    this.time.set((clamp(e.timeMs, 60, MAX_ECHO_MS) / 1000) * this.rate);
    // Below 1 whatever the knob says, so the echo can never feed itself.
    this.back.set(clamp(e.feedback, 0, 1) * 0.9);
    this.heads.forEach((g, i) => g.set(e.head >= 4 ? 1 / HEADS.length : Math.round(e.head) === i + 1 ? 1 : 0));
    this.bass.set(clamp(e.bass, -12, 12));
    this.treble.set(clamp(e.treble, -12, 12));
  }
  snap(): void {
    for (const g of this.all) g.snap();
    this.tune();
  }
  clear(): void {
    for (const f of [this.line, this.wear, this.fBass, this.fTreble]) f.clear();
    this.left = 0;
  }
  prepare(rate: number): void {
    this.time.step(rate * 0.12);
    this.back.step(rate);
    for (const h of this.heads) h.step(rate);
    const a = this.bass.step(rate);
    const b = this.treble.step(rate);
    if (a || b) this.tune();
  }
  private tune(): void {
    this.fBass.lowShelf((2 * Math.PI * 250) / this.rate, this.bass.now);
    this.fTreble.highShelf((2 * Math.PI * 2500) / this.rate, this.treble.now);
  }
  run(x: number): number {
    if (Math.abs(x) > SILENT) this.left = this.rate * 1.2;
    else if (this.left <= 0) return 0;
    let heard = 0;
    for (let i = 0; i < HEADS.length; i++) {
      const g = this.heads[i].now;
      if (g > 0) heard += g * this.line.read(this.time.now * HEADS[i]);
    }
    this.line.write(x + this.wear.run(heard) * this.back.now);
    if (Math.abs(heard) > SILENT) this.left = this.rate * 1.2;
    this.left--;
    return this.fTreble.run(this.fBass.run(heard));
  }
}

const COILS = 14;

/**
 * One spring. Sound runs along it and back, and high notes travel at a different speed from low
 * ones, which gives a spring its splash. The chain of small all-pass filters makes that spread.
 */
class Spring {
  private readonly coils: Float64Array;
  private at = 0;
  private readonly line: Line;
  private dull = 0;
  private rumble = 0;
  constructor(private readonly length: number, private readonly spread: number, private readonly hold: number, private readonly dullness: number, private readonly thin: number) {
    this.coils = new Float64Array(COILS * spread);
    this.line = new Line(length);
  }
  run(x: number): number {
    const back = this.line.read(this.length);
    this.dull += (back - this.dull) * this.dullness;
    this.rumble += (this.dull - this.rumble) * this.thin;
    const out = this.dull - this.rumble;
    let v = x - out * this.hold;
    const a = 0.58;
    for (let i = 0; i < COILS; i++) {
      const slot = i * this.spread + this.at;
      const old = this.coils[slot];
      const w = v - a * old;
      this.coils[slot] = w;
      v = old + a * w;
    }
    this.at = (this.at + 1) % this.spread;
    this.line.write(v);
    return out;
  }
  clear(): void {
    this.coils.fill(0);
    this.line.clear();
    this.dull = this.rumble = 0;
  }
}

class SpringReverb {
  private readonly springs: Spring[];
  private readonly soft: number;
  private readonly thin: number;
  private tone = 0;
  private low = 0;
  private left = 0;
  outL = 0;
  outR = 0;
  constructor(private readonly rate: number) {
    const s = (ms: number) => Math.round((ms / 1000) * rate);
    this.springs = [
      new Spring(s(33.1), 5, 0.8, pole(4300, rate), pole(60, rate)),
      new Spring(s(41.7), 7, 0.78, pole(3700, rate), pole(60, rate)),
      new Spring(s(37.3), 6, 0.79, pole(4000, rate), pole(60, rate)),
    ];
    this.soft = pole(5000, rate);
    this.thin = pole(150, rate);
  }
  run(x: number): void {
    if (Math.abs(x) > SILENT) this.left = this.rate * 0.2;
    else if (this.left <= 0) {
      this.outL = this.outR = 0;
      return;
    }
    this.tone += (x - this.tone) * this.soft;
    this.low += (this.tone - this.low) * this.thin;
    const input = this.tone - this.low;
    const a = this.springs[0].run(input);
    const b = this.springs[1].run(input);
    const c = this.springs[2].run(input);
    this.outL = a + b * 0.7;
    this.outR = c + b * 0.7;
    if (Math.abs(this.outL) > SILENT || Math.abs(this.outR) > SILENT) this.left = this.rate * 0.2;
    this.left--;
  }
  clear(): void {
    for (const s of this.springs) s.clear();
    this.tone = this.low = this.left = 0;
  }
}

/** Places a stereo or mono effect across the speakers, with full level on both sides at the centre. */
const side = (pan: number, which: -1 | 1) => Math.min(1, 1 + pan * which);

export class MixerCore {
  private readonly strips: Strip[];
  private readonly echo: SharedEcho;
  private readonly spring: SpringReverb;
  private readonly level = new Glide();
  private readonly echoL = new Glide();
  private readonly echoR = new Glide();
  private readonly verbL = new Glide();
  private readonly verbR = new Glide();
  private readonly master = [this.level, this.echoL, this.echoR, this.verbL, this.verbR];
  private readonly glideRate: number;
  private readonly recover: number;
  private limit = 1;
  /** Off for merging, which must leave levels alone. */
  limiter = true;
  /** Highest level of each track on the left and then the right, since the caller last reset it. */
  readonly peaks: Float32Array;

  constructor(readonly sampleRate: number, trackCount: number) {
    this.strips = Array.from({ length: trackCount }, () => new Strip(sampleRate));
    this.echo = new SharedEcho(sampleRate);
    this.spring = new SpringReverb(sampleRate);
    this.peaks = new Float32Array(trackCount * 2);
    this.glideRate = 1 - Math.exp(-STEP / (0.015 * sampleRate));
    this.recover = 1 - Math.exp(-1 / (0.12 * sampleRate));
    this.set(this.strips.map(() => NEUTRAL_STRIP), NEUTRAL_MASTER);
    this.snap();
  }

  set(strips: StripSettings[], master: MasterSettings): void {
    strips.forEach((s, i) => this.strips[i]?.set(s));
    this.level.set(Math.max(0, master.level));
    this.echo.set(master.echo);
    this.echoL.set(master.echo.level * side(master.echo.pan, -1));
    this.echoR.set(master.echo.level * side(master.echo.pan, 1));
    this.verbL.set(master.reverb.level * side(master.reverb.pan, -1));
    this.verbR.set(master.reverb.level * side(master.reverb.pan, 1));
  }

  /** Jumps to the current settings and silences every tail, for a different song. */
  snap(): void {
    for (const s of this.strips) {
      s.snap();
      s.clear();
    }
    this.echo.snap();
    this.echo.clear();
    this.spring.clear();
    for (const g of this.master) g.snap();
    this.limit = 1;
  }

  process(tracks: Float32Array[], outL: Float32Array, outR: Float32Array, frames = outL.length): void {
    outL.fill(0, 0, frames);
    outR.fill(0, 0, frames);
    for (let from = 0; from < frames; from += STEP) this.chunk(tracks, outL, outR, from, Math.min(frames, from + STEP));
  }

  private chunk(tracks: Float32Array[], outL: Float32Array, outR: Float32Array, from: number, to: number): void {
    const n = to - from;
    const k = this.glideRate;
    const echo = this.sendBus;
    const verb = this.verbBus;
    echo.fill(0);
    verb.fill(0);
    for (let t = 0; t < this.strips.length; t++) {
      const s = this.strips[t];
      const input = tracks[t];
      s.prepare(k);
      let level = s.level.now;
      let left = s.left.now;
      let right = s.right.now;
      let amount = s.echoAmount.now;
      let reverb = s.reverb.now;
      let send = s.send.now;
      s.level.step(k);
      s.left.step(k);
      s.right.step(k);
      s.echoAmount.step(k);
      s.reverb.step(k);
      s.send.step(k);
      // Straight lines between one step and the next.
      const dLevel = (s.level.now - level) / n;
      const dLeft = (s.left.now - left) / n;
      const dRight = (s.right.now - right) / n;
      const dAmount = (s.echoAmount.now - amount) / n;
      const dReverb = (s.reverb.now - reverb) / n;
      const dSend = (s.send.now - send) / n;
      let peakL = this.peaks[t * 2];
      let peakR = this.peaks[t * 2 + 1];
      for (let i = 0; i < n; i++) {
        const dry = s.run(input[from + i]) * level;
        const v = dry + s.echo(dry * amount);
        const l = v * left;
        const r = v * right;
        if (Math.abs(l) > peakL) peakL = Math.abs(l);
        if (Math.abs(r) > peakR) peakR = Math.abs(r);
        outL[from + i] += l;
        outR[from + i] += r;
        echo[i] += dry * send;
        verb[i] += v * reverb;
        level += dLevel;
        left += dLeft;
        right += dRight;
        amount += dAmount;
        reverb += dReverb;
        send += dSend;
      }
      this.peaks[t * 2] = peakL;
      this.peaks[t * 2 + 1] = peakR;
    }

    this.echo.prepare(k);
    for (const g of this.master) g.step(k);
    for (let i = 0; i < n; i++) {
      const e = this.echo.run(echo[i]);
      // A little of the shared echo goes through the springs too, as in the machines that had both.
      this.spring.run(verb[i] + e * 0.15);
      let l = (outL[from + i] + e * this.echoL.now * Math.SQRT1_2 + this.spring.outL * this.verbL.now) * this.level.now;
      let r = (outR[from + i] + e * this.echoR.now * Math.SQRT1_2 + this.spring.outR * this.verbR.now) * this.level.now;
      if (this.limiter) {
        const size = Math.max(Math.abs(l), Math.abs(r));
        this.limit += (1 - this.limit) * this.recover;
        if (size * this.limit > CEILING) this.limit = CEILING / size;
        l *= this.limit;
        r *= this.limit;
      }
      outL[from + i] = l;
      outR[from + i] = r;
    }
  }
  private readonly sendBus = new Float32Array(STEP);
  private readonly verbBus = new Float32Array(STEP);
}
