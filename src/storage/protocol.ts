import type { PendingTake, Song } from './songs';

/** Everything the storage worker can do. Each runs to completion before the next begins. */
export interface StorageApi {
  list(): Song[];
  save(song: Song): void;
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
  /** A take left behind when the app closed, with how much of it was saved. */
  pending(): (PendingTake & { end: number }) | null;
}

export type Request = { id: number; op: keyof StorageApi; args: unknown[] };
export type Reply = { id: number; ok: true; value: unknown } | { id: number; ok: false; name: string; message: string };
