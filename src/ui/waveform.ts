import { makeClick } from '../audio/tape-core';
import type { ClickSettings } from '../audio/tape-core';

/** Draws the click and the recording on one shared time axis. */
export class WaveformView {
  private recording: Float32Array = new Float32Array(0);
  private click: Float32Array = new Float32Array(0);
  private beatLength = 24000;
  private rate = 48000;
  /** Centre of the view and its width, in samples. */
  centre = 0;
  span = 0;

  constructor(private readonly canvas: HTMLCanvasElement) {
    new ResizeObserver(() => this.draw()).observe(canvas);
  }

  get length(): number {
    return this.recording.length;
  }
  get beats(): number {
    return Math.floor((this.length - 1) / this.beatLength);
  }

  show(recording: Float32Array, click: ClickSettings, rate: number): void {
    this.recording = recording;
    this.rate = rate;
    this.beatLength = (rate * 60) / click.bpm;
    this.click = new Float32Array(recording.length);
    const sounds = [makeClick(rate, true), makeClick(rate, false)];
    for (let b = 0; b * this.beatLength < recording.length; b++) {
      const at = Math.round(b * this.beatLength);
      const s = sounds[b % click.beats === 0 ? 0 : 1];
      this.click.set(s.subarray(0, recording.length - at), at);
    }
    this.lookAtBeat(1);
  }

  /** A close view, 120 ms wide, where a 10 ms error is easy to see. */
  lookAtBeat(beat: number): void {
    this.span = Math.round(this.rate * 0.12);
    this.centre = beat * this.beatLength + this.rate * 0.01;
    this.draw();
  }

  lookAtAll(): void {
    this.span = this.length;
    this.centre = this.length / 2;
    this.draw();
  }

  draw(): void {
    const { canvas } = this;
    const ratio = window.devicePixelRatio || 1;
    const w = Math.round(canvas.clientWidth * ratio);
    const h = Math.round(canvas.clientHeight * ratio);
    if (!w || !h) return;
    canvas.width = w;
    canvas.height = h;
    const g = canvas.getContext('2d')!;
    const css = getComputedStyle(canvas);
    const from = this.centre - this.span / 2;
    const perPixel = this.span / w;
    if (perPixel > 0) {
      const close = this.span < this.rate;
      const lane = h / 2;
      const line = (at: number, colour: string, width: number) => {
        g.fillStyle = colour;
        g.fillRect((at - from) / perPixel - width / 2, 0, width, h);
      };
      if (close) {
        const first = Math.ceil(from / this.beatLength);
        for (let b = first; b * this.beatLength < from + this.span; b++) {
          const at = b * this.beatLength;
          g.fillStyle = css.getPropertyValue('--band');
          const ten = this.rate * 0.01;
          g.fillRect((at - ten - from) / perPixel, 0, (2 * ten) / perPixel, h);
          line(at, css.getPropertyValue('--grid'), 2 * ratio);
        }
      }
      this.lane(g, this.click, from, perPixel, w, lane * 0.5, lane * 0.44, css.getPropertyValue('--click'), ratio);
      this.lane(g, this.recording, from, perPixel, w, lane * 1.5, lane * 0.44, css.getPropertyValue('--take'), ratio);
    }
  }

  private lane(
    g: CanvasRenderingContext2D, data: Float32Array, from: number, perPixel: number,
    w: number, mid: number, size: number, colour: string, ratio: number,
  ): void {
    // Scaled to its own loudest visible point, because timing matters here and level does not.
    let peak = 0.001;
    const lows = new Float32Array(w);
    const highs = new Float32Array(w);
    for (let x = 0; x < w; x++) {
      const a = Math.floor(from + x * perPixel);
      const b = Math.max(a + 1, Math.floor(from + (x + 1) * perPixel) + 1);
      let lo = Infinity;
      let hi = -Infinity;
      for (let i = Math.max(0, a); i < Math.min(b, data.length); i++) {
        if (data[i] < lo) lo = data[i];
        if (data[i] > hi) hi = data[i];
      }
      lows[x] = lo === Infinity ? 0 : lo;
      highs[x] = hi === -Infinity ? 0 : hi;
      peak = Math.max(peak, -lows[x], highs[x]);
    }
    g.fillStyle = colour;
    for (let x = 0; x < w; x++) {
      const top = mid - (highs[x] / peak) * size;
      const bottom = mid - (lows[x] / peak) * size;
      g.fillRect(x, top - ratio / 2, 1, Math.max(ratio, bottom - top + ratio));
    }
  }
}
