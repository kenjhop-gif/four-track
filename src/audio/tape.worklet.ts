import { TapeCore } from './tape-core';
import { MixerCore } from './mixer-core';
import { TRACKS } from './messages';
import type { FromWorklet, ToWorklet } from './messages';

// The DOM type library does not describe the worklet's own global scope.
declare const sampleRate: number;
declare const registerProcessor: (name: string, ctor: unknown) => void;
declare const AudioWorkletProcessor: { new (): { readonly port: MessagePort } };

const UPDATES_PER_SECOND = 30;

class TapeProcessor extends AudioWorkletProcessor {
  private readonly core = new TapeCore(sampleRate, TRACKS);
  private readonly mixer = new MixerCore(sampleRate, TRACKS);
  private readonly trackOut: Float32Array[] = Array.from({ length: TRACKS }, () => new Float32Array(128));
  private capture: Float32Array | null = null;
  private sinceUpdate = 0;
  private wasPlaying = false;

  constructor() {
    super();
    this.port.onmessage = (e: MessageEvent<ToWorklet>) => this.receive(e.data);
  }

  private receive(m: ToWorklet): void {
    const core = this.core;
    switch (m.type) {
      case 'click':
        core.setClick(m.click);
        break;
      case 'play':
        core.play(m.from);
        if (m.record) core.record(m.record.delay, m.record.track, m.record);
        break;
      case 'punchIn':
        core.record(m.delay, m.track, m);
        break;
      case 'punchOut':
        core.punchOut();
        break;
      case 'release':
        core.release();
        break;
      case 'loop':
        core.setLoop(m.loop);
        break;
      case 'speed':
        core.setSpeed(m.speed);
        break;
      case 'mix':
        this.mixer.set(m.strips, m.master);
        if (m.fresh) this.mixer.snap();
        break;
      case 'stop':
        core.stop();
        break;
      case 'takeMemory':
        core.setTakeBlock(m.index, m.data);
        break;
      case 'track':
        for (let i = 0; i < m.blocks.length; i++) core.setTrackBlock(m.track, i, m.blocks[i]);
        break;
      case 'offset':
        core.setOffset(m.track, m.samples);
        break;
      case 'probe':
        this.capture = m.capture;
        core.probe(m.signal, m.capture);
        break;
    }
  }

  private send(m: FromWorklet, transfer: Transferable[] = []): void {
    this.port.postMessage(m, transfer);
  }

  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const core = this.core;
    const [mix, [click]] = outputs;
    // Browsers may one day use larger blocks than 128.
    if (this.trackOut[0].length !== click.length) for (let t = 0; t < TRACKS; t++) this.trackOut[t] = new Float32Array(click.length);
    core.process(inputs[0].length > 0 ? inputs[0][0] : null, this.trackOut, click);
    this.mixer.process(this.trackOut, mix[0], mix[1]);

    if (core.beganAt >= 0) {
      this.send({ type: 'began', at: core.beganAt });
      core.beganAt = -1;
    }
    if (core.doneBlock >= 0) {
      this.sendBlock(core.doneBlock);
      core.doneBlock = -1;
    }
    if (core.takeFinished) {
      core.takeFinished = false;
      this.sendTake();
    }
    if (core.probeFinished && this.capture) {
      core.probeFinished = false;
      this.send({ type: 'probe', capture: this.capture }, [this.capture.buffer]);
      this.capture = null;
    }

    this.sinceUpdate += click.length;
    if (this.sinceUpdate >= sampleRate / UPDATES_PER_SECOND || core.playing !== this.wasPlaying) {
      this.sinceUpdate = 0;
      this.wasPlaying = core.playing;
      this.send({
        type: 'status',
        position: core.position,
        playing: core.playing,
        recording: core.takeActive,
        peak: core.inputPeak,
        tracks: Array.from(this.mixer.peaks),
      });
      core.inputPeak = 0;
      this.mixer.peaks.fill(0);
    }
    return true;
  }

  /** Hands the memory itself back, so nothing is copied here. */
  private sendBlock(index: number): void {
    const data = this.core.getTakeBlock(index);
    if (!data) return;
    this.core.setTakeBlock(index, null);
    this.send({ type: 'takeBlock', index, data }, [data.buffer]);
  }

  /** Runs once, after the take is complete. */
  private sendTake(): void {
    const core = this.core;
    if (core.takeEnd > 0) this.sendBlock(Math.floor((core.takeEnd - 1) / core.takeBlockSize));
    for (let i = 0; i * core.takeBlockSize < core.maxLength; i++) core.setTakeBlock(i, null);
    this.send({ type: 'take', start: core.takeStart, end: core.takeEnd, lost: core.lostSamples });
  }
}

registerProcessor('tape', TapeProcessor);
