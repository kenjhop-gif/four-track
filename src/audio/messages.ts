import type { ClickSettings } from './tape-core';

export type ToWorklet =
  | { type: 'click'; click: ClickSettings }
  | { type: 'play'; from: number; recordDelay: number | null }
  | { type: 'stop' }
  | { type: 'takeBlock'; index: number; data: Float32Array }
  | { type: 'trackBlocks'; blocks: (Float32Array | null)[] }
  | { type: 'probe'; signal: Float32Array; capture: Float32Array };

export type FromWorklet =
  | { type: 'status'; position: number; playing: boolean; recording: boolean; peak: number }
  | { type: 'take'; blocks: (Float32Array | null)[]; start: number; end: number; lost: number }
  | { type: 'probe'; capture: Float32Array };
