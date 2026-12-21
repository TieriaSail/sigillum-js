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
