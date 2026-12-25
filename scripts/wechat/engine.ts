// Internal ports, bound by reviewed build code. A recording cannot choose or load an engine.
import type { Event } from './arms/wire';

export type Values = Record<string, boolean | object[]>;
export type Group = { field: string; child: string; maxGroups: number; maxItems: number };
export type Plan = {
  flags: string[];
  listLengths: string[];
  map: object;
  surfaces?: import('./arms/surface').Kind[];
  groups?: Group[];
};
export type Action = 'tap' | 'longpress' | 'mark';

// Source receives only a private copy of the plan and approved structural values.
// open must not emit. start delivers meta then one synchronous or deferred baseline.
// Subsequent changes are synchronous. close can be called during delivery.
export type CaptureEngine = (
  map: object,
  receive: (event: unknown) => void,
) => {
  start(values: Values): void;
  update(delta: Values): void;
  action(kind: Action, timestamp: number): void;
  scrollView?(slot: number, top: number, timestamp: number): void;
  hide(): void;
  close(): void;
};

export type Controls = {
  seek(ms: number): void;
  play(): void;
  pause(): void;
  setSpeed(n: number): void;
  destroy(): void;
};

export type Clock = (
  events: Event[],
  sink: {
    reset(): void;
    event(e: Event): void;
    progress(ms: number, duration: number): void;
  },
) => Controls;
