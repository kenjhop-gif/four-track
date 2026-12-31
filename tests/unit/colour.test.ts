import { describe, expect, it } from 'vitest';
import { contrast, makeTheme, parseHex, PRESETS, RECORD } from '../../src/theme/colour';

const step = [0, 51, 102, 119, 128, 153, 204, 255];
const many = step.flatMap((r) => step.flatMap((g) => step.map((b) => `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`)));
const named = [...PRESETS.map((p) => p.hex), '#000000', '#FFFFFF', '#808080', '#757575', '#FF0000'];

describe('colours', () => {
  it('stay readable on every preset, black, white, mid-grey, pure red and 512 others', () => {
    for (const hex of [...named, ...many]) {
      const t = makeTheme(hex);
      for (const on of [t.bg, t.panel]) {
        expect(contrast(t.text, on), `${hex} text`).toBeGreaterThanOrEqual(4.5);
        expect(contrast(t.soft, on), `${hex} soft text`).toBeGreaterThanOrEqual(4.5);
        expect(contrast(t.edge, on), `${hex} outlines`).toBeGreaterThanOrEqual(3);
        expect(contrast(t.wave, on), `${hex} waveform`).toBeGreaterThanOrEqual(3);
      }
    }
  });
  it('keeps white readable on the record red', () => {
    expect(contrast('#FFFFFF', RECORD)).toBeGreaterThanOrEqual(4.5);
  });
  it('reads hex codes as people type them', () => {
    expect(parseHex(' 8c3b2e')).toBe('#8C3B2E');
    expect(parseHex('#fff')).toBe('#FFFFFF');
    expect(parseHex('#12345')).toBeNull();
    expect(parseHex('red')).toBeNull();
  });
});
