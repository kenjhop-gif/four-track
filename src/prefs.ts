import { AUTOMATIC, DEFAULT_BACKGROUND, parseHex } from './theme/colour';

/** App-wide choices. Songs are stored elsewhere. */
interface Saved {
  background: string;
  lines: string;
  input: string;
}

const KEY = 'four-track-app-v1';

class Prefs {
  private data: Saved = { background: DEFAULT_BACKGROUND, lines: AUTOMATIC, input: '' };

  constructor() {
    try {
      this.data = { ...this.data, ...(JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Saved>) };
    } catch {
      // Unreadable choices fall back to the defaults.
    }
  }
  get background(): string {
    return parseHex(this.data.background) ?? DEFAULT_BACKGROUND;
  }
  set background(hex: string) {
    this.data.background = hex;
    this.save();
  }
  get lines(): string {
    return parseHex(this.data.lines) ?? AUTOMATIC;
  }
  set lines(hex: string) {
    this.data.lines = hex;
    this.save();
  }
  get input(): string {
    return this.data.input;
  }
  set input(id: string) {
    this.data.input = id;
    this.save();
  }
  private save(): void {
    try {
      localStorage.setItem(KEY, JSON.stringify(this.data));
    } catch {
      // The choice still applies until the app closes.
    }
  }
}

export const prefs = new Prefs();
