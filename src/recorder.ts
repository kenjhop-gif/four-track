import { Engine, UserError } from './audio/engine';
import type { Status } from './audio/engine';
import type { CalibrationResult } from './audio/calibration';
import { BLOCK_SECONDS, MAX_SECONDS, TAKE_BLOCK_SECONDS } from './audio/tape-core';
import { prefs } from './prefs';
import { Store } from './store';
import { StorageError } from './storage/storage';
import type { Storage } from './storage/storage';
import { isAudible, PEAK_STEP, RATE, replaceTrack, songLength, TRACK_COUNT, undo } from './storage/songs';
import type { Song, Track } from './storage/songs';

export type Mode = 'idle' | 'busy' | 'playing' | 'recording';
export type MeasureReason = 'never' | 'changed';

const SAVE_DELAY_MS = 300;
const MAX_LENGTH = MAX_SECONDS * RATE;
/** Shorter than this is a slip of the finger, not a recording. */
const SHORTEST = RATE / 5;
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
  onNotice: (id: string, text: string | null) => void = () => {};
  /** Asks whether to measure the delay before an overdub. Resolves false to stop and not record. */
  askToMeasure: (why: MeasureReason) => Promise<boolean> = async () => true;

  /** The file each tape track currently holds. */
  private loaded: (string | null)[] = new Array(TRACK_COUNT).fill(null);
  private saveTimer = 0;
  private wakeLock: WakeLockSentinel | null = null;
  private delayUsed = 0;
  private saving: Promise<void> | null = null;

  constructor(private readonly storage: Storage) {
    this.engine.onStatus = (s) => this.tick(s);
    this.engine.onMicLost = () => {
      if (this.mode === 'recording') void this.stop('The microphone stopped, so the recording ended early. Everything up to then is saved.');
    };
    this.engine.onDevicesChanged = () => {
      if (this.engine.mic) this.engine.closeMic();
      if (this.mode === 'recording') void this.stop('Something was plugged in or unplugged, so the recording ended early. Everything up to then is saved.');
    };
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
    await this.saving;
    if (this.mode === 'playing') this.pause();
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
    if (!this.song || this.mode !== 'idle') return;
    let track = -1;
    this.edit((s) => (track = undo(s)?.track ?? -1));
    if (track < 0) return;
    await this.loadPeaks(track);
    await this.saveNow();
    this.position = Math.min(this.position, songLength(this.song));
    this.onChange();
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

  seek(position: number): void {
    if (this.mode === 'recording' || this.mode === 'busy' || !this.song) return;
    this.position = Math.round(Math.min(songLength(this.song), Math.max(0, position)));
    if (this.mode === 'playing') this.engine.play(this.position);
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
      if (this.position >= songLength(song)) this.position = 0;
      this.engine.play(this.position);
      this.set('playing', 'Playing');
    } catch (e) {
      this.fail(e);
    }
  }

  pause(): void {
    this.engine.stop();
    this.set('idle', '');
  }

  async record(): Promise<void> {
    const song = this.song;
    if (this.mode !== 'idle' || !song) return;
    if (this.position >= MAX_LENGTH - SHORTEST) {
      this.onNotice('error', 'The song has reached its 6 minute limit. Go back to an earlier point to record.');
      return;
    }
    this.onNotice('error', null);
    this.onNotice('dropout', null);
    try {
      // Starting a recording reuses the working copy, so one that is still waiting there must be dealt with first.
      if (await this.storage.pending()) {
        this.onNotice('error', 'An earlier recording has not been put into its song yet. Go back to the song list to keep or discard it, then record again.');
        return;
      }
      if (this.song !== song || this.mode !== 'idle') return;
      await this.prepareMic();
      if (this.abandoned(song)) return;
      // Lining up only matters when there is something to line up with.
      const others = song.tracks.some((t, i) => t.file && (i !== this.armed || this.position > 0));
      const saved = this.delays.delay(this.device);
      if (others && !this.delayIsFresh) {
        this.set('idle', '');
        if (!(await this.askToMeasure(saved ? 'changed' : 'never'))) return;
        this.set('busy', 'Getting ready');
        await this.prepareMic();
      }
      await this.loadTape(song);
      if (this.abandoned(song)) return;
      this.wakeLock = (await navigator.wakeLock?.request('screen').catch(() => null)) ?? null;
      const known = this.delays.delay(this.device);
      const { base, output } = this.engine.reportedLatencyMs;
      const delayMs = (known?.delayMs ?? base + output) - this.delays.nudge(this.device);
      this.delayUsed = (delayMs / 1000) * RATE;
      const track = this.armed;
      await this.storage.takeStart({ songId: song.id, track, start: this.position, startedAt: new Date().toISOString() });
      if (this.abandoned(song)) {
        void this.wakeLock?.release();
        await this.storage.takeClear();
        return;
      }
      this.live = { from: this.position, peaks: new Float32Array(Math.ceil(MAX_LENGTH / PEAK_STEP)) };
      const size = TAKE_BLOCK_SECONDS * RATE;
      this.engine.startRecording(this.position, this.delayUsed, track, (index, data) => {
        this.storage.takeWrite(index * size, data).catch((e) => {
          this.report(e);
          if (this.mode === 'recording') void this.stop();
        });
      });
      this.set('recording', 'Recording');
    } catch (e) {
      this.fail(e);
    }
  }

  async stop(why: string | null = null): Promise<void> {
    if (this.mode === 'playing') return this.pause();
    const song = this.song;
    if (this.mode !== 'recording' || !song) return;
    this.saving = this.finish(song, why);
    await this.saving;
  }

  private async finish(song: Song, why: string | null): Promise<void> {
    const track = this.armed;
    this.set('busy', 'Saving');
    try {
      let range: { start: number; end: number };
      try {
        const take = await this.engine.finishRecording();
        range = take;
        if (take.dropouts) {
          this.onNotice('dropout', 'The phone missed a little sound during that recording. Listen back, and if it sounds out of time, undo it and record again.');
        }
        if (take.lostSamples) this.onNotice('error', 'The phone was too busy to keep all of that recording. Close other apps and try again.');
      } catch {
        // The sound stopped before the last moments arrived. Keep everything already saved.
        range = (await this.storage.pending()) ?? { start: 0, end: 0 };
      }
      if (range.end - range.start < SHORTEST) {
        await this.storage.takeClear();
        this.onNotice('error', why ?? 'That was too short to keep.');
      } else {
        await this.keepTake(song, track, range.start, range.end);
        await this.loadPeaks(track);
        this.position = Math.min(this.position, songLength(song));
        if (why) this.onNotice('error', why);
      }
    } catch (e) {
      this.report(e);
    }
    this.live = null;
    void this.wakeLock?.release();
    this.wakeLock = null;
    if (document.hidden) this.engine.closeMic();
    this.set('idle', '');
  }

  // ---- delay ----

  /** True if nothing has happened since the last measurement that could change the delay. */
  get delayIsFresh(): boolean {
    const d = this.delays.delay(this.device);
    return !!d && d.session === SESSION && d.opening === this.engine.opening && !!this.engine.mic && (d.dropouts ?? 0) === (this.engine.dropouts() ?? 0);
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
      this.onNotice('input', 'The input you chose is not available, so the phone picked another. You can change it in Settings.');
    }
    const found = await this.engine.describeDevices();
    this.device = found.name;
    this.inputs = found.inputs;
    this.onNotice('processing', mic.processing.length
      ? `The phone kept ${mic.processing.join(' and ')} on, although the app asked for it to be off. This can damage music. Try another input in Settings.`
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
    this.engine.setClick({ on: false, bpm: song.click.bpm, beats: song.click.beats });
    this.applyMix();
  }

  private applyMix(): void {
    const song = this.song;
    if (!song) return;
    this.engine.setMix(song.tracks.map((t, i) => ({ level: t.level, pan: t.pan, audible: isAudible(song, i) })));
    song.tracks.forEach((t, i) => this.engine.setOffset(i, (t.nudgeMs / 1000) * RATE));
  }

  private tick(s: Status): void {
    // A message sent just before the tape started still describes the old position.
    if (!this.song || !s.playing || (this.mode !== 'playing' && this.mode !== 'recording')) return;
    this.position = s.position;
    if (this.mode === 'recording' && this.live) {
      const at = Math.floor((s.position - this.delayUsed - this.live.from) / PEAK_STEP);
      if (at >= 0 && at < this.live.peaks.length) {
        this.live.peaks[at] = Math.max(this.live.peaks[at], s.peak);
        if (at > 0 && !this.live.peaks[at - 1]) this.live.peaks[at - 1] = s.peak;
      }
      if (s.peak >= 0.99) this.onNotice('clip', 'That is too loud and is distorting. Move back from the microphone a little.');
      if (s.position >= MAX_LENGTH) void this.stop('The song reached its 6 minute limit.');
    }
    if (this.mode === 'playing' && s.position >= songLength(this.song)) {
      this.pause();
      this.position = 0;
      this.onChange();
    }
    this.onTick(s);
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
  if (e instanceof StorageError && e.full) {
    return 'The phone has run out of space. Everything saved so far is safe. Delete a song or free some space, then try again.';
  }
  return `Something went wrong. Close the app, reopen it and try again. (${e instanceof Error ? e.message : String(e)})`;
}
