import type { mount, journey } from '../arms/view';
export type { PageFiles } from '../arms/journey';
type Bound<T> = T extends (engine: infer _E, ...args: infer A) => infer R ? (...args: A) => R : never;
export declare const createPlayer: Bound<typeof mount>;
export declare const createJourney: Bound<typeof journey>;
