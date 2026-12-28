import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { createRecorder, bind } from '../scripts/wechat/arms/runtime';
import { mount, mountClock } from '../scripts/wechat/arms/view';
import { decode, type Event } from '../scripts/wechat/arms/wire';
import type { Clock, CaptureEngine } from '../scripts/wechat/engine';

const legacy = readFileSync('scripts/wechat/history/structure-v1.json', 'utf8');
it('releases a clock that revokes access before its constructor returns without seeking', () => {
  const grant = new AbortController();
  const calls: string[] = [];
  class Clock {
    constructor() {
      grant.abort();
    }
    play() {}
    pause() {}
    setSpeed() {}
    seek() {
      calls.push('seek');
    }
    destroy() {
      calls.push('release');
    }
  }
  const root = document.createElement('div');
  document.body.append(root);
  try {
    expect(mount(Clock, root, legacy, 'demo', grant.signal)).toBeUndefined();
    expect(root.childElementCount).toBe(0);
    expect(calls).toEqual(['release']);
  } finally {
    root.remove();
  }
});

const templateMap = { map: {}, flags: ['active'], listLengths: [] };
const source = () => ({ active: true });
const permitted = () => true;
const baseline = { type: 2, data: { dom: [] } };
const meta = { type: 4, data: {} };
const alternate: CaptureEngine = (_map, send) => ({
  start() {
    send(meta);
    send(baseline);
  },
  update() {
    send({
      type: 3,
      data: {
        source: 9,
        patches: [
          {
            op: 'insert',
            path: [],
            index: 0,
            node: { type: 'element', tag: 'text', attrs: { title: 'private' }, children: [] },
          },
        ],
      },
    });
  },
  action() {
    send({ type: 5, data: { tag: 'mark' } });
  },
  hide() {
    send({ type: 4, data: { viewEnd: true } });
  },
  close() {},
});
const record = createRecorder(alternate, templateMap);

it('uses a synchronous source and a linear clock without the platform adapter', () => {
  const events: Event[] = [];
  let now = 0,
    closed = 0;
  const stop = record({
    templateMap,
    permitted,
    actions: permitted,
    now: () => now,
    emit: (e) => events.push(e),
  });
  expect(stop.ready(source)).toBe(true);
  expect(stop.status()).toBe('ready');
  now = 20;
  stop.update(() => ({ active: false }));
  now = 30;
  stop.addCustomEvent('mark');
  now = 40;
  stop.hide();
  const bytes = JSON.stringify({ version: 1, recordingId: 'alt', index: 0, events });
  expect(bytes).not.toContain('private');
  expect(decode(bytes, 'alt').events.map((e) => e.type)).toEqual([4, 2, 3, 5, 4]);
  const clock: Clock = (input, sink) => ({
    seek(ms) {
      sink.reset();
      for (const e of input) if (e.timestamp <= ms) sink.event(e);
      sink.progress(ms, 40);
    },
    setSpeed() {},
    play() {},
    pause() {},
    destroy() {
      closed++;
    },
  });
  const root = document.createElement('div');
  document.body.append(root);
  const grant = new AbortController();
  try {
    const player = mountClock(clock, root, bytes, 'alt', grant.signal)!;
    const doc = (root.firstChild as HTMLIFrameElement).contentDocument!;
    for (const time of [0, 20, 30, 40, 30, 0]) {
      player.seek(time);
      expect(player.status().visible).toBe(time !== 40);
      expect(player.status().label).toBe(time === 30 ? 'mark' : '');
      expect(doc.querySelectorAll('[data-kind=text]').length).toBe(time >= 20 && time < 40 ? 1 : 0);
    }
    grant.abort();
    player.destroy();
    expect(closed).toBe(1);
    expect(root.children.length).toBe(0);
  } finally {
    grant.abort();
    root.remove();
  }
});

it('stops a backend rejected before record returns and never constructs a page', () => {
  const calls: string[] = [];
  const start = bind(
    () => ({
      record(config: object) {
        (config as { emit: (event: unknown) => void }).emit(meta);
        return () => calls.push('release');
      },
      page() {
        calls.push('page');
        return {};
      },
      addCustomEvent() {},
    }),
    templateMap,
  );
  const stop = start({ templateMap, permitted, emit: () => false });
  expect(stop.ready(source)).toBe(false);
  expect(stop.status()).toBe('gap');
  stop();
  expect(calls).toEqual(['release']);
});

it.each([[baseline], [meta, meta], [meta, baseline, baseline], [meta, { type: 99, data: {} }]])(
  'rejects invalid source order %# without leaving the page wrapped',
  (...sequence) => {
    const native = () => 123;
    const page = { setData: native, data: { active: false } };
    let closed = 0;
    const start = createRecorder(
      (map, send) => ({
        ...alternate(map, send),
        start() {
          for (const event of sequence) send(event);
        },
        close() {
          closed++;
        },
      }),
      templateMap,
    );
    const stop = start({ templateMap, permitted, emit: () => true });
    expect(stop.observe(page, native)).toBe(false);
    expect(stop.status()).toBe('gap');
    expect(page.setData).toBe(native);
    expect(closed).toBe(1);
  },
);

it('requires separate scroll permission and never reads an offset after denial', () => {
  let reads = 0;
  const read = () => ++reads;
  const events: Event[] = [];
  const config = { templateMap, permitted, emit: (e: Event) => events.push(e) };
  const first = record(config);
  first.ready(source);
  expect(first.scroll(read)).toBe(false);
  first();
  const denied = record({ ...config, version: 2 });
  expect(denied.ready(source)).toBe(false);
  expect(denied.scroll(read)).toBe(false);
  let active = true;
  const second = record({ ...config, version: 2, scrollPermitted: () => active });
  second.ready(source);
  active = false;
  expect(second.scroll(read)).toBe(false);
  expect(second.status()).toBe('closed');
  expect(reads).toBe(0);
  expect(events.map((e) => e.type)).toEqual([4, 2, 4, 2]);
});
it('checks permission again after a lazy scroll read', () => {
  let active = true;
  const events: Event[] = [];
  const stop = record({
    templateMap,
    version: 2,
    permitted,
    scrollPermitted: () => active,
    emit: (e) => events.push(e),
  });
  stop.ready(source);
  expect(
    stop.scroll(() => {
      active = false;
      return 21;
    }),
  ).toBe(false);
  expect(events.map((e) => e.type)).toEqual([4, 2]);
  expect(stop.status()).toBe('closed');
});
it('coalesces duplicate positions, clamps bounce, and rejects oversized positions', () => {
  const events: Event[] = [];
  const stop = record({
    templateMap,
    version: 2,
    permitted,
    scrollPermitted: permitted,
    emit: (e) => events.push(e),
  });
  stop.ready(source);
  for (const pos of [-2, 12.1, 12.3, -1, 0, 1e6]) expect(stop.scroll(() => pos)).toBe(true);
  expect(stop.scroll(() => 1e6 + 1)).toBe(false);
  expect(stop.status()).toBe('gap');
  expect(events.map((e) => (e.data as { scrollTop?: number }).scrollTop)).toEqual([undefined, 0, 12, 0, 1e6]);
});

it('refuses a late backend patch instead of giving it the preceding update timestamp', () => {
  let receive: (e: unknown) => void = () => {};
  const events: Event[] = [];
  const start = createRecorder((map, send) => {
    receive = send;
    return alternate(map, send);
  }, templateMap);
  const stop = start({ templateMap, permitted, emit: (e) => events.push(e) });
  stop.ready(source);
  stop.update(() => ({ active: false }));
  receive({ type: 3, data: { source: 9, patches: [{ op: 'remove', path: [], index: 0 }] } });
  expect(events.map((e) => e.type)).toEqual([4, 2, 3]);
  expect(stop.status()).toBe('gap');
});
it('rejects backend output before a session has actually started', () => {
  const events: Event[] = [];
  let closes = 0;
  const start = createRecorder((map, send) => {
    send(meta);
    return {
      ...alternate(map, send),
      close() {
        closes++;
      },
    };
  }, templateMap);
  const stop = start({ templateMap, permitted, emit: (e) => events.push(e) });
  expect(stop.ready(source)).toBe(false);
  expect(stop.status()).toBe('gap');
  expect(events).toHaveLength(0);
  expect(closes).toBe(1);
});

it.each(['ignored', 'replaced'])('checks the installed setData before reading data when a host write is %s', mode => {
  let dataReads = 0, outputs = 0;
  const original = function (this: unknown, input: unknown) { return [this, input]; };
  const page = new Proxy({ data: source(), setData: original }, {
    defineProperty(target, key, slot) {
      if (key === 'setData' && slot.value !== original) {
        if (mode === 'replaced') {
          target.setData = function (this: unknown, input: unknown) {
            return Reflect.apply(slot.value, this, [input]);
          };
        }
        return true;
      }
      return Reflect.defineProperty(target, key, slot);
    },
    getOwnPropertyDescriptor(target, key) {
      if (key === 'data') dataReads++;
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });
  const handle = createRecorder(alternate, templateMap)({ templateMap, permitted, emit() { outputs++; } });
  try {
    expect(handle.observe(page, original)).toBe(false);
    expect(handle.status()).toBe('gap');
    const patch = { active: false };
    const result = page.setData(patch);
    expect(result[0]).toBe(page);
    expect(result[1]).toBe(patch);
    expect([outputs, dataReads]).toEqual([0, 0]);
  } finally { handle(); }
});
