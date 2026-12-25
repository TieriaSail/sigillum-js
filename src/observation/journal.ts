import { projectionJSON } from './projectionJSON';
import { abortListener, revocableWrite } from './revocableWrite';
import { actionTypes, maxActions } from './actions';
import { SDK_VERSION } from '../version';
import { counter, identifier, readRecordingLink, type RecordingLink } from './link';
import { readRecording } from './reader';

/** The host implements atomic, durable compare-and-swap. A missing key is null.
 * Use one sender per recording, and never reuse a recording ID after deletion. */
export interface SegmentStorage {
  read(key: string): string | null;
  replace(key: string, expected: string | null, next: string): boolean;
}
export interface ActionJournalOptions {
  scope: string;
  identityEpoch: number;
  sessionId: string;
  recordingId: string;
  policyVersion: string;
  link?: RecordingLink;
  actions: boolean;
  persist: boolean;
  send: boolean;
  storage: SegmentStorage;
  /** An abort revokes this recording and attempts durable deletion. */
  signal?: AbortSignal;
  /** Per-attempt deadline. Late results never advance the queue. */
  timeoutMs?: number;
  sha256: (bytes: string) => string;
}
type Segment = Readonly<{ index: number; bytes: string; sha256: string }>;
type Queue = {
  binding: string;
  firstIndex: number;
  firstSeq: number;
  nextIndex: number;
  nextSeq: number;
  // Older queues did not keep a clock after their last acknowledgement.
  lastTimestamp?: number;
  closed: boolean;
  pending: Segment[];
};
type Projected = { type: string; timestamp: number; data: Record<string, never> };
type Loaded = { raw: string | null; queue: Queue; nextSeq: number };
type Verified = {
  bytes: string; sha256: string; firstSeq: number; count: number; start: number; end: number;
};

// A host may keep an unresolved promise or a cleared timer indefinitely.
// Both retained callbacks must lose the closure that owns the journal.
function once(settle: (value?: unknown) => void) {
  let pending: typeof settle | undefined = settle;
  function finish(value?: unknown) {
    const callback = pending;
    pending = undefined;
    callback?.(value);
  }
  return { finish, cancel: () => finish() };
}

const deleted = '{"deleted":true}';
const digest = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);

function advances(segments: number, events: number): boolean {
  return segments >= 0 && events >= segments && events <= segments * maxActions;
}

// Never request the target, text, coordinates, input, query string or arbitrary data.
function project(events: unknown, live: () => boolean): Projected[] | undefined {
  if (!Array.isArray(events) || !live()) return;
  const length = Object.getOwnPropertyDescriptor(events, 'length')?.value;
  if (!counter(length) || !length || length > maxActions) return;
  const out: Projected[] = [];
  for (let i = 0; i < length; i++) {
    if (!live()) return;
    const e = Object.getOwnPropertyDescriptor(events, String(i))?.value;
    if (!live() || !e || typeof e !== 'object') return;
    const type = Object.getOwnPropertyDescriptor(e, 'type')?.value;
    if (!actionTypes.has(type) || !live()) return;
    const timestamp = Object.getOwnPropertyDescriptor(e, 'timestamp')?.value;
    if (!counter(timestamp) || (i && timestamp < out[i - 1].timestamp) || !live()) return;
    out.push({ type, timestamp, data: {} });
  }
  return out;
}

/** Opt-in action-only path. It neither starts a legacy recorder nor reads Web DOM data. */
export class ActionJournal {
  private readonly key: string;
  private readonly binding: string;
  private readonly config: Readonly<Pick<ActionJournalOptions,
    'scope' | 'identityEpoch' | 'sessionId' | 'recordingId' | 'policyVersion' | 'link' | 'storage' | 'sha256'>>;
  private readonly writes = revocableWrite(() => this.removeStored());
  private enabled = false;
  private sending?: Promise<boolean>;
  private cancel?: () => void;
  private readonly timeout: number;
  private readonly signal?: AbortSignal;
  private cursor?: Omit<Queue, 'binding' | 'pending'> & { hashes: string[] };
  private readonly abort = abortListener(() => { if (this.enabled) this.erase(); });

  constructor(options: ActionJournalOptions) {
    const data = (key: keyof ActionJournalOptions) => Object.getOwnPropertyDescriptor(options, key)?.value;
    const scope = data('scope'), identityEpoch = data('identityEpoch'), recordingId = data('recordingId');
    const sessionId = data('sessionId'), policyVersion = data('policyVersion');
    const storage = data('storage'), sha256 = data('sha256');
    this.timeout = data('timeoutMs') ?? 30000;
    const permitted = data('actions') === true && data('persist') === true && data('send') === true &&
      identifier(scope) && counter(identityEpoch) && identifier(recordingId) &&
      identifier(policyVersion) && identifier(sessionId) &&
      Number.isSafeInteger(this.timeout) && this.timeout > 0 && this.timeout <= 2147483647;
    const prop = permitted ? Object.getOwnPropertyDescriptor(options, 'link') : undefined;
    const link = readRecordingLink(prop?.value);
    const validLink = !('link' in options) || (prop && 'value' in prop && prop.value === undefined) ||
      (!!link && link.scope === scope && link.identityEpoch === identityEpoch && link.policyVersion === policyVersion);
    const signal = data('signal');
    this.enabled = permitted && validLink &&
      (!('signal' in options) || (typeof AbortSignal !== 'undefined' && signal instanceof AbortSignal && !signal.aborted));
    this.key = this.enabled ? projectionJSON(['sigillum-actions-v2', scope, identityEpoch, recordingId]) : '';
    this.binding = this.enabled ? projectionJSON([scope, identityEpoch, recordingId, policyVersion, sessionId, link]) : '';
    this.config = Object.freeze({ scope, identityEpoch, recordingId, policyVersion, sessionId, link, storage, sha256 });
    if (this.enabled && signal) {
      this.signal = signal;
      try {
        signal.addEventListener('abort', this.abort.notify, { once: true });
        if (signal.aborted) this.abort.notify();
      } catch { this.dispose(); }
    }
  }

  private live(): boolean {
    return this.enabled && !this.signal?.aborted;
  }

  /** No recording bytes or identifiers. A storage acknowledgement proves no search visibility. */
  diagnosticState(): 'forbidden' | 'gap' | 'queued' | 'unindexed' | 'ready' {
    if (!this.live()) return 'forbidden';
    try {
      const saved = this.load();
      if (!this.live()) return 'forbidden';
      if (!saved) return 'gap';
      if (saved.queue.pending.length) return 'queued';
      return saved.queue.firstIndex ? 'unindexed' : 'ready';
    } catch { return 'gap'; }
  }

  /** Stop local work without deleting rows, e.g. before handing off to a new sender. */
  dispose(): void {
    if (!this.enabled) return;
    this.enabled = false;
    this.abort.detach();
    this.cancel?.();
    try { this.signal?.removeEventListener('abort', this.abort.notify); } catch { /* stopped */ }
  }

  private encode(events: Projected[], index: number, firstSeq: number, sdkVersion = SDK_VERSION): string {
    const { sessionId, recordingId, link, policyVersion } = this.config;
    const startTime = events[0].timestamp;
    const endTime = events[events.length - 1].timestamp;
    return projectionJSON({ sigillum: true, schemaVersion: 2, source: 'miniapp',
      engine: 'actions', engineVersion: '1', sdkVersion, exportedAt: endTime,
      recordingId, policyVersion, link, index, firstSeq, lastSeq: firstSeq + events.length - 1,
      integrity: 'complete', recording: { sessionId, startTime, endTime, duration: endTime - startTime, events } });
  }

  private remember(queue: Queue): void {
    const { firstIndex, firstSeq, nextIndex, nextSeq, lastTimestamp, closed } = queue;
    // Remember at most 32 digests, never a second copy of the recording.
    this.cursor = { firstIndex, firstSeq, nextIndex, nextSeq, lastTimestamp, closed,
      hashes: queue.pending.map(item => item.sha256) };
  }

  /** Validate restored bytes before use. A missing or corrupt prefix blocks all later sends. */
  private load(verified?: Map<number, Verified>): Loaded | undefined {
    if (!this.live()) return;
    const raw = this.config.storage.read(this.key);
    if (raw === deleted) { this.dispose(); return; }
    const previous = this.cursor;
    if (!this.live() || (raw === null && previous) ||
        (raw !== null && (typeof raw !== 'string' || raw.length > 1048576))) return;
    const queue: Queue = raw === null ? {
      binding: this.binding, firstIndex: 0, firstSeq: 0, nextIndex: 0, nextSeq: 0, pending: [], closed: false,
    } : JSON.parse(raw);
    if (!queue || queue.binding !== this.binding || !counter(queue.firstIndex) || !counter(queue.firstSeq) ||
        !counter(queue.nextSeq) ||
        queue.firstIndex > queue.firstSeq || queue.firstSeq > queue.firstIndex * maxActions || typeof queue.closed !== 'boolean' ||
        !Array.isArray(queue.pending) || queue.pending.length > 32 || !counter(queue.nextIndex) ||
        queue.nextIndex !== queue.firstIndex + queue.pending.length) return;
    // One segment contains 1..200 events. Both positions have to move
    // together, even when all pending events have already been acknowledged.
    if (previous && ((previous.closed && (!queue.closed || queue.nextIndex !== previous.nextIndex)) ||
        !advances(queue.firstIndex - previous.firstIndex, queue.firstSeq - previous.firstSeq) ||
        !advances(queue.nextIndex - previous.nextIndex, queue.nextSeq - previous.nextSeq))) return;
    // If storage drained the whole observed prefix, the new head must also
    // be reachable from its end, even when the newer row is already empty.
    if (previous && queue.firstIndex >= previous.nextIndex &&
        !advances(queue.firstIndex - previous.nextIndex, queue.firstSeq - previous.nextSeq)) return;
    if (queue.lastTimestamp !== undefined && (!counter(queue.lastTimestamp) || queue.nextSeq === 0)) return;
    let nextSeq = queue.firstSeq;
    let tail: number | undefined;
    for (let i = 0; i < queue.pending.length; i++) {
      const item = queue.pending[i];
      if (item.index !== i + queue.firstIndex || typeof item.bytes !== 'string' ||
          item.bytes.length > 262144 || !digest(item.sha256)) return;
      if (previous && item.index < previous.nextIndex &&
          item.sha256 !== previous.hashes[item.index - previous.firstIndex]) return;
      // A flush rereads storage before and after every send. Only reuse the
      // projection for exactly the same bytes at the same sequence position.
      let segment = verified?.get(item.index);
      if (segment) {
        if (item.sha256 !== segment.sha256 || item.bytes !== segment.bytes || nextSeq !== segment.firstSeq) return;
      } else {
        if (this.config.sha256(item.bytes) !== item.sha256 || !this.live() || previous !== this.cursor) return;
        const data = JSON.parse(item.bytes);
        const events = project(data.recording?.events, () => this.live());
        if (!events || readRecording(data).source !== 'miniapp' ||
            this.encode(events, item.index, nextSeq, data.sdkVersion) !== item.bytes) return;
        segment = { bytes: item.bytes, sha256: item.sha256, firstSeq: nextSeq, count: events.length,
          start: events[0].timestamp, end: events[events.length - 1].timestamp };
        if (verified && verified.size < 32) verified.set(item.index, segment);
      }
      if (tail !== undefined && segment.start < tail) return;
      if (previous?.lastTimestamp !== undefined && item.index >= previous.nextIndex &&
          segment.start < previous.lastTimestamp) return;
      tail = segment.end;
      nextSeq += segment.count;
    }
    // A digest adapter can synchronously close or advance this instance.
    // Do not replace its newer checkpoint with the older read in progress.
    if (!this.live() || previous !== this.cursor || !counter(nextSeq) || nextSeq !== queue.nextSeq) return;
    if (tail !== undefined) {
      if (queue.lastTimestamp !== undefined && queue.lastTimestamp !== tail) return;
      // Recover the tail from verified old segments before the next save drains them.
      queue.lastTimestamp = tail;
    }
    if (previous?.lastTimestamp !== undefined && (queue.lastTimestamp === undefined ||
        queue.lastTimestamp < previous.lastTimestamp ||
        (queue.nextSeq === previous.nextSeq && queue.lastTimestamp !== previous.lastTimestamp))) return;
    if (raw !== null) this.remember(queue);
    return { raw, queue, nextSeq };
  }

  private save({ raw, queue }: Loaded): boolean {
    const next = projectionJSON(queue);
    if (!this.live() || next.length > 1048576 ||
        !this.writes.write(() => this.config.storage.replace(this.key, raw, next) === true)) return false;
    this.remember(queue);
    return this.live();
  }

  seal(read: () => unknown): boolean {
    try {
      const state = this.load();
      if (!state || state.queue.closed || state.queue.pending.length >= 32) return false;
      const list = read();
      if (!this.live()) return false;
      const events = project(list, () => this.live());
      if (!events || !counter(state.nextSeq + events.length)) return false;
      if (state.queue.lastTimestamp !== undefined && events[0].timestamp < state.queue.lastTimestamp) return false;
      const index = state.queue.firstIndex + state.queue.pending.length;
      const bytes = this.encode(events, index, state.nextSeq);
      const sha256 = this.config.sha256(bytes);
      if (!digest(sha256) || bytes.length > 262144) return false;
      if (!counter(state.queue.nextIndex + 1)) return false;
      state.queue.nextIndex++;
      state.queue.nextSeq += events.length;
      state.queue.lastTimestamp = events[events.length - 1].timestamp;
      state.queue.pending.push({ index, bytes, sha256 });
      return this.save(state);
    } catch { return false; }
  }

  close(): boolean {
    try {
      const state = this.load();
      if (!state) return false;
      if (state.queue.closed) return true;
      state.queue.closed = true;
      return this.save(state);
    } catch { return false; }
  }

  /** A failed erase is observable and retryable. No callback can re-enable this instance. */
  erase(): boolean {
    this.dispose();
    return this.writes.erase();
  }

  private removeStored(): boolean {
    if (!this.key) return false;
    try {
      const { storage } = this.config;
      const prior = storage.read(this.key);
      if (prior === deleted) return true;
      if (prior !== null && (prior.length > 1048576 || JSON.parse(prior)?.binding !== this.binding)) return false;
      return storage.replace(this.key, prior, deleted) === true;
    } catch { return false; }
  }

  private attempt(send: (segment: Segment) => Promise<unknown>, segment: Segment): Promise<unknown> {
    return new Promise(resolve => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const clear = () => {
        if (timer === undefined) return;
        try { clearTimeout(timer); } catch { /* a retired timer cannot finish a later attempt */ }
      };
      const { finish, cancel } = once(value => {
        this.cancel = undefined;
        resolve(value);
        clear();
      });
      // Register first: the scheduler can expire or dispose this attempt before
      // returning its handle. In that case there is no request to dispatch.
      this.cancel = cancel;
      try {
        timer = setTimeout(cancel, this.timeout);
        if (this.cancel !== cancel) { clear(); return; }
        if (!this.live()) { finish(); return; }
        Promise.resolve(send(segment)).then(finish, cancel);
      } catch { finish(); }
    });
  }

  flush(send: (segment: Segment) => Promise<unknown>): Promise<boolean> {
    if (this.sending) return this.sending;
    this.sending = Promise.resolve().then(async () => {
      // Bound each pass even when the sender synchronously adds more work.
      const verified = new Map<number, Verified>();
      const initial = this.load(verified);
      if (!initial) return false;
      for (let i = 0; i < initial.queue.pending.length; i++) {
        const { index, bytes, sha256 } = initial.queue.pending[i];
        const current = this.load(verified)?.queue.pending[0];
        if (!current || current.index !== index || current.bytes !== bytes) return false;
        const ack = await this.attempt(send, Object.freeze({ index, bytes, sha256 }));
        if (!this.live() || !ack || typeof ack !== 'object' || Array.isArray(ack)) return false;
        // Match only data fields belonging to this wire receipt. Never evaluate
        // custom getters or accept inherited fields as a durable confirmation.
        const field = (key: string): unknown => this.live()
          ? Object.getOwnPropertyDescriptor(ack, key)?.value : undefined;
        const { scope, identityEpoch, recordingId } = this.config;
        const status = field('status');
        if (field('version') !== 1 || field('scope') !== scope ||
            field('identityEpoch') !== identityEpoch || field('recordingId') !== recordingId ||
            field('index') !== index || field('sha256') !== sha256 || field('durable') !== true ||
            (status !== 'accepted' && status !== 'duplicate')) return false;
        const state = this.load(verified);
        const head = state?.queue.pending[0];
        if (!state || !head || head.index !== index || head.bytes !== bytes) return false;
        state.queue.pending.shift();
        state.queue.firstIndex++;
        state.queue.firstSeq = JSON.parse(bytes).lastSeq + 1;
        if (!this.save(state)) return false;
      }
      return true;
    }).catch(() => false).finally(() => { this.sending = undefined; });
    return this.sending;
  }
}
