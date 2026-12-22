// Share session ownership across entry points and cache namespaces in this
// realm, even when the host has no Web Locks.
function shared<T extends Set<string> | WeakSet<object>>(name: string, fallback: T): () => T {
  // An import alone should not install any state on the host.
  return () => {
    try {
      const key = Symbol.for(name);
      const scope = globalThis as typeof globalThis & { [key]?: T };
      if (!scope[key]) Object.defineProperty(scope, key, { value: fallback });
      const existing = scope[key];
      if (existing instanceof fallback.constructor) return existing;
    } catch { /* hardened global */ }
    return fallback;
  };
}

const owners = shared('sigillum-js.session-replay-cache.owners', new Set<string>());
// Deletion could not be confirmed. Suppress replay in this realm even after
// the recorder is destroyed, without holding a Web Lock or retaining events.
export const unconfirmedDeletes = shared('sigillum-js.session-replay-cache.unconfirmed', new Set<string>());

// rrweb routes custom events and snapshots through module-level callbacks.
// Distinct SDK entry points can share the very same record function.
export const activeRecorders = shared('sigillum-js.rrweb.active', new WeakSet<object>());

export function inUse(id: string): boolean {
  return owners().has(id);
}

export interface CacheLease {
  ready: boolean | Promise<boolean>;
  release(): void;
}

// Never queue behind a live tab. A denied lock must not grant access to a
// different recorder's cache, even when the lock service itself fails.
export function claimCache(id: string): CacheLease {
  const active = owners();
  if (active.has(id)) return { ready: false, release() {} };
  active.add(id);
  let released = false;
  let unlock: (() => void) | undefined;
  const lease: CacheLease = {
    ready: true,
    release() {
      if (released) return;
      released = true;
      active.delete(id);
      unlock?.();
    },
  };
  try {
    const locks = typeof navigator !== 'undefined' && navigator.locks;
    if (!locks || typeof locks.request !== 'function') return lease;
    let decide!: (granted: boolean) => void;
    lease.ready = new Promise<boolean>(resolve => { decide = resolve; });
    const finish = (granted: boolean) => {
      lease.ready = granted;
      decide(granted);
    };
    const request = locks.request('sigillum-js.session-replay-cache:' + id,
      { mode: 'exclusive', ifAvailable: true }, lock => {
        if (!lock || released) {
          finish(false);
          return;
        }
        const held = new Promise<void>(resolve => { unlock = resolve; });
        finish(true);
        return held;
      });
    void request.catch(() => finish(false));
  } catch {
    lease.ready = false;
    unlock?.();
  }
  return lease;
}

// Eviction must respect the same ownership as recovery, including while
// final uploads and pending IndexedDB writes settle.
export async function evictInactive(
  rows: { id: string; sessionId?: string }[],
  ids: string[],
  remove: (keys: string[]) => Promise<void>,
): Promise<void> {
  const candidates = new Set(ids);
  const groups = new Map<string, string[]>();
  for (const row of rows) {
    if (!candidates.has(row.id)) continue;
    const id = row.sessionId || row.id;
    const keys = groups.get(id) ?? [];
    keys.push(row.id);
    groups.set(id, keys);
  }
  for (const [id, keys] of groups) {
    const lease = claimCache(id);
    try {
      if (await lease.ready) await remove(keys);
    } finally {
      lease.release();
    }
  }
}

// A session ID may be supplied by the application. Never copy it, user data
// or events into Web Storage. Only an opaque per-recording marker is shared.
export interface RecoveryGuard {
  sessionId: string;
  token: string;
}

export function createRecoveryGuard(sessionId: string): RecoveryGuard | undefined {
  try {
    const bytes = window.crypto.getRandomValues(new Uint8Array(16));
    const token = Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('');
    return { sessionId, token };
  } catch { return undefined; }
}

const prefix = 'sigillum-js.session-replay-cache.discard.';

export function markDiscard(guard: RecoveryGuard, unbound: boolean): void {
  try { window.localStorage.setItem(prefix + guard.token, unbound ? 'unbound' : 'discard'); }
  catch { /* The in-memory block still applies when storage is unavailable. */ }
}

export function forgetDiscard(guard: RecoveryGuard): void {
  try { window.localStorage.removeItem(prefix + guard.token); }
  catch { /* Cleanup or owner binding was already confirmed. */ }
}

// Early formats have no guard. Do not apply a mark to a different session,
// or delete anything if the rows have conflicting markers or a read fails.
export function recoveryDecision(
  id: string,
  rows: readonly { metadata?: { user?: { userId: string } }; recoveryGuard?: RecoveryGuard }[],
): { guard?: RecoveryGuard; action: 'allow' | 'skip' | 'discard' } {
  let guard: RecoveryGuard | undefined;
  let unguarded = false;
  for (const row of rows) {
    const current = row.recoveryGuard;
    if (current === undefined) {
      unguarded = true;
      continue;
    }
    if (!current || current.sessionId !== id || typeof current.token !== 'string' || !/^[0-9a-f]{32}$/.test(current.token) ||
        (guard && guard.token !== current.token)) {
      return { action: 'skip' };
    }
    guard = current;
  }
  if (!guard) return { action: 'allow' };
  if (unguarded) return { action: 'skip' };
  try {
    const value = window.localStorage.getItem(prefix + guard.token);
    if (value === null) return { guard, action: 'allow' };
    // A later write may have bound the prefix even if clearing the mark
    // failed. The caller still checks the owner of every row and event.
    if (value === 'unbound' && rows.some(row => row.metadata?.user?.userId)) {
      forgetDiscard(guard);
      return { guard, action: 'allow' };
    }
    if (value === 'discard' || value === 'unbound') return { guard, action: 'discard' };
  } catch { /* Defer recovery when disposition is unknown. */ }
  return { action: 'skip' };
}
