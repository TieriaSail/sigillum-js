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
