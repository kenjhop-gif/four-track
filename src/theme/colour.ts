/** Works out readable text, panels and borders for any background. No browser APIs. */

export const PRESETS = [
  { name: 'Charcoal', hex: '#1E1F22' },
  { name: 'Paper', hex: '#F4F1EA' },
  { name: 'Navy', hex: '#1B2A49' },
  { name: 'Forest', hex: '#1F4033' },
  { name: 'Brick', hex: '#8C3B2E' },
  { name: 'Mustard', hex: '#D9A62E' },
  { name: 'Sage', hex: '#8FA58A' },
  { name: 'Plum', hex: '#4A2545' },
] as const;

export const DEFAULT_BACKGROUND = PRESETS[0].hex;

/** Recording is always this red, with white on it. A ring in the text colour sets it apart. */
export const RECORD = '#B3201F';

type RGB = [number, number, number];

export function parseHex(text: string): string | null {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(text.trim());
  if (!m) return null;
  const hex = m[1].length === 3 ? [...m[1]].map((c) => c + c).join('') : m[1];
  return `#${hex.toUpperCase()}`;
}

const rgb = (hex: string): RGB => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as RGB;
const toHex = (c: RGB): string => `#${c.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('').toUpperCase()}`;

/** `amount` of 0 gives `a`, 1 gives `b`. */
export function mix(a: string, b: string, amount: number): string {
  const [x, y] = [rgb(a), rgb(b)];
  return toHex(x.map((v, i) => v + (y[i] - v) * amount) as RGB);
}

function luminance(hex: string): number {
  const [r, g, b] = rgb(hex).map((v) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

export interface Theme {
  bg: string;
  text: string;
  /** Quieter text, still at least 4.5:1 on the background and on panels. */
  soft: string;
  panel: string;
  /** Outlines of controls, at least 3:1. */
  edge: string;
  /** Hairlines between things, decoration only. */
  line: string;
  wave: string;
  /** The moving parts: playhead, sliders and meters. */
  accent: string;
  dark: boolean;
}

/** The faintest step from `from` towards `to` that reaches `target` against every colour in `on`. */
function faintest(from: string, to: string, on: string[], target: number): string {
  for (let a = 0; a < 1; a += 0.02) {
    const c = mix(from, to, a);
    if (on.every((o) => contrast(c, o) >= target)) return c;
  }
  return to;
}

/** Line colours to choose from. Automatic follows the background. */
export const LINE_PRESETS = [
  { name: 'White', hex: '#FFFFFF' },
  { name: 'Black', hex: '#000000' },
  { name: 'Amber', hex: '#FFB000' },
  { name: 'Orange', hex: '#FF7A3D' },
  { name: 'Mint', hex: '#5FE3A1' },
  { name: 'Sky', hex: '#6EC1FF' },
  { name: 'Pink', hex: '#FF8FC7' },
] as const;

export const AUTOMATIC = 'auto';

/**
 * `lines` colours outlines, waveforms and sliders. One too close to the background to be seen is
 * moved towards black or white just far enough. Text keeps its own colour, so it stays readable.
 */
export function makeTheme(background: string, lines: string = AUTOMATIC): Theme {
  const bg = parseHex(background) ?? DEFAULT_BACKGROUND;
  const text = contrast(bg, '#FFFFFF') >= contrast(bg, '#000000') ? '#FFFFFF' : '#000000';
  const away = text === '#FFFFFF' ? '#000000' : '#FFFFFF';
  // Panels lean towards the text colour. On a mid-tone that would hurt reading, so they lean away.
  const towards = mix(bg, text, 0.07);
  const panel = contrast(towards, text) >= 5.5 ? towards : mix(bg, away, 0.12);
  const own = parseHex(lines);
  const drawn = own && faintest(own, text, [bg, panel], 3.1);
  return {
    bg,
    text,
    soft: faintest(mix(bg, text, 0.6), text, [bg, panel], 4.6),
    panel,
    edge: drawn ?? faintest(mix(bg, text, 0.2), text, [bg, panel], 3.1),
    line: drawn ? mix(bg, drawn, 0.45) : mix(bg, text, 0.18),
    accent: drawn ?? text,
    wave: drawn ?? faintest(mix(bg, text, 0.5), text, [bg, panel], 3.6),
    dark: text === '#FFFFFF',
  };
}
