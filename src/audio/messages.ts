import type { ClickSettings } from './tape-core';

export const TRACKS = 4;

export type Blocks = (Float32Array | null)[];

export type ToWorklet =
  | { type: 'click'; click: ClickSettings }
  | { type: 'play'; from: number; record: { delay: number; track: number } | null }
  | { type: 'stop' }
  | { type: 'takeMemory'; index: number; data: Float32Array }
  | { type: 'track'; track: number; blocks: Blocks }
  | { type: 'offset'; track: number; samples: number }
  | { type: 'probe'; signal: Float32Array; capture: Float32Array };

export type FromWorklet =
  | { type: 'status'; position: number; playing: boolean; recording: boolean; peak: number; tracks: number[] }
  | { type: 'takeBlock'; index: number; data: Float32Array }
  | { type: 'take'; start: number; end: number; lost: number }
  | { type: 'probe'; capture: Float32Array };
