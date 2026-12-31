/** Finds where a known sound sits inside a recording, by cross-correlation. */

export interface Match {
  /** Where the sound starts, in samples from the start of the searched area. Fractional. */
  offset: number;
  /** How far the match stands above everything else in the searched area. Noise alone gives about 4. */
  clarity: number;
  /** How much the recorded sound has the same shape as the one looked for, from 0 to 1. */
  likeness: number;
}

export const MIN_CLARITY = 6;
/** Headphones and microphones colour the sound, so this is well below 1. Other noises score lower still. */
export const MIN_LIKENESS = 0.3;

export function isHeard(m: Match): boolean {
  return m.clarity >= MIN_CLARITY && m.likeness >= MIN_LIKENESS;
}

function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const r = re[i]; re[i] = re[j]; re[j] = r;
      const m = im[i]; im[i] = im[j]; im[j] = m;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const step = (-2 * Math.PI) / len;
    for (let k = 0; k < half; k++) {
      const wr = Math.cos(step * k);
      const wi = Math.sin(step * k);
      for (let a = k; a < n; a += len) {
        const b = a + half;
        const xr = re[b] * wr - im[b] * wi;
        const xi = re[b] * wi + im[b] * wr;
        re[b] = re[a] - xr; im[b] = im[a] - xi;
        re[a] += xr; im[a] += xi;
      }
    }
  }
}

/**
 * Search for `sound` starting anywhere from 0 to `lags - 1` samples into `area`.
 * `guard` is how many samples around the best match to ignore when judging clarity.
 */
export function findSound(area: Float32Array, sound: Float32Array, lags: number, guard: number): Match {
  let n = 1;
  while (n < lags + sound.length * 2) n <<= 1;
  const ar = new Float64Array(n);
  const ai = new Float64Array(n);
  const br = new Float64Array(n);
  const bi = new Float64Array(n);
  ar.set(area.subarray(0, Math.min(area.length, lags + sound.length - 1)));
  br.set(sound);
  fft(ar, ai);
  fft(br, bi);
  // conj(A * conj(B)); a second forward FFT then acts as the inverse, up to scale and sign of im.
  for (let i = 0; i < n; i++) {
    const r = ar[i] * br[i] + ai[i] * bi[i];
    const m = ai[i] * br[i] - ar[i] * bi[i];
    ar[i] = r;
    ai[i] = -m;
  }
  fft(ar, ai);

  let best = 0;
  // Absolute value, because some microphones and headphones flip the signal upside down.
  for (let i = 1; i < lags; i++) if (Math.abs(ar[i]) > Math.abs(ar[best])) best = i;
  const peak = Math.abs(ar[best]);
  if (peak < 1e-9) return { offset: 0, clarity: 0, likeness: 0 };

  let sum = 0;
  let count = 0;
  for (let i = 0; i < lags; i++) {
    if (Math.abs(i - best) <= guard) continue;
    sum += ar[i] * ar[i];
    count++;
  }
  const floor = Math.sqrt(sum / Math.max(1, count));

  let fraction = 0;
  if (best > 0 && best < lags - 1) {
    const l = Math.abs(ar[best - 1]);
    const r = Math.abs(ar[best + 1]);
    const bend = l - 2 * peak + r;
    if (bend < 0) fraction = (0.5 * (l - r)) / bend;
  }

  let dot = 0;
  let own = 0;
  let heard = 0;
  for (let i = 0; i < sound.length; i++) {
    const v = area[best + i] ?? 0;
    dot += v * sound[i];
    own += sound[i] * sound[i];
    heard += v * v;
  }
  return {
    offset: best + fraction,
    clarity: peak / Math.max(floor, peak * 1e-6),
    likeness: heard > 0 ? Math.abs(dot) / Math.sqrt(own * heard) : 0,
  };
}

export function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length === 0 ? NaN : s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export function peakOf(data: Float32Array): number {
  let p = 0;
  for (let i = 0; i < data.length; i++) p = Math.max(p, Math.abs(data[i]));
  return p;
}
