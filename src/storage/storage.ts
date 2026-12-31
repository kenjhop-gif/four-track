import StorageWorker from './storage.worker.ts?worker';
import type { Reply, Request, StorageApi } from './protocol';

type Client = { [K in keyof StorageApi]: (...a: Parameters<StorageApi[K]>) => Promise<ReturnType<StorageApi[K]>> };

export class StorageError extends Error {
  constructor(readonly kind: string, message: string) {
    super(message);
  }
  get full(): boolean {
    return this.kind === 'QuotaExceededError';
  }
}

/** Calls the storage worker as if it were local. Audio passed to takeWrite() is moved, not copied. */
export function openStorage(): Storage {
  const worker = new StorageWorker();
  const waiting = new Map<number, { resolve: (v: never) => void; reject: (e: Error) => void }>();
  let last = 0;
  worker.onmessage = (e: MessageEvent<Reply>) => {
    if ('progress' in e.data) {
      extra.onProgress(e.data.progress);
      return;
    }
    const w = waiting.get(e.data.id);
    waiting.delete(e.data.id);
    if (e.data.ok) w?.resolve(e.data.value as never);
    else w?.reject(new StorageError(e.data.name, e.data.message));
  };
  worker.onerror = (e) => {
    waiting.forEach((w) => w.reject(new StorageError('Worker', e.message)));
    waiting.clear();
  };
  const call = (op: keyof StorageApi, args: unknown[]) =>
    new Promise((resolve, reject) => {
      const id = ++last;
      waiting.set(id, { resolve, reject });
      const request: Request = { id, op, args };
      worker.postMessage(request, op === 'takeWrite' ? [(args[1] as Float32Array).buffer] : []);
    });
  const extra: Extra = { onProgress: () => {}, cancelExport: () => worker.postMessage({ id: 0, op: 'cancel', args: [] } satisfies Request) };
  return new Proxy(extra as Storage, { get: (_, op) => (op in extra ? extra[op as keyof Extra] : (...args: unknown[]) => call(op as keyof StorageApi, args)) });
}

interface Extra {
  /** How far an export has got, from 0 to 1. */
  onProgress: (done: number) => void;
  cancelExport(): void;
}
export type Storage = Client & Extra;
