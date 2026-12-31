import type { Entry } from './timing-log';

export interface SavedDelay {
  delayMs: number;
  spreadMs: number;
  at: string;
  session: string;
  /** The chirps disagreed, so this is only good enough for finding out why. */
  rough?: boolean;
  /** Which opening of the microphone it was measured on. Reopening can change the delay by over 10 ms. */
  opening?: number;
  /** Dropouts counted so far when it was measured. Each later one may shift the delay. */
  dropouts?: number | null;
}

interface Saved {
  delays: Record<string, SavedDelay>;
  nudges: Record<string, number>;
  log: Entry[];
  /** Replaces keepMicOpen, which was off by default and is ignored if saved. */
  micStaysOn: boolean;
}

const KEY = 'four-track-timing-v1';

export class Store {
  private data: Saved = { delays: {}, nudges: {}, log: [], micStaysOn: true };

  constructor() {
    try {
      const raw = localStorage.getItem(KEY);
      if (raw) this.data = { ...this.data, ...(JSON.parse(raw) as Partial<Saved>) };
    } catch {
      // Unreadable data only means starting without earlier results.
    }
  }

  get log(): readonly Entry[] {
    return this.data.log;
  }
  get micStaysOn(): boolean {
    return this.data.micStaysOn;
  }
  set micStaysOn(on: boolean) {
    this.data.micStaysOn = on;
    this.save();
  }
  delay(device: string): SavedDelay | null {
    return this.data.delays[device] ?? null;
  }
  setDelay(device: string, delay: SavedDelay): void {
    this.data.delays[device] = delay;
    this.save();
  }
  nudge(device: string): number {
    return this.data.nudges[device] ?? 0;
  }
  setNudge(device: string, ms: number): void {
    this.data.nudges[device] = ms;
    this.save();
  }
  add(entry: Entry): void {
    this.data.log = [...this.data.log, entry].slice(-200);
    this.save();
  }
  clearLog(): void {
    this.data.log = [];
    this.save();
  }
  private save(): void {
    try {
      localStorage.setItem(KEY, JSON.stringify(this.data));
    } catch {
      // Storage can be blocked. The test still works; results just will not outlive the page.
    }
  }
}
