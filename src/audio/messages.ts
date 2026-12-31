import type { ClickSettings, Loop, RecordOptions } from './tape-core';

import type { MasterSettings, StripSettings } from './mixer-core';

export const TRACKS = 4;

export type Blocks = (Float32Array | null)[];

export type ToWorklet =
  | { type: 'click'; click: ClickSettings }
  | { type: 'play'; from: number; record: ({ delay: number; track: number } & RecordOptions) | null }
  /** Starts a take without disturbing playback. */
  | ({ type: 'punchIn'; delay: number; track: number } & RecordOptions)
  | { type: 'punchOut' }
  | { type: 'release' }
  | { type: 'loop'; loop: Loop }
  | { type: 'speed'; speed: number }
  /** `fresh` jumps straight there and silences old echoes, for a different song. */
  | { type: 'mix'; strips: StripSettings[]; master: MasterSettings; fresh: boolean }
  | { type: 'stop' }
  | { type: 'takeMemory'; index: number; data: Float32Array }
  | { type: 'track'; track: number; blocks: Blocks }
  | { type: 'offset'; track: number; samples: number }
  | { type: 'probe'; signal: Float32Array; capture: Float32Array };

export type FromWorklet =
  | { type: 'status'; position: number; playing: boolean; recording: boolean; peak: number; tracks: number[] }
  /** Capture has reached its first sample, at this place on the tape. */
  | { type: 'began'; at: number }
  | { type: 'takeBlock'; index: number; data: Float32Array }
  | { type: 'take'; start: number; end: number; lost: number }
  | { type: 'probe'; capture: Float32Array };
