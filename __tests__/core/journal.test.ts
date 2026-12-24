import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { ActionJournal, readRecording, type SegmentStorage } from '../../src/observation';

function setup() {
  let saved: string | null = null;
  const storage: SegmentStorage = {
    read: () => saved,
    replace: (_, before, next) => {
      if (saved !== before) return false;
      saved = next;
      return true;
    },
  };
  const options = { storage, sha256: (s: string) => createHash('sha256').update(s).digest('hex'),
    scope: 'example', sessionId: 'old', recordingId: 'r1', identityEpoch: 2,
    actions: true, persist: true, send: true, policyVersion: 'p2' };
  const make = () => new ActionJournal(options);
  return { options, make, state: () => saved, replace: (s: string) => { saved = s; } };
}
const events = () => [{ type: 'tap', timestamp: 0, data: { text: 'PRIVATE' } }];
const ack = ({ index, sha256 }: { index: number; sha256: string }) => ({
  version: 1, status: 'accepted', durable: true, scope: 'example',
  recordingId: 'r1', identityEpoch: 2, index, sha256,
});

it('gates the producer and projects before storage without inspecting forbidden getters', async () => {
  const { make, options, state } = setup();
  const read = vi.fn(events);
  for (const flag of ['actions', 'send', 'persist']) {
    expect(new ActionJournal({ ...options, [flag]: false }).seal(read)).toBe(false);
  }
  expect(read).not.toHaveBeenCalled();
  expect(state()).toBeNull();
  const item = make();
  const getter = vi.fn(() => 'PRIVATE');
  expect(item.seal(() => [Object.defineProperty(events()[0], 'data', { get: getter })])).toBe(true);
  expect(getter).not.toHaveBeenCalled();
  expect(state()).not.toContain('PRIVATE');
  let decoded;
  await item.flush(async segment => {
    decoded = readRecording(JSON.parse(segment.bytes));
    return ack(segment);
  });
  expect(decoded).toMatchObject({ source: 'miniapp', recording: { events: [{ type: 'tap', data: {} }] } });
});

it('retries sealed bytes, advances only matching receipts and closes once', async () => {
  const { make, state } = setup();
  const item = make();
  expect(item.seal(events)).toBe(true);
  expect(item.seal(events)).toBe(true);
  const stored = state();
  let bytes = '';
  for (const change of [{ index: 1 }, { identityEpoch: 3 }, { scope: 'x' }, { recordingId: 'other' },
    { durable: false }, { sha256: 'f'.repeat(64) }, { version: 2 }, { status: 'later' }]) {
    expect(await item.flush(async s => {
      bytes = s.bytes;
      return { ...ack(s), ...change };
    })).toBe(false);
    expect(state()).toBe(stored);
  }
  const again = make();
  const sent: string[] = [];
  const first = again.flush(async s => {
    sent.push(s.bytes);
    if (s.index === 0) { again.close(); return { ...ack(s), status: 'duplicate' }; }
    throw Error('lost receipt');
  });
  expect(again.flush(async () => { throw Error(); })).toBe(first);
  expect(await first).toBe(false);
  expect(sent[0]).toBe(bytes);
  expect(JSON.parse(sent[1]).firstSeq).toBe(1);
  expect(again.close()).toBe(true);
  expect(again.seal(events)).toBe(false);
  const retry = vi.fn(async s => ack(s));
  expect(await make().flush(retry)).toBe(true);
  expect(retry).toHaveBeenCalledTimes(1);
  expect(retry.mock.calls[0][0].bytes).toBe(sent[1]);
  expect(JSON.parse(state()!)).toMatchObject({ firstIndex: 2, firstSeq: 2, pending: [], closed: true });
});

it('keeps a tombstone through restart, producer re-entry, lost storage and late callbacks', async () => {
  const { make, state } = setup();
  const item = make();
  item.seal(events);
  const late = make();
  expect(await item.flush(async s => {
    expect(late.erase()).toBe(true);
    return ack(s);
  })).toBe(false);
  expect(state()).toBe('{"deleted":true}');
  const read = vi.fn(events);
  for (const recorder of [item, late, make()]) expect(recorder.seal(read)).toBe(false);
  expect(read).not.toHaveBeenCalled();
  const other = setup().make();
  expect(other.seal(() => { other.erase(); return events(); })).toBe(false);
});

it('never advances over missing, modified or truncated pending storage', async () => {
  const { make, state, replace } = setup();
  const item = make();
  item.seal(events);
  item.seal(events);
  const original = state()!;
  const send = vi.fn(async s => ack(s));
  for (const corrupt of [(q: any) => q.pending.shift(), (q: any) => q.pending.pop(),
    (q: any) => { q.pending[0].bytes += ' '; }]) {
    const q = JSON.parse(original);
    corrupt(q);
    replace(JSON.stringify(q));
    expect(await make().flush(send)).toBe(false);
    expect(send).not.toHaveBeenCalled();
  }
});

it('reports quota failures, limits batches and retries failed deletion without collecting again', () => {
  const { make, options, state } = setup();
  const item = make();
  expect(item.seal(() => Array.from({ length: 201 }, () => events()[0]))).toBe(false);
  const real = options.storage.replace;
  options.storage.replace = () => { throw Error('Quota'); };
  expect(item.seal(events)).toBe(false);
  expect(state()).toBeNull();
  expect(item.erase()).toBe(false);
  options.storage.replace = real;
  expect(item.seal(events)).toBe(false);
  expect(item.erase()).toBe(true);
});

it('cannot advance on inherited or accessor-based acknowledgements', async () => {
  const { make, state } = setup();
  const journal = make();
  expect(journal.seal(events)).toBe(true);
  const saved = state();
  expect(await journal.flush(async s => Object.create(ack(s)))).toBe(false);
  const read = vi.fn(() => true);
  expect(await journal.flush(async s => Object.defineProperty(ack(s), 'durable', { get: read }))).toBe(false);
  expect(read).not.toHaveBeenCalled();
  expect(state()).toBe(saved);
});

it('refuses inherited permissions, and never reads a disabled input link', () => {
  const { options } = setup();
  const producer = vi.fn(events);
  const link = vi.fn();
  new ActionJournal(Object.create(options)).seal(producer);
  new ActionJournal(Object.defineProperty({ ...options, send: false }, 'link', { get: link })).seal(producer);
  expect(producer).not.toHaveBeenCalled();
  expect(link).not.toHaveBeenCalled();
});

it('discards an in-flight confirmation on live revocation and tombstones the recording', async () => {
  const { options, state, make } = setup();
  const c = new AbortController();
  const journal = new ActionJournal({ ...options, signal: c.signal });
  expect(journal.seal(events)).toBe(true);
  expect(await journal.flush(async segment => { c.abort(); return ack(segment); })).toBe(false);
  expect(state()).toBe('{"deleted":true}');
  expect(make().seal(events)).toBe(false);
});

it('fails closed on corrupt cursors, and never reads array accessors', () => {
  const { make, replace, state } = setup();
  const getter = vi.fn(() => events()[0]);
  const item = make();
  expect(item.seal(() => Object.defineProperty([], '0', { get: getter }))).toBe(false);
  expect(getter).not.toHaveBeenCalled();
  expect(item.seal(events)).toBe(true);
  replace(JSON.stringify({ ...JSON.parse(state()!), firstIndex: 0, firstSeq: 4, pending: [], nextIndex: 0, nextSeq: 4 }));
  expect(make().seal(events)).toBe(false);
});


it('never reuses an index after active storage disappears', () => {
  const { make, replace } = setup();
  const item = make();
  expect(item.seal(events)).toBe(true);
  replace(null as any);
  expect(item.seal(events)).toBe(false);
});

it('bounds a stuck sender, and ignores the late result', async () => {
  vi.useFakeTimers();
  try {
    const { options, state } = setup();
    const item = new ActionJournal({ ...options, timeoutMs: 30 });
    expect(item.seal(events)).toBe(true);
    const before = state();
    const pending = item.flush(s => new Promise(resolve => setTimeout(() => resolve(ack(s)), 60)));
    let result: boolean | undefined;
    void pending.then(v => { result = v; });
    await vi.advanceTimersByTimeAsync(31);
    expect(result).toBe(false);
    await vi.advanceTimersByTimeAsync(50);
    expect(state()).toBe(before);
    expect(await item.flush(async s => ack(s))).toBe(true);
  } finally { vi.useRealTimers(); }
});


it('does not allow a stale policy to erase a different binding', () => {
  const { make, options, state } = setup();
  expect(make().seal(events)).toBe(true);
  const before = state();
  expect(new ActionJournal({ ...options, policyVersion: 'other' }).erase()).toBe(false);
  expect(state()).toBe(before);
});

it('cannot reopen a closed writer if a stale pending row is restored', () => {
  const { make, state, replace } = setup();
  const item = make();
  expect(item.seal(events)).toBe(true);
  const old = state()!;
  expect(item.close()).toBe(true);
  replace(old);
  expect(item.seal(events)).toBe(false);
});

it('refuses a misplaced unlinked queue before reading, sending or erasing across identities', async () => {
  // A faulty adapter returns the same row for two storage keys.
  for (const change of [{ scope: 'other' }, { identityEpoch: 3 }, { recordingId: 'r2' }]) {
    const { make, options, state } = setup();
    expect(make().seal(events)).toBe(true);
    const original = state();
    const misplaced = new ActionJournal({ ...options, ...change });
    const read = vi.fn(events);
    const send = vi.fn(async segment => ack(segment));
    expect(await misplaced.flush(send)).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(misplaced.seal(read)).toBe(false);
    expect(read).not.toHaveBeenCalled();
    expect(misplaced.erase()).toBe(false);
    expect(state()).toBe(original);
  }
});

it('does not reuse an acknowledged event number when only the sequence cursor rolls back', async () => {
  const { make, replace, state } = setup();
  const journal = make();
  expect(journal.seal(() => [...events(), ...events()])).toBe(true);
  expect(await journal.flush(async segment => ack(segment))).toBe(true);
  const previous = state()!;
  for (const seq of [1, 3]) {
    replace(JSON.stringify({ ...JSON.parse(previous), firstSeq: seq, nextSeq: seq }));
    const read = vi.fn(events);
    expect(journal.seal(read)).toBe(false);
    expect(read).not.toHaveBeenCalled();
  }
  replace(previous);
  expect(journal.seal(events)).toBe(true);
  expect(JSON.parse(JSON.parse(state()!).pending[0].bytes).firstSeq).toBe(2);
});

it('does not resume from a stale row after seeing a permanent tombstone', async () => {
  const { make, replace, state } = setup();
  const writer = make();
  expect(writer.seal(events)).toBe(true);
  const old = state()!;
  expect(make().erase()).toBe(true);
  expect(writer.seal(events)).toBe(false);
  replace(old);
  const send = vi.fn(async segment => ack(segment));
  expect(await writer.flush(send)).toBe(false);
  expect(send).not.toHaveBeenCalled();
});

it('leaves unbound local development rows untouched when ownership cannot be verified', async () => {
  const { make, replace, state } = setup();
  expect(make().seal(events)).toBe(true);
  const previous = JSON.stringify({ ...JSON.parse(state()!), binding: JSON.stringify(['p2', 'old', null]) });
  replace(previous);
  const journal = make();
  const send = vi.fn(async segment => ack(segment));
  expect(await journal.flush(send)).toBe(false);
  expect(send).not.toHaveBeenCalled();
  expect(journal.erase()).toBe(false);
  expect(state()).toBe(previous);
});

const timed = (...timestamps: number[]) => () => timestamps.map(timestamp => ({ type:'tap', timestamp }));

it.each([false,true])('does not append a reversed timeline after restart (drained %s)', async drained => {
  const { make, state } = setup();
  const first = make();
  expect(first.seal(timed(10,20))).toBe(true);
  if (drained) expect(await first.flush(async s => ack(s))).toBe(true);
  first.dispose();
  const next = make();
  const before = state();
  expect(next.seal(timed(19,21))).toBe(false);
  expect(state()).toBe(before);
  expect(next.seal(timed(20,21))).toBe(true);
  const tail = JSON.parse(JSON.parse(state()!).pending.at(-1).bytes);
  expect(tail).toMatchObject({ index:1, firstSeq:2, lastSeq:3 });
  expect(await next.flush(async s => ack(s))).toBe(true);
});

it('derives the clock of a previous queue format before draining its last segment', async () => {
  const { make, state, replace } = setup();
  expect(make().seal(timed(11,31))).toBe(true);
  const old = JSON.parse(state()!);
  delete old.lastTimestamp;
  replace(JSON.stringify(old));
  expect(await make().flush(async s => ack(s))).toBe(true);
  expect(make().seal(timed(30))).toBe(false);
  expect(make().seal(timed(31))).toBe(true);
});

it('blocks a restored segment chain with reversed event time before sending any part', async () => {
  const { make, state, replace, options } = setup();
  const writer = make();
  expect(writer.seal(timed(12,20))).toBe(true);
  expect(writer.seal(timed(30))).toBe(true);
  const saved = JSON.parse(state()!);
  const segment = saved.pending[1];
  const body = JSON.parse(segment.bytes);
  body.recording.startTime = body.recording.endTime = body.exportedAt = body.recording.events[0].timestamp = 19;
  segment.bytes = JSON.stringify(body);
  segment.sha256 = options.sha256(segment.bytes);
  delete saved.lastTimestamp;
  replace(JSON.stringify(saved));
  const post = vi.fn(async s => ack(s));
  const reader = make();
  expect(reader.diagnosticState()).toBe('gap');
  expect(await reader.flush(post)).toBe(false);
  expect(post).not.toHaveBeenCalled();
  expect(state()).toBe(JSON.stringify(saved));
});

it('rejects an inconsistent stored tail without removing queued data', async () => {
  const { make, state, replace } = setup();
  expect(make().seal(timed(12,20))).toBe(true);
  const stored = JSON.parse(state()!);
  for (const lastTimestamp of [19, 21, -1, null, '20', Number.MAX_SAFE_INTEGER + 1]) {
    replace(JSON.stringify({ ...stored, lastTimestamp }));
    const post = vi.fn(async s => ack(s));
    expect(await make().flush(post)).toBe(false);
    expect(post).not.toHaveBeenCalled();
  }
  replace(JSON.stringify(stored));
  expect(await make().flush(async s => ack(s))).toBe(true);
});

it('keeps the next index of a drained older queue with no recoverable tail clock', async () => {
  const { make, state, replace } = setup();
  const writer = make();
  expect(writer.seal(timed(10))).toBe(true);
  expect(await writer.flush(async s => ack(s))).toBe(true);
  const old = JSON.parse(state()!);
  delete old.lastTimestamp;
  replace(JSON.stringify(old));
  const next = make();
  expect(next.seal(timed(11))).toBe(true);
  expect(JSON.parse(state()!)).toMatchObject({ lastTimestamp:11, firstIndex:1, firstSeq:1, nextIndex:2 });
  expect(make().seal(timed(10))).toBe(false);
});
