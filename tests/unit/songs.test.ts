import { describe, expect, it } from 'vitest';
import { filesInUse, formatTime, isAudible, mergeTake, newSong, nextName, parseSong, peaksOf, PEAK_STEP, replaceTrack, songLength, undo } from '../../src/storage/songs';

describe('songs', () => {
  it('undo brings back what the track held, once', () => {
    const s = newSong('A');
    replaceTrack(s, 1, 'one.f32', 100, 'Recording');
    replaceTrack(s, 1, 'two.f32', 200, 'Recording');
    expect(songLength(s)).toBe(200);
    expect([...filesInUse(s)].sort()).toEqual(['one.f32', 'two.f32']);
    expect(undo(s)?.track).toBe(1);
    expect(s.tracks[1]).toMatchObject({ file: 'one.f32', length: 100 });
    expect(undo(s)).toBeNull();
    expect([...filesInUse(s)]).toEqual(['one.f32']);
  });

  it('solo and mute decide what is heard', () => {
    const s = newSong('A');
    expect([0, 1, 2, 3].map((t) => isAudible(s, t))).toEqual([true, true, true, true]);
    s.tracks[2].solo = true;
    expect([0, 1, 2, 3].map((t) => isAudible(s, t))).toEqual([false, false, true, false]);
    s.tracks[2].mute = true;
    expect(isAudible(s, 2)).toBe(false);
  });

  it('replaces only the recorded section, without a jump at either join', () => {
    const old = new Float32Array(48000).fill(0.5);
    const out = mergeTake(old, new Float32Array(9600).fill(-0.5), 20000);
    expect(out.length).toBe(48000);
    expect([out[19999], out[20000 + 4800], out[29600]]).toEqual([0.5, -0.5, 0.5]);
    for (let i = 1; i < out.length; i++) expect(Math.abs(out[i] - out[i - 1])).toBeLessThan(0.01);
  });

  it('keeps the very first sound of a song, and extends a short track', () => {
    const out = mergeTake(new Float32Array(100), new Float32Array(5000).fill(1), 0);
    expect(out.length).toBe(5000);
    expect(out[0]).toBe(1);
  });

  it('rejects damaged songs and fills in missing settings', () => {
    expect(parseSong('{')).toBeNull();
    expect(parseSong('null')).toBeNull();
    expect(parseSong('{"version":1,"id":"x","name":"y","tracks":[]}')).toBeNull();
    const s = newSong('A') as unknown as Record<string, unknown>;
    delete s.undo;
    delete s.click;
    expect(parseSong(JSON.stringify(s))).toMatchObject({ undo: null, click: { bpm: 120 } });
  });

  it('names, times and peaks', () => {
    expect(nextName(['Song 2'])).toBe('Song 3');
    expect(formatTime(48000 * 75.25, true)).toBe('1:15.2');
    expect(peaksOf(new Float32Array(PEAK_STEP + 1).fill(-0.25))).toEqual(new Float32Array([0.25, 0.25]));
  });
});
