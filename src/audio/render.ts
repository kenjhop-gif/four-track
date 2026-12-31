import { MixerCore } from './mixer-core';
import { BLOCK_SECONDS, TapeCore } from './tape-core';
import type { MasterSettings, StripSettings } from './mixer-core';

export interface RenderPart {
  /** Samples of audio. */
  length: number;
  strip: StripSettings;
  /** In samples, later if positive. */
  shift: number;
  /** Reads part of the audio. Never asked for anything outside it. */
  read: (from: number, to: number) => Promise<Float32Array>;
}

/** Below this, about -80 dB, an echo has faded away. */
const FADED = 1e-4;
const LONGEST_TAIL_SECONDS = 15;
/** Reading between samples needs this many more on either side. */
const MARGIN = 256;

/**
 * Plays tracks through the mixer as fast as the device can, a second at a time, so only a few
 * seconds are ever in memory. Echo and reverb are left to ring until they fade. Mono, for a merge:
 * every pan is centred, and the result sounds as loud played in the centre as the tracks did.
 */
export async function renderMono(rate: number, parts: RenderPart[], master: MasterSettings, limit: number, write: (audio: Float32Array, at: number) => void): Promise<number> {
  const mixer = new MixerCore(rate, parts.length);
  mixer.limiter = false;
  mixer.set(parts.map((p) => ({ ...p.strip, pan: 0, audible: true })), {
    level: 1, echo: { ...master.echo, pan: 0 }, reverb: { ...master.reverb, pan: 0 },
  });
  mixer.snap();
  const end = Math.min(limit, Math.max(0, ...parts.map((p) => p.length + p.shift)));
  const last = Math.min(limit, end + LONGEST_TAIL_SECONDS * rate);
  let at = 0;
  while (at < last) {
    const n = Math.min(rate, (at < end ? end : last) - at);
    const inputs = await Promise.all(parts.map(async (p) => {
      const input = new Float32Array(n);
      const from = Math.max(0, at - p.shift);
      const to = Math.min(p.length, at + n - p.shift);
      if (to > from) input.set(await p.read(from, to), from - (at - p.shift));
      return input;
    }));
    const l = new Float32Array(n);
    const r = new Float32Array(n);
    mixer.process(inputs, l, r);
    let peak = 0;
    // Playing in the centre takes 3 dB off each side, so that is put back here.
    for (let i = 0; i < n; i++) {
      l[i] = (l[i] + r[i]) * Math.SQRT1_2;
      peak = Math.max(peak, Math.abs(l[i]));
    }
    if (at >= end && peak < FADED) break;
    write(l, at);
    at += n;
  }
  return at;
}

/**
 * Plays the whole song the way the app does, at its tape speed and through the limiter, only
 * faster. The click is left out. Calls `write` with left and right, and returns how many samples
 * of each there were.
 */
export async function renderMix(rate: number, parts: RenderPart[], master: MasterSettings, speed: number, write: (l: Float32Array, r: Float32Array) => void, progress: (done: number) => void = () => {}): Promise<number> {
  const core = new TapeCore(rate, parts.length);
  const mixer = new MixerCore(rate, parts.length);
  core.setClick({ on: false, bpm: 120, beats: 4 });
  core.setSpeed(speed);
  parts.forEach((p, i) => core.setOffset(i, p.shift));
  mixer.set(parts.map((p) => p.strip), master);
  mixer.snap();
  const size = rate * BLOCK_SECONDS;
  const held = parts.map(() => new Set<number>());
  const end = Math.ceil(Math.min(core.maxLength, Math.max(0, ...parts.map((p) => p.length + p.shift))) / speed);
  const last = end + LONGEST_TAIL_SECONDS * rate;
  const click = new Float32Array(rate);
  core.play(0);
  let at = 0;
  while (at < last) {
    const n = Math.min(rate, (at < end ? end : last) - at);
    // Only the tape about to pass the playhead is in memory.
    for (const [t, p] of parts.entries()) {
      const from = Math.max(0, Math.floor((core.position - p.shift - MARGIN) / size));
      const to = Math.floor((core.position + n * speed - p.shift + MARGIN) / size);
      for (const b of held[t]) {
        if (b >= from) continue;
        core.setTrackBlock(t, b, null);
        held[t].delete(b);
      }
      for (let b = from; b <= to && b * size < p.length; b++) {
        if (held[t].has(b)) continue;
        const block = new Float32Array(size);
        block.set(await p.read(b * size, Math.min(p.length, (b + 1) * size)));
        core.setTrackBlock(t, b, block);
        held[t].add(b);
      }
    }
    const tracks = parts.map(() => new Float32Array(n));
    const l = new Float32Array(n);
    const r = new Float32Array(n);
    core.process(null, tracks, click.subarray(0, n));
    mixer.process(tracks, l, r);
    if (at >= end && l.every((v) => Math.abs(v) < FADED) && r.every((v) => Math.abs(v) < FADED)) break;
    write(l, r);
    at += n;
    progress(Math.min(1, at / end));
  }
  return at;
}
