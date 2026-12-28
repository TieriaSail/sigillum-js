import { advance, type Surface } from './surface';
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
type Queue = { key: string; next: number; pending: Segment[]; draft?: Segment };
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
  persistTail?: boolean | { maxEvents: number; maxIntervalMs: number };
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
    persistTail = false,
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
    typeof persistTail === 'boolean' ||
      (persistTail !== null && typeof persistTail === 'object' && !Array.isArray(persistTail)),
  );
  const { maxEvents, maxIntervalMs } =
    typeof persistTail === 'boolean' ? { maxEvents: 1, maxIntervalMs: 1 } : persistTail;
  check(
    valid(maxEvents) &&
      maxEvents > 0 &&
      valid(maxIntervalMs) &&
      maxIntervalMs > 0 &&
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
  let surfaces: Surface[] | undefined;
  let batch: Event[] = [],
    size = 0,
    last = 0;
  let draftLength = 0,
    draftTime = 0;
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
    surfaces = undefined;
    raw = null;
    batch = [];
    queue.pending = [];
    delete queue.draft;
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
      // A failing adapter may have revoked access or changed disk before
      // throwing. Retire the writer and attempt deletion even on this path.
      if (!allowed()) return;
      state = 'gap';
      tree = undefined;
      surfaces = undefined;
      batch = [];
      return;
    } finally {
      busy = false;
    }
  }
  // Only receipt parsing is recoverable here. A failed compare-and-swap
  // still invalidates the writer and must be handled by run().
  function confirms(ack: Ack, first: Segment) {
    try {
      if (!ack || typeof ack !== 'object' || Array.isArray(ack)) return false;
      const get = (name: keyof Ack): unknown =>
        allowed() ? Object.getOwnPropertyDescriptor(ack, name)?.value : undefined;
      const status = get('status');
      return (
        (status === 'accepted' || status === 'duplicate') &&
        get('scope') === scope &&
        get('identityEpoch') === identityEpoch &&
        get('policyVersion') === policyVersion &&
        get('recordingId') === recordingId &&
        get('index') === first.index &&
        get('sha256') === first.sha256 &&
        get('durable') === true &&
        allowed()
      );
    } catch {
      return false;
    }
  }
  function digest(bytes: string) {
    const value = sha256(bytes);
    check(typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) && allowed());
    return value;
  }
  function save(next: Queue) {
    const bytes = json(next);
    check(
      bytes.length <= 1048576 &&
        next.pending.length + Number(!!next.draft) <= 32 &&
        valid(next.next) &&
        allowed(),
    );
    check(writes.write(() => storage.replace(key, raw, bytes) === true) && allowed());
    raw = bytes;
    queue = next;
  }
  function candidate(): Segment {
    check(batch.length >= 2 && state !== 'baseline' && state !== 'gap');
    const index = queue.next;
    const bytes = json({ version, recordingId, index, events: batch });
    check(bytes.length <= limit && queue.pending.length < 32);
    return { index, bytes, sha256: digest(bytes) };
  }
  function flush() {
    if (!batch.length) return true;
    const item = candidate();
    const index = item.index;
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
            if (e.type !== 2) add(snapshot(tree, last, top, surfaces));
          }
        }
        if (e.type === 2) top = e.data.scrollTop;
        if (e.type === 3 && e.data.source === 1) top = e.data.scrollTop;
        tree = reduce(tree, e);
        surfaces = advance(surfaces, e, tree);
        add(e);
        if (e.type === 4 && e.data.viewEnd) state = 'drain';
        if (state === 'drain' || batch.length >= batchSize + 2) flush();
        // Keep the replaceable tail invisible to delivery until sealed. A
        // restart promotes it once, with the same bytes and sequence number.
        // No background timer. The first complete snapshot of each segment is
        // durable immediately. Acknowledging an older segment does not reset
        // either threshold, and flush always includes every buffered event.
        else if (
          persistTail &&
          state === 'recording' &&
          (!queue.draft || batch.length - draftLength >= maxEvents || last - draftTime >= maxIntervalMs)
        ) {
          save({ ...queue, draft: candidate() });
          draftLength = batch.length;
          draftTime = last;
        }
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
    const restore = (item: Segment, expected: number): Segment => {
      const { index, bytes, sha256 } = item;
      check(
        index === expected && typeof bytes === 'string' && bytes.length <= limit && digest(bytes) === sha256,
      );
      const file = decode(bytes, recordingId);
      check(file.version === version && file.index === index);
      return { index, bytes, sha256 };
    };
    const pending = q.pending.map((item: Segment, i: number) => restore(item, q.next - q.pending.length + i));
    const recovered: Queue = { key, next: q.next, pending };
    if (Object.prototype.hasOwnProperty.call(q, 'draft')) {
      check(pending.length < 32 && valid(q.next + 1));
      recovered.draft = restore(q.draft, q.next);
    }
    check(json(recovered) === value);
    queue = recovered.draft ? { key, next: q.next + 1, pending: [...pending, recovered.draft] } : recovered;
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
        if (!first) return;
        // A transient read failure withholds delivery without losing the
        // unsealed events. Future delivery still requires an exact disk match.
        try {
          return storage.read(key) === raw ? Object.freeze({ ...first }) : undefined;
        } catch {
          return;
        }
      }),
    acknowledge: (ack: Ack) =>
      run(() => {
        const first = queue.pending[0];
        if (!first || !confirms(ack, first)) return false;
        save({ ...queue, pending: queue.pending.slice(1) });
        return true;
      }) === true,
  };
}
