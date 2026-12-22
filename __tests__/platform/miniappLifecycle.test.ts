import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMiniAppRecorder, getSigillum } from '../../src/miniapp';
import { createTaroRecorder, getTaroSigillum } from '../../src/miniapp-taro';
import { TaroAdapter } from '../../src/platform/miniapp/taro';
import { WechatAdapter } from '../../src/platform/miniapp/wechat';

const hide = new Set<() => void>();
const show = new Set<() => void>();
const page = vi.fn(function (this: unknown, ...args: unknown[]) { return [this, ...args]; });

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('Page', page);
  vi.stubGlobal('wx', {
    onAppHide: (fn: () => void) => hide.add(fn),
    offAppHide: (fn: () => void) => hide.delete(fn),
    onAppShow: (fn: () => void) => show.add(fn),
    offAppShow: (fn: () => void) => show.delete(fn),
  });
});

afterEach(() => {
  hide.clear();
  show.clear();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe.each([
  { platform: 'wechat', create: createMiniAppRecorder, current: getSigillum },
  { platform: 'taro', create: createTaroRecorder, current: getTaroSigillum },
])('$platform recorder lifetime', ({ create, current }) => {
  it.each(['before hide', 'while hidden', 'without hide'])('preserves an explicit pause %s', mode => {
    const recorder = create({});
    try {
      recorder.start();
      if (mode !== 'while hidden') recorder.pause();
      if (mode !== 'without hide') [...hide][0]!();
      if (mode === 'while hidden') recorder.pause();
      const count = recorder.getEventCount();
      [...show][0]!();
      recorder.identify('not-recorded');
      expect(recorder.getStatus()).toBe('paused');
      expect(recorder.getEventCount()).toBe(count);
      recorder.resume();
      recorder.identify('allowed');
      expect(recorder.getEventCount()).toBe(count + 1);
      [...hide][0]!();
      [...show][0]!();
      expect(recorder.getStatus()).toBe('recording');
    } finally { recorder.destroy(); }
  });

  it('keeps lifecycle listeners when initial recording is paused synchronously', async () => {
    let once = true;
    const recorder = create({ onStatusChange(status) {
      if (once && status === 'recording') { once = false; recorder.pause(); }
    } });
    try {
      recorder.start();
      expect(recorder.getStatus()).toBe('paused');
      recorder.resume();
      expect([show.size, hide.size]).toEqual([1, 1]);
      [...hide][0]!();
      expect(recorder.getStatus()).toBe('paused');
      [...show][0]!();
      await recorder.stop();
      expect(recorder.exportRecording()?.recording.events.map(e => e.type)).toEqual([
        'session_start', 'app_hide', 'app_show', 'session_end',
      ]);
    } finally { recorder.destroy(); }
  });

  it('does not pause the replacement session from a previous app_hide callback', () => {
    const recorder = create({ onEventEmit(event) {
      if (event.type === 'app_hide') {
        void recorder.stop();
        recorder.start();
      }
    } });
    try {
      recorder.start();
      const old = recorder.getSessionId();
      [...hide][0]!();
      expect(recorder.getSessionId()).not.toBe(old);
      expect(recorder.getStatus()).toBe('recording');
      expect(recorder.getEventCount()).toBe(1);
      expect([show.size, hide.size]).toEqual([1, 1]);
    } finally { recorder.destroy(); }
  });

  it('does not inject app_show into a new session opened during resume', () => {
    const recorder = create({ onStatusChange(status, last) {
      if (status === 'recording' && last === 'paused') {
        void recorder.stop();
        recorder.start();
      }
    } });
    try {
      recorder.start();
      const old = recorder.getSessionId();
      [...hide][0]!();
      [...show][0]!();
      expect(recorder.getSessionId()).not.toBe(old);
      expect(recorder.getEventCount()).toBe(1);
    } finally { recorder.destroy(); }
  });

  it('bounds native listeners without off APIs across sessions and concurrent recorders', async () => {
    delete (globalThis as any).wx.offAppHide;
    delete (globalThis as any).wx.offAppShow;
    const first = create({});
    const second = create({});
    try {
      for (let i = 0; i < 20; i++) { first.start(); await first.stop(); }
      first.start();
      second.start();
      expect([hide.size, show.size]).toEqual([1, 1]);
      [...hide][0]!();
      expect([first.getStatus(), second.getStatus()]).toEqual(['paused', 'paused']);
      first.destroy();
      [...show][0]!();
      expect(second.getStatus()).toBe('recording');
      expect(first.getStatus()).not.toBe('recording');
    } finally { first.destroy(); second.destroy(); }
  });

  it('respects disabled page lifecycle capture even with query data', async () => {
    const received: string[] = [];
    const active = create({
      monitoring: { capture: { pageLifecycle: false } },
      onEventEmit: event => received.push(event.type),
    });
    vi.stubGlobal('getCurrentPages', () => [{ route: '/private', options: { token: 'sample' } }]);
    const showPage = vi.spyOn(create === createMiniAppRecorder ? WechatAdapter.prototype : TaroAdapter.prototype,
      'onPageShow');
    try {
      active.start();
      const config = { onShow() {}, onHide() {} };
      (globalThis as any).Page(config);
      config.onShow();
      showPage.mock.calls[0]?.[0]({ path: '/private', query: { token: 'sample' } });
      config.onHide();
      [...hide][0]!();
      [...show][0]!();
      await active.stop();
      expect(received).toEqual(['session_start', 'app_hide', 'app_show']);
      expect(active.exportRecording()?.recording.events.map(event => event.type)).toEqual([...received, 'session_end']);
      expect(active.getSummary()?.visitedPages).toEqual([]);
      expect(JSON.stringify(active.exportRecording())).not.toContain('sample');
      expect(showPage).not.toHaveBeenCalled();
    } finally { active.destroy(); showPage.mockRestore(); }
  });

  it('survives an unavailable native lifecycle API and still records manually', async () => {
    const error = new Error('unsupported');
    const onError = vi.fn();
    (globalThis as any).wx.onAppShow = () => { throw error; };
    const recorder = create({ onError });
    try {
      expect(() => recorder.start()).not.toThrow();
      recorder.identify('manual');
      expect(onError).toHaveBeenCalledWith(error);
      expect(hide.size).toBe(0);
      await recorder.stop();
      expect(recorder.exportRecording()?.recording.events.map(e => e.type))
        .toEqual(['session_start', 'identify', 'session_end']);
    } finally { recorder.destroy(); }
  });

  it('removes a subscription even if registration synchronously stops the session', () => {
    const recorder = create({});
    (globalThis as any).wx.onAppHide = (cb: () => void) => { hide.add(cb); void recorder.stop(); };
    try {
      recorder.start();
      expect(recorder.getStatus()).toBe('stopped');
      expect([hide.size, show.size]).toEqual([0, 0]);
    } finally { recorder.destroy(); }
  });

  it('rolls back a native listener registered just before a platform exception', () => {
    (globalThis as any).wx.onAppHide = (cb: () => void) => { hide.add(cb); throw Error('partial'); };
    const recorder = create({ onError() { throw Error('diagnostic'); } });
    try {
      recorder.start();
      expect([show.size, hide.size]).toEqual([0, 0]);
      expect(recorder.getStatus()).toBe('recording');
    } finally { recorder.destroy(); }
  });

  it('does not auto-pause forever when the platform has no show API', () => {
    delete (globalThis as any).wx.onAppShow;
    const recorder = create({});
    try {
      recorder.start();
      for (const callback of hide) callback();
      expect(recorder.getStatus()).toBe('recording');
    } finally { recorder.destroy(); }
  });

  it('seals a session only once when native teardown reenters stop', async () => {
    const full = vi.fn().mockResolvedValue({ success: true });
    const recorder = create({ onUpload: full });
    (globalThis as any).wx.offAppHide = (cb: () => void) => {
      hide.delete(cb);
      recorder.identify('too late');
      void recorder.stop();
    };
    try {
      recorder.start();
      await recorder.stop();
      expect(full).toHaveBeenCalledOnce();
      expect(recorder.exportRecording()!.recording.events.map(event => event.type))
        .toEqual(['session_start', 'session_end']);
    } finally { recorder.destroy(); }
  });

  it('detaches listeners on a duration limit and ignores an earlier app callback after restart', async () => {
    const recorder = create({ maxDuration: 1000 });
    try {
      recorder.start();
      expect([show.size, hide.size]).toEqual([1, 1]);
      const stale = [...hide][0]!;
      await vi.advanceTimersByTimeAsync(1000);
      expect(recorder.getStatus()).toBe('stopped');
      expect([show.size, hide.size]).toEqual([0, 0]);
      expect((globalThis as any).Page).toBe(page);
      recorder.start();
      stale();
      expect(recorder.getStatus()).toBe('recording');
      expect(recorder.getEventCount()).toBe(1);
      [...hide][0]!();
      expect(recorder.getStatus()).toBe('paused');
      [...show][0]!();
      expect(recorder.getStatus()).toBe('recording');
      await recorder.stop();
      expect([show.size, hide.size]).toEqual([0, 0]);
    } finally { recorder.destroy(); }
  });

  it('does not attach listeners after stop in the initial status callback', () => {
    const recorder = create({
      onStatusChange(next) { if (next === 'recording') void recorder.stop(); },
    });
    try {
      recorder.start();
      expect(recorder.getStatus()).toBe('stopped');
      expect([show.size, hide.size]).toEqual([0, 0]);
    } finally { recorder.destroy(); }
  });

  it('does not restart from the destroy callback or clear a replacement instance', () => {
    const first = create({ onStatusChange(next) { if (next === 'stopped') first.start(); } });
    first.start();
    const second = create({});
    try {
      first.destroy();
      expect(current()).toBe(second);
      expect(first.getStatus()).toBe('stopped');
      expect([show.size, hide.size, vi.getTimerCount()]).toEqual([0, 0, 0]);
    } finally { second.destroy(); }
  });
});

it('preserves Page delegation, host receiver, arguments and later wrappers', () => {
  const adapter = new WechatAdapter();
  const handler = vi.fn();
  const off = adapter.onPageShow(handler);
  const patched = (globalThis as any).Page;
  expect(patched).not.toBe(page);
  const receiver = {};
  const config = { onShow: vi.fn(() => 7) };
  expect(Reflect.apply(patched, receiver, [config, 2])).toEqual([receiver, config, 2]);
  expect(config.onShow()).toBe(7);
  expect(handler).toHaveBeenCalledOnce();
  const later = (globalThis as any).Page = function (this: unknown, ...args: unknown[]) {
    return Reflect.apply(patched, this, args);
  };
  off();
  adapter.destroy();
  expect((globalThis as any).Page).toBe(later);
  const frozen = Object.freeze({});
  expect(later.call(receiver, frozen, 3)).toEqual([receiver, frozen, 3]);
  expect(page).toHaveBeenCalledTimes(2);
});

it('keeps the Taro host callable after stop during dispatch and third-party wrapping', () => {
  const dispatch = vi.fn(function (this: unknown, ...args: unknown[]) { return [this, ...args]; });
  class Element { dispatchEvent = dispatch; }
  Element.prototype.dispatchEvent = dispatch;
  const adapter = new TaroAdapter({ runtime: { TaroElement: Element } });
  const seen = vi.fn(() => interceptor.stop());
  const interceptor = adapter.createEventInterceptor(seen);
  interceptor.start();
  const wrapped = Element.prototype.dispatchEvent;
  expect(wrapped).not.toBe(dispatch);
  const later = Element.prototype.dispatchEvent = function (this: unknown, ...args: unknown[]) {
    return Reflect.apply(wrapped, this, args);
  } as typeof dispatch;
  const target = { nodeName: 'button', uid: 'button', dataset: {} };
  const tap = { type: 'tap', detail: { x: 1, y: 1 } };
  expect(later.call(target, tap, 4)).toEqual([target, tap, 4]);
  expect(seen).toHaveBeenCalledOnce();
  expect(Element.prototype.dispatchEvent).toBe(later);
  expect(later.call(target, tap)).toEqual([target, tap]);
  expect(dispatch).toHaveBeenCalledTimes(2);
  adapter.destroy();
});

it('keeps a shared interceptor installed until the last observer stops and preserves a thrown value', () => {
  const thrown = new Error('host');
  const dispatch = vi.fn(() => { throw thrown; });
  const runtime = { TaroElement: { prototype: { dispatchEvent: dispatch } } };
  const a = new TaroAdapter({ runtime });
  const b = new TaroAdapter({ runtime });
  const left = vi.fn();
  const right = vi.fn();
  const first = a.createEventInterceptor(left);
  const second = b.createEventInterceptor(right);
  first.start();
  const installed = runtime.TaroElement.prototype.dispatchEvent;
  second.start();
  expect(runtime.TaroElement.prototype.dispatchEvent).toBe(installed);
  const receiver = { nodeName: 'button', uid: 'button', dataset: {} };
  const fire = () => {
    let error: unknown;
    try { Reflect.apply(runtime.TaroElement.prototype.dispatchEvent, receiver, [{ type: 'tap' }]); }
    catch (reason) { error = reason; }
    expect(error).toBe(thrown);
  };
  fire();
  expect(left).toHaveBeenCalledOnce();
  expect(right).toHaveBeenCalledOnce();
  first.stop();
  vi.advanceTimersByTime(1000);
  fire();
  expect(left).toHaveBeenCalledOnce();
  expect(right).toHaveBeenCalledTimes(2);
  second.stop();
  expect(runtime.TaroElement.prototype.dispatchEvent).toBe(dispatch);
  expect(dispatch).toHaveBeenCalledTimes(2);
  a.destroy();
  b.destroy();
});

it('does not include pages visited during an explicit WeChat pause in the summary', () => {
  vi.stubGlobal('getCurrentPages', () => [{ route: 'paused-page' }]);
  const recorder = createMiniAppRecorder({});
  try {
    recorder.start();
    const config = { onShow: vi.fn(() => 7) };
    (globalThis as any).Page(config);
    recorder.pause();
    expect(config.onShow()).toBe(7);
    expect(recorder.getSummary()?.visitedPages).toEqual([]);
  } finally { recorder.destroy(); }
});

describe.each(['wechat', 'taro'])('%s interaction boundaries', platform => {
  function fixture(filter?: (event: import('../../src/core/types').TrackEvent) => boolean, pageLifecycle = true) {
    const host = vi.fn(() => 17);
    const runtime = { TaroElement: { prototype: { dispatchEvent: host } } };
    const monitoring = { preset: 'full' as const, capture: { pageLifecycle }, eventFilter: filter };
    const adapter = platform === 'wechat'
      ? new WechatAdapter({ monitoring }) : new TaroAdapter({ runtime, monitoring });
    const events: string[] = [];
    const observer = adapter.createEventInterceptor(event => events.push(event.type));
    observer.start();
    const dispatch = (type: string, detail: Record<string, any> = {}) => {
      const event = { type, timeStamp: Date.now(), detail };
      if ('track' in observer) {
        (observer as import('../../src/platform/types').MiniAppEventInterceptor).track(type, event);
      } else {
        expect(Reflect.apply(runtime.TaroElement.prototype.dispatchEvent, { uid: 'a' }, [event])).toBe(17);
      }
    };
    return { events, observer, adapter, dispatch, dispose() { observer.stop(); adapter.destroy(); } };
  }

  it('does not read page queries during interactions with page capture disabled', () => {
    const read = vi.fn(() => { throw Error('private'); });
    vi.stubGlobal('getCurrentPages', () => [Object.defineProperty({ route: '/screen' }, 'options', { get: read })]);
    const f = fixture(undefined, false);
    try {
      f.dispatch('tap', { x: 3, y: 8 });
      expect(read).not.toHaveBeenCalled();
      expect(f.events).toEqual(['tap']);
    } finally { f.dispose(); }
  });

  it('uses the filtered coordinates and allows depth itself to be excluded', () => {
    let allowDepth = false;
    const f = fixture(event => {
      if (event.type === 'scroll_depth') return allowDepth;
      if (event.type === 'scroll') event.data.scrollTop = 5;
      return true;
    });
    try {
      const page = f.adapter.getCurrentPage().path;
      const depth = vi.fn();
      f.dispatch('scroll', { scrollTop: 900, scrollHeight: 3000 });
      f.adapter.emitScrollDepth(depth, page);
      expect(depth).not.toHaveBeenCalled();
      allowDepth = true;
      vi.advanceTimersByTime(250);
      f.dispatch('scroll', { scrollTop: 600, scrollHeight: 3000 });
      f.adapter.emitScrollDepth(depth, page);
      expect(depth.mock.calls[0][0].data.maxScrollTop).toBe(5);
    } finally { f.dispose(); }
  });

  it.each(['deny', 'throw'])('excludes filtered scroll values from derived depth (%s)', mode => {
    let reject = true;
    const f = fixture(() => {
      if (reject && mode === 'throw') throw Error('denied');
      return !reject;
    });
    try {
      f.dispatch('scroll', { scrollTop: 900, scrollHeight: 3000 });
      expect(f.events).toEqual([]);
      reject = false;
      vi.advanceTimersByTime(250);
      f.dispatch('scroll', { scrollTop: 12, scrollHeight: 3000 });
      const depth = vi.fn();
      f.adapter.emitScrollDepth(depth, f.adapter.getCurrentPage().path);
      expect(depth.mock.calls[0][0].data.maxScrollTop).toBe(12);
    } finally { f.dispose(); }
  });

  it.each(['touch_start', 'touch_end'])('does not reconstruct a swipe from a filtered %s', blocked => {
    const f = fixture((event: any) => event.type !== blocked);
    try {
      f.dispatch('touchstart', { x: 1, y: 1 });
      vi.advanceTimersByTime(100);
      f.dispatch('touchend', { x: 160, y: 1 });
      expect(f.events).not.toContain(blocked);
      expect(f.events).not.toContain('swipe');
    } finally { f.dispose(); }
  });

  it('isolates native form data from a mutating interaction filter', () => {
    const f = fixture((event: any) => {
      event.data.payload.value.field = 'filtered';
      throw Error('filter');
    });
    try {
      const detail = { value: { field: 'business' } };
      f.dispatch('submit', detail);
      expect(detail.value.field).toBe('business');
      expect(f.events).toEqual([]);
    } finally { f.dispose(); }
  });

  it('drops old scroll depth, direction and throttling at a recording boundary', () => {
    const f = fixture();
    try {
      f.dispatch('scroll', { scrollTop: 900, scrollHeight: 3000 });
      expect(f.events).toEqual(['scroll']);
      f.observer.stop();
      f.observer.start();
      const depth = vi.fn();
      f.adapter.emitScrollDepth(depth, f.adapter.getCurrentPage().path);
      expect(depth).not.toHaveBeenCalled();
      f.dispatch('scroll', { scrollTop: 12, scrollHeight: 3000 });
      expect(f.events).toEqual(['scroll', 'scroll']);
    } finally { f.dispose(); }
  });

  it('does not combine touches from different sessions into a swipe', () => {
    const f = fixture();
    try {
      f.dispatch('touchstart', { x: 1, y: 1 });
      f.observer.stop();
      f.observer.start();
      vi.advanceTimersByTime(100);
      f.dispatch('touchend', { x: 160, y: 1 });
      expect(f.events).not.toContain('swipe');
      f.dispatch('touchstart', { x: 1, y: 1 });
      vi.advanceTimersByTime(100);
      f.dispatch('touchend', { x: 160, y: 1 });
      expect(f.events).toContain('swipe');
    } finally { f.dispose(); }
  });

  it('discards an in-flight event when a filter restarts interception', () => {
    const f = fixture(() => { f.observer.stop(); f.observer.start(); return true; });
    try {
      f.dispatch('tap');
      expect(f.events).toEqual([]);
    } finally { f.dispose(); }
  });
});

it.each(['submit', 'change', 'confirm'])('masks WeChat %s values before observation and export', async name => {
  const seen = vi.fn();
  const recorder = createMiniAppRecorder({ maskInputs: true, onEventEmit: seen });
  const detail = { value: name === 'submit' ? { field: 'secret' } : 'secret' };
  try {
    recorder.start();
    recorder.track(name, { type: name, timeStamp: Date.now(), detail } as any);
    await recorder.stop();
    expect(JSON.stringify(detail)).toContain('secret');
    expect(JSON.stringify(seen.mock.calls)).not.toContain('secret');
    expect((recorder.exportRecording()!.recording.events[1].data.payload as any).value)
      .toBe(name === 'submit' ? '***' : '******');
  } finally { recorder.destroy(); }
});

it.each([true, false])('preserves the Taro submit event and applies maskInputs=%s only to the snapshot', async maskInputs => {
  const host = vi.fn(() => 13);
  const runtime = { TaroElement: { prototype: { dispatchEvent: host } } };
  const adapter = new TaroAdapter({ runtime });
  const recorder = createTaroRecorder({ maskInputs, autoCapture: false });
  const observer = adapter.createEventInterceptor(event => recorder.trackEvent(event));
  const event = { type: 'submit', detail: { value: { field: 'secret' } } };
  try {
    recorder.start();
    observer.start();
    expect(Reflect.apply(runtime.TaroElement.prototype.dispatchEvent, { uid: 'form' }, [event])).toBe(13);
    expect(event.detail.value.field).toBe('secret');
    await recorder.stop();
    const payload = recorder.exportRecording()!.recording.events[1].data.payload;
    expect(payload).toEqual({ value: maskInputs ? '***' : event.detail.value });
  } finally { observer.stop(); adapter.destroy(); recorder.destroy(); }
});

it('deactivates old Taro router callbacks even if the host cannot unsubscribe', () => {
  const listeners: Array<() => void> = [];
  const eventCenter = {
    on: (_: string, cb: () => void) => listeners.push(cb),
    off: () => { throw new Error('not supported'); },
  };
  const adapter = new TaroAdapter({ taro: { eventCenter } });
  const seen = vi.fn();
  const off = adapter.onPageShow(seen);
  expect(off).not.toThrow();
  adapter.onPageShow(seen);
  expect(listeners).toHaveLength(2);
  listeners[0]();
  expect(seen).not.toHaveBeenCalled();
  listeners[1]();
  expect(seen).toHaveBeenCalledOnce();
  expect(() => adapter.destroy()).not.toThrow();
});

it('does not leak a Taro route into the next subscription when restarted inside page hide', () => {
  const listeners = new Set<() => void>();
  let path = 'old';
  const taro = {
    getCurrentInstance: () => ({ router: { path } }),
    eventCenter: {
      on: (_: string, cb: () => void) => listeners.add(cb),
      off: (_: string, cb: () => void) => listeners.delete(cb),
    },
  };
  const adapter = new TaroAdapter({ taro });
  const seen = vi.fn();
  const off = adapter.onPageHide(() => { off(); adapter.onPageShow(seen); });
  try {
    [...listeners][0]();
    path = 'new';
    [...listeners][0]();
    expect(seen).not.toHaveBeenCalled();
    [...listeners][0]();
    expect(seen).toHaveBeenCalledOnce();
  } finally { adapter.destroy(); }
});

it('keeps WeChat tracking optional when a native event property cannot be read', async () => {
  const error = new Error('expired event');
  const onError = vi.fn(() => { throw Error('diagnostics'); });
  const recorder = createMiniAppRecorder({ onError });
  try {
    recorder.start();
    const event = { type: 'tap', timeStamp: 0, get detail(): never { throw error; } };
    expect(() => recorder.track('tap', event)).not.toThrow();
    expect(onError).toHaveBeenCalledWith(error);
    recorder.track('tap', { type: 'tap', timeStamp: 1 });
    await recorder.stop();
    expect(recorder.getSummary()?.tapCount).toBe(1);
  } finally { recorder.destroy(); }
});

it('leaves the Taro host alone if dispatch installation is denied and allows another attempt', () => {
  const original = vi.fn(() => 42);
  let locked = true;
  const prototype = new Proxy({ dispatchEvent: original }, {
    set(target, key, value) {
      if (locked) throw Error('sealed');
      return Reflect.set(target, key, value);
    },
  });
  const adapter = new TaroAdapter({ runtime: { TaroElement: { prototype } } });
  const seen = vi.fn();
  const observer = adapter.createEventInterceptor(seen);
  const fire = () => Reflect.apply(prototype.dispatchEvent, { uid: 'a' }, [{ type: 'tap' }]);
  try {
    expect(() => observer.start()).not.toThrow();
    expect(fire()).toBe(42);
    expect(seen).not.toHaveBeenCalled();
    locked = false;
    observer.stop();
    observer.start();
    expect(fire()).toBe(42);
    expect(seen).toHaveBeenCalledOnce();
    locked = true;
    expect(() => observer.stop()).not.toThrow();
    expect(fire()).toBe(42);
    expect(seen).toHaveBeenCalledOnce();
  } finally { locked = false; observer.stop(); adapter.destroy(); }
});
