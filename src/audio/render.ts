import { MixerCore } from './mixer-core';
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
