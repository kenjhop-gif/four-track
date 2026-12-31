import { Engine, UserError } from './audio/engine';
import type { Status, Take } from './audio/engine';
import type { CalibrationResult } from './audio/calibration';
import type { RecordOptions } from './audio/tape-core';
import { BLOCK_SECONDS, MAX_SECONDS, TAKE_BLOCK_SECONDS } from './audio/tape-core';
import { DEVICE } from './device';
import { prefs } from './prefs';
import { Store } from './store';
import { StorageError } from './storage/storage';
import type { Storage } from './storage/storage';
import { applyMerge, beatLength, defaultLoop, PEAK_STEP, RATE, replaceTrack, songLength, stripOf, TRACK_COUNT, undo } from './storage/songs';
import type { Song, Track } from './storage/songs';

export type Mode = 'idle' | 'busy' | 'playing' | 'recording';
export type MeasureReason = 'never' | 'changed';

const SAVE_DELAY_MS = 300;
const MAX_LENGTH = MAX_SECONDS * RATE;
/** Shorter than this is a slip of the finger, not a recording. */
const SHORTEST = RATE / 5;
export const SHORTEST_LOOP = RATE / 4;
const SESSION = crypto.randomUUID();

/** Everything the recorder screen does, without any of its appearance. */
export class Recorder {
  readonly engine = new Engine();
  readonly delays = new Store();

  song: Song | null = null;
  mode: Mode = 'idle';
  /** What is happening, in words. */
  status = '';
  armed = 0;
  /** Where the playhead is, in samples. */
  position = 0;
  peaks: Float32Array[] = [];
  /** The waveform of the recording in progress, and where it began. */
  live: { from: number; peaks: Float32Array } | null = null;
  device = '';
  inputs: MediaDeviceInfo[] = [];

  onChange: () => void = () => {};
  onTick: (s: Status) => void = () => {};
  /** Levels keep coming after the tape stops, while echoes fade. */
  onLevels: (s: Status) => void = () => {};
  onNotice: (id: string, text: string | null) => void = () => {};
  /** Asks whether to measure the delay before an overdub. Resolves false to stop and not record. */
  askToMeasure: (why: MeasureReason) => Promise<boolean> = async () => true;

  /** The file each tape track currently holds. */
  private loaded: (string | null)[] = new Array(TRACK_COUNT).fill(null);
  private saveTimer = 0;
  private wakeLock: WakeLockSentinel | null = null;
  private delayUsed = 0;
  /** Set from the end of a recording until it is safely in its song. */
  private saving: Promise<void> | null = null;
  /** Why the recording ended, when it was not the user's doing. */
  private why: string | null = null;
  /** True once nothing is waiting in the working copy, so a recording may reuse it. */
  private takeFree = false;
  /** The microphone opening for which the user chose to record without measuring again. */
  private accepted = '';
  /** Where the last playback started from. */
  private passFrom = 0;
  /** The song the mixer was last set up for. */
  private mixed: Song | null = null;
  /** Where recording will begin, while counting in or waiting for the loop. */
  beginsAt = 0;

  constructor(private readonly storage: Storage) {
    this.engine.onStatus = (s) => {
      this.tick(s);
      this.onLevels(s);
    };
    this.engine.onBegan = (at) => this.began(at);
    this.engine.onMicLost = () => {
      if (this.mode === 'recording') void this.stop('The microphone stopped, so the recording ended early. Everything up to then is saved.');
    };
    this.engine.onDevicesChanged = () => {
      if (this.engine.mic) this.engine.closeMic();
      if (this.mode === 'recording') void this.stop('Something was plugged in or unplugged, so the recording ended early. Everything up to then is saved.');
    };
  }

  /** True while changes to the tape would upset a recording that is running or being saved. */
  get locked(): boolean {
    return this.mode === 'recording' || this.mode === 'busy' || !!this.saving;
  }

  // ---- songs ----

  /** Close the previous song first. */
  async open(song: Song): Promise<void> {
    this.song = song;
    this.position = 0;
    this.peaks = song.tracks.map(() => new Float32Array(0));
    const empty = song.tracks.findIndex((t) => !t.file);
    this.armed = Math.max(0, empty);
    this.onChange();
    for (let t = 0; t < TRACK_COUNT; t++) await this.loadPeaks(t);
  }

  async close(): Promise<void> {
    if (this.mode === 'recording') await this.stop();
    if (this.mode === 'playing') this.pause();
    await this.saving;
    this.engine.closeMic();
    await this.saveNow();
    this.song = null;
  }

  /** Changes the song and saves shortly afterwards. */
  edit(change: (song: Song) => void): void {
    if (!this.song) return;
    change(this.song);
    this.song.updatedAt = new Date().toISOString();
    this.applyMix();
    clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => void this.saveNow(), SAVE_DELAY_MS);
    this.onChange();
  }

  editTrack(track: number, change: (t: Track) => void): void {
    this.edit((s) => change(s.tracks[track]));
  }

  async saveNow(): Promise<void> {
    clearTimeout(this.saveTimer);
    if (!this.song) return;
    try {
      await this.storage.save(structuredClone(this.song));
    } catch (e) {
      this.report(e);
    }
  }

  async clear(track: number): Promise<void> {
    this.edit((s) => replaceTrack(s, track, null, 0, `Cleared ${s.tracks[track].name}`));
    await this.loadPeaks(track);
    await this.saveNow();
  }

  async undo(): Promise<void> {
    if (!this.song || this.mode !== 'idle' || this.locked) return;
    let tracks: number[] = [];
    this.edit((s) => (tracks = undo(s)?.tracks.map((t) => t.track) ?? []));
    for (const t of tracks) await this.loadPeaks(t);
    await this.saveNow();
    this.position = Math.min(this.position, songLength(this.song));
    this.onChange();
  }

  /** Combines tracks into one. The sources go only once the result is saved. */
  async merge(from: number[], to: number): Promise<void> {
    const song = this.song;
    if (!song || this.mode !== 'idle' || this.locked) return;
    this.set('busy', 'Merging');
    try {
      const parts = from.map((i) => {
        const t = song.tracks[i];
        return { file: t.file!, strip: stripOf(song, i), shift: Math.round((t.nudgeMs / 1000) * RATE) };
      });
      const { file, length } = await this.storage.mix(song.id, to, parts, song.master, MAX_LENGTH);
      this.edit((s) => applyMerge(s, from, to, file, length));
      for (const t of new Set([...from, to])) await this.loadPeaks(t);
      await this.saveNow();
      this.onNotice('cleared', `The tracks are merged into ${song.tracks[to].name}. Tap Undo to separate them again.`);
    } catch (e) {
      this.report(e);
    }
    this.set('idle', '');
  }

  setSpeed(speed: number): void {
    if (!this.locked) this.edit((s) => (s.speed = speed));
  }

  /** Goes back to the nearest of the bookmark, the loop's start and the song's start. */
  toStart(): void {
    if (!this.song) return;
    const { bookmark, loop } = this.song;
    const places = [0, bookmark ?? 0, loop.on ? loop.start : 0];
    // While playing, a second press soon after the first goes further back.
    const slack = this.mode === 'playing' ? RATE / 2 : 0;
    this.seek(Math.max(...places.filter((p) => p < this.position - slack), 0));
  }

  /** Marks the playhead's place, or removes the mark if it is already there. Returns the new mark. */
  toggleBookmark(): number | null {
    if (!this.song) return null;
    const at = Math.max(0, Math.round(this.position));
    const { bookmark } = this.song;
    const next = bookmark !== null && Math.abs(bookmark - at) < RATE / 2 ? null : at;
    this.edit((s) => (s.bookmark = next));
    return next;
  }

  toggleClick(): void {
    if (this.locked) return;
    this.edit((s) => (s.click.on = !s.click.on));
  }

  toggleLoop(): void {
    if (this.locked || !this.song) return;
    this.edit((s) => {
      s.loop.on = !s.loop.on;
      if (s.loop.on && s.loop.end - s.loop.start < SHORTEST_LOOP) Object.assign(s.loop, defaultLoop(s, this.position, MAX_LENGTH));
    });
    // Past the end of the loop the tape would play on and never come back.
    if (this.song.loop.on && this.position >= this.song.loop.end) this.seek(this.song.loop.start);
  }

  /** Moves one end of the loop, keeping it at least a quarter of a second long. */
  setLoopEnd(which: 'start' | 'end', at: number): void {
    if (this.locked) return;
    this.edit(({ loop }) => {
      if (which === 'start') {
        loop.start = Math.min(Math.max(0, at), MAX_LENGTH - SHORTEST_LOOP);
        loop.end = Math.max(loop.end, loop.start + SHORTEST_LOOP);
      } else {
        loop.end = Math.min(MAX_LENGTH, Math.max(SHORTEST_LOOP, at));
        loop.start = Math.min(loop.start, loop.end - SHORTEST_LOOP);
      }
    });
    if (this.mode === 'playing' && this.song!.loop.on && this.position >= this.song!.loop.end) this.seek(this.song!.loop.start);
  }

  /** Puts a recording that was cut off by the app closing back into its song. */
  async recover(song: Song, take: { track: number; start: number; end: number }): Promise<void> {
    await this.keepTake(song, take.track, take.start, take.end);
  }

  private async keepTake(song: Song, track: number, start: number, end: number): Promise<void> {
    const merged = await this.storage.takeMerge(start, end, song.tracks[track].file);
    replaceTrack(song, track, merged.file, merged.length, `Recorded ${song.tracks[track].name}`);
    song.updatedAt = new Date().toISOString();
    await this.storage.save(structuredClone(song));
    // Only now is the recording safe in its song, so only now can the working copy go.
    await this.storage.takeClear();
    this.takeFree = true;
  }

  private async loadPeaks(track: number): Promise<void> {
    const song = this.song;
    if (!song) return;
    const file = song.tracks[track].file;
    try {
      const peaks = file ? await this.storage.peaks(song.id, file) : new Float32Array(0);
      if (this.song === song) this.peaks[track] = peaks;
    } catch (e) {
      this.report(e);
    }
    this.onChange();
  }

  // ---- transport ----

  /** The furthest place the playhead can be put. */
  private reach(song: Song): number {
    return Math.max(songLength(song), song.loop.on ? song.loop.end : 0);
  }

  seek(position: number): void {
    if (this.locked || !this.song) return;
    this.position = Math.round(Math.min(this.reach(this.song), Math.max(0, position)));
    if (this.mode === 'playing') {
      this.passFrom = this.position;
      this.engine.play(this.position);
    }
    this.onChange();
  }

  /** True if the song was left, or the app hidden, while something was getting ready. */
  private abandoned(song: Song): boolean {
    if (this.song === song && !document.hidden) return false;
    this.engine.closeMic();
    this.set('idle', '');
    return true;
  }

  async play(): Promise<void> {
    const song = this.song;
    if (this.mode !== 'idle' || !song) return;
    this.set('busy', 'Loading');
    try {
      await this.engine.start();
      await this.loadTape(song);
      if (this.abandoned(song)) return;
      const { on, start, end } = song.loop;
      if (on ? this.position >= end : this.position >= songLength(song)) this.position = on ? start : 0;
      this.passFrom = this.position;
      this.engine.play(this.position);
      this.set('playing', 'Playing');
    } catch (e) {
      this.fail(e);
    }
  }

  pause(): void {
    this.engine.stop();
    this.position = Math.max(0, this.position);
    this.set('idle', '');
  }

  /**
   * The record button. When stopped it starts a recording, after the count-in if there is one.
   * During playback it punches in, and during a recording it punches out and plays on.
   */
  async record(): Promise<void> {
    if (this.mode === 'recording') {
      // Before the first sample there is nothing to keep, so this cancels.
      if (this.live) void this.punchOut();
      else void this.stop();
      return;
    }
    if (this.mode === 'playing' && !this.saving) await this.punchIn();
    else if (this.mode === 'idle' && !this.saving) await this.recordFromStopped();
  }

  private async recordFromStopped(): Promise<void> {
    const song = this.song;
    if (!song) return;
    const { on, start } = song.loop;
    const at = on ? start : this.position;
    if (at >= MAX_LENGTH - SHORTEST) {
      this.onNotice('error', 'The song has reached its 6 minute limit. Go back to an earlier point to record.');
      return;
    }
    try {
      if (!(await this.getReady(song))) return;
      await this.loadTape(song);
      if (this.abandoned(song)) return;
      const { click } = song;
      // The bars before the recording play as they are, so the count-in also leads into a punch-in.
      const lead = click.on ? Math.round(click.countInBars * click.beats * beatLength(song)) : 0;
      this.engine.startRecording(at - lead, this.useDelay(song), this.armed, (i, data) => this.keep(i, data), { at });
      this.passFrom = at;
      this.recordingBegins(song, at);
    } catch (e) {
      this.fail(e);
    }
  }

  private async punchIn(): Promise<void> {
    const song = this.song!;
    if (!this.takeFree || !this.engine.mic || !this.delayIsReady) {
      // Getting ready takes the microphone and some seconds, so it cannot happen mid-song.
      const from = this.passFrom;
      this.pause();
      try {
        if (!(await this.getReady(song))) return;
      } catch (e) {
        this.fail(e);
        return;
      }
      this.set('idle', '');
      this.position = from;
      await this.play();
      this.onNotice('ready', 'The microphone is ready. Press Record again when you reach the part to replace.');
      return;
    }
    this.onNotice('ready', null);
    const options: RecordOptions = song.loop.on ? { at: song.loop.start } : { asHeard: true };
    const delay = this.useDelay(song);
    this.engine.punchIn(this.position - delay * song.speed, delay, this.armed, (i, data) => this.keep(i, data), options);
    this.recordingBegins(song, options.at ?? this.position);
    this.wakeLock ??= (await navigator.wakeLock?.request('screen').catch(() => null)) ?? null;
  }

  /** Opens the microphone and makes sure the delay is known. Resolves false if the user backed out. */
  private async getReady(song: Song): Promise<boolean> {
    this.onNotice('error', null);
    this.onNotice('dropout', null);
    this.onNotice('ready', null);
    // Starting a recording reuses the working copy, so one that is still waiting there must be dealt with first.
    this.takeFree = !(await this.storage.pending());
    if (!this.takeFree) {
      this.onNotice('error', 'An earlier recording has not been put into its song yet. Go back to the song list to keep or discard it, then record again.');
      return false;
    }
    if (this.song !== song || this.mode !== 'idle') return false;
    await this.prepareMic();
    if (this.abandoned(song)) return false;
    // Lining up only matters when there is something to line up with.
    const { click, loop } = song;
    const others = click.on || song.tracks.some((t, i) => t.file && (i !== this.armed || this.position > 0 || loop.on));
    if (others && !this.delayIsReady) {
      this.set('idle', '');
      if (!(await this.askToMeasure(this.delays.delay(this.device) ? 'changed' : 'never'))) return false;
      if (this.song !== song) return false;
      await this.prepareMic();
      if (!this.delayIsFresh) this.accepted = this.micKey;
    }
    this.wakeLock ??= (await navigator.wakeLock?.request('screen').catch(() => null)) ?? null;
    return !this.abandoned(song);
  }

  /** The delay for this recording, in samples. A shifted track is recorded shifted, so it plays back in time. */
  private useDelay(song: Song): number {
    const known = this.delays.delay(this.device);
    const { base, output } = this.engine.reportedLatencyMs;
    const ms = (known?.delayMs ?? base + output) - this.delays.nudge(this.device) + song.tracks[this.armed].nudgeMs / song.speed;
    this.delayUsed = (ms / 1000) * RATE;
    return this.delayUsed;
  }

  private keep(index: number, data: Float32Array): void {
    this.storage.takeWrite(index * TAKE_BLOCK_SECONDS * RATE, data).catch((e) => {
      this.report(e);
      if (this.mode === 'recording') void this.stop();
    });
  }

  private recordingBegins(song: Song, at: number): void {
    this.beginsAt = at;
    this.why = null;
    this.live = null;
    this.saving = null;
    const track = this.armed;
    this.set('recording', 'Get ready');
    // The end can come from a button, an interruption or the loop, and is handled in one place.
    void this.engine.take.then(
      (take) => (this.saving ??= this.finish(song, track, take)),
      () => (this.saving ??= this.finish(song, track, null)),
    );
  }

  /** The first sample is being captured. */
  private began(at: number): void {
    const song = this.song;
    if (!song || this.mode !== 'recording') return;
    this.live = { from: at, peaks: new Float32Array(Math.ceil(MAX_LENGTH / PEAK_STEP)) };
    this.takeFree = false;
    this.storage.takeStart({ songId: song.id, track: this.armed, start: at, startedAt: new Date().toISOString() }).catch((e) => {
      this.report(e);
      if (this.mode === 'recording') void this.stop();
    });
    this.status = 'Recording';
    this.onChange();
  }

  private async punchOut(): Promise<void> {
    this.set('playing', 'Saving');
    await this.engine.punchOut().catch(() => {});
    await this.saving;
  }

  async stop(why: string | null = null): Promise<void> {
    if (this.mode === 'playing') return this.pause();
    if (this.mode !== 'recording') return;
    this.why = why;
    this.set('busy', this.live ? 'Saving' : '');
    await this.engine.finishRecording().catch(() => {});
    await this.saving;
  }

  /** Puts a finished recording into its song. Playback may still be running. */
  private async finish(song: Song, track: number, take: Take | null): Promise<void> {
    if (this.mode === 'recording') this.set('playing', 'Saving');
    try {
      // Without a reply the sound stopped before the last moments arrived. Keep everything already saved.
      const range = take ?? (this.live && (await this.storage.pending())) ?? { start: 0, end: 0 };
      if (take?.dropouts) {
        this.onNotice('dropout', `The ${DEVICE} missed a little sound during that recording. Listen back, and if it sounds out of time, undo it and record again.`);
      }
      if (take?.lostSamples) this.onNotice('error', `The ${DEVICE} was too busy to keep all of that recording. Close other apps and try again.`);
      if (range.end - range.start < SHORTEST) {
        await this.storage.takeClear();
        this.takeFree = true;
        if (this.live) this.onNotice('error', this.why ?? 'That was too short to keep.');
        else this.position = this.beginsAt;
      } else {
        await this.keepTake(song, track, range.start, range.end);
        await this.loadPeaks(track);
        if (this.mode === 'playing') await this.loadTape(song);
        else this.position = Math.min(Math.max(0, this.position), this.reach(song));
        if (this.why) this.onNotice('error', this.why);
      }
    } catch (e) {
      this.report(e);
    }
    this.engine.release();
    this.live = null;
    this.saving = null;
    void this.wakeLock?.release();
    this.wakeLock = null;
    if (document.hidden) this.engine.closeMic();
    // `mode` can have changed while saving, if playback was stopped.
    if ((this.mode as Mode) === 'playing') this.set('playing', 'Playing');
    else this.set('idle', '');
  }

  // ---- delay ----

  /** True if nothing has happened since the last measurement that could change the delay. */
  get delayIsFresh(): boolean {
    const d = this.delays.delay(this.device);
    return !!d && d.session === SESSION && d.opening === this.engine.opening && !!this.engine.mic && (d.dropouts ?? 0) === (this.engine.dropouts() ?? 0);
  }

  private get micKey(): string {
    return `${this.device}|${this.engine.opening}|${this.engine.dropouts()}`;
  }

  /** Measured, or the user chose to go without. */
  private get delayIsReady(): boolean {
    return this.delayIsFresh || this.accepted === this.micKey;
  }

  async measure(progress: (text: string) => void): Promise<CalibrationResult> {
    this.set('busy', 'Measuring');
    try {
      await this.prepareMic(progress);
      progress('Listening. Hold the earpiece still.');
      const r = await this.engine.calibrate();
      if (r.ok) {
        this.delays.setDelay(this.device, {
          delayMs: r.delayMs, spreadMs: r.spreadMs, at: new Date().toISOString(),
          session: SESSION, opening: this.engine.opening, dropouts: this.engine.dropouts(),
        });
      }
      return r;
    } finally {
      this.set('idle', '');
    }
  }

  async setInput(id: string): Promise<void> {
    prefs.input = id;
    this.engine.closeMic();
  }

  private async prepareMic(progress: (text: string) => void = () => {}): Promise<void> {
    const say = (text: string) => {
      this.set('busy', text);
      progress(text);
    };
    say('Getting the microphone ready');
    await this.engine.start();
    let mic;
    try {
      mic = await this.engine.openMic(prefs.input || null);
    } catch (e) {
      // A chosen input that is no longer plugged in should not block recording.
      if (!prefs.input) throw e;
      mic = await this.engine.openMic(null);
      this.onNotice('input', `The input you chose is not available, so the ${DEVICE} picked another. You can change it in Settings.`);
    }
    const found = await this.engine.describeDevices();
    this.device = found.name;
    this.inputs = found.inputs;
    this.onNotice('processing', mic.processing.length
      ? `The ${DEVICE} kept ${mic.processing.join(' and ')} on, although the app asked for it to be off. This can damage music. Try another input in Settings.`
      : null);
    this.onNotice('bluetooth', /bluetooth|airpods|buds|hands-free/i.test(this.device)
      ? 'This looks like a Bluetooth device. Its delay keeps changing, so parts will not line up. Use wired headphones.'
      : null);
    await this.engine.settle();
  }

  // ---- internals ----

  private async loadTape(song: Song): Promise<void> {
    for (let t = 0; t < TRACK_COUNT; t++) {
      const file = song.tracks[t].file;
      if (this.loaded[t] === file) continue;
      this.engine.setTrack(t, file ? await this.storage.read(song.id, file, BLOCK_SECONDS * RATE) : []);
      this.loaded[t] = file;
    }
    this.applyMix(this.mixed !== song);
    this.mixed = song;
  }

  private applyMix(fresh = false): void {
    const song = this.song;
    if (!song) return;
    this.engine.setMix(song.tracks.map((_, i) => stripOf(song, i)), song.master, fresh);
    if (!this.locked || this.mode === 'busy') this.engine.setSpeed(song.speed);
    const { on, bpm, beats, level } = song.click;
    this.engine.setClick({ on, bpm, beats, level });
    if (!this.locked || this.mode === 'busy') this.engine.setLoop(song.loop);
    song.tracks.forEach((t, i) => this.engine.setOffset(i, (t.nudgeMs / 1000) * RATE));
  }

  private tick(s: Status): void {
    // A message sent just before the tape started still describes the old position.
    if (!this.song || !s.playing || (this.mode !== 'playing' && this.mode !== 'recording')) return;
    this.position = s.position;
    if (this.mode === 'recording' && this.live) {
      const at = Math.floor((s.position - this.delayUsed * this.song.speed - this.live.from) / PEAK_STEP);
      if (at >= 0 && at < this.live.peaks.length) {
        this.live.peaks[at] = Math.max(this.live.peaks[at], s.peak);
        if (at > 0 && !this.live.peaks[at - 1]) this.live.peaks[at - 1] = s.peak;
      }
      if (s.peak >= 0.99) this.onNotice('clip', 'That is too loud and is distorting. Move back from the microphone a little.');
      if (s.position >= MAX_LENGTH) void this.stop('The song reached its 6 minute limit.');
    }
    if (this.mode === 'playing' && !this.saving && s.position >= this.lastPlace(this.song, s.position)) {
      this.pause();
      this.position = 0;
      this.onChange();
    }
    this.onTick(s);
  }

  /** Where playback stops by itself. */
  private lastPlace(song: Song, position: number): number {
    if (song.loop.on && position < song.loop.end) return Infinity;
    // With nothing recorded yet, the metronome can run on its own.
    return songLength(song) || MAX_LENGTH;
  }

  private set(mode: Mode, status: string): void {
    this.mode = mode;
    this.status = status;
    this.onChange();
  }

  private fail(e: unknown): void {
    this.report(e);
    this.engine.closeMic();
    this.live = null;
    void this.wakeLock?.release();
    this.set('idle', '');
  }

  private report(e: unknown): void {
    this.onNotice('error', explain(e));
  }
}

export function explain(e: unknown): string {
  if (e instanceof UserError) return e.message;
  if (e instanceof StorageError && e.kind === 'UserError') return e.message;
  if (e instanceof StorageError && e.full) {
    return `The ${DEVICE} has run out of space. Everything saved so far is safe. Delete a song or free some space, then try again.`;
  }
  return `Something went wrong. Close the app, reopen it and try again. (${e instanceof Error ? e.message : String(e)})`;
}
