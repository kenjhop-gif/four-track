import workletUrl from './tape.worklet.ts?worker&url';
import { BLOCK_SECONDS, MAX_SECONDS, TAKE_BLOCK_SECONDS } from './tape-core';
import type { ClickSettings, Loop, RecordOptions } from './tape-core';
import { TRACKS } from './messages';
import type { Blocks, FromWorklet, ToWorklet } from './messages';
import { makeTestSignal, measureDelay } from './calibration';
import type { CalibrationResult } from './calibration';
import { checkTone, makeTone } from './tone-check';
import type { ToneReport } from './tone-check';

export interface Take {
  /** First and one past the last recorded sample, as places on the tape. Both 0 if nothing was recorded. */
  start: number;
  end: number;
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
  /** Input level, then the level of each track. */
  peak: number;
  tracks: number[];
}

export interface TrackMix {
  level: number;
  pan: number;
  audible: boolean;
}

/** Receives each stretch of a recording as soon as it is complete. */
export type TakeSink = (index: number, data: Float32Array) => void;

/** An error whose message is written for the user. */
export class UserError extends Error {}

/**
 * Larger than the smallest the phone offers (5 ms). The app never plays the microphone back live,
 * so a longer delay costs nothing once it is measured, and the phone is less likely to miss a deadline.
 */
const OUTPUT_BUFFER_SECONDS = 0.04;

const FINISH_TIMEOUT_MS = 3000;
const PAUSED = 'The phone paused the sound part way through. Keep this page open on screen and try again.';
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
  /** Capture began, at this place on the tape. */
  onBegan: (at: number) => void = () => {};
  onDevicesChanged: () => void = () => {};
  /** The microphone went away, for example because of a call or an unplugged cable. */
  onMicLost: () => void = () => {};

  private ctx: AudioContext | null = null;
  private node: AudioWorkletNode | null = null;
  private stream: MediaStream | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private micOpenedAt = 0;
  private readonly strips: { level: GainNode; pan: StereoPannerNode }[] = [];
  private sink: TakeSink = () => {};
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
        numberOfOutputs: TRACKS + 1,
        outputChannelCount: new Array<number>(TRACKS + 1).fill(1),
        channelCount: 1,
        channelCountMode: 'explicit',
      });
      for (let t = 0; t < TRACKS; t++) {
        const level = new GainNode(ctx);
        const pan = new StereoPannerNode(ctx);
        node.connect(level, t).connect(pan).connect(ctx.destination);
        this.strips.push({ level, pan });
      }
      node.connect(ctx.destination, TRACKS);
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

  /** Names the current input and output together, because each pair has its own delay. */
  async describeDevices(): Promise<{ name: string; inputs: MediaDeviceInfo[] }> {
    const { inputs, outputs } = await this.devices();
    const out = outputs.find((d) => d.deviceId === 'default')?.label || outputs.map((d) => d.label).filter(Boolean).join(', ') || 'default output';
    return { name: `${this.mic?.label ?? 'Microphone'} with ${out}`, inputs };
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

  /**
   * Plays from `from` (negative for a count-in) and records until told to stop, or for one pass of
   * the loop. `sink` is given the audio in two-second stretches while recording runs, so it can be
   * saved as it arrives. `take` settles when the recording is complete.
   */
  startRecording(from: number, delay: number, track: number, sink: TakeSink, options: RecordOptions = {}): void {
    this.expectTake(options.at ?? from, sink);
    this.post({ type: 'play', from, record: { delay, track, ...options } });
  }

  /** Records without interrupting playback. `near` is about where the playhead is now. */
  punchIn(near: number, delay: number, track: number, sink: TakeSink, options: RecordOptions): void {
    this.expectTake(options.at ?? near - delay, sink);
    this.post({ type: 'punchIn', delay, track, ...options });
  }

  /** Ends the recording but not the playback. */
  punchOut(): Promise<Take> {
    this.post({ type: 'punchOut' });
    return this.finish();
  }

  finishRecording(): Promise<Take> {
    this.post({ type: 'stop' });
    return this.finish();
  }

  /** Lets the recorded track sound again. */
  release(): void {
    this.post({ type: 'release' });
  }

  setLoop(loop: Loop): void {
    this.post({ type: 'loop', loop });
  }

  take: Promise<Take> = new Promise(() => {});
  private settleTake: { done: (t: Take) => void; failed: (e: Error) => void } | null = null;
  private dropoutsAtStart: number | null = null;
  private recordingFrom = 0;
  private began = false;

  private expectTake(from: number, sink: TakeSink): void {
    this.sink = sink;
    this.recordingFrom = Math.max(0, from);
    this.began = false;
    this.suppliedBlocks = Math.floor(this.recordingFrom / (this.sampleRate * TAKE_BLOCK_SECONDS));
    this.capturing = true;
    this.supplyBlocks(this.recordingFrom);
    this.dropoutsAtStart = this.dropouts();
    this.take = new Promise((done, failed) => (this.settleTake = { done, failed }));
    // Whoever is waiting for the take handles this. It must not also count as unhandled.
    this.take.catch(() => {});
  }

  private finish(): Promise<Take> {
    const mine = this.settleTake;
    setTimeout(() => {
      if (this.settleTake !== mine || !mine) return;
      this.capturing = false;
      this.settleTake = null;
      mine.failed(new UserError(PAUSED));
    }, FINISH_TIMEOUT_MS);
    return this.take;
  }

  private takeDone(m: Extract<FromWorklet, { type: 'take' }>): void {
    const now = this.dropouts();
    this.capturing = false;
    this.settleTake?.done({
      start: Math.min(m.start, m.end),
      end: m.end,
      lostSamples: m.lost,
      dropouts: now === null || this.dropoutsAtStart === null ? null : now - this.dropoutsAtStart,
    });
    this.settleTake = null;
  }

  /** Gives the tape a track's audio in ten-second blocks. The memory is moved, not copied. */
  setTrack(track: number, blocks: Blocks): void {
    const all: Blocks = new Array(MAX_SECONDS / BLOCK_SECONDS).fill(null);
    blocks.forEach((b, i) => (all[i] = b));
    this.post({ type: 'track', track, blocks: all }, blocks.flatMap((b) => (b ? [b.buffer] : [])));
  }

  setOffset(track: number, samples: number): void {
    this.post({ type: 'offset', track, samples });
  }

  setMix(mix: TrackMix[]): void {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    mix.forEach((m, t) => {
      // A short glide, because a sudden change of level clicks.
      this.strips[t].level.gain.setTargetAtTime(m.audible ? m.level : 0, now, 0.01);
      this.strips[t].pan.pan.setTargetAtTime(m.pan, now, 0.01);
    });
  }

  play(from: number): void {
    this.post({ type: 'play', from, record: null });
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
      if (this.capturing) this.supplyBlocks(this.began ? m.position : this.recordingFrom);
      this.onStatus(m);
    } else if (m.type === 'takeBlock') {
      this.sink(m.index, m.data);
    } else if (m.type === 'began') {
      this.began = true;
      this.onBegan(m.at);
    } else if (m.type === 'take') {
      this.takeDone(m);
    } else {
      this.waiting?.(m);
    }
  }

  /** Keeps at least two spare blocks, four seconds, ahead of the playhead. */
  private supplyBlocks(position: number): void {
    const size = this.sampleRate * TAKE_BLOCK_SECONDS;
    const wanted = Math.min(MAX_SECONDS / TAKE_BLOCK_SECONDS, Math.floor(Math.max(0, position) / size) + 4);
    while (this.suppliedBlocks < wanted) {
      // Writing to it here makes the phone set the memory aside now, not later on the audio thread.
      const data = new Float32Array(size).fill(0);
      this.post({ type: 'takeMemory', index: this.suppliedBlocks++, data }, [data.buffer]);
    }
  }

  private next<T extends 'probe'>(type: T, timeoutMs: number): Promise<Extract<FromWorklet, { type: T }>> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting = null;
        reject(new UserError(PAUSED));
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
