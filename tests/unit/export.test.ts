import { describe, expect, it } from 'vitest';
import { MixerCore, NEUTRAL_MASTER, NEUTRAL_STRIP } from '../../src/audio/mixer-core';
import { renderMix } from '../../src/audio/render';
import { TapeCore } from '../../src/audio/tape-core';
import { encode24, findFloatAudio, wavHeader } from '../../src/audio/wav';
import { importSettings, safeName, songForExport, unusedName } from '../../src/storage/bundle';
import { newSong } from '../../src/storage/songs';
import { crc32, readZip, zipEnd, zipHeader } from '../../src/storage/zip';
import type { ZipEntry } from '../../src/storage/zip';

const RATE = 48000;
const text = (s: string) => new TextEncoder().encode(s);
function zip(files: [string, Uint8Array][]): Blob {
  const parts: Uint8Array[] = [];
  const entries: ZipEntry[] = [];
  let at = 0;
  const put = (d: Uint8Array) => { parts.push(d); at += d.length; };
  for (const [name, data] of files) {
    const e = { name, size: data.length, crc: crc32(data), at };
    entries.push(e);
    put(zipHeader(e));
    put(data);
  }
  put(zipEnd(entries, at));
  return new Blob(parts as BlobPart[]);
}

describe('zip', () => {
  it('uses the standard checksum', () => {
    expect(crc32(text('123456789'))).toBe(0xcbf43926);
    expect(crc32(text('6789'), crc32(text('12345')))).toBe(0xcbf43926);
  });
  it('reads back what it wrote', async () => {
    const z = await readZip(zip([['song.json', text('{}')], ['é.wav', text('sound')]]));
    expect([...z!.keys()]).toEqual(['song.json', 'é.wav']);
    expect(await z!.get('é.wav')!.data.text()).toBe('sound');
  });
  it('turns away damaged files at every length without failing', async () => {
    const whole = zip([['song.json', text('{}')]]);
    for (let n = 0; n < whole.size; n++) expect(await readZip(whole.slice(0, n))).toBeNull();
    const bytes = new Uint8Array(await whole.arrayBuffer());
    for (let i = 0; i < bytes.length; i++) {
      const bad = bytes.slice();
      bad[i] ^= 0xff;
      await readZip(new Blob([bad]));
    }
  });
});

describe('wav', () => {
  it('writes 24-bit samples with the channels side by side, and never wraps round', () => {
    const b = encode24([new Float32Array([0, 1, 2]), new Float32Array([-1, -0.5, -3])]);
    const read = (i: number) => ((b[i * 3] | (b[i * 3 + 1] << 8) | (b[i * 3 + 2] << 16)) << 8) >> 8;
    expect([0, 1, 2, 3, 4, 5].map(read)).toEqual([0, -8388607, 8388607, -4194303, 8388607, -8388607]);
  });
  it('finds its own audio and nothing else', () => {
    const h = wavHeader(RATE, 1, 10, 'float32');
    expect(findFloatAudio(h, 84, RATE)).toEqual({ from: 44, to: 84 });
    expect(findFloatAudio(h, 60, RATE)).toBeNull();
    expect(findFloatAudio(wavHeader(44100, 1, 10, 'float32'), 84, RATE)).toBeNull();
    expect(findFloatAudio(wavHeader(RATE, 1, 10, 'pcm24'), 84, RATE)).toBeNull();
    expect(findFloatAudio(h.slice(0, 30), 84, RATE)).toBeNull();
  });
});

describe('song files', () => {
  it('keep every setting', () => {
    const s = newSong('Tune');
    Object.assign(s, { speed: 0.75, background: '#8C3B2E', lines: '#FFFFFF', bookmark: 9, loop: { on: true, start: 5, end: 96000 } });
    s.click = { on: true, bpm: 97, beats: 3, countInBars: 2, level: 0.3 };
    s.master.echo.head = 4;
    s.master.reverb.pan = -0.4;
    Object.assign(s.tracks[2], { name: 'Bass', mute: true, solo: true, nudgeMs: -12, pan: 0.5, lo: 3, freq: 0.2, comp: 0.4, drive: 0.1, char: 0.9, reverb: 0.3, send: 0.6, level: 1.1, hpf: 0.2, mid: -4, hi: 6 });
    s.tracks[2].echo = { amount: 0.5, timeMs: 600, repeats: 7 };
    const back = importSettings(songForExport(s))!;
    const { id, updatedAt, ...rest } = back;
    const { id: was, updatedAt: _, ...before } = s;
    expect(rest).toEqual(before);
    expect(id).not.toBe(was);
    expect(updatedAt).toBeTruthy();
  });
  it('bring wild values into range, and drop what they do not know', () => {
    const s = newSong('A') as unknown as Record<string, any>;
    s.name = 'x'.repeat(500);
    s.speed = 1e9;
    s.background = 'url(https://example.com)';
    s.extra = 'hello';
    s.click.bpm = 'fast';
    s.loop = null;
    s.tracks[0].level = -5;
    s.tracks[0].echo = { amount: 7, timeMs: 1e12, repeats: 400 };
    s.tracks[1].pan = null;
    const back = importSettings(JSON.stringify(s))!;
    expect(back.name.length).toBe(60);
    expect(back).toMatchObject({ speed: 2, background: null, click: { bpm: 120 }, loop: { on: false } });
    expect('extra' in back).toBe(false);
    expect(back.tracks[0]).toMatchObject({ level: 0, echo: { amount: 1, timeMs: 1000, repeats: 10 } });
    expect(back.tracks[1].pan).toBe(0);
    s.tracks[0] = null;
    expect(() => importSettings(JSON.stringify(s))).not.toThrow();
    for (const bad of ['', 'null', '[]', '{"version":2}', '{"version":1,"id":"a","name":"b","tracks":[1,2,3]}']) expect(importSettings(bad)).toBeNull();
  });
  it('get names that every system accepts, and that are not taken', () => {
    expect(safeName(' ../a/b:c?. ')).toBe('a b c');
    expect(safeName('...')).toBe('Song');
    expect(unusedName('A', ['A', 'A (2)'])).toBe('A (3)');
    expect(unusedName('B', ['A'])).toBe('B');
  });
});

describe('the exported mix', () => {
  // Long enough to need more than one block of tape.
  const audio = new Float32Array(RATE * 23).map((_, i) => 0.6 * Math.sin(i * 0.031) + 0.2 * Math.sin(i * 0.3));
  const strip = { ...NEUTRAL_STRIP, pan: -0.5, drive: 0.3, reverb: 0.4, echo: { amount: 0.5, timeMs: 300, repeats: 3 } };
  it.each([[0.5, 700], [1, 0], [1.37, -900], [2, 2400]])('is what the app plays, at %sx speed', async (speed, shift) => {
    const core = new TapeCore(RATE, 1);
    const mixer = new MixerCore(RATE, 1);
    for (let b = 0; b < 3; b++) {
      const block = new Float32Array(RATE * 10);
      block.set(audio.subarray(b * RATE * 10, (b + 1) * RATE * 10));
      core.setTrackBlock(0, b, block);
    }
    core.setClick({ on: true, bpm: 120, beats: 4 });
    core.setSpeed(speed);
    core.setOffset(0, shift);
    mixer.set([strip], NEUTRAL_MASTER);
    mixer.snap();
    core.play(0);
    const track = [new Float32Array(128)];
    const [l, r, click] = [new Float32Array(128), new Float32Array(128), new Float32Array(128)];
    let worst = 0;
    let at = 0;
    let checked = 0;
    let spare: [Float32Array, Float32Array] = [new Float32Array(0), new Float32Array(0)];
    const frames = await renderMix(RATE, [{ length: audio.length, strip, shift, read: async (a, b) => audio.slice(a, b) }], NEUTRAL_MASTER, speed, (el, er) => {
      const join = (a: Float32Array, b: Float32Array) => { const o = new Float32Array(a.length + b.length); o.set(a); o.set(b, a.length); return o; };
      spare = [join(spare[0], el), join(spare[1], er)];
      let used = 0;
      for (; used + 128 <= spare[0].length; used += 128) {
        core.process(null, track, click);
        mixer.process(track, l, r);
        for (let i = 0; i < 128; i++) worst = Math.max(worst, Math.abs(l[i] - spare[0][used + i]), Math.abs(r[i] - spare[1][used + i]));
        checked += 128;
      }
      spare = [spare[0].slice(used), spare[1].slice(used)];
      at += el.length;
    });
    expect(frames).toBe(at);
    expect(checked).toBeGreaterThan((audio.length / speed) - 128);
    expect(frames).toBeGreaterThan((audio.length + shift) / speed);
    expect(worst).toBeLessThan(1e-4);
  });
});
