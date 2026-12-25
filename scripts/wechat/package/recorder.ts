// Declaration entry. The JavaScript entry binds only the verified, isolated engine.
import type { bind } from '../arms/runtime';
export { createSegments } from '../arms/segments';
export type { Plan as TemplateMap } from '../engine';
export type { Event as ReplayEvent } from '../arms/wire';
export type { Box } from '../arms/surface';

export type RecorderOptions = Parameters<ReturnType<typeof bind>>[0];
export type Recorder = ReturnType<ReturnType<typeof bind>>;
export declare function createRecorder(options: RecorderOptions): Recorder;
export type { SurfaceStyle } from '../arms/layout';
