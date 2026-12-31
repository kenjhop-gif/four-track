/** Writing WAV files, and reading back the kind that song files hold. No browser APIs. */

export type WavFormat = 'pcm24' | 'float32';
const BYTES = { pcm24: 3, float32: 4 };
export const WAV_HEADER = 44;

/** The header for `frames` of audio. The audio follows it directly. */
export function wavHeader(rate: number, channels: number, frames: number, format: WavFormat): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(WAV_HEADER);
  const v = new DataView(out.buffer);
  const text = (at: number, s: string) => [...s].forEach((c, i) => (out[at + i] = c.charCodeAt(0)));
  const frame = BYTES[format] * channels;
  const size = frames * frame;
  text(0, 'RIFF');
  v.setUint32(4, 36 + size + (size & 1), true);
  text(8, 'WAVEfmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, format === 'pcm24' ? 1 : 3, true);
  v.setUint16(22, channels, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * frame, true);
  v.setUint16(32, frame, true);
  v.setUint16(34, BYTES[format] * 8, true);
  text(36, 'data');
  v.setUint32(40, size, true);
  return out;
}

/** Samples as 24-bit whole numbers, with the channels side by side. */
export function encode24(channels: Float32Array[], gain = 1): Uint8Array<ArrayBuffer> {
  const n = channels[0].length;
  const out = new Uint8Array(n * channels.length * 3);
  let at = 0;
  for (let i = 0; i < n; i++) {
    for (const c of channels) {
      const v = Math.round(Math.min(1, Math.max(-1, c[i] * gain)) * 8388607);
      out[at++] = v & 255;
      out[at++] = (v >> 8) & 255;
      out[at++] = (v >> 16) & 255;
    }
  }
  return out;
}

/** Finds the audio in a mono 32-bit WAV at the right rate. Returns null for anything else. */
export function findFloatAudio(head: Uint8Array, size: number, rate: number): { from: number; to: number } | null {
  const v = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const text = (at: number) => String.fromCharCode(...head.subarray(at, at + 4));
  if (head.length < WAV_HEADER || text(0) !== 'RIFF' || text(8) !== 'WAVE') return null;
  let known = false;
  for (let at = 12; at + 8 <= head.length; ) {
    const length = v.getUint32(at + 4, true);
    const from = at + 8;
    if (text(at) === 'fmt ' && from + 16 <= head.length) {
      known = v.getUint16(from, true) === 3 && v.getUint16(from + 2, true) === 1 && v.getUint32(from + 4, true) === rate && v.getUint16(from + 14, true) === 32;
    }
    if (text(at) === 'data') return known && from + length <= size ? { from, to: from + (length - (length % 4)) } : null;
    at = from + length + (length & 1);
  }
  return null;
}
