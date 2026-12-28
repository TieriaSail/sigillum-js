import { afterEach, expect, it, vi } from 'vitest';
import { SessionRecorder } from '../src/SessionRecorder';
import { recordingResources } from '../src/recording/Resources';

vi.mock('rrweb', () => ({ record: Object.assign(() => () => {}, { addCustomEvent() {} }) }));

const push = history.pushState;
const replace = history.replaceState;
const options = { cache: { enabled: false }, maxDuration: 12000, saveOnVisibilityHidden: true };
let recorder: SessionRecorder;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  recorder?.destroy();
  vi.useRealTimers();
});

it('retires the old timeout and route observer before a resume', async () => {
  vi.useFakeTimers();
  const scheduler = vi.spyOn(globalThis, 'setTimeout');
  const added = vi.spyOn(window, 'addEventListener');
  recorder = new SessionRecorder(options);
  recorder.start();
  const expire = scheduler.mock.calls.find(([, ms]) => ms === options.maxDuration)![0] as () => void;
  const pop = added.mock.calls.find(([name]) => name === 'popstate')![1] as EventListener;
  expect(history.pushState).not.toBe(push);
  recorder.pause();
  history.pushState(null, '', '#paused');
  pop(new PopStateEvent('popstate'));
  expect(recorder.getRouteChanges()).toHaveLength(0);
  recorder.resume();
  expire();
  expect(recorder.getStatus()).toBe('recording');
  history.pushState(null, '', '#resumed');
  expect(recorder.getRouteChanges()).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(options.maxDuration);
  expect(recorder.getStatus()).toBe('stopped');
});

it('cannot stop a replacement session from a retained duration callback', async () => {
  vi.useFakeTimers();
  const scheduler = vi.spyOn(globalThis, 'setTimeout');
  recorder = new SessionRecorder(options);
  recorder.start();
  const expire = scheduler.mock.calls[0][0] as () => void;
  await recorder.stop();
  recorder.start();
  expire();
  expect(recorder.getStatus()).toBe('recording');
});

it('releases zero-valued handles and continues after a failed timer cleanup', () => {
  recorder = new SessionRecorder({ ...options, chunkedUpload: { enabled: true, interval: 5000 },
    onUpload: async () => ({ success: true }) });
  vi.stubGlobal('setTimeout', () => 0);
  vi.stubGlobal('setInterval', () => 0);
  const clear = vi.spyOn(globalThis, 'clearTimeout').mockImplementation(() => { throw Error('timer'); });
  const cancel = vi.spyOn(globalThis, 'clearInterval').mockImplementation(() => {});
  recorder.start();
  recorder.pause();
  expect(clear).toHaveBeenCalledWith(0);
  expect(cancel).toHaveBeenCalledWith(0);
  expect(history.pushState).toBe(push);
  expect(recorder.getStatus()).toBe('paused');
});

it.each(['popstate', 'pagehide', 'visibilitychange'])('contains a failing %s cleanup and releases the other hooks', async name => {
  const report = vi.fn(() => { throw Error('reporter'); });
  const failure = Error(name);
  const host = name === 'visibilitychange' ? document : window;
  const original = host.removeEventListener;
  const removed = vi.spyOn(host, 'removeEventListener').mockImplementation((type, listener, opts) => {
    Reflect.apply(original, host, [type, listener, opts]);
    if (type === name) throw failure;
  });
  recorder = new SessionRecorder({ ...options, onError: report });
  recorder.start();
  expect(history.pushState).not.toBe(push);
  await recorder.stop();
  expect(removed.mock.calls.some(([type]) => type === name)).toBe(true);
  expect(report).toHaveBeenCalledExactlyOnceWith(failure);
  expect(recorder.getStatus()).toBe('stopped');
  expect(history.pushState).toBe(push);
  expect(history.replaceState).toBe(replace);
});

it.each(['popstate', 'pagehide'])('rolls back a %s registration that pauses before returning', name => {
  vi.useFakeTimers();
  const add = window.addEventListener;
  const remove = vi.spyOn(window, 'removeEventListener');
  const documentAdd = vi.spyOn(document, 'addEventListener');
  recorder = new SessionRecorder(options);
  let interrupted = false;
  vi.spyOn(window, 'addEventListener').mockImplementation((type, fn, opts) => {
    if (type === name && !interrupted) {
      interrupted = true;
      recorder.pause();
    }
    Reflect.apply(add, window, [type, fn, opts]);
  });
  recorder.start();
  expect(interrupted).toBe(true);
  expect(recorder.getStatus()).toBe('paused');
  expect(history.pushState).toBe(push);
  expect(vi.getTimerCount()).toBe(0);
  expect(remove.mock.calls.some(([type]) => type === name)).toBe(true);
  expect(documentAdd.mock.calls.some(([type]) => type === 'visibilitychange')).toBe(false);
  recorder.resume();
  expect(recorder.getStatus()).toBe('recording');
  recorder.destroy();
  expect(history.pushState).toBe(push);
});

it('does not overwrite a replacement timeout when a timer installer restarts recording', () => {
  let nested = false;
  const cleared: unknown[] = [];
  recorder = new SessionRecorder(options);
  vi.spyOn(globalThis, 'clearTimeout').mockImplementation(id => { cleared.push(id); });
  vi.stubGlobal('setTimeout', () => {
    if (nested) return 32;
    nested = true;
    recorder.pause();
    recorder.resume();
    return 31;
  });
  recorder.start();
  expect(recorder.getStatus()).toBe('recording');
  expect(cleared).toEqual([31]);
  recorder.destroy();
  expect(cleared).toEqual([31, 32]);
});

it('keeps failed startup atomic if listener cleanup tries to pause and resume', () => {
  vi.useFakeTimers();
  const original = window.removeEventListener;
  const report = vi.fn();
  recorder = new SessionRecorder({ ...options, onError: report });
  const failure = Error('timer unavailable');
  vi.spyOn(globalThis, 'setTimeout').mockImplementationOnce(() => { throw failure; });
  let nested = false;
  vi.spyOn(window, 'removeEventListener').mockImplementation((type, fn, opts) => {
    Reflect.apply(original, window, [type, fn, opts]);
    if (type === 'popstate' && !nested) {
      nested = true;
      recorder.pause();
      recorder.resume();
    }
  });
  recorder.start();
  expect(nested).toBe(true);
  expect(report).toHaveBeenCalledExactlyOnceWith(failure);
  expect(recorder.getStatus()).toBe('idle');
  expect(history.pushState).toBe(push);
  expect(vi.getTimerCount()).toBe(0);
  recorder.start();
  expect(recorder.getStatus()).toBe('recording');
  recorder.destroy();
  expect(history.pushState).toBe(push);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['timeout', 'interval'] as const)('retires a %s retained by a throwing scheduler', kind => {
  const scope = recordingResources(vi.fn());
  let late: (() => void) | undefined;
  const invoke = vi.fn();
  vi.stubGlobal(kind === 'timeout' ? 'setTimeout' : 'setInterval', (fn: () => void) => {
    late = fn;
    throw Error('failed registration');
  });
  expect(() => scope[kind](invoke, 100)).toThrow('failed registration');
  expect(late).toBeTypeOf('function');
  late!();
  expect(invoke).not.toHaveBeenCalled();
  scope.close();
});
