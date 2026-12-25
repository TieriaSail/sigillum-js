import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { ActionJournal, createRecordingIndex, createStructureArchive, exportRecordingDiagnostics, type SegmentStorage } from '../src/observation';

const binding = { scope: 'demo', recordingId: 'rec', identityEpoch: 1 };
const ack = ({ index, sha256 }: { index: number; sha256: string }) =>
  ({ ...binding, index, sha256, version: 1, status: 'accepted', durable: true });
const events = (timestamp: number, length = 1) => () => Array.from({ length }, () => ({ type: 'tap', timestamp }));
function setup() {
  let row: string | null = null;
  const storage: SegmentStorage = {
    read: () => row,
    replace: (_, expected, next) => {
      if (row !== expected) return false;
      row = next;
      return true;
    },
  };
  const digest = vi.fn((input: string) => createHash('sha256').update(input).digest('hex'));
  const open = () => new ActionJournal({ ...binding, sessionId: 's', policyVersion: 'p', actions: true,
    persist: true, send: true, timeoutMs: 100, storage, sha256: digest });
  return { open, digest, get: () => row!, restore: (next: string) => { row = next; } };
}

it('verifies each stable segment once per flush and checks it again after a failed pass', async () => {
  const f = setup(), j = f.open();
  for (let i = 0; i < 32; i++) expect(j.seal(events(i, 3))).toBe(true);
  const blocked = vi.fn(events(33));
  expect(j.seal(blocked)).toBe(false);
  expect(blocked).not.toHaveBeenCalled();
  f.digest.mockClear();
  const sent: number[] = [];
  const first = j.flush(async s => {
    sent.push(s.index);
    return s.index === 10 ? undefined : ack(s);
  });
  expect(j.flush(async () => undefined)).toBe(first);
  expect(await first).toBe(false);
  expect(f.digest).toHaveBeenCalledTimes(32);
  f.digest.mockClear();
  expect(await j.flush(async s => { sent.push(s.index); return ack(s); })).toBe(true);
  expect(f.digest).toHaveBeenCalledTimes(22);
  expect(sent).toEqual([...Array.from({ length: 11 }, (_, i) => i), ...Array.from({ length: 22 }, (_, i) => i + 10)]);
  expect(JSON.parse(f.get())).toMatchObject({ firstIndex: 32, firstSeq: 96, pending: [] });
});

it.each(['bytes', 'digest', 'sequence', 'time'])('refuses changed %s while a receipt is pending', async fault => {
  const f = setup(), j = f.open();
  expect(j.seal(events(1))).toBe(true);
  expect(j.seal(events(2))).toBe(true);
  const prior = f.get();
  const row = JSON.parse(prior);
  if (fault === 'bytes') row.pending[1].bytes += ' ';
  if (fault === 'digest') row.pending[1].sha256 = '0'.repeat(64);
  if (fault === 'sequence') row.firstSeq++;
  if (fault === 'time') row.lastTimestamp++;
  const changed = JSON.stringify(row);
  const post = vi.fn(async (s: Parameters<typeof ack>[0]) => { f.restore(changed); return ack(s); });
  expect(await j.flush(post)).toBe(false);
  expect(post).toHaveBeenCalledTimes(1);
  expect(f.get()).toBe(changed);
  f.restore(prior);
  expect(await j.flush(async s => ack(s))).toBe(true);
});

it('validates concurrent appends but sends only the initial batch', async () => {
  const f = setup(), reader = f.open(), writer = f.open();
  expect(writer.seal(events(1))).toBe(true);
  const initial: number[] = [];
  expect(await reader.flush(async s => {
    initial.push(s.index);
    expect(writer.seal(events(2))).toBe(true);
    return ack(s);
  })).toBe(true);
  expect(initial).toEqual([0]);
  expect(reader.diagnosticState()).toBe('queued');
  expect(await reader.flush(async s => ack(s))).toBe(true);
  expect(writer.diagnosticState()).toBe('unindexed');
});

it('does not admit an over-limit batch when a host returns changing lengths', () => {
  const f = setup(), j = f.open();
  let reads = 0;
  const batch = new Proxy(events(0, 201)(), {
    get(target, key) {
      if (key === 'length' && ++reads <= 2) return 2;
      return Reflect.get(target, key);
    },
  });
  expect(j.seal(() => batch)).toBe(false);
  expect(f.get()).toBeNull();
  expect(j.seal(events(1))).toBe(true);
});

it('stops reading an event after a producer hands off during element lookup', () => {
  const f = setup(), j = f.open();
  const read = vi.fn(Reflect.getOwnPropertyDescriptor);
  const batch = new Proxy([new Proxy({ type: 'tap', timestamp: 0 }, { getOwnPropertyDescriptor: read })], {
    getOwnPropertyDescriptor(target, key) {
      if (key === '0') j.dispose();
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });
  expect(j.seal(() => batch)).toBe(false);
  expect(read).not.toHaveBeenCalled();
  expect(f.get()).toBeNull();
});

it.each(['status', 'recordingId', 'sha256'])('stops receipt reads at handoff during %s', async key => {
  const f = setup(), j = f.open();
  expect(j.seal(events(1))).toBe(true);
  const prior = f.get();
  const reads: PropertyKey[] = [];
  expect(await j.flush(async s => new Proxy(ack(s), {
    getOwnPropertyDescriptor(target, property) {
      reads.push(property);
      if (property === key) j.dispose();
      return Reflect.getOwnPropertyDescriptor(target, property);
    },
  }))).toBe(false);
  expect(reads.slice(reads.indexOf(key))).toEqual([key]);
  expect(f.get()).toBe(prior);
  expect(await f.open().flush(async s => ack(s))).toBe(true);
});

it('does not allow stale timer callbacks or late rejection to finish a later attempt', async () => {
  const f = setup(), j = f.open();
  expect(j.seal(events(1))).toBe(true);
  const timers: (() => void)[] = [];
  vi.stubGlobal('setTimeout', (fn: () => void) => timers.push(fn));
  const cleared: number[] = [];
  vi.stubGlobal('clearTimeout', (id: number) => cleared.push(id));
  try {
    let reject!: (error: Error) => void;
    const p = j.flush(() => new Promise((_, fail) => { reject = fail; }));
    await Promise.resolve();
    timers[0]();
    expect(await p).toBe(false);
    const retry = j.flush(async s => {
      timers[0]();
      reject(Error('late'));
      return ack(s);
    });
    expect(await retry).toBe(true);
    expect(cleared).toEqual([1, 2]);
    expect(j.diagnosticState()).toBe('unindexed');
  } finally { vi.unstubAllGlobals(); }
});

// Simulate libraries installing a serializer before or after SDK initialization.
function withSerializer<T>(prototype: object, task: () => T) {
  const previous = Object.getOwnPropertyDescriptor(prototype, 'toJSON');
  try {
    Object.defineProperty(prototype, 'toJSON', { configurable: true, value: () => 'foreign' });
    return task();
  } finally {
    if (previous) Object.defineProperty(prototype, 'toJSON', previous);
    else Reflect.deleteProperty(prototype, 'toJSON');
  }
}

it.each([Object.prototype, Array.prototype])('keeps action storage readable after a host serializer is removed (%#)', async prototype => {
  const f = setup(), reference = setup();
  expect(reference.open().seal(events(1))).toBe(true);
  const stored = withSerializer(prototype, () => f.open().seal(events(1)));
  expect(stored).toBe(true);
  expect(f.get()).toBe(reference.get());
  expect(await f.open().flush(async s => ack(s))).toBe(true);
});

it.each([Object.prototype, Array.prototype])('keeps archive keys and events stable across host changes (%#)', prototype => {
  const controller = new AbortController();
  const rows = new Map<string, string>();
  const storage: SegmentStorage = {
    read: key => rows.get(key) ?? null,
    replace: (key, old, next) => {
      if ((rows.get(key) ?? null) !== old) return false;
      rows.set(key, next);
      return true;
    },
  };
  const open = () => createStructureArchive({ ...binding, storage, signal: controller.signal, policyVersion: 'p', persist: true });
  const file = { sigillum: true, schemaVersion: 1, source: 'web', sdkVersion: '3', exportedAt: 4,
    recording: { sessionId: 's', captureMode: 'structure', startTime: 0, endTime: 3,
      events: [{ type: 2, timestamp: 1, data: { node: { type: 0, id: 1, childNodes: [] } } }] } };
  expect(withSerializer(prototype, () => open().save(file))).toBe(true);
  expect(open().read()?.recording.events).toHaveLength(1);
  controller.abort();
  expect([...rows.values()]).toEqual(['{"deleted":true}']);
});

it.each([Object.prototype, Array.prototype])('preserves recording indexes in a shared runtime (%#)', prototype => {
  const index = createRecordingIndex({ allowed: () => true, allowExport: () => true });
  let t = 0;
  index.connect(() => ({ ...binding, version: 1, runtimeId: 'rt', sessionId: 's', policyVersion: 'p', viewId: 'v',
    occurredAtMs: 100 + t, elapsedMs: t, clockEpoch: 1, clockQuality: 'monotonic', sampleRate: 1 }));
  const span = index.begin('rec', 0);
  t = 10;
  expect(span?.end(t)).toBe(true);
  const before = index.exportJSON();
  expect(JSON.parse(before!).intervals).toHaveLength(1);
  expect(withSerializer(prototype, () => index.exportJSON())).toBe(before);
  index.dispose();
});

it('rejects mixed recording identities even if an array serializer collapses their keys', () => {
  const f = setup(), j = f.open();
  expect(j.seal(events(0))).toBe(true);
  expect(j.seal(events(1))).toBe(true);
  const parts = JSON.parse(f.get()).pending.map((x: { bytes: string }) => JSON.parse(x.bytes));
  const good = JSON.stringify(parts);
  parts[1].recordingId = 'other';
  const mixed = JSON.stringify(parts);
  const report = (text: string) => JSON.parse(exportRecordingDiagnostics(text, true)!).state;
  expect(report(good)).toBe('ready');
  expect(report(mixed)).toBe('invalid');
  expect(withSerializer(Array.prototype, () => report(mixed))).toBe('invalid');
  expect(withSerializer(Object.prototype, () => report(good))).toBe('ready');
});
