import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { createSegments } from '../scripts/wechat/arms/segments';
import { decode, project, reduce, type Event } from '../scripts/wechat/arms/wire';
import { bind } from '../scripts/wechat/arms/runtime';
import { mount } from '../scripts/wechat/arms/view';

const meta = project({ type: 4, data: {} }, 0);
const first = project({ type: 2, data: { dom: [{ type: 'element', tag: 'view', children: [] }] } }, 0);
const change = (time: number, remove = false) =>
  project(
    {
      type: 3,
      data: {
        source: 9,
        patches: [
          {
            op: remove ? 'remove' : 'insert',
            path: [0],
            index: 0,
            node: { type: 'text', text: 'PRIVATE' },
          },
        ],
      },
    },
    time,
  );
const exit = project({ type: 4, data: { viewEnd: true } }, 10);
const binding = { recordingId: 'demo', scope: 'lab', identityEpoch: 3, policyVersion: 'p1' };
const receipt = { ...binding, status: 'accepted' as const, durable: true as const };
const hash = (bytes: string) => createHash('sha256').update(bytes).digest('hex');

function fixture() {
  let raw: string | null = null;
  const storage = {
    read: () => raw,
    replace(_key: string, prev: string | null, bytes: string) {
      if (prev !== raw) return false;
      raw = bytes;
      return true;
    },
  };
  const options = { ...binding, batchSize: 1, permitted: () => true, storage, sha256: hash };
  const queue = createSegments(options);
  return {
    options,
    queue,
    get: () => raw,
    put: (s: string) => {
      raw = s;
    },
  };
}

it('persists an independent baseline per segment, advances only on an exact receipt', () => {
  const { queue, options, get } = fixture();
  for (const e of [meta, first, change(1), change(2, true), exit]) expect(queue.emit(e)).toBe(true);
  expect(get()).not.toContain('PRIVATE');
  const old = queue.peek()!;
  queue.dispose();
  const next = createSegments(options);
  expect(next.status()).toBe('drain');
  expect(next.peek()).toEqual(old);
  for (const bad of [
    { durable: false },
    { recordingId: 'bad' },
    { index: 1 },
    { identityEpoch: 4 },
    { sha256: '0'.repeat(64) },
  ]) {
    expect(next.acknowledge({ ...receipt, ...old, ...bad } as typeof receipt & typeof old)).toBe(false);
    expect(next.peek()).toEqual(old);
  }
  for (const index of [0, 1, 2]) {
    const item = next.peek()!;
    expect(item.index).toBe(index);
    const { events } = decode(item.bytes, 'demo');
    const tree = events.reduce<ReturnType<typeof reduce>>((t, e) => reduce(t, e), undefined);
    if (index === 2) expect(tree).toBeUndefined();
    else expect(tree?.[0]).toMatchObject({ children: index === 0 ? [{ text: '***', type: 'text' }] : [] });
    expect(next.acknowledge({ ...receipt, ...item, status: 'duplicate' })).toBe(true);
  }
  expect(next.peek()).toBeUndefined();
  expect(createSegments(options).emit(meta)).toBe(false);
});

it.each(['quota', 'throw', 'conflict'] as const)('keeps the durable prefix after %s', (fault) => {
  const { queue, get, options } = fixture();
  for (const e of [meta, first, change(1)]) expect(queue.emit(e)).toBe(true);
  const old = get(),
    prev = options.storage.replace;
  options.storage.replace = () => {
    if (fault === 'conflict') return false;
    throw Error(fault);
  };
  expect(queue.emit(change(2, true))).toBe(false);
  expect(queue.status()).toBe('gap');
  expect(get()).toEqual(old);
  options.storage.replace = prev;
  expect(createSegments(options).peek()?.index).toBe(0);
});

it('does not resume past a damaged segment', () => {
  const { queue, get, put, options } = fixture();
  for (const e of [meta, first, change(1), change(2, true)]) queue.emit(e);
  const raw = JSON.parse(get()!);
  raw.pending[0].bytes += ' ';
  for (const value of [JSON.stringify(raw), '{}', '{', ' '.repeat(1048577)]) {
    put(value);
    const reopened = createSegments(options);
    expect(reopened.status()).toBe('gap');
    expect(reopened.peek()).toBeUndefined();
    expect(reopened.emit(meta)).toBe(false);
    expect(get()).toBe(value);
  }
});

it.each(['before', 'after', 'throw'] as const)('erases when revoked %s the write', (when) => {
  const { queue, get, options } = fixture();
  const replace = options.storage.replace;
  options.storage.replace = (key, prev, next) => {
    if (next.includes('pending') && when === 'before') queue.erase();
    const ok = replace(key, prev, next);
    if (next.includes('pending') && when !== 'before') queue.erase();
    if (next.includes('pending') && when === 'throw') throw Error('host storage');
    return ok;
  };
  queue.emit(meta);
  queue.emit(first);
  expect(queue.emit(change(1))).toBe(false);
  expect(get()).toBe('{"deleted":true}');
  expect(createSegments(options).status()).toBe('closed');
});

it('caps the queue, keeps the original head, and reports a gap', () => {
  const { queue } = fixture();
  queue.emit(meta);
  queue.emit(first);
  for (let i = 0; i < 32; i++) expect(queue.emit(change(i, i % 2 === 1))).toBe(true);
  const head = queue.peek();
  expect(queue.emit(change(32))).toBe(false);
  expect(queue.peek()).toEqual(head);
  expect(queue.status()).toBe('gap');
});

it('does not deserialize arbitrary attributes even from a correctly hashed row', () => {
  const { queue, get, put, options } = fixture();
  queue.emit(meta);
  queue.emit(first);
  queue.emit(change(1));
  const row = JSON.parse(get()!),
    item = row.pending[0],
    file = JSON.parse(item.bytes);
  file.events[1].data.dom[0].attrs.onclick = 'PRIVATE';
  item.bytes = JSON.stringify(file);
  item.sha256 = hash(item.bytes);
  put(JSON.stringify(row));
  expect(createSegments(options).status()).toBe('gap');
});

it('projects once before serialization and never calls an inherited receipt getter', () => {
  const { queue } = fixture();
  for (const e of [meta, first, change(1)]) queue.emit(e);
  const head = queue.peek()!;
  let reads = 0;
  const inherited = Object.create({
    get status() {
      reads++;
      return 'accepted';
    },
  });
  expect(queue.acknowledge(Object.assign(inherited, binding, head, { durable: true }))).toBe(false);
  expect(reads).toBe(0);
  expect(queue.peek()).toEqual(head);
});

it('does not let rejection of an installation alter a business page', () => {
  const templateMap = { map: {}, flags: ['a'], listLengths: [] };
  let calls = 0;
  const record = bind(() => {
    calls++;
    throw Error('not expected');
  }, templateMap);
  const stop = record({
    templateMap,
    permitted: () => false,
    emit: () => {
      calls++;
    },
  });
  expect(
    stop.ready(() => {
      calls++;
      return { a: true };
    }),
  ).toBe(false);
  expect(stop.status()).toBe('closed');
  expect(calls).toBe(0);
});

it('detaches a partially mounted player after scheduler failure', () => {
  const failure = Error('frame unavailable');
  class Clock {
    play() {
      throw failure;
    }
    pause() {}
    seek() {}
    setSpeed() {}
    destroy() {}
  }
  const file = JSON.stringify({ version: 1, recordingId: 'demo', index: 0, events: [meta, first] });
  const player = mount(Clock, document.body, file, 'demo', new AbortController().signal)!;
  expect(() => player.play()).toThrow(failure);
  expect(player.status().disposed).toBe(true);
  expect(document.querySelector('iframe')).toBeNull();
});

it('checks for broken patch paths and forbids a frame after view end', () => {
  const pack = (events: Event[]) => JSON.stringify({ version: 1, recordingId: 'demo', index: 0, events });
  for (const events of [
    [meta, first, change(1, true)],
    [meta, first, exit, change(11)],
    [meta, first, change(5), change(3, true)],
  ])
    expect(() => decode(pack(events), 'demo')).toThrow();
});

it('leaves existing storage untouched if permission was never granted', () => {
  const { options } = fixture();
  let calls = 0;
  const queue = createSegments({
    ...options,
    permitted: () => false,
    storage: {
      read: () => {
        calls++;
        return null;
      },
      replace: () => {
        calls++;
        return true;
      },
    },
  });
  expect(queue.status()).toBe('closed');
  expect(queue.peek()).toBeUndefined();
  expect(calls).toBe(0);
});

it('clears the holder and stops a second descriptor read after revocation', () => {
  const templateMap = { map: {}, flags: ['a', 'b'], listLengths: [] };
  let active = true,
    calls = 0;
  const record = bind(() => {
    throw Error('no access');
  }, templateMap);
  const stop = record({
    templateMap,
    permitted: () => active,
    emit: () => {
      calls++;
    },
  });
  const obj = new Proxy(
    { a: true, b: false },
    {
      getOwnPropertyDescriptor(target, key) {
        if (key === 'a') active = false;
        else calls++;
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    },
  );
  expect(stop.ready(() => obj)).toBe(false);
  expect(stop.status()).toBe('closed');
  expect(calls).toBe(0);
});

it('does not turn a storage read fault into a new owner or expose a deleted entry', () => {
  const { options, queue, put } = fixture();
  queue.emit(meta);
  queue.emit(first);
  queue.emit(change(1));
  put('{"deleted":true}');
  expect(queue.peek()).toBeUndefined();
  expect(queue.emit(change(2, true))).toBe(false);
  expect(createSegments(options).status()).toBe('closed');
});

it.each(['decline', 'throw', 'digest', 'erase-failed', 'recover'])(
  'retires storage on withdrawal inside a failing %s operation',
  mode => {
    const { options, get, queue: writer } = fixture();
    for (const e of [meta, first, change(1)]) expect(writer.emit(e)).toBe(true);
    writer.dispose();
    let permitted = true;
    let blockErase = mode === 'erase-failed';
    let failing = mode === 'recover';
    const deleted = '{"deleted":true}';
    let erasures = 0;
    const queue = createSegments({
      ...options,
      permitted: () => permitted,
      storage: {
        read() {
          if (mode === 'recover' && failing) {
            failing = permitted = false;
            throw Error('unavailable during recovery');
          }
          return get();
        },
        replace(key, previous, next) {
          if (next === deleted) {
            erasures++;
            return !blockErase && options.storage.replace(key, previous, next);
          }
          permitted = false;
          if (mode === 'decline') return false;
          options.storage.replace(key, previous, next);
          throw Error('unconfirmed write');
        },
      },
      sha256(bytes) {
        if (mode === 'digest') {
          permitted = false;
          throw Error('digest unavailable');
        }
        return hash(bytes);
      },
    });
    if (mode !== 'recover' && mode !== 'digest') {
      expect(queue.acknowledge({ ...receipt, ...queue.peek()! })).toBe(false);
    }
    expect(queue.status()).toBe('closed');
    expect(erasures).toBe(1);
    if (blockErase) {
      expect(get()).not.toBe(deleted);
      blockErase = false;
      expect(queue.erase()).toBe(true);
    }
    expect(get()).toBe(deleted);
    permitted = true;
    expect(queue.peek()).toBeUndefined();
  },
);
