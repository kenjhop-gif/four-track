/**
 * The tape: playhead, loop, recording and click. No browser APIs, so timing can be tested exactly.
 *
 * Two clocks matter here. A "frame" is one tick of the audio hardware. A "position" is a place on
 * the tape, in samples. At normal speed the playhead moves one position per frame.
 *
 * Nothing in process() allocates memory. Tape memory is supplied from outside in blocks.
 */

export const BLOCK_SECONDS = 10;
/** Takes use smaller blocks, because each one is saved as soon as it is full. */
export const TAKE_BLOCK_SECONDS = 2;
export const MAX_SECONDS = 360;
/** Half-width of the interpolation kernel, in samples, at full bandwidth. */
const KERNEL_HALF = 8;
const KERNEL_STEPS = 512;
export const MIN_SPEED = 0.5;
export const MAX_SPEED = 2;
/** Input samples needed either side of the point being written, at the slowest speed. */
const WRITE_MARGIN = KERNEL_HALF / MIN_SPEED + 1;

/** Joins between one sound and another cross over for this long, so they do not click. */
const FADE_SECONDS = 0.01;

const HISTORY = 1 << 16;
const HISTORY_MASK = HISTORY - 1;
const RING = 1 << 8;
const RING_MASK = RING - 1;

export interface ClickSettings {
  on: boolean;
  bpm: number;
  beats: number;
  /** 1 if left out. */
  level?: number;
}

export interface RecordOptions {
  /** Capture starts when the playhead reaches this place. Left out, it starts at once. */
  at?: number;
  /**
   * Start with the sound now arriving at the microphone, which belongs a little earlier on the
   * tape. For punching in during playback, where the player acts on what they hear.
   */
  asHeard?: boolean;
}

export interface Loop {
  on: boolean;
  start: number;
  end: number;
}

const KERNEL = buildKernel();

function buildKernel(): Float32Array {
  // Windowed sinc. Exactly 1 at zero and 0 at every other whole number, so whole-sample
  // reads and writes at normal speed return the original value untouched.
  const table = new Float32Array(KERNEL_HALF * KERNEL_STEPS + 2);
  table[0] = 1;
  for (let i = 1; i < table.length; i++) {
    const x = i / KERNEL_STEPS;
    if (x >= KERNEL_HALF || i % KERNEL_STEPS === 0) continue;
    const window = 0.42 + 0.5 * Math.cos((Math.PI * x) / KERNEL_HALF) + 0.08 * Math.cos((2 * Math.PI * x) / KERNEL_HALF);
    table[i] = (Math.sin(Math.PI * x) / (Math.PI * x)) * window;
  }
  return table;
}

function kernel(x: number): number {
  const at = Math.abs(x) * KERNEL_STEPS;
  const i = Math.floor(at);
  if (i >= KERNEL_HALF * KERNEL_STEPS) return 0;
  const frac = at - i;
  return KERNEL[i] + (KERNEL[i + 1] - KERNEL[i]) * frac;
}

/** The click sound. The first beat of the bar is higher. Shared by the tape and the timing check. */
export function makeClick(sampleRate: number, accent: boolean): Float32Array {
  const length = Math.round(sampleRate * 0.015);
  const out = new Float32Array(length);
  const freq = accent ? 2400 : 1600;
  for (let i = 0; i < length; i++) {
    const t = i / sampleRate;
    const fade = Math.min(1, (length - i) / (length * 0.2));
    out[i] = 0.8 * Math.sin(2 * Math.PI * freq * t) * Math.exp(-t * 350) * fade;
  }
  return out;
}

export class TapeCore {
  readonly blockSize: number;
  readonly takeBlockSize: number;
  readonly maxLength: number;

  /** Absolute frame count since the tape was created. */
  frame = 0;
  /** Playhead, in samples. Negative during a count-in. */
  position = 0;
  playing = false;

  /** Highest input value since the caller last reset it. */
  inputPeak = 0;
  /** Samples that could not be written because no tape memory had been supplied. */
  lostSamples = 0;
  /** Range written by the current take. */
  takeStart = Infinity;
  takeEnd = 0;
  takeActive = false;
  /** Goes true when a take has captured its last delayed sample. The caller resets it. */
  takeFinished = false;
  probeFinished = false;
  /** A take block that is full and will not be written again in this pass. The caller resets it to -1. */
  doneBlock = -1;

  private openBlock = -1;
  /** The track being replaced. It stays silent while the recording runs. */
  private armed = -1;
  /** Keeps that track silent after the recording, until its new audio has been supplied. */
  private held = false;
  private armedGain = 1;
  private readonly fade: number;
  private playedFrom = 0;
  private began = false;
  /** Where capture began, once it has. The caller resets it to -1. */
  beganAt = -1;
  /** How far each track is shifted later, in samples. */
  private readonly offsets: Float64Array;

  private speed = 1;
  /** The speed is on its way here, over about a twentieth of a second, like a motor. */
  private speedTo = 1;
  private readonly motor: number;
  private loop: Loop = { on: false, start: 0, end: 0 };
  private click: ClickSettings = { on: true, bpm: 120, beats: 4 };
  private readonly clickHigh: Float32Array;
  private readonly clickLow: Float32Array;

  private readonly tracks: (Float32Array | null)[][];
  private readonly take: (Float32Array | null)[];

  private readonly history = new Float64Array(HISTORY).fill(NaN);
  private readonly ring = new Float32Array(RING);

  private delay = 0;
  private tail = 0;
  private recordFrom = 0;
  private recordUntil = Infinity;

  private probeSignal: Float32Array | null = null;
  private probeCapture: Float32Array | null = null;
  private probeAt = 0;

  constructor(readonly sampleRate: number, trackCount = 1) {
    this.blockSize = sampleRate * BLOCK_SECONDS;
    this.maxLength = sampleRate * MAX_SECONDS;
    this.takeBlockSize = sampleRate * TAKE_BLOCK_SECONDS;
    this.motor = 1 - Math.exp(-1 / (0.05 * sampleRate));
    this.fade = Math.round(sampleRate * FADE_SECONDS);
    this.offsets = new Float64Array(trackCount);
    const blocks = MAX_SECONDS / BLOCK_SECONDS;
    this.tracks = Array.from({ length: trackCount }, () => new Array<Float32Array | null>(blocks).fill(null));
    this.take = new Array<Float32Array | null>(MAX_SECONDS / TAKE_BLOCK_SECONDS).fill(null);
    this.clickHigh = makeClick(sampleRate, true);
    this.clickLow = makeClick(sampleRate, false);
  }

  // ---- settings ----

  setTrackBlock(track: number, index: number, data: Float32Array | null): void {
    this.tracks[track][index] = data;
  }

  setOffset(track: number, samples: number): void {
    this.offsets[track] = samples;
  }

  setTakeBlock(index: number, data: Float32Array | null): void {
    this.take[index] = data;
  }

  getTakeBlock(index: number): Float32Array | null {
    return this.take[index];
  }

  /** Speed and loop are locked while a take is being captured. Returns false if refused. */
  setSpeed(speed: number): boolean {
    if (this.takeActive) return false;
    this.speedTo = Math.min(MAX_SPEED, Math.max(MIN_SPEED, speed));
    if (!this.playing) this.speed = this.speedTo;
    return true;
  }

  setLoop(loop: Loop): boolean {
    if (this.takeActive) return false;
    const start = Math.max(0, Math.round(loop.start));
    const end = Math.min(this.maxLength, Math.round(loop.end));
    // Shorter than this there is no room for the join.
    this.loop = { on: loop.on && end - start >= this.fade * 2, start, end };
    return true;
  }

  setClick(click: ClickSettings): void {
    this.click = click;
  }

  // ---- transport ----

  play(from = this.position): void {
    this.speed = this.takeActive ? this.speed : this.speedTo;
    this.position = from;
    this.playedFrom = this.frame;
    this.playing = true;
  }

  stop(): void {
    this.stopRecording();
    this.playing = false;
  }

  /**
   * Start a take. `delay` is the round-trip delay in samples and may be fractional. With the
   * loop on, one pass is captured and playback then continues.
   */
  record(delay: number, track = -1, { at, asHeard = false }: RecordOptions = {}): boolean {
    if (this.takeActive) return false;
    this.speed = this.speedTo;
    this.armed = track;
    this.held = false;
    this.openBlock = -1;
    this.doneBlock = -1;
    this.delay = Math.min(this.sampleRate, Math.max(0, delay));
    this.tail = Math.ceil(this.delay) + WRITE_MARGIN + 1;
    if (at !== undefined) this.recordFrom = this.frame + Math.ceil(this.distanceTo(at) / this.speed);
    else if (asHeard) this.recordFrom = Math.max(this.playedFrom, this.frame - Math.floor(this.delay));
    else this.recordFrom = this.frame;
    this.recordUntil = this.loop.on
      ? this.recordFrom + Math.ceil((this.loop.end - this.loop.start) / this.speed)
      : Infinity;
    // Starting from a standstill there is nothing to fade out.
    this.armedGain = this.frame === this.playedFrom && this.recordFrom <= this.frame ? 0 : 1;
    this.began = false;
    this.beganAt = -1;
    this.takeStart = Infinity;
    this.takeEnd = 0;
    this.lostSamples = 0;
    this.takeFinished = false;
    this.takeActive = true;
    return true;
  }

  /** How far the playhead must travel to reach a place, going round the loop if it has passed it. */
  private distanceTo(at: number): number {
    if (this.position <= at) return at - this.position;
    const { on, start, end } = this.loop;
    if (on && this.position < end && at >= start) return end - this.position + (at - start);
    this.position = at;
    return 0;
  }

  /** Sound already on its way to the microphone is still captured before the take finishes. */
  stopRecording(): void {
    if (this.takeActive) this.recordUntil = Math.min(this.recordUntil, this.frame);
  }

  /** Ends the take with the sound now arriving, and keeps playing. */
  punchOut(): void {
    if (this.takeActive) this.recordUntil = Math.min(this.recordUntil, Math.max(this.recordFrom, this.frame - Math.floor(this.delay)));
  }

  /** Lets the recorded track be heard again. Called once its new audio is in place. */
  release(): void {
    this.held = false;
  }

  /** Play a test signal and record the input on the same clock. Used for calibration. */
  probe(signal: Float32Array, capture: Float32Array): void {
    this.probeSignal = signal;
    this.probeCapture = capture;
    this.probeAt = 0;
    this.probeFinished = false;
  }

  // ---- audio ----

  process(input: Float32Array | null, trackOut: Float32Array[], clickOut: Float32Array): void {
    const frames = clickOut.length;
    for (let i = 0; i < frames; i++) {
      if (this.speed !== this.speedTo && !this.takeActive) {
        this.speed += (this.speedTo - this.speed) * this.motor;
        if (Math.abs(this.speedTo - this.speed) < 1e-5) this.speed = this.speedTo;
      }
      const sample = input ? input[i] : 0;
      const loud = Math.abs(sample);
      if (loud > this.inputPeak) this.inputPeak = loud;
      this.ring[this.frame & RING_MASK] = sample;

      let monitor = 0;
      if (this.takeActive && !this.began && this.frame >= this.recordFrom && this.recordFrom < this.recordUntil) {
        this.began = true;
        this.held = true;
        const from = this.recordFrom === this.frame ? this.position : this.history[this.recordFrom & HISTORY_MASK];
        this.beganAt = Math.max(0, Math.ceil(from));
      }
      if (this.playing) {
        const at = this.position;
        this.history[this.frame & HISTORY_MASK] = at;
        this.armedGain = Math.min(1, Math.max(0, this.armedGain + (this.held ? -1 : 1) / this.fade));
        for (let t = 0; t < trackOut.length; t++) {
          const gain = t === this.armed ? this.armedGain : 1;
          const v = gain === 0 ? 0 : gain * this.readLooped(this.tracks[t], at, this.offsets[t]);
          trackOut[t][i] = v;
        }
        if (this.click.on) monitor = this.clickAt(at);
        this.position = this.advance(at);
      } else {
        this.history[this.frame & HISTORY_MASK] = NaN;
        for (let t = 0; t < trackOut.length; t++) trackOut[t][i] = 0;
      }

      if (this.takeActive) {
        const due = this.frame - this.tail;
        if (due >= this.recordFrom && due < this.recordUntil) this.writeFrame(due, this.speed);
        if (due + 1 >= this.recordUntil) {
          this.takeActive = false;
          this.takeFinished = true;
        }
      }

      if (this.probeSignal && this.probeCapture) {
        if (this.probeAt < this.probeSignal.length) monitor += this.probeSignal[this.probeAt];
        this.probeCapture[this.probeAt++] = sample;
        if (this.probeAt >= this.probeCapture.length) {
          this.probeSignal = null;
          this.probeFinished = true;
        }
      }
      clickOut[i] = monitor;
      this.frame++;
    }
  }

  private advance(at: number): number {
    const next = at + this.speed;
    const { on, start, end } = this.loop;
    return on && at < end && next >= end ? next - (end - start) : next;
  }

  /**
   * Write the stretch of tape the playhead crossed during frame `due`. The sound for it reached
   * the microphone `delay` frames later, so that is where the input is read from.
   */
  private writeFrame(due: number, speed: number): void {
    const from = this.history[due & HISTORY_MASK];
    if (from !== from) return; // the tape was not moving
    const to = from + speed;
    const { on, start, end } = this.loop;
    for (let q = Math.ceil(from); q < to; q++) {
      const at = on && from < end && q >= end ? q - (end - start) : q;
      if (at < 0 || at >= this.maxLength) continue; // before the song starts, or past its limit
      const index = Math.floor(at / this.takeBlockSize);
      if (index !== this.openBlock) {
        this.doneBlock = this.openBlock;
        this.openBlock = index;
      }
      const block = this.take[index];
      if (!block) {
        this.lostSamples++;
        continue;
      }
      block[at % this.takeBlockSize] = this.readInput(due + (q - from) / speed + this.delay, Math.min(1, speed));
      if (at < this.takeStart) this.takeStart = at;
      if (at + 1 > this.takeEnd) this.takeEnd = at + 1;
    }
  }

  /** Input at a fractional frame. `band` below 1 removes frequencies the slower tape cannot hold. */
  private readInput(at: number, band: number): number {
    const whole = Math.floor(at);
    if (whole === at && band === 1) return this.ring[whole & RING_MASK];
    const half = KERNEL_HALF / band;
    const last = Math.floor(at + half);
    let sum = 0;
    for (let j = Math.ceil(at - half); j <= last; j++) sum += this.ring[j & RING_MASK] * kernel((j - at) * band);
    return sum * band;
  }

  /**
   * Just before the loop's end, the sound leading up to its start fades in over the top. By the
   * time the playhead jumps back, both sides of the join are the same sound.
   */
  private readLooped(blocks: (Float32Array | null)[], at: number, offset: number): number {
    const v = this.readTrack(blocks, at - offset);
    const { on, start, end } = this.loop;
    if (!on || at >= end || at < end - this.fade) return v;
    const mix = 1 - (end - at) / this.fade;
    return v * (1 - mix) + this.readTrack(blocks, at - (end - start) - offset) * mix;
  }

  private readTrack(blocks: (Float32Array | null)[], at: number): number {
    const whole = Math.floor(at);
    const band = this.speed > 1 ? 1 / this.speed : 1;
    if (whole === at && band === 1) return this.tapeSample(blocks, whole);
    const half = KERNEL_HALF / band;
    const last = Math.floor(at + half);
    let sum = 0;
    for (let j = Math.ceil(at - half); j <= last; j++) sum += this.tapeSample(blocks, j) * kernel((j - at) * band);
    return sum * band;
  }

  private tapeSample(blocks: (Float32Array | null)[], at: number): number {
    if (at < 0 || at >= this.maxLength) return 0;
    const block = blocks[Math.floor(at / this.blockSize)];
    return block ? block[at % this.blockSize] : 0;
  }

  /** The click comes from the tape position itself, so it cannot drift from the recording. */
  private clickAt(at: number): number {
    const beatLength = (this.sampleRate * 60) / this.click.bpm;
    const beat = Math.floor(at / beatLength + 1e-9);
    const offset = Math.max(0, at - beat * beatLength);
    const bar = this.click.beats;
    const sound = ((beat % bar) + bar) % bar === 0 ? this.clickHigh : this.clickLow;
    const i = Math.floor(offset);
    if (i + 1 >= sound.length) return 0;
    return (sound[i] + (sound[i + 1] - sound[i]) * (offset - i)) * (this.click.level ?? 1);
  }
}
