// Isolated compiler fixture. Only explicitly selected top-level visibility flags
// are supported. No runtime registration, template expressions or serialization.
type State = 'initial' | 'patch' | 'gap' | 'closed';
type Projection = { state: 'closed' | 'gap' } |
  { state: 'initial' | 'patch'; flags: Readonly<Record<string, boolean>> };

export function createFlagProjection(permitted: () => boolean, ...fields: string[]) {
  let state: State = 'initial';
  let busy = false;
  const reserved = new Set(['__proto__', 'prototype', 'constructor']);
  if (!fields.length || fields.length > 32 || new Set(fields).size !== fields.length ||
      fields.some(key => typeof key !== 'string' || !/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(key) ||
        reserved.has(key))) state = 'closed';

  function close(): Projection {
    state = 'closed';
    return { state };
  }
  function gap(): Projection {
    if (state === 'closed') return close();
    state = 'gap';
    return { state };
  }
  function live() {
    if (state === 'gap' || state === 'closed') return false;
    if (permitted() !== true) close();
    return state === 'initial' || state === 'patch';
  }
  function capture(kind: 'initial' | 'patch', source: () => unknown): Projection {
    if (state === 'closed') return close();
    // Never synthesize an initial frame from a late patch. A gap ends this stream.
    if (busy || state === 'gap' || kind !== state) return gap();
    busy = true;
    try {
      if (!live()) return gap();
      const data = source();
      if (!data || typeof data !== 'object' || !live() || Array.isArray(data)) return gap();
      const flags: Record<string, boolean> = Object.create(null);
      for (const key of fields) {
        if (!live()) return gap();
        const property = Object.getOwnPropertyDescriptor(data, key);
        if (!property && kind === 'patch') continue;
        if (!property || !Object.prototype.hasOwnProperty.call(property, 'value') ||
            typeof property.value !== 'boolean') return gap();
        flags[key] = property.value;
      }
      if (!live()) return gap();
      state = 'patch';
      return { state: kind, flags: Object.freeze(flags) };
    } catch {
      return close();
    } finally {
      busy = false;
    }
  }
  return { capture, close };
}
