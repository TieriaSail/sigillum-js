import { expect, it, vi } from 'vitest';
import { createMiniAppStorage, readLegacyChunks, ActionJournal } from '../../src/observation';

it('uses the caller-supplied synchronous storage, including readback and quota failure', () => {
  const values = new Map<string, string>();
  let quota = false;
  const port = createMiniAppStorage({
    getStorageSync(key) { return values.get(key) ?? ''; },
    setStorageSync(key, value) { if (!quota) values.set(key, value); },
    getStorageInfoSync() { return { keys: [...values.keys()] }; },
  });
  expect(port.read('demo')).toBeNull();
  expect(port.replace('demo', null, 'one')).toBe(true);
  expect(port.replace('demo', null, 'two')).toBe(false);
  quota = true;
  expect(port.replace('demo', 'one', 'two')).toBe(false);
  values.set('demo', '');
  expect(() => port.read('demo')).toThrow();
  const opts = { scope: 'demo', recordingId: 'one', identityEpoch: 1, sessionId: 's',
    policyVersion: 'v', actions: true, persist: true, send: true, storage: port, sha256: () => 'b'.repeat(64) };
  const read = () => [{ type: 'tap', timestamp: 1 }];
  expect(new ActionJournal(opts).seal(read)).toBe(false);
  quota = false;
  expect(new ActionJournal(opts).seal(read)).toBe(true);
  expect(new ActionJournal(opts).erase()).toBe(true);
  const again = vi.fn(read);
  expect(new ActionJournal(opts).seal(again)).toBe(false);
  expect(again).not.toHaveBeenCalled();
});

it('reads historical Web cache rows without writes, overlap, mixes or missing prefixes', () => {
  const events = [{ type: 4, timestamp: 1, data: { href: 'about:blank' } }];
  const first = Object.freeze({ sessionId: 'a', cacheChunkIndex: 0, events, startTime: 0, updatedAt: 1 });
  const last = { ...first, cacheChunkIndex: 1, events: [{ type: 3, timestamp: 2, data: {} }], updatedAt: 2 };
  const rows = Object.freeze([last, first]);
  const result = readLegacyChunks(rows);
  expect(result).toMatchObject({ source: 'web', recording: { events: [...events, ...last.events] } });
  expect(rows[0]).toBe(last);
  expect(readLegacyChunks([{ id: 'old', events, startTime: 0, updatedAt: 2 }]).source).toBe('web');
  for (const bad of [[last], [first, first], [first, { ...last, sessionId: 'b' }],
    [first, { ...last, cacheChunkIndex: 2 }], [first, { ...last, startTime: 3 }]]) {
    expect(readLegacyChunks(bad).source).toBeNull();
  }
});

const first = { id: 'demo:0', sessionId: 'demo', cacheChunkIndex: 0, startTime: 10, updatedAt: 20,
  recoveryGuard: { sessionId: 'demo', token: 'a'.repeat(32) },
  events: [{ type: 4, timestamp: 11, data: { href: 'about:blank' } }] };
const tail = { ...first, id: 'demo:1', cacheChunkIndex: 1, updatedAt: 60,
  events: [{ type: 3, timestamp: 52, data: {} }] };

it('keeps the original timeline across a 2.x pause with a shared recording guard', () => {
  const resumed = { ...tail, startTime: 40 };
  expect(readLegacyChunks([resumed, first])).toMatchObject({
    source: 'web', recording: { startTime: 10, endTime: 60, duration: 50,
      events: [...first.events, ...tail.events] },
  });
  expect(readLegacyChunks([first, { ...resumed, startTime: 5 }]).source).toBeNull();
  expect(readLegacyChunks([{ ...first, recoveryGuard: undefined },
    { ...resumed, recoveryGuard: undefined }]).source).toBeNull();
});

it('never joins cache rows with conflicting recording guards, composite keys or user identities', () => {
  const owner = { ...first, metadata: { user: { userId: 'a' } } };
  for (const conflict of [
    { id: 'demo:2' }, { recoveryGuard: undefined },
    { recoveryGuard: { ...first.recoveryGuard, token: 'b'.repeat(32) } },
    { recoveryGuard: { ...first.recoveryGuard, sessionId: 'other' } },
    { metadata: { user: { userId: 'b' } } },
    { events: [{ type: 5, timestamp: 52, data: { tag: 'sigillum-identify', payload: { userId: 'b' } } }] },
  ]) expect(readLegacyChunks([owner, { ...tail, ...conflict }]).source).toBeNull();
  expect(readLegacyChunks([first, { ...tail, metadata: owner.metadata }]).source).toBe('web');
});

it('refuses accessor and inherited cache fields without calling host code', () => {
  const getter = vi.fn(() => first.events);
  const row = Object.defineProperty({ ...first }, 'events', { get: getter });
  expect(readLegacyChunks([row]).source).toBeNull();
  expect(readLegacyChunks([Object.create(first)]).source).toBeNull();
  expect(getter).not.toHaveBeenCalled();
});
