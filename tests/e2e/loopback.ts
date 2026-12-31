import type { Page } from '@playwright/test';

/** Routes the app's output back into its microphone after `seconds`, standing in for an earpiece held to the phone. */
export async function loopback(page: Page, seconds: number, jumpAt = 0): Promise<void> {
  await page.addInitScript(({ delaySeconds, jumpAt }) => {
    let context: AudioContext | null = null;
    const taps: AudioNode[] = [];
    const connect = AudioNode.prototype.connect as (...a: unknown[]) => unknown;
    AudioNode.prototype.connect = function (this: AudioNode, ...args: unknown[]) {
      if (args[0] instanceof AudioDestinationNode) {
        context = this.context as AudioContext;
        if (!taps.length) {
          const delay = new DelayNode(context, { maxDelayTime: 1, delayTime: delaySeconds });
          taps.push(delay);
          if (jumpAt) setTimeout(() => (delay.delayTime.value = delaySeconds + 0.04), jumpAt * 1000);
        }
        connect.call(this, taps[0], args[1]);
      }
      return connect.apply(this, args);
    } as typeof AudioNode.prototype.connect;
    navigator.mediaDevices.getUserMedia = async () => {
      const out = new MediaStreamAudioDestinationNode(context!, { channelCount: 1 });
      connect.call(taps[0], out);
      // A repeating burst of noise, standing in for someone playing. Off until __play is set.
      const player = new GainNode(context!, { gain: 0 });
      const buffer = new AudioBuffer({ length: 33600, sampleRate: 48000 });
      const data = buffer.getChannelData(0);
      for (let i = 0; i < 1500; i++) data[i] = (Math.sin(i * i * 0.0007) + Math.sin(i * 0.31)) * 0.3 * Math.exp(-i / 400);
      const loop = new AudioBufferSourceNode(context!, { buffer, loop: true });
      connect.call(loop, player);
      connect.call(player, out);
      loop.start();
      (window as unknown as { __play: (on: boolean) => void }).__play = (on) => (player.gain.value = on ? 1 : 0);
      return out.stream;
    };
  }, { delaySeconds: seconds, jumpAt });
}
