import { TapeCore } from '../../src/audio/tape-core';

export const RATE = 48000;
export const QUANTUM = 128;

/** Feeds the tape's own output back into its input, `delay` samples later, like a real phone would. */
export class Loopback {
  private readonly line = new Float32Array(1 << 17);
  private at = 0;
  readonly tape: TapeCore;

  constructor(readonly delay: number, readonly level = 1, readonly noise = 0) {
    if (delay < QUANTUM) throw new Error('simulated delay must be at least one audio block');
    this.tape = new TapeCore(RATE);
    for (let i = 0; i < 180; i++) this.tape.setTakeBlock(i, new Float32Array(this.tape.takeBlockSize));
  }

  run(frames: number): void {
    const mask = this.line.length - 1;
    const input = new Float32Array(QUANTUM);
    const track = new Float32Array(QUANTUM);
    const click = new Float32Array(QUANTUM);
    for (let done = 0; done < frames; done += QUANTUM) {
      for (let i = 0; i < QUANTUM; i++) {
        const heard = this.at + i < this.delay ? 0 : this.line[(this.at + i - this.delay) & mask];
        input[i] = heard * this.level + (Math.random() * 2 - 1) * this.noise;
      }
      this.tape.process(input, [track], click);
      for (let i = 0; i < QUANTUM; i++) this.line[(this.at + i) & mask] = track[i] + click[i];
      this.at += QUANTUM;
    }
  }

  take(length: number): Float32Array {
    const out = new Float32Array(length);
    for (let i = 0; i < length; i++) out[i] = this.tape.getTakeBlock(Math.floor(i / this.tape.takeBlockSize))![i % this.tape.takeBlockSize];
    return out;
  }
}
