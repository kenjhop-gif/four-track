import { describe, expect, it } from 'vitest';
import { NEUTRAL_MASTER, NEUTRAL_STRIP } from '../../src/audio/mixer-core';
import type { StripSettings } from '../../src/audio/mixer-core';
import { renderMono } from '../../src/audio/render';

const RATE = 48000;
async function render(parts: { audio: Float32Array; strip?: Partial<StripSettings>; shift?: number }[], limit = RATE * 60): Promise<Float32Array> {
  const out = new Float32Array(limit);
  const length = await renderMono(RATE, parts.map((p) => ({
    length: p.audio.length, strip: { ...NEUTRAL_STRIP, ...p.strip }, shift: p.shift ?? 0,
    read: async (from, to) => p.audio.slice(from, to),
  })), NEUTRAL_MASTER, limit, (audio, at) => out.set(audio, at));
  return out.slice(0, length);
}

describe('merging', () => {
  it('adds tracks with their level and shift, in both directions', async () => {
    const a = new Float32Array(RATE * 1.5).fill(0.2);
    const b = new Float32Array(RATE * 2).map((_, i) => i / RATE / 10);
    const out = await render([{ audio: a, strip: { level: 0.5 }, shift: 100 }, { audio: b, shift: -200 }]);
    expect(out.length).toBe(RATE * 2 - 200);
    expect(out[50]).toBeCloseTo(b[250], 5);
    expect(out[RATE + 7]).toBeCloseTo(0.1 + b[RATE + 207], 5);
  });
  it('lets the echo ring out, then stops', async () => {
    const out = await render([{ audio: new Float32Array(RATE).fill(0).map((_, i) => 0.5 * Math.sin(i * 0.05)), strip: { echo: { amount: 0.8, timeMs: 400, repeats: 4 } } }]);
    expect(out.length).toBeGreaterThan(RATE * 2);
    expect(out.length).toBeLessThan(RATE * 9);
    expect(Math.max(...out.slice(RATE + 1000, RATE + 9000).map(Math.abs))).toBeGreaterThan(0.1);
  });
  it('never passes the length limit', async () => {
    const out = await render([{ audio: new Float32Array(RATE).fill(0.1), strip: { reverb: 1 }, shift: 500 }], RATE);
    expect(out.length).toBe(RATE);
  });
});
