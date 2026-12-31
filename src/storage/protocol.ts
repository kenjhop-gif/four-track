import type { MasterSettings, StripSettings } from '../audio/mixer-core';
import type { PendingTake, Song } from './songs';

export interface MixPart {
  file: string;
  strip: StripSettings;
  /** In samples, later if positive. */
  shift: number;
}

/** Everything the storage worker can do. Each runs to completion before the next begins. */
export interface StorageApi {
  list(): Song[];
  save(song: Song): void;
  /** Changes a few settings of a song that is not open, whatever else has happened to it. */
  update(id: string, change: Partial<Song>): void;
  remove(id: string): void;
  duplicate(id: string, name: string): Song;
  peaks(id: string, file: string): Float32Array;
  /** Audio in blocks of `size` samples, ready for the tape. */
  read(id: string, file: string, size: number): Float32Array[];
  takeStart(take: PendingTake): void;
  takeWrite(at: number, data: Float32Array): void;
  /** Merges the take with what the track held. The take is kept until takeClear(). */
  takeMerge(start: number, end: number, old: string | null): { file: string; length: number };
  takeClear(): void;
  /** Mixes tracks, with their effects, into one new file. Nothing else changes. */
  mix(id: string, to: number, parts: MixPart[], master: MasterSettings, limit: number): { file: string; length: number };
  /** Each makes files ready to save or share. They last until the next export or the next start. */
  exportMix(song: Song): File[];
  /** `quieter` is set if the tracks had to be turned down, all by the same amount, to fit. */
  exportTracks(song: Song): { files: File[]; quieter: boolean };
  exportSong(song: Song): File[];
  /** Adds the song in a song file as a new song. */
  importSong(file: File): Song;
  /** One track's audio as a WAV, without copying it. */
  sound(id: string, file: string): File;
  /** Checks settings that came from Drive, keeping the song's identity and file names. */
  readSettings(id: string, text: string): Song;
  /** Which of these files the song does not have on this device. */
  missing(id: string, files: string[]): string[];
  /**
   * Puts a song from Drive in place of the one here, if that is still as it was at `expected`.
   * null means there is none yet. Returns false, and changes nothing, if it has moved on.
   */
  adopt(song: Song, sounds: { file: string; data: Blob }[], expected: string | null): boolean;
  /** Deletes a song if it has not changed since `expected`. */
  removeIf(id: string, expected: string): boolean;
  /** A take left behind when the app closed, with how much of it was saved. */
  pending(): (PendingTake & { end: number }) | null;
}

/** `cancel` stops an export that is running. */
export type Request = { id: number; op: keyof StorageApi | 'cancel'; args: unknown[] };
export type Reply = { id: number; progress: number } | { id: number; ok: true; value: unknown } | { id: number; ok: false; name: string; message: string };
