import { afterEach, expect, it, vi } from 'vitest';
import { record } from 'rrweb';
import { RecordingCache } from '../src/recording/CacheJournal';
import { activeRecorders, inUse, unconfirmedDeletes } from '../src/cacheOwnership';
import { SessionRecorder } from '../src/SessionRecorder';

const stop = vi.hoisted(() => vi.fn());
vi.mock('rrweb', () => ({
  record: Object.assign(vi.fn((options: any) => {
    options.emit({ type: 4, data: {}, timestamp: Date.now() });
    return stop;
  }), { addCustomEvent: vi.fn() }),
}));

const options = { cache: { enabled: false }, maxDuration: 0 };
const original = location.href;
let recorder: SessionRecorder;
afterEach(() => {
  vi.restoreAllMocks();
  recorder?.destroy();
  const leaked = activeRecorders().has(record);
  activeRecorders().delete(record);
  expect(leaked).toBe(false);
  history.replaceState({}, '', original);
  vi.clearAllMocks();
});

it('has the active URL in the first event and retains earlier visits after a paused navigation', async () => {
  const first: string[][] = [];
  recorder = new SessionRecorder({ ...options, onEventEmit() { first.push(recorder.getSummary()!.visitedUrls); } });
  recorder.start();
  expect(first).toEqual([[original]]);
  recorder.pause();
  history.pushState({}, '', '#not-recorded');
  history.pushState({}, '', '#resume');
  const resumed = location.href;
  recorder.resume();
  expect(recorder.getRouteChanges()).toEqual([]);
  expect(first[1]).toEqual([resumed, original]);
  history.replaceState({}, '', '#active');
  const summary = recorder.getSummary()!;
  expect(summary.routeChangeCount).toBe(1);
  expect(summary.routeChanges[0].from).toBe(resumed);
  expect(new Set(summary.visitedUrls)).toEqual(new Set([original, resumed, location.href]));
  summary.visitedUrls.length = 0;
  summary.routeChanges[0].from = 'edited';
  await recorder.stop();
  const exported = recorder.exportRecording()!;
  expect(exported.recording.summary!.visitedUrls).toHaveLength(3);
  expect(exported.recording.summary!.routeChanges[0].from).toBe(resumed);
  recorder.start();
  expect(recorder.getSummary()!.visitedUrls).toEqual([location.href]);
  expect(recorder.getRouteChanges()).toHaveLength(0);
});

it('retains a visit with no route events before pausing', () => {
  recorder = new SessionRecorder(options);
  recorder.start();
  recorder.pause();
  history.pushState({}, '', '#new-page');
  recorder.resume();
  expect(recorder.getSummary()!.visitedUrls).toEqual([location.href, original]);
});

it.each(['start', 'clearRecording', 'destroy'] as const)('respects %s during initial metadata collection', operation => {
  recorder = new SessionRecorder(options);
  vi.spyOn(document, 'title', 'get').mockImplementationOnce(() => {
    recorder[operation]();
    return 'title';
  });
  recorder.start();
  expect(record).toHaveBeenCalledTimes(operation === 'start' ? 1 : 0);
  if (operation === 'start') {
    expect(recorder.getStatus()).toBe('recording');
    expect(recorder.getEventCount()).toBe(1);
    recorder.destroy();
    expect(stop).toHaveBeenCalledTimes(1);
  } else {
    expect(recorder.getSessionId()).toBe('');
    expect(recorder.getMetadata()).toBeNull();
  }
});

it.each(['start', 'clearRecording', 'destroy'] as const)('invalidates an export interrupted by %s', async operation => {
  recorder = new SessionRecorder(options);
  recorder.identify('previous');
  recorder.start();
  await recorder.stop();
  const session = recorder.getSessionId();
  expect(session).not.toBe('');
  expect(recorder.getStatus()).toBe('stopped');
  expect(recorder.getEventCount()).toBe(1);
  vi.spyOn(navigator, 'userAgent', 'get').mockImplementationOnce(() => {
    if (operation === 'start') recorder.identify('next');
    recorder[operation]();
    return 'host';
  });
  expect(recorder.exportRecording()).toBeNull();
  if (operation === 'start') {
    expect(recorder.getSessionId()).not.toBe(session);
    expect(recorder.getMetadata()?.user?.userId).toBe('next');
  }
});

it.each(['save', 'stop'])('cannot mix owners when a cache %s reads host properties', async operation => {
  const saveChunk = vi.fn(async (_row: any) => {});
  const onUpload = vi.fn(async () => ({ success: true }));
  recorder = new SessionRecorder({ ...options, onUpload });
  const internal = recorder as any;
  internal.cacheManager = { saveChunk, deleteSession: vi.fn() };
  recorder.identify('first');
  recorder.start();
  const first = recorder.getSessionId();
  const userAgent = vi.spyOn(navigator, 'userAgent', 'get').mockImplementationOnce(() => {
    recorder.identify('second');
    return 'host';
  });
  if (operation === 'save') internal.saveToCache();
  else await recorder.stop();
  expect(userAgent).toHaveBeenCalled();
  await Promise.all([...internal.switchingWrites]);
  expect(recorder.getStatus()).toBe('recording');
  expect(recorder.getSessionId()).not.toBe(first);
  expect(recorder.getMetadata()?.user?.userId).toBe('second');
  expect(onUpload).not.toHaveBeenCalled();
  expect(saveChunk).toHaveBeenCalledTimes(1);
  const row = saveChunk.mock.calls[0][0];
  expect([row.sessionId, row.metadata?.user?.userId]).toEqual([first, 'first']);
  expect(row.events).toHaveLength(1);
});

it('does not write after a synchronous destruction in the storage snapshot', async () => {
  const saveChunk = vi.fn(async () => {});
  recorder = new SessionRecorder(options);
  const internal = recorder as any;
  internal.cacheManager = { saveChunk, deleteSession: vi.fn() };
  recorder.start();
  vi.spyOn(navigator, 'userAgent', 'get').mockImplementationOnce(() => {
    recorder.destroy();
    return 'host';
  });
  internal.saveToCache();
  await Promise.resolve();
  expect(saveChunk).not.toHaveBeenCalled();
});

it('releases the old lease on destruction during a final snapshot', async () => {
  const saveChunk = vi.fn(async () => {});
  const release = vi.fn();
  recorder = new SessionRecorder(options);
  const internal = recorder as any;
  internal.cacheManager = { saveChunk, deleteSession: vi.fn() };
  recorder.start();
  internal.uploads.lease = { ready: true, release };
  vi.spyOn(navigator, 'userAgent', 'get').mockImplementationOnce(() => {
    recorder.destroy();
    return 'host';
  });
  await recorder.stop();
  expect(release).toHaveBeenCalledTimes(1);
  expect(saveChunk).not.toHaveBeenCalled();
});

it('does not issue a second stop or upload from a nested environment read', async () => {
  const onUpload = vi.fn(async () => ({ success: true }));
  recorder = new SessionRecorder({ ...options, onUpload });
  const internal = recorder as any;
  internal.cacheManager = { saveChunk: vi.fn(), deleteSession: vi.fn() };
  recorder.start();
  let calls = 0;
  vi.spyOn(navigator, 'userAgent', 'get').mockImplementation(() => {
    if (++calls < 4) void recorder.stop();
    return 'host';
  });
  await recorder.stop();
  expect(calls).toBe(1);
  await vi.waitFor(() => expect(onUpload).toHaveBeenCalledTimes(1));
});

it.each(['generated', 'custom'])('releases a %s cache claim interrupted before the handle returns', kind => {
  const descriptor = Object.getOwnPropertyDescriptor(navigator, 'locks');
  const originalLocks = navigator.locks;
  recorder = new SessionRecorder(options);
  const internal = recorder as any;
  internal.cacheManager = Object.create(RecordingCache.prototype);
  internal.cacheManager.dispose = vi.fn();
  internal.cacheManager.unusedSession = vi.fn(async () => true);
  if (kind === 'custom') recorder.setSessionId('requested-session');
  let id = '';
  try {
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      get() {
        if (!id) {
          id = recorder.getSessionId();
          recorder.destroy();
        }
        return originalLocks;
      },
    });
    recorder.start();
    expect(id).not.toBe('');
    expect(inUse(id)).toBe(false);
    expect(recorder.getSessionId()).toBe('');
    expect(recorder.getMetadata()).toBeNull();
  } finally {
    if (descriptor) Object.defineProperty(navigator, 'locks', descriptor);
    else Reflect.deleteProperty(navigator, 'locks');
  }
});

it('keeps the reserved ID when metadata access tries to relabel an initializing session', () => {
  recorder = new SessionRecorder(options);
  recorder.setSessionId('expected');
  vi.spyOn(navigator, 'language', 'get').mockImplementationOnce(() => {
    recorder.setSessionId('different');
    return 'host';
  });
  recorder.start();
  expect(recorder.getSessionId()).toBe('expected');
});

it('does not lift a discard marker after a custom lease was released', async () => {
  const cache = Object.create(RecordingCache.prototype);
  const id = 'late-check';
  let resolve!: (unused: boolean) => void;
  const unused = new Promise<boolean>(done => { resolve = done; });
  cache.unusedSession = () => unused;
  const lease = cache.claim(id);
  await Promise.resolve();
  lease.release();
  unconfirmedDeletes().add(id);
  resolve(true);
  try {
    expect(await lease.ready).toBe(false);
    expect(unconfirmedDeletes().has(id)).toBe(true);
  } finally {
    unconfirmedDeletes().delete(id);
  }
});
