export function check(condition: unknown): asserts condition {
  if (!condition) throw Error('Invalid projected replay');
}
export const valid = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;
export const id = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(v);

// File versions belong to Sigillum, independently of the upstream npm version.
export type Version = 1 | 2 | 3;
export const format = (v: unknown): v is Version => v === 1 || v === 2 || v === 3;
export const offset = (v: unknown): v is number => valid(v) && v <= 1000000;
