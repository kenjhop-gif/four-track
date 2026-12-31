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
export function openStorage(): Client {
  const worker = new StorageWorker();
  const waiting = new Map<number, { resolve: (v: never) => void; reject: (e: Error) => void }>();
  let last = 0;
  worker.onmessage = (e: MessageEvent<Reply>) => {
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
  return new Proxy({} as Client, { get: (_, op) => (...args: unknown[]) => call(op as keyof StorageApi, args) });
}

export type Storage = Client;
