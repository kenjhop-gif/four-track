import workletUrl from './tape.worklet.ts?worker&url';
import { BLOCK_SECONDS, MAX_SECONDS } from './tape-core';
import type { ClickSettings } from './tape-core';
import type { FromWorklet, ToWorklet } from './messages';
import { makeTestSignal, measureDelay } from './calibration';
import type { CalibrationResult } from './calibration';
import { checkTone, makeTone } from './tone-check';
import type { ToneReport } from './tone-check';

export interface Take {
  audio: Float32Array;
  /** First recorded sample. Later than 0 only if recording began part way in. */
  start: number;
  lostSamples: number;
  /** Times the phone failed to deliver sound in time, if the browser reports it. */
  dropouts: number | null;
}

export interface MicInfo {
  label: string;
  deviceId: string;
  /** Voice processing the phone kept on although it was asked not to. */
  processing: string[];
  rate: number | null;
}

export interface Status {
  position: number;
  playing: boolean;
  recording: boolean;
  peak: number;
}

/** An error whose message is written for the user. */
export class UserError extends Error {}

/**
 * Larger than the smallest the phone offers (5 ms). The app never plays the microphone back live,
 * so a longer delay costs nothing once it is measured, and the phone is less likely to miss a deadline.
 */
const OUTPUT_BUFFER_SECONDS = 0.04;

const FINISH_TIMEOUT_MS = 3000;
/**
 * On the first phone tested, the delay jumped by 40 ms about 2 seconds after the sound started,
 * then held. So nothing is measured or recorded until the microphone has been open this long.
 */
const SETTLE_MS = 3500;

type PlaybackCounters = {
  playbackStats?: { underrunEvents?: number; underrunDuration?: number };
  playoutStats?: { fallbackFramesEvents?: number; fallbackFramesDuration?: number };
};

export class Engine {
  onStatus: (s: Status) => void = () => {};
  onDevicesChanged: () => void = () => {};
  /** The microphone went away, for example because of a call or an unplugged cable. */
  onMicLost: () => void = () => {};

  private ctx: AudioContext | null = null;
  private node: AudioWorkletNode | null = null;
  private stream: MediaStream | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private micOpenedAt = 0;
  private suppliedBlocks = 0;
  private capturing = false;
  private waiting: ((m: FromWorklet) => void) | null = null;
  mic: MicInfo | null = null;
  /** Goes up each time the microphone is opened. */
  opening = 0;

  constructor() {
    navigator.mediaDevices?.addEventListener('devicechange', () => this.onDevicesChanged());
  }

  get sampleRate(): number {
    return this.ctx?.sampleRate ?? 48000;
  }

  /** What the browser claims. Only an estimate, so it is reported but never used for lining up. */
  get reportedLatencyMs(): { base: number; output: number } {
    return {
      base: (this.ctx?.baseLatency ?? 0) * 1000,
      output: (this.ctx?.outputLatency ?? 0) * 1000,
    };
  }

  /** The browser's own figures while running. Logged to see whether they track the measured delay. */
  latencyNow(): { outputMs: number | null; inputMs: number | null } {
    const track = this.stream?.getAudioTracks()[0] as (MediaStreamTrack & { stats?: { latency?: number } }) | undefined;
    const input = track?.stats?.latency;
    return {
      outputMs: this.ctx ? Math.round(this.ctx.outputLatency * 10000) / 10 : null,
      inputMs: typeof input === 'number' ? Math.round(input * 10) / 10 : null,
    };
  }

  /** Must be called from a tap, because browsers block sound until then. */
  async start(): Promise<void> {
    if (!this.ctx) {
      const ctx = new AudioContext({ sampleRate: 48000, latencyHint: OUTPUT_BUFFER_SECONDS });
      try {
        await ctx.audioWorklet.addModule(workletUrl);
      } catch (e) {
        await ctx.close();
        throw new UserError(`The audio engine could not load. Reload the page and try again. (${String(e)})`);
      }
      const node = new AudioWorkletNode(ctx, 'tape', {
        numberOfInputs: 1,
        numberOfOutputs: 2,
        outputChannelCount: [1, 1],
        channelCount: 1,
        channelCountMode: 'explicit',
      });
      node.connect(ctx.destination, 0);
      node.connect(ctx.destination, 1);
      node.port.onmessage = (e: MessageEvent<FromWorklet>) => this.receive(e.data);
      this.ctx = ctx;
      this.node = node;
    }
    if (this.ctx.state !== 'running') await this.ctx.resume();
  }

  async openMic(deviceId: string | null): Promise<MicInfo> {
    if (!this.ctx || !this.node) throw new Error('start() first');
    if (this.mic && this.stream?.getAudioTracks()[0].readyState === 'live' && (!deviceId || deviceId === this.mic.deviceId)) {
      return this.mic;
    }
    this.closeMic();
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new UserError('This page cannot use the microphone. Open it in Chrome at an address starting with https.');
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          channelCount: { ideal: 1 },
        },
      });
    } catch (e) {
      throw new UserError(micProblem(e));
    }
    const track = stream.getAudioTracks()[0];
    const settings = track.getSettings();
    const processing: string[] = [];
    if (settings.echoCancellation) processing.push('echo cancellation');
    if (settings.noiseSuppression) processing.push('noise suppression');
    if (settings.autoGainControl) processing.push('automatic volume');
    track.addEventListener('ended', () => {
      if (this.stream === stream) this.onMicLost();
    });
    this.stream = stream;
    this.source = this.ctx.createMediaStreamSource(stream);
    this.source.connect(this.node);
    this.micOpenedAt = performance.now();
    this.opening++;
    this.mic = {
      label: track.label || 'Microphone',
      deviceId: settings.deviceId ?? '',
      processing,
      rate: settings.sampleRate ?? null,
    };
    return this.mic;
  }

  async settle(): Promise<void> {
    const left = this.micOpenedAt + SETTLE_MS - performance.now();
    if (left > 0) await new Promise((r) => setTimeout(r, left));
  }

  closeMic(): void {
    this.source?.disconnect();
    this.stream?.getTracks().forEach((t) => t.stop());
    this.source = null;
    this.stream = null;
    this.mic = null;
  }

  async devices(): Promise<{ inputs: MediaDeviceInfo[]; outputs: MediaDeviceInfo[] }> {
    const all = (await navigator.mediaDevices?.enumerateDevices?.()) ?? [];
    return {
      inputs: all.filter((d) => d.kind === 'audioinput'),
      outputs: all.filter((d) => d.kind === 'audiooutput'),
    };
  }

  setClick(click: ClickSettings): void {
    this.post({ type: 'click', click });
  }

  async calibrate(): Promise<CalibrationResult> {
    return measureDelay(await this.playAndCapture(makeTestSignal(this.sampleRate)), this.sampleRate);
  }

  async checkTone(): Promise<ToneReport> {
    return checkTone(await this.playAndCapture(makeTone(this.sampleRate)), this.sampleRate);
  }

  private async playAndCapture(signal: Float32Array): Promise<Float32Array> {
    const capture = new Float32Array(signal.length);
    const seconds = signal.length / this.sampleRate;
    const reply = this.next('probe', seconds * 1000 + FINISH_TIMEOUT_MS);
    this.post({ type: 'probe', signal, capture }, [signal.buffer, capture.buffer]);
    return (await reply).capture;
  }

  /** Records from `from` (negative for a count-in) until finishRecording(). */
  startRecording(from: number, delay: number): void {
    this.suppliedBlocks = 0;
    this.capturing = true;
    this.supplyBlocks(0);
    this.post({ type: 'trackBlocks', blocks: new Array(MAX_SECONDS / BLOCK_SECONDS).fill(null) });
    this.dropoutsAtStart = this.dropouts();
    this.post({ type: 'play', from, recordDelay: delay });
  }
  private dropoutsAtStart: number | null = null;

  async finishRecording(): Promise<Take> {
    const reply = this.next('take', FINISH_TIMEOUT_MS);
    this.post({ type: 'stop' });
    let m;
    try {
      m = await reply;
    } finally {
      this.capturing = false;
    }
    const audio = new Float32Array(m.end);
    const size = this.sampleRate * BLOCK_SECONDS;
    m.blocks.forEach((b, i) => {
      if (b && i * size < m.end) audio.set(b.subarray(0, Math.min(size, m.end - i * size)), i * size);
    });
    const now = this.dropouts();
    return {
      audio,
      start: Math.min(m.start, m.end),
      lostSamples: m.lost,
      dropouts: now === null || this.dropoutsAtStart === null ? null : now - this.dropoutsAtStart,
    };
  }

  play(audio: Float32Array): void {
    const size = this.sampleRate * BLOCK_SECONDS;
    const blocks: (Float32Array | null)[] = new Array(MAX_SECONDS / BLOCK_SECONDS).fill(null);
    for (let i = 0; i * size < audio.length; i++) {
      blocks[i] = new Float32Array(size);
      blocks[i]!.set(audio.subarray(i * size, (i + 1) * size));
    }
    this.post({ type: 'trackBlocks', blocks }, blocks.flatMap((b) => (b ? [b.buffer] : [])));
    this.post({ type: 'play', from: 0, recordDelay: null });
  }

  stop(): void {
    this.post({ type: 'stop' });
  }

  /** The browser's own total of missing sound. Logged to see whether it equals the shift in delay. */
  missingSound(): number | null {
    const c = this.ctx as (AudioContext & PlaybackCounters) | null;
    return c?.playbackStats?.underrunDuration ?? c?.playoutStats?.fallbackFramesDuration ?? null;
  }

  dropouts(): number | null {
    const c = this.ctx as (AudioContext & PlaybackCounters) | null;
    return c?.playbackStats?.underrunEvents ?? c?.playoutStats?.fallbackFramesEvents ?? null;
  }

  private receive(m: FromWorklet): void {
    if (m.type === 'status') {
      if (this.capturing) this.supplyBlocks(m.position);
      this.onStatus(m);
    } else {
      this.waiting?.(m);
    }
  }

  /** Keeps at least one spare block, ten seconds, ahead of the playhead. */
  private supplyBlocks(position: number): void {
    const size = this.sampleRate * BLOCK_SECONDS;
    const wanted = Math.min(MAX_SECONDS / BLOCK_SECONDS, Math.floor(Math.max(0, position) / size) + 2);
    while (this.suppliedBlocks < wanted) {
      // Writing to it here makes the phone set the memory aside now, not later on the audio thread.
      const data = new Float32Array(size).fill(0);
      this.post({ type: 'takeBlock', index: this.suppliedBlocks++, data }, [data.buffer]);
    }
  }

  private next<T extends 'take' | 'probe'>(type: T, timeoutMs: number): Promise<Extract<FromWorklet, { type: T }>> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting = null;
        reject(new UserError('The phone paused the sound part way through. Keep this page open on screen and try again.'));
      }, timeoutMs);
      this.waiting = (m) => {
        if (m.type !== type) return;
        clearTimeout(timer);
        this.waiting = null;
        resolve(m as Extract<FromWorklet, { type: T }>);
      };
    });
  }

  private post(m: ToWorklet, transfer: Transferable[] = []): void {
    this.node?.port.postMessage(m, transfer);
  }
}

function micProblem(e: unknown): string {
  const name = e instanceof DOMException ? e.name : '';
  if (name === 'NotAllowedError') {
    return 'Chrome does not have permission to use the microphone. Tap the icon beside the address, open Permissions, allow the microphone, then try again.';
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') {
    return 'That microphone is not available. Check it is plugged in, or choose another input.';
  }
  if (name === 'NotReadableError') {
    return 'Another app is using the microphone. Close it and try again.';
  }
  return `The microphone could not be opened. Reload the page and try again. (${String(e)})`;
}
