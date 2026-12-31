import { describe, expect, it } from 'vitest';
import { applyMerge, canMerge, defaultLoop, filesInUse, formatTime, isAudible, mergeTake, newSong, nextName, parseSong, peaksOf, PEAK_STEP, replaceTrack, snap, songLength, stripOf, undo } from '../../src/storage/songs';

describe('songs', () => {
  it('undo brings back what the track held, once', () => {
    const s = newSong('A');
    replaceTrack(s, 1, 'one.f32', 100, 'Recording');
    replaceTrack(s, 1, 'two.f32', 200, 'Recording');
    expect(songLength(s)).toBe(200);
    expect([...filesInUse(s)].sort()).toEqual(['one.f32', 'two.f32']);
    expect(undo(s)?.tracks[0].track).toBe(1);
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

  it('merges into one track, frees the others, and undo restores all of it', () => {
    const s = newSong('A');
    replaceTrack(s, 0, 'a.f32', 100, '');
    replaceTrack(s, 1, 'b.f32', 200, '');
    Object.assign(s.tracks[1], { level: 0.3, pan: -1, nudgeMs: 12, solo: true });
    const before = structuredClone(s.tracks);
    applyMerge(s, [0, 1], 2, 'm.f32', 212);
    expect(s.tracks.map((t) => t.file)).toEqual([null, null, 'm.f32', null]);
    expect(s.tracks[2]).toMatchObject({ level: 1, pan: 0, nudgeMs: 0, length: 212 });
    expect([...filesInUse(s)].sort()).toEqual(['a.f32', 'b.f32', 'm.f32']);
    undo(s);
    expect(s.tracks).toEqual(before);
  });

  it('merges into a track that is also a source', () => {
    const s = newSong('A');
    replaceTrack(s, 0, 'a.f32', 100, '');
    replaceTrack(s, 1, 'b.f32', 200, '');
    applyMerge(s, [0, 1], 0, 'm.f32', 200);
    expect(s.tracks.map((t) => t.file)).toEqual(['m.f32', null, null, null]);
    undo(s);
    expect(s.tracks.map((t) => t.file)).toEqual(['a.f32', 'b.f32', null, null]);
  });

  it('will not merge empty or muted tracks', () => {
    const s = newSong('A');
    expect(canMerge(s.tracks[0])).toBe(false);
    replaceTrack(s, 0, 'a.f32', 100, '');
    expect(canMerge(s.tracks[0])).toBe(true);
    s.tracks[0].mute = true;
    expect(canMerge(s.tracks[0])).toBe(false);
  });

  it('merging clears the effects, because they are in the audio, and undo restores them', () => {
    const s = newSong('A');
    replaceTrack(s, 0, 'a.f32', 100, '');
    replaceTrack(s, 1, 'b.f32', 200, '');
    Object.assign(s.tracks[0], { char: 0.7, reverb: 0.5, echo: { amount: 0.6, timeMs: 200, repeats: 5 } });
    const before = structuredClone(s.tracks);
    applyMerge(s, [0, 1], 0, 'm.f32', 200);
    expect(s.tracks[0]).toMatchObject({ char: 0, reverb: 0, echo: { amount: 0 } });
    undo(s);
    expect(s.tracks).toEqual(before);
  });

  it('gives songs from before the effects a clean sound', () => {
    const s = JSON.parse(JSON.stringify(newSong('A')));
    delete s.master;
    for (const t of s.tracks) for (const k of ['hpf', 'lo', 'mid', 'hi', 'freq', 'comp', 'drive', 'char', 'send']) delete t[k];
    const song = parseSong(JSON.stringify(s))!;
    expect(song.master.level).toBe(1);
    expect(stripOf(song, 0)).toMatchObject({ level: 0.8, comp: 0, lo: 0, audible: true });
  });

  it('still undoes a change saved by the first version', () => {
    const s = newSong('A') as unknown as Record<string, unknown>;
    s.undo = { label: 'Recorded Track 2', track: 1, file: 'old.f32', length: 5 };
    const song = parseSong(JSON.stringify(s))!;
    undo(song);
    expect(song.tracks[1]).toMatchObject({ file: 'old.f32', length: 5 });
  });

  it('snaps loops to beats when the metronome is on', () => {
    const s = newSong('A');
    expect(snap(s, 50000)).toBe(48000);
    s.click = { ...s.click, on: true, bpm: 90 };
    expect(snap(s, 50000)).toBe(64000);
    expect(defaultLoop(s, 200000, 48000 * 360)).toEqual({ start: 128000, end: 128000 * 5 });
  });
});
