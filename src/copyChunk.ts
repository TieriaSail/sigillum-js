// Keep a private snapshot and hand each attempt its own copy. Older miniapp
// runtimes without structuredClone support the JSON recording format.
export function copyChunk<T>(chunk: T): T {
  if (typeof structuredClone === 'function') return structuredClone(chunk);
  return JSON.parse(JSON.stringify(chunk)) as T;
}
