import { expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { createSegments } from '../scripts/wechat/arms/segments';
import { createRecorder } from '../scripts/wechat/arms/runtime';
import { decode, project, snapshot, type Event } from '../scripts/wechat/arms/wire';
import { joinPages } from '../scripts/wechat/arms/journey';
import type { Box } from '../scripts/wechat/arms/surface';
import type { Plan } from '../scripts/wechat/engine';

const yes = () => true;
const tree = [{ type: 'element' as const, tag: 'view', attrs: {}, children: [] }];
const map: Plan = { map: {}, flags: ['flag'], listLengths: [], surfaces: ['view'] };
const read = () => ({ flag: true });
const meta = project({ type: 4, data: {} }, 0);
const frame = snapshot(tree, 0, 0, [{ kind: 'view' }]);
const rect: Box = { width: 200, height: 48, left: 4, top: 10, radius: 6, tone: 'teal' };
const sample = (time: number) =>
  project({ type: 3, data: { source: 5, nodes: [{ selector: 's0', rect }] } }, time, 3);
const close = project({ type: 4, data: { viewEnd: true } }, 20);
function recorder() {
  const events: Event[] = [];
  let release = () => {};
  const start = createRecorder(
    (_map, send) => ({
      start() {
        send(meta);
        release = () => send(snapshot(tree, 0));
      },
      close() {},
      hide() {
        send(close);
      },
      update() {},
      action() {},
    }),
    map,
  );
  const grants = { layout: true, visual: true, scroll: true };
  const stop = start({
    templateMap: map,
    version: 3,
    layoutPermitted: () => grants.layout,
    permitted: () => grants.visual,
    scrollPermitted: () => grants.scroll,
    now: () => 0,
    emit: (e) => events.push(e),
  });
  expect(stop.ready(read)).toBe(true);
  return { stop, release, events, grants };
}
it('accepts a layout callback before the asynchronous baseline and orders it after the snapshot', () => {
  const { stop, events, release } = recorder();
  const deliver = stop.measure();
  expect(stop.status()).toBe('loading');
  expect(deliver?.(() => [rect])).toBe(true);
  release();
  expect(events).toEqual([meta, frame, sample(0)]);
  stop();
});
it('refuses a stale measurement after the observed page has scrolled', () => {
  const { stop, release } = recorder();
  release();
  const deliver = stop.measure()!;
  stop.scroll(() => 200);
  let reads = 0;
  expect(
    deliver(() => {
      reads++;
      return [rect];
    }),
  ).toBe(false);
  expect(reads).toBe(0);
  stop();
});
it('never re-checks the length of a measurement list through a business getter', () => {
  const { stop, release } = recorder();
  release();
  let reads = 0;
  const rows = new Proxy([rect], {
    get(target, key, receiver) {
      if (key === 'length') reads++;
      return Reflect.get(target, key, receiver);
    },
  });
  expect(stop.measure()!(() => rows)).toBe(true);
  expect(reads).toBe(0);
  stop();
});
it('does not accept a field sample for a slot of the wrong kind', () => {
  const { stop, release } = recorder();
  release();
  let calls = 0;
  expect(
    stop.component(0, () => {
      calls++;
      return false;
    }),
  ).toBe(false);
  expect(calls).toBe(0);
  expect(stop.status()).toBe('gap');
});

function store() {
  let value: string | null = null,
    fail = false,
    writes = 0;
  const options = {
    version: 3 as const,
    scope: 'lab',
    policyVersion: 'rev1',
    recordingId: 'scene',
    identityEpoch: 1,
    permitted: yes,
    sha256: (raw: string) => createHash('sha256').update(raw).digest('hex'),
    storage: {
      read: () => value,
      replace: (_key: string, previous: string | null, next: string) => {
        if (fail || value !== previous) return false;
        value = next;
        writes++;
        return true;
      },
    },
  };
  return {
    options,
    read: () => value,
    fail: () => {
      fail = true;
    },
    writes: () => writes,
    replace: (raw: string) => {
      value = raw;
    },
  };
}
it('leaves the original batching behavior in effect unless explicitly enabled', () => {
  const db = store(),
    queue = createSegments(db.options);
  for (const event of [meta, frame, sample(5)]) expect(queue.emit(event)).toBe(true);
  expect(db.writes()).toBe(0);
  expect(queue.flush()).toBe(true);
  const head = queue.peek()!;
  expect(decode(head.bytes, 'scene').events).toEqual([meta, frame, sample(5)]);
  expect(db.writes()).toBe(1);
});
it('keeps a draft out of delivery until sealed and preserves it while acknowledging a prior segment', () => {
  const db = store(),
    config = { ...db.options, persistTail: true, batchSize: 2 };
  const queue = createSegments(config);
  for (const e of [meta, frame, sample(1)]) expect(queue.emit(e)).toBe(true);
  expect(queue.peek()).toBeUndefined();
  expect(queue.emit(sample(3))).toBe(true);
  const head = queue.peek()!;
  expect(queue.emit(sample(5))).toBe(true);
  expect(queue.acknowledge({ ...config, ...head, status: 'accepted', durable: true })).toBe(true);
  expect(queue.peek()).toBeUndefined();
  const saved = JSON.parse(db.read()!).draft;
  expect(saved).toBeDefined();
  queue.dispose();
  for (let i = 0; i < 3; i++) {
    const reopened = createSegments(config);
    expect(reopened.peek()).toEqual(saved);
    expect(reopened.emit(meta)).toBe(false);
    reopened.dispose();
  }
  const drain = createSegments(config);
  expect(drain.acknowledge({ ...config, ...saved, status: 'duplicate', durable: true })).toBe(true);
  expect(createSegments(config).peek()).toBeUndefined();
});
it('recovers the last confirmed tail if the next atomic replacement fails', () => {
  const db = store(),
    config = { ...db.options, persistTail: true };
  const queue = createSegments(config);
  for (const e of [meta, frame, sample(1)]) queue.emit(e);
  const previous = db.read();
  db.fail();
  expect(queue.emit(sample(2))).toBe(false);
  expect(queue.status()).toBe('gap');
  expect(db.read()).toBe(previous);
  const part = createSegments(config).peek()!;
  expect(decode(part.bytes, 'scene').events).toEqual([meta, frame, sample(1)]);
});
it.each(['sha256', 'index', 'bytes'])(
  'rejects a damaged %s in an interrupted tail without overwriting it',
  (field) => {
    const db = store(),
      config = { ...db.options, persistTail: true };
    const queue = createSegments(config);
    for (const e of [meta, frame, sample(1)]) queue.emit(e);
    const row = JSON.parse(db.read()!);
    row.draft[field] = 'wrong';
    db.replace(JSON.stringify(row));
    const count = db.writes();
    const next = createSegments(config);
    expect(next.status()).toBe('gap');
    expect(next.peek()).toBeUndefined();
    expect(db.writes()).toBe(count);
  },
);
it('prevents a revocation during draft replacement from resurrecting the recording', () => {
  const db = store();
  const config = {
    ...db.options,
    persistTail: true,
    storage: {
      ...db.options.storage,
      replace: (key: string, old: string | null, next: string): boolean => {
        if (next.includes('draft')) queue.erase();
        return db.options.storage.replace(key, old, next);
      },
    },
  };
  const queue = createSegments(config);
  queue.emit(meta);
  expect(queue.emit(frame)).toBe(false);
  expect(db.read()).toBe('{"deleted":true}');
  expect(createSegments(config).status()).toBe('closed');
});
it('keeps mixed-format page boundaries explicit and refuses a missing visit end', () => {
  const file = (recordingId: string, version: number, events: Event[]) => ({
    recordingId,
    segments: [JSON.stringify({ version, recordingId, index: 0, events })],
  });
  const a = file('first', 1, [meta, snapshot(tree, 0), close]);
  const b = file('second', 3, [
    { ...meta, timestamp: 30 },
    { ...frame, timestamp: 30 },
  ]);
  expect(joinPages([a, b])).toMatchObject({ starts: [0, 30], complete: false });
  expect(() => joinPages([b, a])).toThrow();
  expect(() => joinPages([a, a])).toThrow();
  expect(() => joinPages([a, file('other', 3, [meta, frame])])).toThrow();
  expect(() => joinPages([])).toThrow();
});
it.each(['visual', 'layout', 'scroll'] as const)('rechecks %s permission between measurements', (key) => {
  const { stop, release, grants } = recorder();
  release();
  const deliver = stop.measure()!;
  grants[key] = false;
  let reads = 0;
  expect(
    deliver(() => {
      reads++;
      return [rect];
    }),
  ).toBe(false);
  expect(reads).toBe(0);
  expect(stop.status()).toBe('closed');
});

const limited = () => ({ maxEvents: 3, maxIntervalMs: 10 });
it('saves the first snapshot, then uses whichever draft threshold is reached first', () => {
  const db = store(),
    policy = limited(),
    config = { ...db.options, persistTail: policy };
  const q = createSegments(config);
  policy.maxEvents = 1;
  policy.maxIntervalMs = 1;
  const sequence = [meta, frame, sample(1), sample(2), sample(2), sample(11), sample(12), sample(13)];
  for (const [i, e] of sequence.entries()) {
    expect(q.emit(e)).toBe(true);
    expect(db.writes()).toBe([0, 1, 1, 1, 2, 2, 3, 3][i]);
    expect(q.peek()).toBeUndefined();
  }
  q.dispose();
  const next = createSegments(db.options);
  expect(decode(next.peek()!.bytes, 'scene').events).toEqual(sequence.slice(0, -1));
});
it('seals on explicit flush and hide even below the draft thresholds', () => {
  const db = store(),
    q = createSegments({ ...db.options, persistTail: limited() });
  for (const e of [meta, frame, sample(1)]) expect(q.emit(e)).toBe(true);
  expect(q.flush()).toBe(true);
  expect(db.writes()).toBe(2);
  expect(decode(q.peek()!.bytes, 'scene').events.at(-1)).toEqual(sample(1));
  expect(q.emit(sample(3))).toBe(true);
  expect(db.writes()).toBe(3);
  expect(q.emit(sample(4))).toBe(true);
  expect(q.emit(close)).toBe(true);
  expect(db.writes()).toBe(4);
  const row = JSON.parse(db.read()!);
  expect(row.draft).toBeUndefined();
  expect(decode(row.pending[1].bytes, 'scene').events.slice(2)).toEqual([sample(3), sample(4), close]);
});
it('preserves the draft clock across delivery of an earlier segment and a failed refresh', () => {
  const db = store(),
    config = { ...db.options, persistTail: limited(), batchSize: 8 },
    q = createSegments(config);
  for (const e of [meta, frame, sample(1), sample(2), sample(3), sample(4)]) expect(q.emit(e)).toBe(true);
  expect(q.flush()).toBe(true);
  for (const e of [sample(5), sample(6)]) expect(q.emit(e)).toBe(true);
  const head = q.peek()!;
  expect(q.acknowledge({ ...config, ...head, durable: true, status: 'accepted' })).toBe(true);
  expect(q.emit(sample(14))).toBe(true);
  const stored = db.read();
  db.fail();
  expect(q.emit(sample(15))).toBe(false);
  expect(db.read()).toBe(stored);
  const next = createSegments(db.options);
  expect(decode(next.peek()!.bytes, 'scene').events.slice(2)).toEqual([sample(5)]);
});
it('checks revocation even on skipped draft writes', () => {
  const db = store();
  let authorized = true;
  const q = createSegments({ ...db.options, persistTail: limited(), permitted: () => authorized });
  expect(q.emit(meta) && q.emit(frame)).toBe(true);
  authorized = false;
  expect(q.emit(sample(1))).toBe(false);
  expect(db.read()).toBe('{"deleted":true}');
  expect(q.status()).toBe('closed');
});
it('rejects invalid draft thresholds before accessing storage', () => {
  const db = store();
  let reads = 0;
  for (const value of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    for (const key of ['maxEvents', 'maxIntervalMs']) {
      expect(() =>
        createSegments({
          ...db.options,
          persistTail: { ...limited(), [key]: value },
          storage: {
            ...db.options.storage,
            read: () => {
              reads++;
              return null;
            },
          },
        }),
      ).toThrow();
    }
  }
  expect(reads).toBe(0);
});
