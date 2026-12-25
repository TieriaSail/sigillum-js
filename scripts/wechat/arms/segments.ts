import { revocableWrite } from '../../../src/observation/revocableWrite';
import {
  check,
  decode,
  format,
  type Version,
  id,
  json,
  project,
  reduce,
  snapshot,
  valid,
  type Event,
  type Node,
} from './wire';

type Segment = { index: number; bytes: string; sha256: string };
type Queue = { key: string; next: number; pending: Segment[] };
type Ack = {
  recordingId: string;
  scope: string;
  identityEpoch: number;
  policyVersion: string;
  index: number;
  sha256: string;
  durable: true;
  status: 'accepted' | 'duplicate';
};
type Options = {
  version?: Version;
  scope: string;
  identityEpoch: number;
  policyVersion: string;
  recordingId: string;
  storage: {
    read(key: string): string | null;
    replace(key: string, previous: string | null, next: string): boolean;
  };
  permitted: () => boolean;
  sha256: (bytes: string) => string;
  batchSize?: number;
  intervalMs?: number;
};
const deleted = '{"deleted":true}';
const limit = 262144;

// Host-side single writer. The recorder has no storage or network dependency.
// One grant and one recording per key. A reopened queue may only drain.
export function createSegments(options: Options) {
  const {
    version = 1,
    scope,
    identityEpoch,
    policyVersion,
    recordingId,
    storage,
    permitted,
    sha256,
    batchSize = 50,
    intervalMs = 10000,
  } = options;
  check(
    format(version) &&
      id(scope) &&
      valid(identityEpoch) &&
      id(policyVersion) &&
      id(recordingId) &&
      valid(batchSize) &&
      batchSize > 0 &&
      batchSize <= 2048 &&
      valid(intervalMs) &&
      intervalMs > 0,
  );
  const key = json(['sigillum-visual-1', scope, identityEpoch, policyVersion, recordingId]);
  let raw: string | null = null,
    queue: Queue = { key, next: 0, pending: [] };
  let admitted = false,
    active = true,
    busy = false,
    state: 'new' | 'baseline' | 'recording' | 'drain' | 'gap' = 'new';
  let tree: Node[] | undefined;
  let top: number | undefined;
  let batch: Event[] = [],
    size = 0,
    last = 0;
  const writes = revocableWrite(() => {
    try {
      const old = storage.read(key);
      return old === deleted || storage.replace(key, old, deleted) === true;
    } catch {
      return false;
    }
  });

  function clear() {
    active = false;
    tree = undefined;
    raw = null;
    batch = [];
    queue.pending = [];
  }
  function erase() {
    clear();
    return admitted && writes.erase();
  }
  function allowed() {
    if (!active) return false;
    try {
      if (permitted() === true && active) {
        admitted = true;
        return true;
      }
    } catch {
      /* revoke */
    }
    if (active) erase();
    return false;
  }
  function run<T>(fn: () => T): T | undefined {
    if (busy || !active) return;
    busy = true;
    try {
      if (!allowed()) return;
      const result = fn();
      return allowed() ? result : undefined;
    } catch {
      state = 'gap';
      tree = undefined;
      batch = [];
      return;
    } finally {
      busy = false;
    }
  }
  function digest(bytes: string) {
    const value = sha256(bytes);
    check(typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) && allowed());
    return value;
  }
  function save(next: Queue) {
    const bytes = json(next);
    check(bytes.length <= 1048576 && next.pending.length <= 32 && valid(next.next) && allowed());
    check(writes.write(() => storage.replace(key, raw, bytes) === true) && allowed());
    raw = bytes;
    queue = next;
  }
  function flush() {
    if (!batch.length) return true;
    check(batch.length >= 2 && state !== 'baseline' && state !== 'gap');
    const index = queue.next;
    const bytes = json({ version, recordingId, index, events: batch });
    check(bytes.length <= limit && queue.pending.length < 32);
    const item = { index, bytes, sha256: digest(bytes) };
    save({ key, next: index + 1, pending: [...queue.pending, item] });
    batch = [];
    size = 0;
    return true;
  }
  function add(e: Event) {
    batch.push(e);
    size += json(e).length + 1;
  }
  function emit(event: Event) {
    return (
      run(() => {
        const e = project(event, event.timestamp, version);
        check(e.timestamp >= last);
        last = e.timestamp;
        if (state === 'new') {
          check(e.type === 4 && !e.data.viewEnd);
          state = 'baseline';
        } else if (state === 'baseline') {
          check(e.type === 2 && batch[0].timestamp === last);
          state = 'recording';
        } else {
          check(state === 'recording' && tree && (e.type !== 4 || e.data.viewEnd));
          if (
            batch.length &&
            (e.type === 2 || size + json(e).length + 512 > limit || last - batch[0].timestamp >= intervalMs)
          )
            flush();
          if (!batch.length) {
            add({ timestamp: last, type: 4, data: { route: 'index' } });
            if (e.type !== 2) add(snapshot(tree, last, top));
          }
        }
        if (e.type === 2) top = e.data.scrollTop;
        if (e.type === 3 && e.data.source === 1) top = e.data.scrollTop;
        tree = reduce(tree, e);
        add(e);
        if (e.type === 4 && e.data.viewEnd) state = 'drain';
        if (state === 'drain' || batch.length >= batchSize + 2) flush();
        return true;
      }) === true
    );
  }
  run(() => {
    const value = storage.read(key);
    check(allowed());
    if (value === null) return;
    if (value === deleted) {
      clear();
      return;
    }
    check(typeof value === 'string' && value.length <= 1048576);
    const q = JSON.parse(value);
    check(
      q.key === key &&
        valid(q.next) &&
        Array.isArray(q.pending) &&
        q.pending.length <= 32 &&
        q.next >= q.pending.length,
    );
    const pending = q.pending.map((item: Segment, i: number) => {
      const { index, bytes, sha256 } = item;
      check(
        index === q.next - q.pending.length + i &&
          typeof bytes === 'string' &&
          bytes.length <= limit &&
          digest(bytes) === sha256,
      );
      const file = decode(bytes, recordingId);
      check(file.version === version && file.index === index);
      return { index, bytes, sha256 };
    });
    const recovered = { key, next: q.next, pending };
    check(json(recovered) === value);
    queue = recovered;
    raw = value;
    state = 'drain';
  });
  return {
    emit,
    erase,
    dispose: clear,
    flush: () => run(() => state !== 'gap' && flush()) === true,
    status: () => (active ? state : 'closed'),
    peek: () =>
      run(() => {
        const first = queue.pending[0];
        return first && storage.read(key) === raw ? Object.freeze({ ...first }) : undefined;
      }),
    acknowledge: (ack: Ack) =>
      run(() => {
        const first = queue.pending[0];
        if (!first || !ack || typeof ack !== 'object') return false;
        const get = (name: keyof Ack) => Object.getOwnPropertyDescriptor(ack, name)?.value;
        const status = get('status');
        if (
          get('scope') !== scope ||
          get('identityEpoch') !== identityEpoch ||
          get('policyVersion') !== policyVersion ||
          get('recordingId') !== recordingId ||
          get('index') !== first.index ||
          get('sha256') !== first.sha256 ||
          get('durable') !== true ||
          (status !== 'accepted' && status !== 'duplicate')
        )
          return false;
        save({ key, next: queue.next, pending: queue.pending.slice(1) });
        return true;
      }) === true,
  };
}
