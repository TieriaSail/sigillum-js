import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import { useAutoRecord as autoReact, useSessionRecorder } from '../src/react';
import { useAutoRecord as autoVue } from '../src/vue';
import { getRecorder, resetRecorder } from '../src/SessionRecorder';

vi.mock('rrweb', () => ({ record: () => () => {} }));
const options = { cache: { enabled: false }, onUpload: async () => ({ success: true }) };
afterEach(() => { cleanup(); resetRecorder(); });

it('keeps both React subscribers live and detaches only the departing owner', () => {
  const first = vi.fn(), second = vi.fn();
  const a = renderHook(() => useSessionRecorder({ ...options, onStatusChange: first }));
  const b = renderHook(() => useSessionRecorder({ ...options, onStatusChange: second }));
  act(() => b.result.current.start());
  expect([a.result.current.status,b.result.current.status]).toEqual(['recording','recording']);
  expect([first.mock.calls.length, second.mock.calls.length]).toEqual([1,1]);
  a.unmount();
  act(() => b.result.current.pause());
  expect(b.result.current.status).toBe('paused');
  expect([first.mock.calls.length, second.mock.calls.length]).toEqual([1,2]);
  b.unmount();
  getRecorder()?.resume();
  expect([first.mock.calls.length, second.mock.calls.length]).toEqual([1,2]);
});

it('preserves an application callback and does not restore over later changes', () => {
  const external = vi.fn(), replacement = vi.fn();
  const recorder = getRecorder({ ...options, onStatusChange: external });
  const listener = renderHook(() => useSessionRecorder());
  act(() => recorder.start());
  expect(external).toHaveBeenCalledTimes(1);
  Object.assign((recorder as any).options, { onStatusChange: replacement });
  listener.unmount();
  recorder.pause();
  expect(replacement).toHaveBeenCalledTimes(1);
});

it('keeps automatic React recording until the last hook leaves', () => {
  const a = renderHook(() => autoReact(options));
  const b = renderHook(() => autoReact(options));
  a.unmount();
  expect(getRecorder()?.getStatus()).toBe('recording');
  b.unmount();
  expect(getRecorder()?.getStatus()).toBe('stopped');
});

it('detaches out of order without stale Vue refs or a premature stop', () => {
  const recorder = getRecorder(options);
  const releases: Array<() => void> = [];
  const add = () => autoVue(<T,>() => recorder as T, cb => releases.push(cb), {
    ref: <T,>(value: T) => ({ value }),
  });
  const a = add(), b = add();
  releases[0]();
  expect(recorder.getStatus()).toBe('recording');
  recorder.pause();
  expect([a.status.value, b.status.value]).toEqual(['recording','paused']);
  releases[0]();
  releases[1]();
  expect(recorder.getStatus()).toBe('stopped');
  expect(b.status.value).toBe('paused');
});

it('releases only the last Vue app and allows a fresh app after teardown', async () => {
  const { createSigillumPlugin } = await import('../src/vue');
  const mount = () => {
    const app = { provide() { return this; }, config:{}, unmount:vi.fn() };
    createSigillumPlugin(options).install(app);
    return app;
  };
  const one = mount(), two = mount();
  const r = getRecorder()!;
  one.unmount();
  expect(r.getStatus()).toBe('recording');
  two.unmount();
  const next = mount();
  expect(getRecorder()).not.toBe(r);
  expect(getRecorder()?.getStatus()).toBe('recording');
  next.unmount();
});

it('never resumes a paused recorder when a second automatic owner mounts', () => {
  const a = renderHook(() => autoReact(options));
  act(() => getRecorder()!.pause());
  const b = renderHook(() => autoReact(options));
  expect(b.result.current.status).toBe('paused');
  a.unmount();
  b.unmount();
});

it('preserves restricted webAccess option descriptors at construction', () => {
  let reads = 0;
  const restricted = Object.defineProperty({ ...options, get userId() { reads++; return 'unrelated'; } },
    'webAccess', { value: undefined });
  const a = renderHook(() => useSessionRecorder(restricted));
  act(() => a.result.current.start());
  expect(reads).toBe(0);
  expect(a.result.current.getStatus()).toBe('idle');
});

it('preserves restricted Vue options and never resumes paused sibling apps', async () => {
  const { createSigillumPlugin } = await import('../src/vue');
  const app = () => ({ provide() { return this; }, config:{}, unmount:vi.fn() });
  let reads = 0;
  const restricted = Object.defineProperty({ ...options, get userId() { reads++; return 'unrelated'; } },
    'webAccess', { value: undefined });
  const one = app();
  createSigillumPlugin(restricted).install(one);
  expect(reads).toBe(0);
  expect(getRecorder()?.getStatus()).toBe('idle');
  one.unmount();
  const two = app(), three = app();
  createSigillumPlugin(options).install(two);
  getRecorder()!.pause();
  createSigillumPlugin(options).install(three);
  expect(getRecorder()?.getStatus()).toBe('paused');
  two.unmount();
  three.unmount();
});

it('displays only the accepted session ID and updates all mounted React views', () => {
  const status = vi.fn();
  const a = renderHook(() => useSessionRecorder({ ...options, onStatusChange: status }));
  const b = renderHook(() => useSessionRecorder(options));
  act(() => a.result.current.setSessionId('selected'));
  expect([a.result.current.sessionId, b.result.current.sessionId]).toEqual(['selected', 'selected']);
  expect(status).not.toHaveBeenCalled();
  act(() => b.result.current.start());
  act(() => a.result.current.setSessionId('ignored'));
  expect(a.result.current.sessionId).toBe('selected');
  expect(a.result.current.getSessionId()).toBe('selected');
  expect(status).toHaveBeenCalledTimes(1);
});

it('never publishes a rejected ID from an active session', () => {
  const a = renderHook(() => useSessionRecorder(options));
  act(() => a.result.current.start());
  const id = a.result.current.getSessionId();
  act(() => a.result.current.setSessionId('ignored'));
  expect(a.result.current.sessionId).toBe(id);
});

it('subscribes a React view configured after mount', () => {
  const onStatusChange = vi.fn();
  const a = renderHook((ready: boolean) => useSessionRecorder(ready ? { ...options, onStatusChange } : undefined),
    { initialProps: false });
  a.rerender(true);
  act(() => a.result.current.start());
  expect([a.result.current.status, onStatusChange.mock.calls.length]).toEqual(['recording', 1]);
});

it('attaches early React subscribers exactly once when a sibling initializes', () => {
  const a = renderHook(() => useSessionRecorder());
  const removed = renderHook(() => useSessionRecorder());
  removed.unmount();
  const next = renderHook(() => autoReact(options));
  expect([a.result.current.status, a.result.current.sessionId]).toEqual(['recording', next.result.current.sessionId]);
  expect(removed.result.current.status).toBe('idle');
});

function standaloneVue() {
  const releases: Array<() => void> = [];
  const view = autoVue(() => undefined, cb => releases.push(cb), {
    ref: <T,>(value: T) => ({ value }), recorderOptions: options,
  });
  return { view, release: () => releases[0]() };
}

it.each(['clear', 'destroy'] as const)('refreshes React and Vue after %s without invented transitions', action => {
  const change = vi.fn();
  const a = renderHook(() => useSessionRecorder({ ...options, onStatusChange: change }));
  let owner!: ReturnType<typeof standaloneVue>;
  act(() => { owner = standaloneVue(); });
  try {
    const recorder = a.result.current.getRecorder()!;
    act(() => recorder.pause());
    change.mockClear();
    act(() => action === 'clear' ? recorder.clearRecording() : recorder.destroy());
    expect([a.result.current.status, a.result.current.sessionId]).toEqual(['idle', '']);
    expect([owner.view.status.value, owner.view.sessionId.value]).toEqual(['idle', '']);
    expect(change.mock.calls.length).toBe(action === 'clear' ? 0 : 1);
  } finally { owner.release(); }
});

it('starts another Vue visit only after automatic teardown', async () => {
  const first = standaloneVue();
  const id = first.view.sessionId.value;
  first.release();
  expect(first.view.recorder.getStatus()).toBe('stopped');
  const second = standaloneVue();
  expect(second.view.status.value).toBe('recording');
  expect(second.view.sessionId.value).not.toBe(id);
  await second.view.recorder.stop();
  second.release();
  const third = standaloneVue();
  expect(third.view.status.value).toBe('stopped');
  third.release();
});

it('delivers nested transitions to later observers in order', () => {
  const seen: string[] = [];
  const a = renderHook(() => useSessionRecorder({
    ...options, onStatusChange(next) { if (next === 'recording') getRecorder()!.pause(); },
  }));
  const b = renderHook(() => useSessionRecorder({
    ...options, onStatusChange(next) { seen.push(next); },
  }));
  act(() => a.result.current.start());
  expect(seen).toEqual(['recording', 'paused']);
  expect([a.result.current.status, b.result.current.status]).toEqual(['paused', 'paused']);
});

it('does not restart a recording stopped explicitly while other automatic owners remain', async () => {
  const a = renderHook(() => autoReact(options));
  await act(async () => { await getRecorder()!.stop(); });
  const b = renderHook(() => autoReact(options));
  expect([a.result.current.status, b.result.current.status]).toEqual(['stopped', 'stopped']);
});

it('does not restart an explicitly stopped Vue app when another plugin attaches', async () => {
  const { createSigillumPlugin } = await import('../src/vue');
  const app = () => ({ provide() { return this; }, config: {}, unmount: vi.fn() });
  const a = app(), b = app();
  createSigillumPlugin(options).install(a);
  await getRecorder()!.stop();
  createSigillumPlugin(options).install(b);
  try { expect(getRecorder()?.getStatus()).toBe('stopped'); }
  finally { a.unmount(); b.unmount(); }
});

it('shares a single injected recorder across isolated module copies', async () => {
  // Model a reactive wrapper that proxies nested object properties.
  const recorder = new Proxy(getRecorder(options), {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      return typeof key === 'symbol' && value && typeof value === 'object' ? new Proxy(value, {}) : value;
    },
  });
  vi.resetModules();
  const other = await import('../src/vue');
  const mount = () => {
    const cleanup: Array<() => void> = [];
    const view = other.useAutoRecord(<T,>() => recorder as T, fn => cleanup.push(fn), {
      ref: <T,>(value: T) => ({ value }),
    });
    return { view, release: () => cleanup[0]() };
  };
  const first = mount();
  expect(first.view.recorder).toBe(recorder);
  first.release();
  const second = mount();
  expect(second.view.status.value).toBe('recording');
  await recorder.stop();
  second.release();
  const third = mount();
  try {
    expect(recorder.getStatus()).toBe('stopped');
    recorder.clearRecording();
    expect([third.view.status.value, third.view.sessionId.value]).toEqual(['idle', '']);
    recorder.setSessionId('chosen');
    expect(third.view.sessionId.value).toBe('chosen');
    recorder.start();
    recorder.destroy();
    expect([third.view.status.value, third.view.sessionId.value]).toEqual(['idle', '']);
  } finally { third.release(); }
});

it('keeps startup controls live through a stable reactive wrapper', async () => {
  const cache = new WeakMap<object, object>();
  function wrap<T extends object>(object: T): T {
    if (cache.has(object)) return cache.get(object) as T;
    const result = new Proxy(object, {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver);
        if (!value || typeof value !== 'object') return value;
        if (key !== 'lifecycle' && key !== 'controls' && key !== 'emitter') return value;
        return wrap(value);
      },
    });
    cache.set(object, result);
    return result;
  }
  const recorder = wrap(getRecorder(options));
  const cleanup: Array<() => void> = [];
  const view = autoVue(<T,>() => recorder as T, fn => cleanup.push(fn));
  try {
    expect(view.status).toBe('recording');
    recorder.pause();
    expect(view.status).toBe('paused');
    recorder.resume();
    expect(view.status).toBe('recording');
    await recorder.stop();
    expect(view.status).toBe('stopped');
  } finally { cleanup[0](); }
});
