import { expect } from '@playwright/test';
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

export const state = (page: Page) => page.locator('.state');
export const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' });

export async function newSong(page: Page): Promise<void> {
  await page.goto('./');
  await button(page, 'New song').click();
  await expect(page.locator('.track')).toHaveCount(4);
}

/** Reads a song straight from storage, as audio. */
export async function savedTracks(page: Page): Promise<(number[] | null)[]> {
  return page.evaluate(async () => {
    const songs = await (await navigator.storage.getDirectory()).getDirectoryHandle('songs');
    for await (const dir of songs.values()) {
      const d = dir as FileSystemDirectoryHandle;
      const song = JSON.parse(await (await (await d.getFileHandle('song.json')).getFile()).text());
      return Promise.all(song.tracks.map(async (t: { file: string | null }) =>
        t.file ? Array.from(new Float32Array(await (await (await d.getFileHandle(t.file)).getFile()).arrayBuffer())) : null));
    }
    return [];
  });
}

export const play = (page: Page, on: boolean) => page.evaluate((v) => (window as unknown as { __play: (on: boolean) => void }).__play(v), on);

/** Fills the open song's tracks with steady tones, then opens it again. */
export async function putTracks(page: Page, tones: { seconds: number; freq: number; level: number; /** Silent after this. */ until?: number }[]): Promise<void> {
  await page.goBack();
  await expect(page.locator('.song')).toHaveCount(1);
  await page.evaluate(async (tones) => {
    const songs = await (await navigator.storage.getDirectory()).getDirectoryHandle('songs');
    for await (const dir of songs.values()) {
      const d = dir as FileSystemDirectoryHandle;
      const file = await d.getFileHandle('song.json');
      const song = JSON.parse(await (await file.getFile()).text());
      for (const [t, { seconds, freq, level, until = seconds }] of tones.entries()) {
        const audio = new Float32Array(48000 * seconds).map((_, i) => (i >= until * 48000 ? 0 : level) * Math.sin((2 * Math.PI * freq * i) / 48000));
        const out = await (await d.getFileHandle(`tone${t}.f32`, { create: true })).createWritable();
        await out.write(audio);
        await out.close();
        Object.assign(song.tracks[t], { file: `tone${t}.f32`, length: audio.length });
      }
      const out = await file.createWritable();
      await out.write(JSON.stringify(song));
      await out.close();
    }
  }, tones);
  await page.reload();
  await page.locator('.song').click();
  await expect(page.locator('.lane-word').first()).toHaveText('');
}
