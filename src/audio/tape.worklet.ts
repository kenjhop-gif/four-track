import { TapeCore } from './tape-core';
import type { FromWorklet, ToWorklet } from './messages';

// The DOM type library does not describe the worklet's own global scope.
declare const sampleRate: number;
declare const registerProcessor: (name: string, ctor: unknown) => void;
declare const AudioWorkletProcessor: { new (): { readonly port: MessagePort } };

const UPDATES_PER_SECOND = 30;

class TapeProcessor extends AudioWorkletProcessor {
  private readonly core = new TapeCore(sampleRate);
  private readonly trackOut: Float32Array[] = [new Float32Array(0)];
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
        if (m.recordDelay !== null) core.record(m.recordDelay);
        break;
      case 'stop':
        core.stop();
        break;
      case 'takeBlock':
        core.setTakeBlock(m.index, m.data);
        break;
      case 'trackBlocks':
        for (let i = 0; i < m.blocks.length; i++) core.setTrackBlock(0, i, m.blocks[i]);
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
    const click = outputs[1][0];
    this.trackOut[0] = outputs[0][0];
    core.process(inputs[0].length > 0 ? inputs[0][0] : null, this.trackOut, click);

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
      });
      core.inputPeak = 0;
    }
    return true;
  }

  /** Runs once, after the take is complete. Hands the memory back rather than copying it. */
  private sendTake(): void {
    const core = this.core;
    const blocks: (Float32Array | null)[] = [];
    const transfer: Transferable[] = [];
    for (let i = 0; i * core.blockSize < core.maxLength; i++) {
      const block = core.getTakeBlock(i);
      blocks.push(block);
      if (block) transfer.push(block.buffer);
      core.setTakeBlock(i, null);
    }
    this.send({ type: 'take', blocks, start: core.takeStart, end: core.takeEnd, lost: core.lostSamples }, transfer);
  }
}

registerProcessor('tape', TapeProcessor);
