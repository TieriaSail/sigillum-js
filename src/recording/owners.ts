import type { SessionRecorder } from '../SessionRecorder';
import type { SessionRecorderOptions } from '../types';

type Callback = NonNullable<SessionRecorderOptions['onStatusChange']>;
type Observer = (previous: Callback | undefined, ...args: [] | Parameters<Callback>) => void;
type Group = { observers: Set<Observer>; notify: Callback; previous?: Callback };

type Ownership = {
  group?: Group;
  users?: { count: number; dispose?: () => void };
  automaticStop?: boolean;
};

// Each packaged entry has its own module scope. Keep these leases on the
// recorder that was injected, never on a global list or a particular entry.
const key = Symbol.for('sigillum-js/recording/owners/v1');
export function initializeOwners(recorder: SessionRecorder) {
  Object.defineProperty(recorder, key, { value: {} });
}

// Preserve same-entry behavior for an older injected recorder.
const legacy = new WeakMap<SessionRecorder, Ownership>();
function ownership(recorder: SessionRecorder): Ownership {
  // Vue may wrap nested objects. Read the unwrapped, non-configurable slot.
  const current: Ownership | undefined = Object.getOwnPropertyDescriptor(recorder, key)?.value;
  if (current) return current;
  let state = legacy.get(recorder);
  if (!state) {
    state = {};
    legacy.set(recorder, state);
  }
  return state;
}

// ID changes and resets have no corresponding public status callback.
export function refreshViews(recorder: SessionRecorder) {
  const group = ownership(recorder).group;
  if (!group) return;
  for (const read of [...group.observers]) {
    if (!group.observers.has(read)) continue;
    try { read(group.previous); } catch { /* independent view */ }
  }
}

function configuration(recorder: SessionRecorder) {
  return (recorder as unknown as { options: SessionRecorderOptions }).options;
}

export function releaseInitialHandler(recorder: SessionRecorder) {
  configuration(recorder).onStatusChange = undefined;
}

// An injected recorder may come from a different entry. Preserve the callback
// it already owns and never overwrite a later writer during cleanup.
export function observeStatus(recorder: SessionRecorder, observer: Observer) {
  const options = configuration(recorder);
  const state = ownership(recorder);
  let group = state.group;
  if (!group || options.onStatusChange !== group.notify) {
    const previous = options.onStatusChange;
    const observers = new Set<Observer>();
    // A listener can pause or stop synchronously. Drain any remaining
    // observers of the earlier transition before delivering the nested one.
    const pending: Array<() => void> = [];
    let cursor = 0;
    const notify: Callback = function (this: unknown, next, prev) {
      const outer = pending.length === 0;
      for (const read of observers) {
        pending.push(() => {
          if (!observers.has(read)) return;
          try { read(previous, next, prev); } catch { /* independent view */ }
        });
      }
      if (previous) pending.push(() => previous.call(this, next, prev));
      try {
        while (cursor < pending.length) {
          const deliver = pending[cursor++];
          deliver();
        }
      } finally {
        if (outer) pending.length = cursor = 0;
      }
    };
    group = { observers, previous, notify };
    options.onStatusChange = notify;
    state.group = group;
  }
  const active = group;
  active.observers.add(observer);
  return () => {
    if (!active.observers.delete(observer) || active.observers.size) return;
    if (state.group === active) delete state.group;
    if (options.onStatusChange === active.notify) options.onStatusChange = active.previous;
  };
}

// A component remount may restart the session stopped by the last owner.
// An explicit stop, pause or revoke must never grant that permission.
export function forgetAutoStop(recorder: SessionRecorder) { delete ownership(recorder).automaticStop; }

// Joining an existing owner must not undo a deliberate stop. A new
// React tree or plugin can opt into its normal first-mount behavior.
export function shouldStart(recorder: SessionRecorder, freshOwner: boolean) {
  const status = recorder.getStatus();
  const state = ownership(recorder);
  return status === 'idle' || (status === 'stopped' &&
    (state.automaticStop === true || (freshOwner && !state.users)));
}

// A Vue app owns disposal. Automatic component recordings share a stop lease.
export function retain(recorder: SessionRecorder, dispose?: () => void) {
  const state = ownership(recorder);
  const owners = state.users ??= { count: 0 };
  if (dispose) owners.dispose = dispose;
  owners.count++;
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    if (--owners.count) return;
    delete state.users;
    if (owners.dispose) owners.dispose();
    else if (recorder.getStatus() === 'recording' || recorder.getStatus() === 'paused') {
      state.automaticStop = true;
      recorder.stop().catch(() => {});
    }
  };
}
