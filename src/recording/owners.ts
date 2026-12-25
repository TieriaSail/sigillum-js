import type { SessionRecorder } from '../SessionRecorder';
import type { SessionRecorderOptions } from '../types';

type Callback = NonNullable<SessionRecorderOptions['onStatusChange']>;
type Observer = (previous: Callback | undefined, ...args: Parameters<Callback>) => void;
type Group = { observers: Set<Observer>; notify: Callback; previous?: Callback };
const subscriptions = new WeakMap<SessionRecorder, Group>();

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
  let group = subscriptions.get(recorder);
  if (!group || options.onStatusChange !== group.notify) {
    const previous = options.onStatusChange;
    const observers = new Set<Observer>();
    const notify: Callback = function (this: unknown, next, prev) {
      const pending = [...observers];
      for (const read of pending) {
        if (!observers.has(read)) continue;
        try { read(previous, next, prev); } catch { /* independent view */ }
      }
      previous?.call(this, next, prev);
    };
    group = { observers, previous, notify };
    options.onStatusChange = notify;
    subscriptions.set(recorder, group);
  }
  const active = group;
  active.observers.add(observer);
  return () => {
    if (!active.observers.delete(observer) || active.observers.size) return;
    if (subscriptions.get(recorder) === active) subscriptions.delete(recorder);
    if (options.onStatusChange === active.notify) options.onStatusChange = active.previous;
  };
}

const users = new WeakMap<SessionRecorder, { count: number; dispose?: () => void }>();

// A Vue app owns disposal. Automatic component recordings share a stop lease.
export function retain(recorder: SessionRecorder, dispose?: () => void) {
  const owners = users.get(recorder) ?? { count: 0 };
  if (dispose) owners.dispose = dispose;
  users.set(recorder, owners);
  owners.count++;
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    if (--owners.count) return;
    users.delete(recorder);
    if (owners.dispose) owners.dispose();
    else if (recorder.getStatus() === 'recording' || recorder.getStatus() === 'paused') {
      recorder.stop().catch(() => {});
    }
  };
}
