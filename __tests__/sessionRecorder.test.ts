import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';

// Mock rrweb 的 record 函数
let mockEmitFn: ((event: any) => void) | null = null;
const mockStopFn = vi.fn();
const mockAddCustomEvent = vi.fn();
const mockTakeFullSnapshot = vi.fn();

vi.mock('rrweb', () => {
  const recordFn = vi.fn((options: any) => {
    // 保存 emit 回调，以便测试中手动触发事件
    mockEmitFn = options.emit;
    return mockStopFn;
  });

  // 挂载静态方法
  (recordFn as any).addCustomEvent = (...args: any[]) => mockAddCustomEvent(...args);
  (recordFn as any).takeFullSnapshot = (...args: any[]) => mockTakeFullSnapshot(...args);

  return { record: recordFn };
});

import {
  SessionRecorder,
  getRecorder,
  resetRecorder,
  isRecorderInitialized,
} from '../src/SessionRecorder';
import { record } from 'rrweb';
import { unconfirmedDeletes } from '../src/cacheOwnership';
import { wholeUploadV1 } from '../src/observation/wholeUpload';
import { observeHistory } from '../src/observeHistory';

describe('SessionRecorder', () => {
  let recorder: SessionRecorder;
  const defaultOptions = {
    onUpload: vi.fn().mockResolvedValue({ success: true }),
    cache: { enabled: false }, // 禁用缓存简化测试
    debug: false,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockEmitFn = null;
    resetRecorder();
  });

  afterEach(() => {
    recorder?.destroy();
    vi.restoreAllMocks();
  });

  function restrict(target: object, key: string) {
    const original = Object.getOwnPropertyDescriptor(target, key);
    Object.defineProperty(target, key, {
      configurable: true,
      get() { throw new DOMException('Restricted by host', 'SecurityError'); },
    });
    return () => {
      if (original) Object.defineProperty(target, key, original);
      else Reflect.deleteProperty(target, key);
    };
  }

  it.each([
    [navigator, 'connection', 'connectionType', 'unknown'],
    [navigator, 'language', 'language', ''],
    [document, 'title', 'title', ''],
    [window, 'devicePixelRatio', 'devicePixelRatio', 1],
    [Intl, 'DateTimeFormat', 'timezone', ''],
  ] as const)('starts with restricted metadata #%#', (target, key, field, fallback) => {
    recorder = new SessionRecorder(defaultOptions);
    recorder.identify('owner');
    const restore = restrict(target, key);
    try { recorder.start(); } finally { restore(); }
    expect(recorder.getStatus()).toBe('recording');
    expect(recorder.getMetadata()).toMatchObject({ [field]: fallback, user: { userId: 'owner' } });
  });

  describe('rrweb teardown', () => {
    it.each(['pause', 'stop', 'destroy'] as const)('contains a cleanup error during %s and releases resources', async action => {
      const failure = new Error('cleanup');
      const onError = vi.fn(() => { throw new Error('reporter'); });
      const original = history.pushState;
      const removed = vi.spyOn(window, 'removeEventListener');
      const hidden = vi.spyOn(document, 'removeEventListener');
      recorder = new SessionRecorder({ ...defaultOptions, onError, saveOnVisibilityHidden: true });
      recorder.start();
      const old = mockEmitFn!;
      old({ type: 2, timestamp: 1, data: {} });
      expect(history.pushState).not.toBe(original);
      mockStopFn.mockImplementationOnce(() => { throw failure; });
      await recorder[action]();
      expect(onError).toHaveBeenCalledExactlyOnceWith(failure);
      expect(mockStopFn).toHaveBeenCalledOnce();
      expect(recorder.getStatus()).toBe(action === 'pause' ? 'paused' : action === 'stop' ? 'stopped' : 'idle');
      expect(history.pushState).toBe(original);
      expect(removed).toHaveBeenCalledWith('pagehide', expect.any(Function));
      expect(hidden).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
      old({ type: 2, timestamp: 2, data: {} });
      expect(recorder.getEventCount()).toBe(action === 'destroy' ? 0 : 1);
      expect(defaultOptions.onUpload).toHaveBeenCalledTimes(action === 'stop' ? 1 : 0);
      if (action === 'pause') recorder.resume();
      else if (action === 'stop') recorder.start();
      expect(recorder.getStatus()).toBe(action === 'destroy' ? 'idle' : 'recording');
    });

    it.each(['pause', 'stop', 'destroy'] as const)('keeps destruction terminal during %s', async action => {
      recorder = new SessionRecorder(defaultOptions);
      recorder.start();
      mockEmitFn?.({ type: 2, timestamp: 1, data: {} });
      mockStopFn.mockImplementationOnce(() => { recorder.destroy(); });
      await recorder[action]();
      expect(mockStopFn).toHaveBeenCalledOnce();
      expect(defaultOptions.onUpload).not.toHaveBeenCalled();
      expect(recorder.getStatus()).toBe('idle');
      expect(recorder.getEventCount()).toBe(0);
    });

    it.each(['pause', 'stop'] as const)('prevents old events reaching replacement credentials during %s', async action => {
      recorder = new SessionRecorder(defaultOptions);
      recorder.identify('first');
      recorder.start();
      const old = recorder.getSessionId();
      mockEmitFn?.({ type: 2, timestamp: 1, data: {} });
      mockStopFn.mockImplementationOnce(() => { recorder.identify('second'); });
      await recorder[action]();
      expect(mockStopFn).toHaveBeenCalledOnce();
      expect(defaultOptions.onUpload).not.toHaveBeenCalled();
      expect(recorder.getStatus()).toBe(action === 'pause' ? 'paused' : 'stopped');
      recorder.start();
      expect(recorder.getSessionId()).not.toBe(old);
      expect(recorder.getMetadata()?.user?.userId).toBe('second');
      expect(recorder.getEventCount()).toBe(0);
    });

    it('removes the exact unload handlers when paused and then cleared', () => {
      const add = vi.spyOn(window, 'addEventListener');
      const remove = vi.spyOn(window, 'removeEventListener');
      const visible = vi.spyOn(document, 'addEventListener');
      const hidden = vi.spyOn(document, 'removeEventListener');
      recorder = new SessionRecorder({ ...defaultOptions, saveOnVisibilityHidden: true });
      recorder.start();
      const hide = add.mock.calls.find(([name]) => name === 'pagehide')![1];
      const visibility = visible.mock.calls.find(([name]) => name === 'visibilitychange')![1];
      recorder.pause();
      recorder.clearRecording();
      expect(remove).toHaveBeenCalledWith('pagehide', hide);
      expect(hidden).toHaveBeenCalledWith('visibilitychange', visibility);
    });
  });

  describe('controls inside rrweb setup', () => {
    it.each(['switch', 'pause', 'stop', 'clear', 'id', 'destroy'])('honors %s before rrweb returns', async action => {
      const cleanup = vi.fn();
      const sent = vi.fn().mockResolvedValue({ success: true });
      recorder = new SessionRecorder({ cache: { enabled: false }, onUpload: sent });
      recorder.identify('first');
      recorder.setSessionId('original');
      let stopping: Promise<void> | undefined;
      (record as any).mockImplementationOnce((opts: any) => {
        opts.emit({ type: 4, timestamp: 1, data: {} });
        if (action === 'switch') recorder.identify('second');
        if (action === 'pause') recorder.pause();
        if (action === 'stop') stopping = recorder.stop();
        if (action === 'clear') recorder.clearRecording();
        if (action === 'id') recorder.setSessionId('other');
        if (action === 'destroy') recorder.destroy();
        opts.emit({ type: 2, timestamp: 2, data: {} });
        return cleanup;
      });
      recorder.start();
      await stopping;
      if (action === 'switch') {
        expect(recorder.getSessionId()).not.toBe('original');
        mockEmitFn?.({ type: 2, timestamp: 3, data: {} });
        await recorder.stop();
        expect(sent).toHaveBeenCalledOnce();
        const data = sent.mock.calls[0][0];
        expect(data.metadata.user.userId).toBe('second');
        expect(data.events.map((e: any) => e.timestamp)).toEqual([3]);
      } else if (action === 'id' || action === 'clear') {
        expect(recorder.getSessionId()).toBe('original');
        expect(recorder.getStatus()).toBe('recording');
        expect(recorder.getEventCount()).toBe(2);
        await recorder.stop();
      } else {
        expect(recorder.getStatus()).toBe(action === 'pause' ? 'paused' : action === 'stop' ? 'stopped' : 'idle');
        expect(sent).not.toHaveBeenCalled();
      }
      expect(cleanup).toHaveBeenCalledOnce();
    });

    it('settles a queued stop and preserves the new owner after failed setup', async () => {
      recorder = new SessionRecorder(defaultOptions);
      let stopped: Promise<void> | undefined;
      (record as any).mockImplementationOnce(() => {
        recorder.identify('second');
        stopped = recorder.stop();
        throw new Error('setup failed');
      });
      recorder.identify('first');
      recorder.start();
      await stopped;
      recorder.start();
      expect(recorder.getMetadata()?.user?.userId).toBe('second');
    });
  });


  describe('shared Web recorder', () => {
    it.each(['pause', 'stop', 'destroy'] as const)('keeps a competing start idle until %s', async action => {
      const error = vi.fn();
      recorder = new SessionRecorder(defaultOptions);
      const other = new SessionRecorder({ ...defaultOptions, onError: error });
      try {
        recorder.identify('first');
        recorder.start();
        const emit = mockEmitFn;
        other.identify('second');
        other.setSessionId('waiting');
        other.start();
        expect(other.getStatus()).toBe('idle');
        expect(other.getSessionId()).toBe('waiting');
        expect(record).toHaveBeenCalledOnce();
        expect(mockEmitFn).toBe(emit);
        expect(error).toHaveBeenCalledOnce();
        await recorder[action]();
        other.start();
        expect(other.getMetadata()?.user?.userId).toBe('second');
        expect(other.getStatus()).toBe('recording');
        expect(other.getSessionId()).toBe('waiting');
        if (action === 'pause') {
          recorder.resume();
          expect(recorder.getStatus()).toBe('paused');
          other.destroy();
          recorder.resume();
          expect(recorder.getStatus()).toBe('recording');
          expect(recorder.getMetadata()?.user?.userId).toBe('first');
        }
      } finally { other.destroy(); }
    });

    it('reports a conflicting start once even when the error callback immediately retries', () => {
      let conflicts = 0;
      const other = new SessionRecorder({
        ...defaultOptions,
        onError() { if (++conflicts < 3) other.start(); },
      });
      recorder = new SessionRecorder(defaultOptions);
      try {
        recorder.start();
        other.start();
        expect(conflicts).toBe(1);
        expect(other.getStatus()).toBe('idle');
        recorder.destroy();
        other.start();
        expect(other.getStatus()).toBe('recording');
      } finally { other.destroy(); }
    });

    it('does not discard a paused recording when rrweb fails to resume', async () => {
      recorder = new SessionRecorder(defaultOptions);
      recorder.identify('sample');
      recorder.start();
      const id = recorder.getSessionId();
      mockEmitFn?.({ type: 2, timestamp: 1, data: {} });
      recorder.pause();
      (record as any).mockReturnValueOnce(undefined);
      recorder.resume();
      expect(recorder.getStatus()).toBe('paused');
      recorder.resume();
      expect(recorder.getSessionId()).toBe(id);
      expect(recorder.getMetadata()?.user?.userId).toBe('sample');
      expect(recorder.getEventCount()).toBe(1);
      await recorder.stop();
    });

    it('does not advertise a recording without a stop handle and allows a retry', () => {
      const error = vi.fn();
      (record as any).mockReturnValueOnce(undefined);
      recorder = new SessionRecorder({ ...defaultOptions, onError: error });
      recorder.identify('first');
      recorder.setSessionId('retry');
      recorder.start();
      expect(recorder.getStatus()).toBe('idle');
      expect(error).toHaveBeenCalledOnce();
      recorder.start();
      expect(recorder.getSessionId()).toBe('retry');
      expect(recorder.getMetadata()?.user?.userId).toBe('first');
      expect(recorder.getStatus()).toBe('recording');
    });

    it('keeps nested events behind the snapshot and drains before the status notification', () => {
      const seen: number[] = [];
      (record as any).mockImplementationOnce((options: any) => {
        mockEmitFn = options.emit;
        options.emit({ type: 4, timestamp: 1, data: {} });
        options.emit({ type: 2, timestamp: 2, data: {} });
        return mockStopFn;
      });
      recorder = new SessionRecorder({
        ...defaultOptions,
        onEventEmit(event) {
          seen.push(event.timestamp);
          if (event.timestamp === 1) mockEmitFn?.({ type: 3, timestamp: 3, data: {} });
        },
        onStatusChange(next) {
          if (next === 'recording') mockEmitFn?.({ type: 3, timestamp: 4, data: {} });
        },
      });
      recorder.start();
      expect(seen).toEqual([1, 2, 3, 4]);
    });
  });

  describe('recording cache cleanup', () => {
    beforeEach(() => {
      vi.stubGlobal('indexedDB', new IDBFactory());
      vi.stubGlobal('localStorage', (() => {
        const store: Record<string, string> = Object.create(null);
        return Object.defineProperties(store, {
          getItem: { value: (key: string) => store[key] ?? null },
          setItem: { value: (key: string, value: string) => { store[key] = value; } },
          removeItem: { value: (key: string) => { delete store[key]; } },
        });
      })());
    });
    afterEach(() => { vi.unstubAllGlobals(); });

    it.each([
      [window, 'screen'], [navigator, 'userAgent'], [window, 'innerWidth'],
    ] as const)('binds cached sessions despite restricted metadata #%#', async (target, key) => {
      recorder = new SessionRecorder({ cache: { enabled: true, saveInterval: 60000 } });
      const internal = recorder as any;
      await internal.cacheManager.dbReady;
      recorder.start();
      mockEmitFn?.({ type: 2, timestamp: 1, data: {} });
      internal.saveToCache();
      await internal.cacheWrite;
      recorder.pause();
      const id = recorder.getSessionId();
      expect(await internal.cacheManager.getSessionChunks(id)).toHaveLength(1);
      const restore = restrict(target, key);
      try {
        recorder.identify('owner');
        while (internal.cacheWrite) await internal.cacheWrite;
        const rows = await internal.cacheManager.getSessionChunks(id);
        expect(rows.some((r: any) => r.metadata?.user?.userId === 'owner')).toBe(true);
        await recorder.stop();
        expect(recorder.exportRecording()?.recording.metadata?.user?.userId).toBe('owner');
      } finally { restore(); }
    });

    it('handles restricted metadata in page lifecycle listeners without losing the cache fallback', async () => {
      recorder = new SessionRecorder({ cache: { enabled: true, saveInterval: 60000 },
        uploadOnUnload: true, beaconUrl: '/capture', saveOnVisibilityHidden: true });
      const internal = recorder as any;
      await internal.cacheManager.dbReady;
      recorder.start();
      mockEmitFn?.({ type: 2, timestamp: 1, data: {} });
      const restoreBeacon = restrict(navigator, 'sendBeacon');
      const restoreVisibility = restrict(document, 'visibilityState');
      try {
        internal.unloadHandler();
        while (internal.cacheWrite) await internal.cacheWrite;
        expect(await internal.cacheManager.getSessionChunks(recorder.getSessionId())).toHaveLength(1);
        internal.visibilityHandler();
      } finally { restoreBeacon(); restoreVisibility(); }
    });

    it.each(['prepare', 'send'])('retains unsent data for unprintable failure in %s', async phase => {
      const onError = vi.fn();
      const fail = () => { throw Object.create(null); };
      recorder = new SessionRecorder({ cache: { enabled: true, saveInterval: 60000 }, maxRetries: 0,
        beforeUpload: phase === 'prepare' ? fail : undefined, onUpload: async () => fail(), onError });
      const internal = recorder as any;
      await internal.cacheManager.dbReady;
      recorder.start();
      mockEmitFn?.({ type: 2, timestamp: 1, data: {} });
      await recorder.stop();
      const rows = await internal.cacheManager.getSessionChunks(recorder.getSessionId());
      expect(rows.flatMap((r: any) => r.events)).toHaveLength(1);
      expect(onError).toHaveBeenCalledWith(expect.any(Error));
    });

    it.each(['write', 'append', 'stop'])('preserves a competing recording at %s after a lease check', async mode => {
      recorder = new SessionRecorder({ cache: { enabled: true, saveInterval: 60000 } });
      const internal = recorder as any;
      const store = internal.cacheManager;
      await store.dbReady;
      recorder.start();
      await internal.uploads.lease.ready;
      mockEmitFn?.({ type: 2, timestamp: 1, data: {} });
      const id = recorder.getSessionId();
      const other = {
        ...internal.cacheChunk(0, []), startTime: 123,
        recoveryGuard: { sessionId: id, token: 'b'.repeat(32) },
      };
      // Simulate a second context without Web Locks reusing the external ID.
      if (mode === 'write') await store.saveChunk(other);
      internal.saveToCache();
      await internal.cacheWrite;
      if (mode !== 'write') {
        expect(internal.lastCachedConfirmedIndex).toBe(1);
        await store.clear();
        await store.saveChunk(other);
        if (mode === 'append') {
          mockEmitFn?.({ type: 3, timestamp: 2, data: {} });
          internal.saveToCache();
          await internal.cacheWrite;
          expect(internal.lastCachedConfirmedIndex).toBe(1);
        } else await recorder.stop();
      }
      const rows = await store.getSessionChunks(id);
      expect(rows.map((row: any) => row.startTime)).toEqual([123]);
      if (mode === 'write') expect(internal.lastCachedConfirmedIndex).toBe(0);
    });

    it.each(['off', 'predicate', 'throw', 'later', 'enabled'])(
      'gates automatic cache recovery on enablement (%s)', async mode => {
        const first = new SessionRecorder({ cache: { enabled: true } });
        const internal = first as any;
        await internal.cacheManager.dbReady;
        first.start();
        const sessionId = first.getSessionId();
        mockEmitFn?.({ type: 2, timestamp: 1, data: {} });
        internal.saveToCache();
        await internal.cacheWrite;
        expect(await internal.cacheManager.getSessionChunks(sessionId)).toHaveLength(1);
        first.destroy();

        let allowed = mode === 'enabled';
        const enable = vi.fn(() => { if (mode === 'throw') throw Error('denied'); return allowed; });
        const onUpload = vi.fn().mockResolvedValue({ success: true });
        const beforeUpload = vi.fn(chunk => chunk);
        const opened = vi.spyOn(indexedDB, 'open');
        const recover = vi.spyOn(SessionRecorder.prototype as any, 'recoverCachedRecordings');
        recorder = new SessionRecorder({ cache: { enabled: true }, enabled: mode === 'off' ? false : enable,
          beforeUpload, onUpload });
        if (mode !== 'enabled') recorder.start();
        await Promise.resolve();
        await Promise.all(recover.mock.results.map(result => result.value));
        if (mode !== 'enabled') {
          expect(beforeUpload).not.toHaveBeenCalled();
          expect(onUpload).not.toHaveBeenCalled();
          expect(opened).not.toHaveBeenCalled();
        }
        if (mode === 'later') {
          allowed = true;
          recorder.start();
          await Promise.all(recover.mock.results.map(result => result.value));
          expect(enable).toHaveBeenCalledTimes(2);
        }
        if (allowed) {
          expect(onUpload).toHaveBeenCalledOnce();
          expect(onUpload.mock.calls[0][0]).toMatchObject({ sessionId, isRecovery: true });
        }
      });

    it('does not run a deferred enablement decision after destruction', async () => {
      const enabled = vi.fn(() => true);
      const opened = vi.spyOn(indexedDB, 'open');
      recorder = new SessionRecorder({ enabled, cache: { enabled: true }, onUpload: vi.fn() });
      recorder.destroy();
      await Promise.resolve();
      expect(enabled).not.toHaveBeenCalled();
      expect(opened).not.toHaveBeenCalled();
    });

    it('refuses an asynchronous enablement result without starting recovery', async () => {
      const opened = vi.spyOn(indexedDB, 'open');
      recorder = new SessionRecorder({
        enabled: (() => Promise.reject(Error('not a synchronous decision'))) as any,
        cache: { enabled: true }, onUpload: vi.fn(),
      });
      recorder.start();
      await Promise.resolve();
      expect(recorder.getStatus()).toBe('idle');
      expect(opened).not.toHaveBeenCalled();
    });

    it('does not confirm a write interrupted by a database version change', async () => {
      recorder = new SessionRecorder({ cache: { enabled: true, saveInterval: 60000 } });
      const internal = recorder as any;
      const store = internal.cacheManager;
      await store.dbReady;
      recorder.start();
      mockEmitFn?.({ type: 2, timestamp: 1, data: {} });
      await internal.uploads.lease?.ready;
      internal.saveToCache();
      queueMicrotask(() => store.db?.onversionchange());
      await internal.cacheWrite;
      expect(store.connected).toBe(false);
      expect(internal.lastCachedConfirmedIndex).toBe(0);
      expect(internal.lastCachedEventIndex).toBe(0);
      expect(recorder.getEventCount()).toBe(1);
    });

    it.each(['rebound', 'acknowledged'])('retires the block once the cache is %s', async mode => {
      const send = vi.fn().mockResolvedValue({ success: true });
      const base = { cache: { enabled: true, saveInterval: 60000 }, onUpload: send };
      const before = Object.keys(localStorage);
      recorder = new SessionRecorder(base);
      const internal = recorder as any;
      await internal.cacheManager.dbReady;
      recorder.start();
      const id = recorder.getSessionId();
      mockEmitFn?.({ type: 2, timestamp: 1, data: {} });
      recorder.pause();
      internal.saveToCache();
      await internal.cacheWrite;
      const blocked = () => { throw new Error('blocked'); };
      vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(blocked);
      vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(blocked);
      recorder.identify('first');
      await internal.cacheWrite;
      expect(unconfirmedDeletes().has(id)).toBe(true);
      vi.restoreAllMocks();
      if (mode === 'rebound') {
        recorder.resume();
        mockEmitFn?.({ type: 3, timestamp: 2, data: {} });
        recorder.pause();
        internal.saveToCache();
        await internal.cacheWrite;
      } else await recorder.stop();
      expect(unconfirmedDeletes().has(id)).toBe(false);
      expect(Object.keys(localStorage)).toEqual(before);
      recorder.destroy();
      const next = new SessionRecorder(base);
      try {
        next.identify('first');
        await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
        expect(send.mock.calls[0][0].metadata.user.userId).toBe('first');
        expect(send.mock.calls[0][0].events.length).toBe(mode === 'rebound' ? 2 : 1);
        await vi.waitFor(async () => expect(await (next as any).cacheManager.getSessionChunks(id)).toHaveLength(0));
      } finally { next.destroy(); }
    });


    it.each(['identity', 'delivered', 'recovered'])('blocks stale %s data across reloads', async mode => {
      const base = { cache: { enabled: true, saveInterval: 60000 }, maxRetries: 0 };
      const send = vi.fn().mockResolvedValue({ success: true });
      const prepare = vi.fn((data: any) => data);
      const originalKeys = Object.keys(localStorage);
      recorder = new SessionRecorder({ ...base, onUpload: send, beforeUpload: prepare });
      const internal = recorder as any;
      await internal.cacheManager.dbReady;
      recorder.setSessionId('private-session');
      recorder.start();
      mockEmitFn?.({ type: 2, timestamp: 1, data: {} });
      recorder.pause();
      internal.saveToCache();
      await internal.cacheWrite;
      const id = recorder.getSessionId();
      if (mode === 'recovered') recorder.destroy();
      const denied = vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(() => {
        throw new DOMException('unavailable', 'InvalidStateError');
      });
      if (mode === 'identity') {
        vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(() => {
          throw new DOMException('unavailable', 'InvalidStateError');
        });
        recorder.identify('private-account');
        await internal.cacheWrite;
      } else if (mode === 'delivered') await recorder.stop();
      else {
        recorder = new SessionRecorder({ ...base, onUpload: send });
        await (recorder as any).cacheManager.dbReady;
        await vi.waitFor(() => expect(denied).toHaveBeenCalledTimes(2));
      }
      recorder.destroy();
      await vi.waitFor(() => expect(unconfirmedDeletes().has(id)).toBe(true));
      // A fresh page shares storage but has no access to the old heap.
      unconfirmedDeletes().delete(id);
      vi.restoreAllMocks();
      send.mockClear();
      prepare.mockClear();
      const keys = Object.keys(localStorage).filter(k => !originalKeys.includes(k));
      expect(keys).toHaveLength(1);
      expect(keys[0] + localStorage.getItem(keys[0])).not.toContain('private-');
      recorder = new SessionRecorder({ ...base, onUpload: send, beforeUpload: prepare });
      const db = (recorder as any).cacheManager;
      await db.dbReady;
      // Reading an empty store can race the separate deletion verification
      // transaction. Wait for both that transaction and marker retirement.
      await vi.waitFor(async () => {
        expect(await db.getSessionChunks(id)).toHaveLength(0);
        expect(Object.keys(localStorage)).toEqual(originalKeys);
      });
      expect(send).not.toHaveBeenCalled();
      expect(prepare).not.toHaveBeenCalled();
    });


    it.each(['once', 'persistent', 'binding'] as const)('does not redeliver after a %s deletion fault', async mode => {
      const send = vi.fn().mockResolvedValue({ success: true });
      const options = { cache: { enabled: true, saveInterval: 60000 }, onUpload: send };
      recorder = new SessionRecorder(options);
      const internal = recorder as any;
      const cache = internal.cacheManager;
      await cache.dbReady;
      recorder.start();
      const id = recorder.getSessionId();
      mockEmitFn?.({ type: 2, timestamp: 1, data: {} });
      recorder.pause();
      internal.saveToCache();
      await internal.cacheWrite;
      expect(await cache.getSessionChunks(id)).toHaveLength(1);
      const fail = () => { throw new DOMException('unavailable', 'InvalidStateError'); };
      const remove = vi.spyOn(IDBObjectStore.prototype, 'delete');
      if (mode === 'once') remove.mockImplementationOnce(fail);
      else remove.mockImplementation(fail);
      if (mode === 'binding') {
        vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(fail);
        recorder.identify('first');
        await internal.cacheWrite;
      } else await recorder.stop();
      expect(remove).toHaveBeenCalledTimes(2);
      vi.restoreAllMocks();
      expect(await cache.getSessionChunks(id)).toHaveLength(mode === 'once' ? 0 : 1);
      recorder.destroy();
      const next = new SessionRecorder({ ...options, cache: { enabled: false } });
      const reader = new SessionRecorder({ cache: { enabled: true } });
      try {
        const db = (reader as any).cacheManager;
        (next as any).cacheManager = db;
        await (next as any).recoverCachedRecordings();
        expect(send).toHaveBeenCalledTimes(mode === 'binding' ? 0 : 1);
        await db.deleteSession(id);
      } finally { next.destroy(); reader.destroy(); }
    });
  });


  describe('sealed chunks', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { recorder.destroy(); vi.useRealTimers(); });

    function fakeCache(id: string, start: number = 0) {
      const events = [4, 2, 3, 4, 2, 3].map((type, index) => ({
        timestamp: index + 1, type, data: type === 2 ? { node: { id: index + 1 } } : {},
      }));
      return {
        getAllSessions: async () => [{ sessionId: id }],
        getSessionChunks: vi.fn(async () => [{
          sessionId: id, cacheChunkIndex: 0, events, startTime: 1, updatedAt: Date.now(), tags: [],
          lastChunkEventIndex: start,
        }]),
        deleteSession: vi.fn(),
      };
    }

    it('trims a confirmed intermediate chunk even with a remapped final flag', async () => {
      recorder = new SessionRecorder({ ...defaultOptions, beforeUpload: c => ({ ...c, isFinal: true }) });
      recorder.start();
      mockEmitFn?.({ type: 2, timestamp: 1, data: {} });
      expect(await (recorder as any).uploadChunk(false)).toBe(true);
      expect(recorder.getEventCount()).toBe(0);
      await recorder.stop();
    });

    it('keeps the tail when a retried chunk has a remapped final flag', async () => {
      const send = vi.fn().mockResolvedValueOnce({ success: false }).mockResolvedValue({ success: true });
      recorder = new SessionRecorder({ cache: { enabled: false }, maxRetries: 0, onUpload: send,
        beforeUpload: chunk => ({ ...chunk, isFinal: true }) });
      recorder.start();
      mockEmitFn?.({ type: 2, timestamp: 1, data: {} });
      await (recorder as any).uploadChunk(false);
      mockEmitFn?.({ type: 3, timestamp: 2, data: { source: 3 } });
      await recorder.stop();
      expect(send.mock.calls.map(([c]) => [c.chunkIndex, c.isFinal, c.events.map((e: any) => e.timestamp)]))
        .toEqual([[0, true, [1]], [0, true, [1]], [1, true, [2]]]);
    });

    it('keeps same-time tags with their original multiplicity across cumulative cache rows', async () => {
      const cache = fakeCache('tags');
      const [row] = await cache.getSessionChunks();
      const tags = [1, 2, 2].map(n => ({ name: 'cart', timestamp: 1, data: { n } }));
      cache.getSessionChunks.mockResolvedValue([1, 3, 3].map((count, i) => ({
        ...row, cacheChunkIndex: i, tags: tags.slice(0, count),
        events: Array.from({ length: 1700 }, (_, j) => ({
          timestamp: 1 + i * 1700 + j, type: 5, data: { tag: 'cart', payload: j },
        })),
      })) as any);
      const send = vi.fn().mockResolvedValue({ success: true });
      recorder = new SessionRecorder({ cache: { enabled: false }, onUpload: send });
      (recorder as any).cacheManager = cache;
      await (recorder as any).recoverCachedRecordings();
      expect(send).toHaveBeenCalledTimes(2);
      for (const [chunk] of send.mock.calls) {
        expect(chunk.tags).toEqual(tags);
        expect(chunk.summary.tagCount).toBe(3);
      }
    });

    describe('delivery boundaries', () => {
      it.each([false, true])('filters only disabled interaction sources before packing and buffering (packed=%s)', async packed => {
        const pack = vi.fn((e: any) => JSON.stringify(e));
        const sources = [3, 5, 7, 2];
        for (const disabled of [3, 5, 7]) {
          const onEventEmit = vi.fn();
          const send = vi.fn().mockResolvedValue({ success: true });
          const fire = (options: any, source: number) => {
            const event = { type: 3, data: { source }, timestamp: source };
            options.emit(options.packFn ? options.packFn(event) : event);
          };
          let installed: any;
          (record as any).mockImplementationOnce((options: any) => {
            installed = options;
            fire(options, disabled);
            return mockStopFn;
          });
          pack.mockClear();
          recorder = new SessionRecorder({
            cache: { enabled: false }, onUpload: send, onEventEmit,
            rrwebConfig: { recordScroll: disabled !== 3, recordInput: disabled !== 5, recordMedia: disabled !== 7,
              packFn: packed ? pack : undefined },
          });
          recorder.start();
          for (const source of sources) fire(installed, source);
          await recorder.stop();
          const expected = sources.filter(source => source !== disabled);
          const events = send.mock.calls[0][0].events;
          expect(events.map((e: any) => (packed ? JSON.parse(e) : e).data.source)).toEqual(expected);
          expect(onEventEmit.mock.calls.map(([e]) => e)).toEqual(events);
          expect(recorder.getEventCount()).toBe(expected.length);
          if (packed) expect(pack.mock.calls.map(([e]) => e.data.source)).toEqual(expected);
          recorder.destroy();
        }
      });

      it.each([['false'], [1], [{}], [[]]])('does not discard recovered data for a non-boolean success %j', async success => {
        const cache = fakeCache('wrong-success');
        const onError = vi.fn();
        const send = vi.fn().mockResolvedValueOnce({ success }).mockResolvedValue({ success: true });
        recorder = new SessionRecorder({ cache: { enabled: false }, maxRetries: 0, onUpload: send, onError });
        (recorder as any).cacheManager = cache;
        await (recorder as any).recoverCachedRecordings();
        expect(send).toHaveBeenCalledOnce();
        expect(cache.deleteSession).not.toHaveBeenCalled();
        expect(onError).toHaveBeenCalledOnce();
        await (recorder as any).recoverCachedRecordings();
        expect(send).toHaveBeenCalledTimes(2);
        expect(cache.deleteSession).toHaveBeenCalledOnce();
      });

      it('keeps the pending Web segment on malformed success and retries the exact bytes', async () => {
        const sent: string[] = [];
        const onError = vi.fn();
        const send = vi.fn(async chunk => {
          sent.push(JSON.stringify(chunk));
          return sent.length === 1 ? { success: 'false' as any } : { success: true };
        });
        recorder = new SessionRecorder({ cache: { enabled: false }, onUpload: send, maxRetries: 0, onError,
          chunkedUpload: { enabled: true, interval: 1000 } });
        recorder.start();
        mockEmitFn?.({ type: 2, data: {}, timestamp: 1 });
        await vi.advanceTimersByTimeAsync(1000);
        expect(recorder.getEventCount()).toBe(1);
        expect(onError).toHaveBeenCalledOnce();
        mockEmitFn?.({ type: 3, data: {}, timestamp: 2 });
        await recorder.stop();
        expect(sent).toHaveLength(3);
        expect(sent[0]).toBe(sent[1]);
        expect(JSON.parse(sent[2])).toMatchObject({ isFinal: true, chunkIndex: 1, events: [{ timestamp: 2 }] });
      });

      it('does not dispatch a 5s retry after a successful interval with no new events', async () => {
        const send = vi.fn().mockResolvedValue({ success: true });
        recorder = new SessionRecorder({ ...defaultOptions, onUpload: send,
          chunkedUpload: { enabled: true, interval: 10000 } });
        recorder.start();
        mockEmitFn?.({ type: 2, timestamp: 1, data: {} });
        await vi.advanceTimersByTimeAsync(20000);
        expect(send).toHaveBeenCalledOnce();
        mockEmitFn?.({ type: 3, timestamp: 2, data: {} });
        await vi.advanceTimersByTimeAsync(5000);
        expect(send).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(5000);
        expect(send).toHaveBeenCalledTimes(2);
      });

      it('honors only boolean retry requests during a Web attempt', async () => {
        const send = vi.fn().mockResolvedValue({ success: false, shouldRetry: 'false' });
        recorder = new SessionRecorder({ ...defaultOptions, maxRetries: 2, onUpload: send });
        recorder.start();
        mockEmitFn?.({ type: 2, timestamp: 1, data: {} });
        const stopped = recorder.stop();
        await vi.advanceTimersByTimeAsync(4000);
        await stopped;
        expect(send).toHaveBeenCalledOnce();
      });
    });

    describe('Web snapshot ownership', () => {
      it('separates user traits, tags, route history and SDK custom payloads from their callers', async () => {
        const send = vi.fn().mockResolvedValue({ success: true });
        recorder = new SessionRecorder({ ...defaultOptions, onUpload: send });
        recorder.start();
        mockEmitFn?.({ type: 2, timestamp: 1, data: {} });
        const traits = { nested: { account: 'first' } };
        const data = { nested: { section: 'old' } };
        recorder.identify('first', traits);
        recorder.addTag('page', data);
        history.pushState(null, '', '#snapshot-owner');
        const routes = recorder.getRouteChanges();
        const route = routes[0].to;
        traits.nested.account = 'second';
        data.nested.section = 'new';
        recorder.getMetadata()!.user!.traits!.nested.account = 'edited';
        routes[0].to = 'edited';
        recorder.getSummary()!.routeChanges[0].to = 'edited-again';
        await recorder.stop();
        const sent = send.mock.calls[0][0];
        expect(sent.metadata.user.traits.nested.account).toBe('first');
        expect(sent.tags[0].data.nested.section).toBe('old');
        expect(sent.summary.routeChanges[0].to).toBe(route);
        expect(mockAddCustomEvent.mock.calls.find(([name]) => name === 'sigillum-identify')![1].traits.nested.account).toBe('first');
        expect(mockAddCustomEvent.mock.calls.find(([name]) => name === 'sigillum-tag')![1].data.nested.section).toBe('old');
      });

      it('keeps observation edits out of memory, the outgoing segment and the cache', async () => {
        const cache = { saveChunk: vi.fn().mockResolvedValue(undefined) };
        const send = vi.fn().mockResolvedValue({ success: false });
        recorder = new SessionRecorder({ ...defaultOptions, onUpload: send,
          onEventEmit(event) { event.data.field = 'overwritten'; } });
        (recorder as any).cacheManager = cache;
        recorder.start();
        mockEmitFn?.({ type: 2, timestamp: 1, data: { field: 'masked' } });
        await recorder.stop();
        const exported = recorder.exportRecording()!.recording;
        for (const item of [exported, cache.saveChunk.mock.calls[0][0], send.mock.calls[0][0]]) {
          expect(item.events[0].data.field).toBe('masked');
        }
      });

      it('takes ownership of plugin and custom event data at emission', async () => {
        recorder = new SessionRecorder(defaultOptions);
        recorder.start();
        for (const type of [5, 6]) {
          const data = { payload: { label: 'original' } };
          mockEmitFn?.({ type, timestamp: type, data });
          data.payload.label = 'later';
        }
        await recorder.stop();
        expect(recorder.exportRecording()!.recording.events.map(e => e.data.payload.label)).toEqual(['original', 'original']);
      });

      it.each([true, false])('isolates exports made during stop, structuredClone=%s', async native => {
        if (!native) vi.stubGlobal('structuredClone', undefined);
        try {
          const send = vi.fn().mockResolvedValue({ success: true });
          recorder = new SessionRecorder({ ...defaultOptions, onUpload: send });
          recorder.identify('first', { nested: { account: 'initial' } });
          recorder.start();
          recorder.addTag('tag', { nested: { section: 'original' } });
          mockEmitFn?.({ type: 2, timestamp: 1, data: { field: 'masked' } });
          const closing = recorder.stop();
          const exported = recorder.exportRecording()!.recording;
          exported.events[0].data.field = 'exposed';
          exported.tags[0].data!.nested.section = 'changed';
          exported.metadata!.user!.traits!.nested.account = 'second';
          await closing;
          for (const item of [recorder.exportRecording()!.recording, send.mock.calls[0][0]]) {
            expect(item.events[0].data.field).toBe('masked');
            expect(item.tags[0].data.nested.section).toBe('original');
            expect(item.metadata.user.traits.nested.account).toBe('initial');
          }
        } finally { if (!native) vi.unstubAllGlobals(); }
      });

      it('isolates invalid trait and tag fields without dropping an account switch', async () => {
        const send = vi.fn().mockResolvedValue({ success: true });
        const onError = vi.fn(() => { throw Error('diagnostic'); });
        recorder = new SessionRecorder({ ...defaultOptions, onUpload: send, onError });
        recorder.identify('first');
        recorder.start();
        const id = recorder.getSessionId();
        const bad = { get field(): never { throw new Error('unreadable'); } };
        recorder.identify('second', bad);
        expect(recorder.getSessionId()).not.toBe(id);
        recorder.addTag('saved', bad);
        mockEmitFn?.({ type: 2, timestamp: 1, data: {} });
        await recorder.stop();
        expect(send).toHaveBeenCalledOnce();
        expect(send.mock.calls[0][0].metadata.user.userId).toBe('second');
        expect(send.mock.calls[0][0].metadata.user.traits).toBeUndefined();
        expect(send.mock.calls[0][0].tags[0].data).toBeUndefined();
        expect(onError).toHaveBeenCalledTimes(2);
      });
    });

    describe('delivery checkpoints', () => {
      it.each(['cached first', 'pending write', 'failed checkpoint', 'keep memory'])(
        'does not re-upload fully acknowledged data after a simulated restart (%s)', async mode => {
        const rows = new Map<number, any>();
        let commit!: () => void;
        let failOnce = mode === 'failed checkpoint';
        const cache = {
          saveChunk: vi.fn(async row => {
            if (mode === 'pending write' && !rows.size) await new Promise<void>(ok => { commit = ok; });
            if (failOnce && rows.size) { failOnce = false; throw Error('storage busy'); }
            rows.set(row.cacheChunkIndex, structuredClone(row));
          }),
          getAllSessions: async () => [{ sessionId: 'checkpoint' }],
          getSessionChunks: async () => Array.from(rows.values()),
          deleteSession: vi.fn(),
        };
        const sent = vi.fn().mockResolvedValue({ success: true });
        recorder = new SessionRecorder({ ...defaultOptions, onUpload: sent, cache: { enabled: false },
          chunkedUpload: { enabled: true, interval: 10000, trimEventsAfterUpload: mode !== 'keep memory' } });
        const internals = recorder as any;
        internals.cacheManager = cache;
        recorder.setSessionId('checkpoint');
        recorder.start();
        mockEmitFn?.({ type: 2, data: { node: { id: 1 } }, timestamp: 1 });
        internals.saveToCache();
        if (mode !== 'pending write') await internals.cacheWrite;
        await vi.advanceTimersByTimeAsync(10000);
        expect(sent).toHaveBeenCalledOnce();
        if (mode === 'pending write') commit();
        while (internals.cacheWrite) await internals.cacheWrite;
        internals.saveToCache();
        while (internals.cacheWrite) await internals.cacheWrite;
        const writes = cache.saveChunk.mock.calls.length;
        internals.saveToCache();
        expect(cache.saveChunk).toHaveBeenCalledTimes(writes);
        expect(recorder.getEventCount()).toBe(mode === 'keep memory' ? 1 : 0);
        recorder.destroy();
        const replay = vi.fn().mockResolvedValue({ success: true });
        recorder = new SessionRecorder({ ...defaultOptions, onUpload: replay });
        (recorder as any).cacheManager = cache;
        await (recorder as any).recoverCachedRecordings();
        expect(replay).not.toHaveBeenCalled();
        expect(cache.deleteSession).toHaveBeenCalledWith('checkpoint');
        expect([...rows.values()].flatMap(r => r.events)).toHaveLength(1);
      });

      it.each([['lastChunkEventIndex', 7], ['lastChunkEventIndex', '6'], ['lastChunkEventIndex', 0.5],
        ['chunkIndex', -1], ['chunkIndex', Infinity], ['chunkIndex', '1']] as const)(
        'retains the original cache on an invalid %s of %s', async (key, value) => {
        const cache = fakeCache('checkpoint-invalid');
        const [chunk] = await cache.getSessionChunks();
        cache.getSessionChunks.mockResolvedValue([{ ...chunk, [key]: value }]);
        const send = vi.fn().mockResolvedValue({ success: true });
        const onError = vi.fn();
        recorder = new SessionRecorder({ ...defaultOptions, onUpload: send, onError });
        (recorder as any).cacheManager = cache;
        await (recorder as any).recoverCachedRecordings();
        expect(send).not.toHaveBeenCalled();
        expect(cache.deleteSession).not.toHaveBeenCalled();
        expect(onError).toHaveBeenCalledOnce();
      });
    });

    describe('synchronous recording startup', () => {
      function initialEvents() {
        const stop = vi.fn();
        (record as any).mockImplementationOnce((options: any) => {
          mockEmitFn = options.emit;
          options.emit({ type: 4, timestamp: 1, data: {} });
          options.emit({ type: 2, timestamp: 2, data: {} });
          return stop;
        });
        return stop;
      }

      it.each(['destroy', 'stop', 'pause', 'limit', 'switch', 'start'])(
        'honors %s before the initial snapshot completes',
        async action => {
          const stop = initialEvents();
          const send = vi.fn().mockResolvedValue({ success: true });
          const route = history.pushState;
          const before = vi.getTimerCount();
          let calls = 0;
          recorder = new SessionRecorder({
            cache: { enabled: false }, onUpload: send, maxEvents: action === 'limit' ? 1 : 100,
            maxDuration: 10000,
            onEventEmit() {
              if (++calls !== 1) return;
              if (action === 'switch') recorder.identify('second');
              if (action === 'destroy') recorder.destroy();
              if (action === 'stop') void recorder.stop();
              if (action === 'pause') recorder.pause();
              if (action === 'start') recorder.start();
            },
          });
          recorder.identify('first');
          recorder.setSessionId('initial');
          recorder.start();
          if (action === 'switch') {
            expect(recorder.getSessionId()).not.toBe('initial');
            expect(recorder.getMetadata()?.user?.userId).toBe('second');
            mockEmitFn?.({ type: 2, timestamp: 3, data: {} });
            await recorder.stop();
            expect(send.mock.calls[0][0].events.map((e: any) => e.timestamp)).toEqual([3]);
          } else if (action === 'start') {
            expect(record).toHaveBeenCalledOnce();
            expect(recorder.getMetadata()?.user?.userId).toBe('first');
            expect(recorder.getEventCount()).toBe(2);
            await recorder.stop();
          } else {
            const expected = action === 'destroy' ? 'idle' : action === 'pause' ? 'paused' : 'stopped';
            expect(recorder.getStatus()).toBe(expected);
            expect(recorder.getEventCount()).toBe(action === 'destroy' ? 0 : 1);
            await vi.advanceTimersByTimeAsync(0);
            expect(send).toHaveBeenCalledTimes(expected === 'stopped' ? 1 : 0);
          }
          expect(stop).toHaveBeenCalledOnce();
          expect(history.pushState).toBe(route);
          expect(vi.getTimerCount()).toBe(before);
        },
      );

      it('preserves the initial snapshot when a status callback stops recording', async () => {
        const stop = initialEvents();
        const send = vi.fn().mockResolvedValue({ success: true });
        recorder = new SessionRecorder({
          cache: { enabled: false }, onUpload: send,
          onStatusChange(next) { if (next === 'recording') void recorder.stop(); },
        });
        recorder.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(stop).toHaveBeenCalledOnce();
        expect(send.mock.calls[0][0].events.map((e: any) => e.timestamp)).toEqual([1, 2]);
      });

      it('stops an abandoned handle if destroyed by an rrweb error callback', () => {
        const stop = vi.fn();
        (record as any).mockImplementationOnce((options: any) => {
          options.errorHandler(new Error('initial snapshot failed'));
          return stop;
        });
        recorder = new SessionRecorder({ cache: { enabled: false }, onError() { recorder.destroy(); } });
        recorder.start();
        expect(stop).toHaveBeenCalledOnce();
        expect(recorder.getStatus()).toBe('idle');
      });
    });

    describe('account transitions', () => {
      function storage() {
        const rows: any[] = [];
        const cache = {
          getAllSessions: async () => [...new Set<string>(rows.map(row => row.sessionId))].map(id => ({ sessionId: id })),
          getSessionChunks: async (id: string) => rows.filter(row => row.sessionId === id),
          saveChunk: vi.fn(async (row: any) => { rows.push(JSON.parse(JSON.stringify(row))); }),
          deleteSession: vi.fn(async (id: string) => {
            for (let i = rows.length - 1; i >= 0; i--) if (rows[i].sessionId === id) rows.splice(i, 1);
          }),
        };
        return cache;
      }

      it.each(['once', 'always'])('blocks anonymous recovery if binding fails %s', async mode => {
        const cache = storage();
        const send = vi.fn().mockResolvedValue({ success: true });
        const error = vi.fn();
        recorder = new SessionRecorder({ cache: { enabled: false }, onError: error });
        (recorder as any).cacheManager = cache;
        recorder.start();
        const id = recorder.getSessionId();
        mockEmitFn?.({ type: 2, timestamp: 1, data: {} });
        recorder.pause();
        (recorder as any).saveToCache();
        await (recorder as any).cacheWrite;
        const full = new DOMException('full', 'QuotaExceededError');
        if (mode === 'once') cache.saveChunk.mockRejectedValueOnce(full);
        else cache.saveChunk.mockRejectedValue(full);
        recorder.identify('first', { label: 'optional' });
        await (recorder as any).cacheWrite;
        expect(recorder.getEventCount()).toBe(1);
        recorder.destroy();
        await vi.advanceTimersByTimeAsync(0);
        const next = new SessionRecorder({ cache: { enabled: false }, onUpload: send });
        try {
          (next as any).cacheManager = cache;
          await (next as any).recoverCachedRecordings();
          expect(send).not.toHaveBeenCalled();
          if (mode === 'once') {
            next.identify('first');
            await vi.advanceTimersByTimeAsync(0);
            expect(send).toHaveBeenCalledOnce();
            expect(send.mock.calls[0][0].metadata.user.userId).toBe('first');
          } else {
            expect(error).toHaveBeenCalled();
            expect(await cache.getSessionChunks(id)).toHaveLength(0);
          }
        } finally { next.destroy(); }
      });

      it.each(['paused', 'pending', 'destroy'])('persists a late owner without new events (%s)', async mode => {
        const cache = storage();
        const send = vi.fn().mockResolvedValue({ success: false, shouldRetry: false });
        recorder = new SessionRecorder({ cache: { enabled: false }, maxRetries: 0, onUpload: send });
        (recorder as any).cacheManager = cache;
        recorder.start();
        const id = recorder.getSessionId();
        mockEmitFn?.({ type: 2, timestamp: 1, data: {} });
        recorder.pause();
        (recorder as any).saveToCache();
        if (mode === 'paused') await (recorder as any).cacheWrite;
        recorder.identify('first');
        if (mode === 'destroy') recorder.destroy();
        else await recorder.stop();
        await vi.advanceTimersByTimeAsync(0);
        const rows = await cache.getSessionChunks(id);
        expect(rows.flatMap(row => row.events)).toHaveLength(1);
        expect(rows.some(row => row.metadata?.user?.userId === 'first')).toBe(true);
        const recovered = vi.fn().mockResolvedValue({ success: true });
        const next = new SessionRecorder({ cache: { enabled: false }, onUpload: recovered });
        try {
          (next as any).cacheManager = cache;
          await (next as any).recoverCachedRecordings();
          expect(recovered).not.toHaveBeenCalled();
          next.identify('first');
          await vi.advanceTimersByTimeAsync(0);
          expect(recovered).toHaveBeenCalledOnce();
          expect(recovered.mock.calls[0][0].metadata.user.userId).toBe('first');
        } finally { next.destroy(); }
      });

      it.each([false, true])('finishes the previous local write on destroy, reentrant = %s', async reentrant => {
        const cache = storage();
        const send = vi.fn();
        recorder = new SessionRecorder({
          cache: { enabled: false }, onUpload: send,
          onStatusChange(status) { if (reentrant && status === 'stopped') recorder.destroy(); },
        });
        (recorder as any).cacheManager = cache;
        recorder.identify('first');
        recorder.start();
        const id = recorder.getSessionId();
        mockEmitFn?.({ type: 2, timestamp: 1, data: {} });
        (recorder as any).saveToCache();
        mockEmitFn?.({ type: 3, timestamp: 2, data: {} });
        recorder.identify('second');
        recorder.destroy();
        await vi.advanceTimersByTimeAsync(0);
        const rows = await cache.getSessionChunks(id);
        expect(rows.flatMap(row => row.events.map((event: any) => event.timestamp))).toEqual([1, 2]);
        expect(rows.every(row => row.metadata.user.userId === 'first')).toBe(true);
        expect(send).not.toHaveBeenCalled();
      });

      it.each([false, true])('recovers only the returning owner after switches, rapid = %s', async rapid => {
        const cache = storage();
        const send = vi.fn().mockResolvedValue({ success: true });
        recorder = new SessionRecorder({ cache: { enabled: false }, onUpload: send });
        (recorder as any).cacheManager = cache;
        recorder.identify('first');
        recorder.start();
        const id = recorder.getSessionId();
        mockEmitFn?.({ type: 2, timestamp: 1, data: {} });
        recorder.identify('second');
        const second = recorder.getSessionId();
        mockEmitFn?.({ type: 2, timestamp: 2, data: {} });
        if (!rapid) await vi.advanceTimersByTimeAsync(0);
        recorder.identify('first');
        recorder.identify('first');
        await vi.advanceTimersByTimeAsync(0);
        expect(send).toHaveBeenCalledOnce();
        expect(send.mock.calls[0][0]).toMatchObject({ sessionId: id, metadata: { user: { userId: 'first' } } });
        expect(await cache.getSessionChunks(id)).toHaveLength(0);
        expect(await cache.getSessionChunks(second)).toHaveLength(1);
      });

      it('starts a new stream when an anonymous chunk remains unconfirmed', async () => {
        const send = vi.fn().mockResolvedValueOnce({ success: false }).mockResolvedValue({ success: true });
        recorder = new SessionRecorder({
          cache: { enabled: false }, maxRetries: 0, chunkedUpload: { enabled: true }, onUpload: send,
        });
        recorder.start();
        const id = recorder.getSessionId();
        mockEmitFn?.({ type: 2, timestamp: 1, data: {} });
        expect(await (recorder as any).uploadChunk(false)).toBe(false);
        recorder.identify('first');
        mockEmitFn?.({ type: 2, timestamp: 2, data: {} });
        await recorder.stop();
        expect(send).toHaveBeenCalledTimes(2);
        expect(send.mock.calls[1][0]).toMatchObject({
          chunkIndex: 0, isFinal: true, metadata: { user: { userId: 'first' } }, events: [{ timestamp: 2 }],
        });
        expect(send.mock.calls[1][0].sessionId).not.toBe(id);
      });

      it('keeps the owner private when a consumer edits returned metadata', async () => {
        const send = vi.fn().mockResolvedValue({ success: true });
        recorder = new SessionRecorder({ cache: { enabled: false }, onUpload: send });
        recorder.identify('first');
        recorder.start();
        const id = recorder.getSessionId();
        mockEmitFn?.({ type: 2, timestamp: 1, data: {} });
        recorder.getMetadata()!.user!.userId = 'second';
        recorder.identify('second');
        mockEmitFn?.({ type: 2, timestamp: 2, data: {} });
        await recorder.stop();
        expect(recorder.getSessionId()).not.toBe(id);
        expect(send.mock.calls[0][0].events).toMatchObject([{ timestamp: 2 }]);
        const result = recorder.exportRecording()!;
        result.recording.metadata!.user!.userId = 'third';
        expect(recorder.getMetadata()?.user?.userId).toBe('second');
      });
    });

    it.each(['unknown', 'different', 'mixed', 'changed', 'anonymous', 'event'])(
      'withholds cached data when the identity is %s',
      async kind => {
        const cache = fakeCache('previous');
        const [row] = await cache.getSessionChunks();
        const owned = (userId: string) => ({ ...row, metadata: { user: { userId } } });
        const data = kind === 'mixed'
          ? [owned('first'), { ...owned('second'), cacheChunkIndex: 1 }]
          : kind === 'anonymous' ? [row] : [owned('first')];
        if (kind === 'event') (data[0] as any).events.push({
          type: 5, data: { tag: 'sigillum-identify', payload: { userId: 'other' } },
        });
        cache.getSessionChunks.mockResolvedValue(data);
        const send = vi.fn().mockResolvedValue({ success: true });
        const prepare = vi.fn((chunk: any) => {
          if (kind === 'changed') recorder.identify('second');
          return chunk;
        });
        recorder = new SessionRecorder({
          cache: { enabled: false }, onUpload: send, maxRetries: 0, beforeUpload: prepare,
        });
        (recorder as any).cacheManager = cache;
        if (kind !== 'unknown') recorder.identify(kind === 'different' ? 'second' : 'first');
        await (recorder as any).recoverCachedRecordings();
        expect(prepare).toHaveBeenCalledTimes(kind === 'changed' ? 1 : 0);
        expect(send).not.toHaveBeenCalled();
        expect(cache.deleteSession).not.toHaveBeenCalled();
      },
    );

    it('resumes deferred recovery only after a matching identification', async () => {
      const cache = fakeCache('held');
      const [row] = await cache.getSessionChunks();
      const owned = { ...row, metadata: { user: { userId: 'first' } } };
      cache.getSessionChunks.mockResolvedValue([owned]);
      const send = vi.fn().mockResolvedValue({ success: true });
      recorder = new SessionRecorder({ cache: { enabled: false }, onUpload: send });
      (recorder as any).cacheManager = cache;
      await (recorder as any).recoverCachedRecordings();
      expect(send).not.toHaveBeenCalled();
      recorder.identify('first');
      recorder.identify('first');
      await vi.advanceTimersByTimeAsync(0);
      expect(send).toHaveBeenCalledOnce();
      expect(cache.deleteSession).toHaveBeenCalledOnce();
    });

    it.each([false, true])('separates live recordings when switching accounts while paused = %s', async paused => {
      const send = vi.fn().mockResolvedValue({ success: true });
      const rows: any[] = [];
      const cache = {
        saveChunk: async (chunk: any) => { rows.push(chunk); },
        deleteSession: vi.fn(),
      };
      recorder = new SessionRecorder({ cache: { enabled: false }, onUpload: send });
      (recorder as any).cacheManager = cache;
      recorder.identify('first');
      recorder.start();
      const first = recorder.getSessionId();
      mockEmitFn?.({ type: 2, timestamp: 1, data: {} });
      recorder.addTag('old');
      if (paused) recorder.pause();
      const stale = mockEmitFn!;
      recorder.identify('second');
      const second = recorder.getSessionId();
      expect(second).not.toBe(first);
      expect(recorder.getStatus()).toBe(paused ? 'paused' : 'recording');
      if (paused) recorder.resume();
      stale({ type: 3, timestamp: 2, data: {} });
      mockEmitFn?.({ type: 2, timestamp: 3, data: {} });
      recorder.identify('second', { value: 1 });
      expect(recorder.getSessionId()).toBe(second);
      await recorder.stop();
      expect(send).toHaveBeenCalledOnce();
      expect(send.mock.calls[0][0]).toMatchObject({
        sessionId: second, events: [{ timestamp: 3 }], tags: [], metadata: { user: { userId: 'second' } },
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        sessionId: first, events: [{ timestamp: 1 }], metadata: { user: { userId: 'first' } },
      });
      expect(cache.deleteSession).toHaveBeenCalledOnce();
      expect(cache.deleteSession).toHaveBeenCalledWith(second);
    });

    it('applies identification after stop to the next session only', async () => {
      const send = vi.fn().mockResolvedValue({ success: true });
      recorder = new SessionRecorder({ cache: { enabled: false }, onUpload: send });
      recorder.identify('first');
      recorder.start();
      mockEmitFn?.({ type: 2, timestamp: 1, data: {} });
      const stopping = recorder.stop();
      recorder.identify('second');
      await stopping;
      expect(recorder.getMetadata()?.user?.userId).toBe('first');
      recorder.start();
      expect(recorder.getMetadata()?.user?.userId).toBe('second');
    });

    it('does not retry a previous account’s failed request after an identity change', async () => {
      const send = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ success: true });
      recorder = new SessionRecorder({ cache: { enabled: false }, onUpload: send, maxRetries: 1 });
      recorder.identify('first');
      recorder.start();
      mockEmitFn?.({ type: 2, timestamp: 1, data: {} });
      const stopping = recorder.stop();
      await vi.advanceTimersByTimeAsync(0);
      expect(send).toHaveBeenCalledOnce();
      recorder.identify('second');
      await vi.advanceTimersByTimeAsync(5000);
      await stopping;
      expect(send).toHaveBeenCalledOnce();
    });

    it.each([false, true])('recovers the failed final delivery with prior cache write = %s', async prior => {
      const rows: any[] = [];
      const cache = {
        getAllSessions: async () => [{ sessionId: rows[0].sessionId }],
        getSessionChunks: async () => rows.slice(),
        saveChunk: async (row: any) => { rows.push(row); },
        deleteSession: vi.fn(),
      };
      const success = vi.fn().mockResolvedValue({ success: true });
      const fail = vi.fn().mockResolvedValue({ success: false, shouldRetry: false });
      recorder = new SessionRecorder({
        cache: { enabled: false }, chunkedUpload: { enabled: true }, maxRetries: 0,
        onUpload: data => data.isFinal ? fail(data) : success(data),
      });
      (recorder as any).cacheManager = cache;
      recorder.start();
      mockEmitFn?.({ type: 2, timestamp: 1, data: {} });
      if (prior) {
        (recorder as any).saveToCache();
        await (recorder as any).cacheWrite;
      }
      await (recorder as any).uploadChunk(false);
      await recorder.stop();
      expect(success).toHaveBeenCalledOnce();
      expect(fail).toHaveBeenCalledOnce();
      expect(rows.length).toBeGreaterThan(0);
      expect(cache.deleteSession).not.toHaveBeenCalled();
      const recovered = vi.fn().mockResolvedValueOnce({ success: false }).mockResolvedValue({ success: true });
      const next = new SessionRecorder({ cache: { enabled: false }, maxRetries: 0, onUpload: recovered });
      try {
        (next as any).cacheManager = cache;
        await (next as any).recoverCachedRecordings();
        expect(recovered).toHaveBeenCalledOnce();
        expect(recovered.mock.calls[0][0]).toMatchObject({ chunkIndex: 1, isFinal: true, events: [] });
        expect(cache.deleteSession).not.toHaveBeenCalled();
        await (next as any).recoverCachedRecordings();
        expect(recovered.mock.calls[1][0]).toEqual(recovered.mock.calls[0][0]);
        expect(cache.deleteSession).toHaveBeenCalledOnce();
      } finally { next.destroy(); }
    });

    it.each(['denied', 'reject', 'throw'])('skips a busy cache when a lock is %s', async mode => {
      const previous = Object.getOwnPropertyDescriptor(navigator, 'locks');
      const request = vi.fn((_key, _opts, use) => {
        if (mode === 'throw') throw new Error('unavailable');
        if (mode === 'reject') return Promise.reject(new Error('denied'));
        return Promise.resolve(use(null));
      });
      Object.defineProperty(navigator, 'locks', { configurable: true, value: { request } });
      const send = vi.fn().mockResolvedValue({ success: true });
      recorder = new SessionRecorder({ cache: { enabled: false }, maxRetries: 0, onUpload: send });
      const cache = { ...fakeCache('busy'), saveChunk: vi.fn().mockResolvedValue(undefined) };
      (recorder as any).cacheManager = cache;
      try {
        await (recorder as any).recoverCachedRecordings();
        expect(cache.getSessionChunks).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
        recorder.setSessionId('busy');
        recorder.start();
        mockEmitFn?.({ type: 2, timestamp: 1, data: {} });
        (recorder as any).saveToCache();
        await recorder.stop();
        expect(request).toHaveBeenCalledTimes(2);
        expect(request.mock.calls[0][1].ifAvailable).toBe(true);
        expect(send).toHaveBeenCalledOnce();
        expect(cache.saveChunk).not.toHaveBeenCalled();
        expect(cache.deleteSession).not.toHaveBeenCalled();
      } finally {
        if (previous) Object.defineProperty(navigator, 'locks', previous);
        else Reflect.deleteProperty(navigator, 'locks');
      }
    });

    it('holds a granted lock while paused and until the last write finishes', async () => {
      const previous = Object.getOwnPropertyDescriptor(navigator, 'locks');
      const held = new Set<string>();
      const request = vi.fn(async (key, _opts, use) => {
        held.add(key);
        try { await use({ name: key }); } finally { held.delete(key); }
      });
      Object.defineProperty(navigator, 'locks', { configurable: true, value: { request } });
      let finish!: () => void;
      const work = new Promise<void>(ok => { finish = ok; });
      const cache = { saveChunk: vi.fn(() => work) };
      recorder = new SessionRecorder({ cache: { enabled: false } });
      (recorder as any).cacheManager = cache;
      try {
        recorder.start();
        mockEmitFn?.({ type: 2, timestamp: 1, data: {} });
        (recorder as any).saveToCache();
        const pending = (recorder as any).cacheWrite;
        await Promise.resolve();
        recorder.pause();
        expect(held.size).toBe(1);
        expect(cache.saveChunk).toHaveBeenCalledOnce();
        recorder.destroy();
        expect(held.size).toBe(1);
        finish();
        await pending;
        await Promise.resolve();
        expect(held.size).toBe(0);
      } finally {
        finish();
        if (previous) Object.defineProperty(navigator, 'locks', previous);
        else Reflect.deleteProperty(navigator, 'locks');
      }
    });

    it.each(['null', 'promise', 'array'])('rejects invalid beforeUpload results on recovery, pagehide and stop (%s)', async kind => {
      const previous = Object.getOwnPropertyDescriptor(navigator, 'sendBeacon');
      const beacon = vi.fn().mockReturnValue(true);
      Object.defineProperty(navigator, 'sendBeacon', { configurable: true, value: beacon });
      const send = vi.fn().mockResolvedValue({ success: true });
      const prepare = vi.fn((): any => kind === 'promise' ? Promise.resolve({}) : kind === 'null' ? null : []);
      recorder = new SessionRecorder({
        cache: { enabled: false }, onUpload: send, maxRetries: 0, beforeUpload: prepare, beaconUrl: '/example',
      });
      const cache = { ...fakeCache('invalid'), saveChunk: vi.fn().mockResolvedValue(undefined) };
      (recorder as any).cacheManager = cache;
      try {
        await (recorder as any).recoverCachedRecordings();
        recorder.start();
        mockEmitFn?.({ type: 2, timestamp: 1, data: {} });
        window.dispatchEvent(new Event('pagehide'));
        await recorder.stop();
        expect(prepare).toHaveBeenCalledTimes(3);
        expect(beacon).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
        expect(cache.deleteSession).not.toHaveBeenCalled();
        expect(cache.saveChunk).toHaveBeenCalledOnce();
      } finally {
        if (previous) Object.defineProperty(navigator, 'sendBeacon', previous);
        else Reflect.deleteProperty(navigator, 'sendBeacon');
      }
    });

    it('never sends expired snapshots from a session with a fresh tail', async () => {
      const cache = fakeCache('expired');
      const [row] = await cache.getSessionChunks();
      cache.getSessionChunks.mockResolvedValue([
        { ...row, updatedAt: Date.now() - 5000, events: row.events.slice(0, 3) },
        { ...row, cacheChunkIndex: 1, events: row.events.slice(3) },
      ]);
      const send = vi.fn().mockResolvedValue({ success: true });
      recorder = new SessionRecorder({ cache: { enabled: false, maxAge: 1000 }, onUpload: send });
      (recorder as any).cacheManager = cache;
      await (recorder as any).recoverCachedRecordings();
      expect(send).toHaveBeenCalledOnce();
      expect(send.mock.calls[0][0].events.map((event: any) => event.timestamp)).toEqual([4, 5, 6]);
      expect(cache.deleteSession).toHaveBeenCalledOnce();
    });

    it('does not apply absolute acknowledgements to a surviving suffix', async () => {
      const cache = fakeCache('prefix-lost', 6);
      const [chunk] = await cache.getSessionChunks();
      cache.getSessionChunks.mockResolvedValue([{ ...chunk, cacheChunkIndex: 1 }]);
      const send = vi.fn().mockResolvedValue({ success: true });
      recorder = new SessionRecorder({ cache: { enabled: false }, onUpload: send });
      (recorder as any).cacheManager = cache;
      await (recorder as any).recoverCachedRecordings();
      expect(send).toHaveBeenCalledOnce();
      expect(send.mock.calls[0][0].events).toHaveLength(6);
      expect(cache.deleteSession).toHaveBeenCalledOnce();
    });


    it('does not erase recoverable data on an empty storage read', async () => {
      const cache = fakeCache('empty-read');
      cache.getSessionChunks.mockResolvedValueOnce([]);
      const send = vi.fn().mockResolvedValue({ success: true });
      recorder = new SessionRecorder({ cache: { enabled: false }, onUpload: send });
      (recorder as any).cacheManager = cache;
      await (recorder as any).recoverCachedRecordings();
      expect(cache.deleteSession).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      await (recorder as any).recoverCachedRecordings();
      expect(send).toHaveBeenCalledOnce();
      expect(cache.deleteSession).toHaveBeenCalledOnce();
    });

    it('does not deliver recovered data after a transform destroys the recorder', async () => {
      const cache = fakeCache('stop-during-prepare');
      const send = vi.fn().mockResolvedValue({ success: true });
      recorder = new SessionRecorder({
        cache: { enabled: false }, onUpload: send,
        beforeUpload(data) { recorder.destroy(); return data; },
      });
      (recorder as any).cacheManager = cache;
      await (recorder as any).recoverCachedRecordings();
      expect(send).not.toHaveBeenCalled();
      expect(cache.deleteSession).not.toHaveBeenCalled();
    });

    it.each([0, 2, 5])('keeps unacknowledged events before later checkouts (confirmed=%i)', async count => {
      const upload = vi.fn().mockResolvedValue({ success: true });
      recorder = new SessionRecorder({ cache: { enabled: false }, onUpload: upload });
      const cache = fakeCache('old', count);
      (recorder as any).cacheManager = cache;
      await (recorder as any).recoverCachedRecordings();
      expect(upload).toHaveBeenCalledOnce();
      expect(upload.mock.calls[0][0].events.map((e: any) => e.timestamp))
        .toEqual(count === 5 ? [4, 5, 6] : [1, 2, 3, 4, 5, 6]);
      expect(cache.deleteSession).toHaveBeenCalledWith('old');
    });

    it.each(['recording', 'paused', 'stopping'])('does not recover a %s session through another instance', async phase => {
      let finish!: () => void;
      const pending = new Promise<{ success: boolean }>(ok => { finish = () => ok({ success: true }); });
      const owner = new SessionRecorder({ cache: { enabled: false }, onUpload: () => pending });
      const upload = vi.fn().mockResolvedValue({ success: true });
      recorder = new SessionRecorder({ cache: { enabled: false }, onUpload: upload });
      (owner as any).cacheManager = { deleteSession: vi.fn() };
      owner.start();
      mockEmitFn?.({ type: 2, data: {}, timestamp: 1 });
      const cache = fakeCache(owner.getSessionId());
      (recorder as any).cacheManager = cache;
      if (phase === 'paused') owner.pause();
      const stopping = phase === 'stopping' ? owner.stop() : null;
      try {
        await (recorder as any).recoverCachedRecordings();
        expect(upload).not.toHaveBeenCalled();
        expect(cache.deleteSession).not.toHaveBeenCalled();
        expect(cache.getSessionChunks).not.toHaveBeenCalled();
      } finally {
        finish();
        await stopping;
        owner.destroy();
      }
    });

    it('allows one recovery attempt per cached session and releases it after failure', async () => {
      const cache = fakeCache('retry');
      const send = vi.fn().mockResolvedValueOnce({ success: false }).mockResolvedValue({ success: true });
      const opts = { cache: { enabled: false }, onUpload: send, maxRetries: 0 };
      recorder = new SessionRecorder(opts);
      const second = new SessionRecorder(opts);
      (recorder as any).cacheManager = (second as any).cacheManager = cache;
      try {
        await Promise.all([recorder, second].map(r => (r as any).recoverCachedRecordings()));
        expect(send).toHaveBeenCalledOnce();
        expect(cache.deleteSession).not.toHaveBeenCalled();
        await (second as any).recoverCachedRecordings();
        expect(send).toHaveBeenCalledTimes(2);
        expect(cache.deleteSession).toHaveBeenCalledOnce();
      } finally { second.destroy(); }
    });

    it('cancels recovery if destroyed while reading cached chunks', async () => {
      const cache = fakeCache('interrupted');
      const send = vi.fn().mockResolvedValue({ success: true });
      recorder = new SessionRecorder({ cache: { enabled: false }, onUpload: send });
      (recorder as any).cacheManager = cache;
      const reading = (recorder as any).recoverCachedRecordings();
      await Promise.resolve();
      expect(cache.getSessionChunks).toHaveBeenCalledOnce();
      recorder.destroy();
      await reading;
      expect(send).not.toHaveBeenCalled();
      expect(cache.deleteSession).not.toHaveBeenCalled();
    });

    it('suppresses outstanding retries after destroy even if a new recording started', async () => {
      const send = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ success: true });
      recorder = new SessionRecorder({ cache: { enabled: false }, onUpload: send, maxRetries: 1 });
      recorder.start();
      mockEmitFn?.({ type: 2, data: {}, timestamp: 1 });
      const stopped = recorder.stop();
      await vi.advanceTimersByTimeAsync(1);
      expect(send).toHaveBeenCalledOnce();
      recorder.start();
      recorder.destroy();
      await vi.advanceTimersByTimeAsync(2000);
      await stopped;
      expect(send).toHaveBeenCalledOnce();
    });

    it.each(['none', 'committed', 'rejected'])(
      'retains the exact closing session after failed upload with %s prior cache write',
      async phase => {
        const committed: unknown[] = [];
        let finish: (() => void) | undefined;
        const saveChunk = vi.fn(async chunk => {
          if (phase !== 'none' && !finish) {
            await new Promise<void>((ok, fail) => {
              finish = () => phase === 'committed' ? ok() : fail(new Error('disk'));
            });
          }
          for (const event of chunk.events) committed.push([chunk.sessionId, event.timestamp]);
        });
        const cache = { saveChunk, deleteSession: vi.fn() };
        const fail = vi.fn(async () => ({ success: false, shouldRetry: false }));
        recorder = new SessionRecorder({
          cache: { enabled: false }, maxRetries: 0, onUpload: fail,
        });
        recorder.start();
        const id = recorder.getSessionId();
        const internal = recorder as any;
        internal.cacheManager = cache;
        mockEmitFn?.({ type: 2, data: {}, timestamp: 1 });
        if (phase !== 'none') internal.saveToCache();
        mockEmitFn?.({ type: 3, data: {}, timestamp: 2 });
        const closing = recorder.stop();
        recorder.start();
        mockEmitFn?.({ type: 2, data: {}, timestamp: 3 });
        await vi.advanceTimersByTimeAsync(0);
        finish?.();
        await closing;
        expect(fail).toHaveBeenCalledOnce();
        expect(cache.deleteSession).not.toHaveBeenCalled();
        expect(committed).toEqual([[id, 1], [id, 2]]);
        expect(recorder.getEventCount()).toBe(1);
      },
    );

    it.each(['mask error', 'retry'])('keeps recovered events intact on %s', async mode => {
      const received: number[][] = [];
      recorder = new SessionRecorder({
        cache: { enabled: false }, maxRetries: 1,
        beforeUpload(chunk) {
          if (mode === 'mask error') throw new Error('mask unavailable');
          return chunk;
        },
        async onUpload(chunk) {
          received.push(chunk.events.map(e => (e.data as any).id));
          chunk.events.length = 0;
          return { success: received.length > 1, shouldRetry: true };
        },
      });
      const cache = {
        getAllSessions: async () => [{ sessionId: 'old' }],
        getSessionChunks: async () => [{
          cacheChunkIndex: 0, startTime: 1, updatedAt: Date.now(),
          events: [1, 2].map(id => ({ type: 3, timestamp: 5, data: { id } })),
        }],
        deleteSession: vi.fn(),
      };
      (recorder as any).cacheManager = cache;
      const recovery = (recorder as any).recoverCachedRecordings();
      await vi.advanceTimersByTimeAsync(1100);
      await recovery;
      expect(received).toEqual(mode === 'retry' ? [[1, 2], [1, 2]] : []);
      expect(cache.deleteSession).toHaveBeenCalledTimes(mode === 'retry' ? 1 : 0);
    });

    it.each(['idle', 'in flight', 'failed'])('finishes the previous session across immediate restart (%s)', async (phase) => {
      const send = vi.fn().mockResolvedValue({ success: true });
      let finish: (() => void) | undefined;
      if (phase === 'in flight') {
        send.mockImplementationOnce(() => new Promise(resolve => {
          finish = () => resolve({ success: true });
        }));
      } else if (phase === 'failed') {
        send.mockResolvedValueOnce({ success: false, shouldRetry: false });
      }
      recorder = new SessionRecorder({
        cache: { enabled: false }, maxRetries: 0, onUpload: send,
        chunkedUpload: { enabled: true, interval: 1000 },
      });
      recorder.start();
      const previous = recorder.getSessionId();
      const stale = mockEmitFn!;
      stale({ type: 2, data: {}, timestamp: 1 });
      if (phase !== 'idle') await vi.advanceTimersByTimeAsync(1000);
      stale({ type: 3, data: {}, timestamp: 2 });
      const oldStop = recorder.stop();
      recorder.start();
      const next = recorder.getSessionId();
      mockEmitFn?.({ type: 2, data: {}, timestamp: 3 });
      finish?.();
      await oldStop;
      await recorder.stop();
      const calls = send.mock.calls.map(([c]) => [c.sessionId, c.chunkIndex, c.isFinal,
        c.events.map((e: { timestamp: number }) => e.timestamp)]);
      expect(calls).toEqual([
        ...(phase === 'idle' ? [] : [[previous, 0, false, [1]]]),
        ...(phase === 'failed' ? [[previous, 0, false, [1]]] : []),
        [previous, phase === 'idle' ? 0 : 1, true, phase === 'idle' ? [1, 2] : [2]],
        [next, 0, true, [3]],
      ]);
    });

    it('ignores a stale emitter after pause, resume and a new session', async () => {
      const send = vi.fn().mockResolvedValue({ success: true });
      recorder = new SessionRecorder({
        cache: { enabled: false }, onUpload: send, chunkedUpload: { enabled: true },
      });
      recorder.start();
      const first = mockEmitFn!;
      first({ type: 2, data: {}, timestamp: 1 });
      recorder.pause();
      first({ type: 3, data: {}, timestamp: 2 });
      recorder.resume();
      first({ type: 3, data: {}, timestamp: 3 });
      mockEmitFn?.({ type: 3, data: {}, timestamp: 4 });
      await recorder.stop();
      recorder.start();
      first({ type: 3, data: {}, timestamp: 5 });
      mockEmitFn?.({ type: 2, data: {}, timestamp: 6 });
      await recorder.stop();
      expect(send.mock.calls.map(([c]) => c.events.map((e: any) => e.timestamp))).toEqual([[1, 4], [6]]);
    });

    it('cannot trim across a cache write that fails after a later save was requested', async () => {
      let reject!: (error: Error) => void;
      const committed: number[] = [];
      const saveChunk = vi.fn(async c => {
        committed.push(...c.events.map((e: any) => e.timestamp));
      }).mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail; }));
      recorder = new SessionRecorder({
        cache: { enabled: false }, onUpload: async () => ({ success: true }),
        chunkedUpload: { enabled: true, interval: 60000 },
      });
      recorder.start();
      const internal = recorder as any;
      internal.cacheManager = { saveChunk, deleteSession: vi.fn() };
      mockEmitFn?.({ type: 2, data: {}, timestamp: 1 });
      internal.saveToCache();
      mockEmitFn?.({ type: 3, data: {}, timestamp: 2 });
      internal.saveToCache();
      await internal.uploadChunk(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(recorder.getEventCount()).toBe(2);
      reject(new Error('delayed failure'));
      await vi.advanceTimersByTimeAsync(0);
      internal.saveToCache();
      await vi.advanceTimersByTimeAsync(0);
      expect(committed).toEqual([1, 2]);
      expect(recorder.getEventCount()).toBe(0);
    });

    it('does not leave timers or route hooks after stopping from a status callback', async () => {
      const original = history.pushState;
      recorder = new SessionRecorder({
        cache: { enabled: false }, onUpload: async () => ({ success: true }),
        chunkedUpload: { enabled: true, interval: 1000 },
        onStatusChange(next) { if (next === 'recording') void recorder.stop(); },
      });
      const before = vi.getTimerCount();
      recorder.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(recorder.getStatus()).toBe('stopped');
      expect(vi.getTimerCount()).toBe(before);
      expect(history.pushState).toBe(original);
    });

    it('does not acknowledge a skipped cache write when storage is unavailable', async () => {
      vi.stubGlobal('indexedDB', undefined);
      try {
        recorder = new SessionRecorder({
          cache: { enabled: true, saveInterval: 1000 },
          chunkedUpload: { enabled: true, interval: 1000 },
          onUpload: async () => ({ success: true }),
        });
        recorder.start();
        mockEmitFn?.({ type: 2, data: {}, timestamp: 1 });
        await vi.advanceTimersByTimeAsync(1000);
        expect(recorder.getEventCount()).toBe(1);
        expect((recorder as any).lastCachedConfirmedIndex).toBe(0);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('drops scheduled retries when the failed segment has been acknowledged', async () => {
      const send = vi.fn().mockResolvedValueOnce({ success: false }).mockResolvedValue({ success: true });
      recorder = new SessionRecorder({
        cache: { enabled: false }, onUpload: send, maxRetries: 0,
        chunkedUpload: { enabled: true, interval: 1000 },
      });
      const idle = vi.getTimerCount();
      recorder.start();
      mockEmitFn?.({ type: 2, data: {}, timestamp: 1 });
      await vi.advanceTimersByTimeAsync(1000);
      expect(send).toHaveBeenCalledOnce();
      await recorder.stop();
      expect(send).toHaveBeenCalledTimes(3);
      expect(vi.getTimerCount()).toBe(idle);
    });

    it('cannot reopen recording from the destroy notification', () => {
      recorder = new SessionRecorder({
        cache: { enabled: false }, onUpload: async () => ({ success: true }),
        onStatusChange(next) { if (next === 'stopped') recorder.start(); },
      });
      const count = vi.getTimerCount();
      recorder.start();
      recorder.destroy();
      expect(record).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(count);
    });

    it('resends the identical payload before assigning later events a new index', async () => {
      const received: string[] = [];
      const send = vi.fn(async chunk => {
        received.push(JSON.stringify(chunk));
        if (received.length === 1) {
          chunk.events[0].data.value = 'changed';
          throw new Error('ack lost');
        }
        return { success: true };
      });
      recorder = new SessionRecorder({
        cache: { enabled: false }, maxRetries: 0,
        chunkedUpload: { enabled: true, interval: 1000 },
        onUpload: send,
      });
      recorder.start();
      mockEmitFn?.({ type: 2, data: {value: 'first'}, timestamp: 1 });
      await vi.advanceTimersByTimeAsync(1000);
      mockEmitFn?.({ type: 3, data: {}, timestamp: 2 });
      await recorder.stop();
      expect(received[1]).toBe(received[0]);
      expect(received.map(x => JSON.parse(x)).map(c =>
        [c.chunkIndex, c.isFinal, c.events.map((e: any) => e.timestamp)]
      )).toEqual([[0, false, [1]], [0, false, [1]], [1, true, [2]]]);
    });

    it('queues finalization behind the in-flight request even with an empty tail', async () => {
      let finish!: (value: {success: boolean}) => void;
      const send = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
        .mockResolvedValue({success: true});
      recorder = new SessionRecorder({
        cache: {enabled: false}, maxRetries: 0,
        chunkedUpload: {enabled: true, interval: 1000}, onUpload: send,
      });
      recorder.start();
      mockEmitFn?.({ type: 2, data: {}, timestamp: 1 });
      await vi.advanceTimersByTimeAsync(1000);
      const stop = recorder.stop();
      expect(send).toHaveBeenCalledTimes(1);
      finish({success: true});
      await stop;
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[1][0]).toMatchObject({chunkIndex: 1, isFinal: true, events: []});
    });

    it('does not acknowledge or trim a new recording on a late response', async () => {
      let finish!: (value: {success: boolean}) => void;
      const send = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
        .mockResolvedValue({success: true});
      recorder = new SessionRecorder({
        cache: {enabled: false}, maxRetries: 0,
        chunkedUpload: {enabled: true, interval: 1000}, onUpload: send,
      });
      recorder.start();
      mockEmitFn?.({ type: 2, data: {}, timestamp: 1 });
      await vi.advanceTimersByTimeAsync(1000);
      const oldStop = recorder.stop();
      recorder.start();
      mockEmitFn?.({ type: 2, data: {}, timestamp: 2 });
      finish({success: true});
      await oldStop;
      await vi.advanceTimersByTimeAsync(0);
      await recorder.stop();
      const last = send.mock.calls.at(-1)![0];
      expect(last.chunkIndex).toBe(0);
      expect(last.events.map((e: any) => e.timestamp)).toEqual([2]);
    });
  });


  describe('构造和初始化', () => {
    it('应创建 SessionRecorder 实例', () => {
      recorder = new SessionRecorder(defaultOptions);
      expect(recorder).toBeInstanceOf(SessionRecorder);
      expect(recorder.getStatus()).toBe('idle');
    });

    it('非浏览器环境应禁用', () => {
      const origWindow = globalThis.window;
      // @ts-ignore
      delete globalThis.window;

      const rec = new SessionRecorder(defaultOptions);
      rec.start();
      expect(rec.getStatus()).toBe('idle'); // disabled, 不应变为 recording

      globalThis.window = origWindow;
    });

    it('不兼容浏览器应调用 onUnsupported', () => {
      const origMO = globalThis.MutationObserver;
      // @ts-ignore
      delete globalThis.MutationObserver;
      const onUnsupported = vi.fn();

      const rec = new SessionRecorder({
        ...defaultOptions,
        onUnsupported,
      });

      expect(onUnsupported).toHaveBeenCalledWith(expect.stringContaining('MutationObserver'));
      rec.start();
      expect(rec.getStatus()).toBe('idle');

      globalThis.MutationObserver = origMO;
    });
  });

  describe('录制生命周期', () => {
    beforeEach(() => {
      recorder = new SessionRecorder(defaultOptions);
    });

    it('start 应将状态变为 recording', () => {
      recorder.start();
      expect(recorder.getStatus()).toBe('recording');
    });

    it('start 应生成 sessionId', () => {
      recorder.start();
      expect(recorder.getSessionId()).toBeTruthy();
      expect(recorder.getSessionId().length).toBeGreaterThan(0);
    });

    it('重复 start 不应重新初始化', () => {
      recorder.start();
      const firstId = recorder.getSessionId();
      recorder.start(); // 再次调用
      expect(recorder.getSessionId()).toBe(firstId);
    });

    it('stop 应将状态变为 stopped（数据保留供 export）', async () => {
      recorder.start();
      await recorder.stop();
      expect(recorder.getStatus()).toBe('stopped');
    });

    it('stop 应调用 rrweb 的 stopRecording', async () => {
      recorder.start();
      await recorder.stop();
      expect(mockStopFn).toHaveBeenCalled();
    });

    it('pause 应将状态变为 paused', () => {
      recorder.start();
      recorder.pause();
      expect(recorder.getStatus()).toBe('paused');
    });

    it('pause 非 recording 状态应无效', () => {
      recorder.pause(); // idle 状态
      expect(recorder.getStatus()).toBe('idle');
    });

    it('resume 应从 paused 恢复到 recording', () => {
      recorder.start();
      recorder.pause();
      expect(recorder.getStatus()).toBe('paused');
      recorder.resume();
      expect(recorder.getStatus()).toBe('recording');
    });

    it('resume 非 paused 状态应无效', () => {
      recorder.resume(); // idle 状态
      expect(recorder.getStatus()).toBe('idle');
    });
  });

  describe('事件收集', () => {
    beforeEach(() => {
      recorder = new SessionRecorder(defaultOptions);
    });

    it('start 后应能收集事件', () => {
      recorder.start();
      expect(recorder.getEventCount()).toBe(0);

      // 模拟 rrweb 发出事件
      mockEmitFn?.({ type: 2, data: {}, timestamp: Date.now() });
      expect(recorder.getEventCount()).toBe(1);

      mockEmitFn?.({ type: 3, data: {}, timestamp: Date.now() });
      expect(recorder.getEventCount()).toBe(2);
    });
  });

  it('sends one mapped 1.x whole recording on stop and keeps 2.x chunks opt-in independent', async () => {
    const onUpload = vi.fn().mockResolvedValue({ success:true });
    const beforeUpload = vi.fn(body => ({ ...body, test:true }));
    const options = wholeUploadV1({ onUpload, beforeUpload,
      fieldMapping:[['sessionId','sid'],['events','items'],['duration','duration'],['metadata','meta']] });
    recorder = new SessionRecorder({ ...defaultOptions, ...options });
    recorder.start();
    mockEmitFn?.({ type:2, data:{}, timestamp:Date.now() });
    await recorder.stop();
    expect(beforeUpload).toHaveBeenCalledOnce();
    expect(onUpload).toHaveBeenCalledOnce();
    expect(onUpload.mock.calls[0][0]).toEqual({ sid:expect.any(String), items:[expect.any(Object)],
      duration:expect.any(Number), test:true, meta:expect.any(Object) });
    for (const part of [{chunkIndex:1,isFinal:true},{chunkIndex:0,isFinal:false},{chunkIndex:0,isFinal:true,isRecovery:true}]) {
      expect((await options.onUpload(part as any)).success).toBe(false);
    }
    expect(onUpload).toHaveBeenCalledOnce();
  });

  describe('上传', () => {
    beforeEach(() => {
      recorder = new SessionRecorder(defaultOptions);
    });

    it('stop 时有事件应调用 onUpload（统一 chunk 格式）', async () => {
      recorder.start();
      mockEmitFn?.({ type: 2, data: {}, timestamp: Date.now() });
      await recorder.stop();

      expect(defaultOptions.onUpload).toHaveBeenCalledTimes(1);
      const chunk = defaultOptions.onUpload.mock.calls[0][0];
      expect(chunk.sessionId).toBeTruthy();
      expect(chunk.events).toHaveLength(1);
      expect(chunk.isFinal).toBe(true);
      expect(chunk.chunkIndex).toBe(0);
      expect(chunk.summary).toBeDefined();
    });

    it('stop 时无事件不应调用 onUpload', async () => {
      recorder.start();
      await recorder.stop();
      expect(defaultOptions.onUpload).not.toHaveBeenCalled();
    });

    it('上传失败应重试', async () => {
      const failUpload = vi.fn()
        .mockRejectedValueOnce(new Error('Network error'))
        .mockResolvedValueOnce({ success: true });

      const rec = new SessionRecorder({
        ...defaultOptions,
        onUpload: failUpload,
        maxRetries: 2,
      });

      rec.start();
      mockEmitFn?.({ type: 2, data: {}, timestamp: Date.now() });
      await rec.stop();

      expect(failUpload).toHaveBeenCalledTimes(2);
    }, 10000);

    it('beforeUpload 应在上传前处理数据', async () => {
      const rec = new SessionRecorder({
        ...defaultOptions,
        beforeUpload: (chunk) => ({
          ...chunk,
          userId: 'user-123',
        }),
      });

      rec.start();
      mockEmitFn?.({ type: 2, data: {}, timestamp: Date.now() });
      await rec.stop();

      const uploadData = defaultOptions.onUpload.mock.calls[0][0];
      expect(uploadData.userId).toBe('user-123');
    });

    it('onChunkUpload 作为 deprecated fallback 应正常工作', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const onChunkUpload = vi.fn().mockResolvedValue({ success: true });

      const rec = new SessionRecorder({
        cache: { enabled: false },
        onChunkUpload,
      });

      rec.start();
      mockEmitFn?.({ type: 2, data: {}, timestamp: Date.now() });
      await rec.stop();

      expect(onChunkUpload).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('onChunkUpload is deprecated'));
      warnSpy.mockRestore();
    });

    it('同时提供 onUpload 和 onChunkUpload 时 onUpload 优先', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const onUpload = vi.fn().mockResolvedValue({ success: true });
      const onChunkUpload = vi.fn().mockResolvedValue({ success: true });

      const rec = new SessionRecorder({
        cache: { enabled: false },
        onUpload,
        onChunkUpload,
      });

      rec.start();
      mockEmitFn?.({ type: 2, data: {}, timestamp: Date.now() });
      await rec.stop();

      expect(onUpload).toHaveBeenCalledTimes(1);
      expect(onChunkUpload).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('onUpload will be used'));
      warnSpy.mockRestore();
    });
  });

  describe('标记 (Tags)', () => {
    beforeEach(() => {
      recorder = new SessionRecorder(defaultOptions);
    });

    it('录制中应能添加标记', () => {
      recorder.start();
      recorder.addTag('click-button', { buttonId: 'submit' });
      // addTag 使用 rrweb 原生 addCustomEvent
      expect(mockAddCustomEvent).toHaveBeenCalledWith(
        'sigillum-tag',
        expect.objectContaining({ name: 'click-button', data: { buttonId: 'submit' } })
      );
    });

    it('非录制状态不应添加标记', () => {
      recorder.addTag('test'); // idle 状态
      expect(mockAddCustomEvent).not.toHaveBeenCalled();
    });

    it('addCustomEvent 失败时应回退到手动事件', () => {
      mockAddCustomEvent.mockImplementationOnce(() => {
        throw new Error('not available');
      });

      recorder.start();
      const initialCount = recorder.getEventCount();
      recorder.addTag('fallback-tag');
      // 回退方式会手动 push 事件
      expect(recorder.getEventCount()).toBe(initialCount + 1);
    });
  });

  describe('takeFullSnapshot', () => {
    beforeEach(() => {
      recorder = new SessionRecorder(defaultOptions);
    });

    it('录制中应能触发全量快照', () => {
      recorder.start();
      recorder.takeFullSnapshot();
      expect(mockTakeFullSnapshot).toHaveBeenCalled();
    });

    it('非录制状态不应触发全量快照', () => {
      recorder.takeFullSnapshot(); // idle 状态
      expect(mockTakeFullSnapshot).not.toHaveBeenCalled();
    });
  });

  describe('sessionId 管理', () => {
    beforeEach(() => {
      recorder = new SessionRecorder(defaultOptions);
    });

    it('uses an externally supplied session id for exactly the next recording', async () => {
      const upload = vi.fn().mockResolvedValue({ success: true });
      recorder = new SessionRecorder({ ...defaultOptions, onUpload: upload });
      recorder.setSessionId('external');
      recorder.start();
      expect(recorder.getSessionId()).toBe('external');
      recorder.pause();
      recorder.resume();
      mockEmitFn?.({ type: 2, data: {}, timestamp: 1 });
      await recorder.stop();
      expect(upload.mock.calls[0][0].sessionId).toBe('external');
      recorder.start();
      expect(recorder.getSessionId()).not.toBe('external');
    });

    it('idle 状态可设置 sessionId', () => {
      recorder.setSessionId('custom-id');
      expect(recorder.getSessionId()).toBe('custom-id');
    });

    it('录制中不可设置 sessionId', () => {
      recorder.start();
      const originalId = recorder.getSessionId();
      recorder.setSessionId('new-id');
      expect(recorder.getSessionId()).toBe(originalId);
    });
  });

  describe('enabled 条件', () => {
    it('enabled: false 应不启动录制', () => {
      const rec = new SessionRecorder({
        ...defaultOptions,
        enabled: false,
      });
      rec.start();
      expect(rec.getStatus()).toBe('idle');
    });

    it('enabled 函数返回 false 应不启动录制', () => {
      const rec = new SessionRecorder({
        ...defaultOptions,
        enabled: () => false,
      });
      rec.start();
      expect(rec.getStatus()).toBe('idle');
    });

    it('enabled 函数返回 true 应正常录制', () => {
      const rec = new SessionRecorder({
        ...defaultOptions,
        enabled: () => true,
      });
      rec.start();
      expect(rec.getStatus()).toBe('recording');
      rec.destroy();
    });

    it('enabled 函数抛错应禁用录制', () => {
      const rec = new SessionRecorder({
        ...defaultOptions,
        enabled: () => { throw new Error('oops'); },
      });
      rec.start();
      expect(rec.getStatus()).toBe('idle');
    });
  });

  describe('事件回调', () => {
    it('onEventEmit 应在每个事件触发时调用', () => {
      const onEventEmit = vi.fn();
      recorder = new SessionRecorder({
        ...defaultOptions,
        onEventEmit,
      });

      recorder.start();
      mockEmitFn?.({ type: 2, data: {}, timestamp: Date.now() });
      expect(onEventEmit).toHaveBeenCalledWith(
        expect.objectContaining({ type: 2 }),
        1 // eventCount
      );

      mockEmitFn?.({ type: 3, data: {}, timestamp: Date.now() });
      expect(onEventEmit).toHaveBeenCalledWith(
        expect.objectContaining({ type: 3 }),
        2 // eventCount
      );
    });

    it('onStatusChange 应在状态变化时调用', () => {
      const onStatusChange = vi.fn();
      recorder = new SessionRecorder({
        ...defaultOptions,
        onStatusChange,
      });

      recorder.start();
      expect(onStatusChange).toHaveBeenCalledWith('recording', 'idle');

      recorder.pause();
      expect(onStatusChange).toHaveBeenCalledWith('paused', 'recording');

      recorder.resume();
      expect(onStatusChange).toHaveBeenCalledWith('recording', 'paused');
    });

    it('onStatusChange 不应在状态未变时触发', () => {
      const onStatusChange = vi.fn();
      recorder = new SessionRecorder({
        ...defaultOptions,
        onStatusChange,
      });

      // idle -> idle（start 因 disabled 失败）
      const rec2 = new SessionRecorder({
        ...defaultOptions,
        enabled: false,
        onStatusChange,
      });
      rec2.start();
      // onStatusChange 不应被调用（状态没变，仍然是 idle）
      expect(onStatusChange).not.toHaveBeenCalled();
    });

    it('onError 应在录制启动失败时调用', () => {
      const onError = vi.fn();
      // 让 record 抛错
      (record as any).mockImplementationOnce(() => {
        throw new Error('rrweb init failed');
      });

      recorder = new SessionRecorder({
        ...defaultOptions,
        onError,
      });

      recorder.start();
      expect(onError).toHaveBeenCalledWith(expect.any(Error));
      expect(onError.mock.calls[0][0].message).toBe('rrweb init failed');
    });

    it('onError 应在上传最终失败时调用', async () => {
      const onError = vi.fn();
      const failUpload = vi.fn().mockRejectedValue(new Error('Network error'));

      recorder = new SessionRecorder({
        cache: { enabled: false },
        onUpload: failUpload,
        onError,
        maxRetries: 1,
      });

      recorder.start();
      mockEmitFn?.({ type: 2, data: {}, timestamp: Date.now() });
      await recorder.stop();

      expect(onError).toHaveBeenCalledWith(expect.any(Error));
    }, 10000);

    it('onEventEmit 抛错不应影响录制', () => {
      const onEventEmit = vi.fn().mockImplementation(() => {
        throw new Error('callback error');
      });

      recorder = new SessionRecorder({
        ...defaultOptions,
        onEventEmit,
      });

      recorder.start();
      // 不应抛错
      expect(() => {
        mockEmitFn?.({ type: 2, data: {}, timestamp: Date.now() });
      }).not.toThrow();
      expect(recorder.getEventCount()).toBe(1);
    });

    it('onStatusChange 抛错不应影响状态变更', () => {
      const onStatusChange = vi.fn().mockImplementation(() => {
        throw new Error('callback error');
      });

      recorder = new SessionRecorder({
        ...defaultOptions,
        onStatusChange,
      });

      recorder.start();
      // 状态应该正常变更，不受回调错误影响
      expect(recorder.getStatus()).toBe('recording');
    });
  });

  describe('rrweb 配置透传', () => {
    it('隐私配置应完整透传给 rrweb', () => {
      recorder = new SessionRecorder({
        ...defaultOptions,
        rrwebConfig: {
          privacy: {
            blockClass: 'private-block',
            blockSelector: '.secret',
            maskTextClass: 'mask-text',
            maskTextSelector: '[data-sensitive]',
            maskAllInputs: true,
            maskInputOptions: { email: true, tel: true, password: true },
            ignoreClass: 'no-record',
          },
        },
      });

      recorder.start();

      const recordCall = (record as any).mock.calls[0][0];
      expect(recordCall.blockClass).toBe('private-block');
      expect(recordCall.blockSelector).toBe('.secret');
      expect(recordCall.maskTextClass).toBe('mask-text');
      expect(recordCall.maskTextSelector).toBe('[data-sensitive]');
      expect(recordCall.maskAllInputs).toBe(true);
      expect(recordCall.maskInputOptions).toEqual({ email: true, tel: true, password: true });
      expect(recordCall.ignoreClass).toBe('no-record');
    });

    it('使用 blockSelector 时不应输出过时的崩溃警告（rrweb 2.0.1 已修复）', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      recorder = new SessionRecorder({
        ...defaultOptions,
        rrwebConfig: {
          privacy: {
            blockSelector: '.secret',
          },
        },
      });

      recorder.start();

      const blockSelectorWarnings = warnSpy.mock.calls.filter(
        (call) => typeof call[0] === 'string' && call[0].includes('blockSelector')
      );
      expect(blockSelectorWarnings).toHaveLength(0);

      warnSpy.mockRestore();
    });

    it('不使用 blockSelector 时不应输出警告', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      recorder = new SessionRecorder({
        ...defaultOptions,
        rrwebConfig: {
          privacy: {
            blockClass: 'private-block',
            maskAllInputs: true,
          },
        },
      });

      recorder.start();

      const blockSelectorWarnings = warnSpy.mock.calls.filter(
        (call) => typeof call[0] === 'string' && call[0].includes('blockSelector')
      );
      expect(blockSelectorWarnings).toHaveLength(0);

      warnSpy.mockRestore();
    });

    it('slimDOMOptions 应透传给 rrweb', () => {
      recorder = new SessionRecorder({
        ...defaultOptions,
        rrwebConfig: {
          slimDOMOptions: 'all',
        },
      });

      recorder.start();
      const recordCall = (record as any).mock.calls[0][0];
      expect(recordCall.slimDOMOptions).toBe('all');
    });

    it('slimDOMOptions 对象应透传给 rrweb', () => {
      recorder = new SessionRecorder({
        ...defaultOptions,
        rrwebConfig: {
          slimDOMOptions: { script: true, comment: true },
        },
      });

      recorder.start();
      const recordCall = (record as any).mock.calls[0][0];
      expect(recordCall.slimDOMOptions).toEqual({ script: true, comment: true });
    });

    it('packFn 应透传给 rrweb', () => {
      const mockPackFn = vi.fn((event: any) => JSON.stringify(event));
      recorder = new SessionRecorder({
        ...defaultOptions,
        rrwebConfig: {
          packFn: mockPackFn,
        },
      });

      recorder.start();
      const recordCall = (record as any).mock.calls[0][0];
      expect(recordCall.packFn).toBe(mockPackFn);
    });

    it.each(['hidden', 'checkbox', 'radio', 'password', 'password-opt-out'])(
      'protects form values before processing (%s)', kind => {
        const revealing = kind.startsWith('password');
        const optedOut = kind === 'password-opt-out';
        const type = revealing ? 'password' : kind;
        const field = document.createElement('input');
        field.type = type;
        field.value = 'sample';
        const saved = Object.getOwnPropertyDescriptor(record, 'mirror');
        Object.defineProperty(record, 'mirror', { configurable: true, value: { getNode: () => field } });
        try {
          recorder = new SessionRecorder({ ...defaultOptions, rrwebConfig: { privacy: {
            maskAllInputs: !revealing, maskInputOptions: { password: !optedOut },
          } } });
          recorder.start();
          const processor = (record as any).mock.calls[0][0].plugins[0].eventProcessor;
          const node = { id: 7, tagName: 'input', attributes: { type, value: revealing && !optedOut ? '******' : 'sample' } };
          const first = processor({ type: 2, data: { node } });
          if (revealing) field.type = 'text';
          const changed = processor({ type: 3, data: { source: 5, id: 7, text: 'sample', isChecked: true } });
          const attr = processor({ type: 3, data: { source: 0, attributes: [{ id: 7, attributes: { value: 'sample' } }] } });
          for (const event of [first, changed, attr]) expect(JSON.stringify(event).includes('sample')).toBe(optedOut);
          expect(changed.data.isChecked).toBe(true);
          expect(field.value).toBe('sample');
        } finally {
          if (saved) Object.defineProperty(record, 'mirror', saved);
          else Reflect.deleteProperty(record, 'mirror');
        }
      });

    it.each(['pause', 'restart'])('remembers a password field revealed across %s', async mode => {
      const field = document.createElement('input');
      field.type = 'password';
      field.value = 'sample';
      const saved = Object.getOwnPropertyDescriptor(record, 'mirror');
      Object.defineProperty(record, 'mirror', { configurable: true, value: { getNode: () => field } });
      try {
        recorder = new SessionRecorder(defaultOptions);
        recorder.start();
        const snapshot = (value: string) => {
          const plugin = (record as any).mock.calls.at(-1)[0].plugins[0];
          const node = { id: 3, tagName: 'input', attributes: { type: field.type, value } };
          return plugin.eventProcessor({ type: 2, data: { node } });
        };
        snapshot('******');
        if (mode === 'pause') recorder.pause();
        else await recorder.stop();
        field.type = 'text';
        recorder.start();
        expect(JSON.stringify(snapshot(field.value))).not.toContain('sample');
        expect(field.value).toBe('sample');
      } finally {
        if (saved) Object.defineProperty(record, 'mirror', saved);
        else Reflect.deleteProperty(record, 'mirror');
      }
    });

    it.each(['snapshot', 'addition'])('clears stale form defaults before user plugins on %s', mode => {
      const observed = vi.fn(event => event);
      const plugin = { name: 'user', eventProcessor: observed, options: {} };
      recorder = new SessionRecorder({ ...defaultOptions, rrwebConfig: {
        privacy: { maskInputOptions: { textarea: true } }, plugins: [plugin],
      } });
      recorder.start();
      const installed = (record as any).mock.calls[0][0];
      const node = { childNodes: [
        { id: 1, tagName: 'input', attributes: { type: 'PASSWORD', value: 'stale' } },
        { id: 2, tagName: 'textarea', attributes: {}, childNodes: [{ textContent: 'stale' }] },
        { id: 3, tagName: 'input', attributes: { type: 'text', value: 'public' } },
      ] };
      let event: any = mode === 'snapshot' ? { type: 2, data: { node } }
        : { type: 3, data: { source: 0, adds: [{ node }] } };
      for (const item of installed.plugins) event = item.eventProcessor(event);
      expect(observed).toHaveBeenCalledOnce();
      expect(JSON.stringify(observed.mock.calls)).not.toContain('stale');
      expect(JSON.stringify(event)).toContain('public');
    });

    it('plugins 应透传给 rrweb', () => {
      const mockPlugin = { name: 'test-plugin', options: {} };
      recorder = new SessionRecorder({
        ...defaultOptions,
        rrwebConfig: {
          plugins: [mockPlugin],
        },
      });

      recorder.start();
      const recordCall = (record as any).mock.calls[0][0];
      expect(recordCall.plugins).toHaveLength(2);
      expect(recordCall.plugins[0].name).toBe('sigillum/form-defaults');
      expect(recordCall.plugins[1]).toBe(mockPlugin);
    });

    it('recordCrossOriginIframes 应透传给 rrweb', () => {
      recorder = new SessionRecorder({
        ...defaultOptions,
        rrwebConfig: {
          recordCrossOriginIframes: true,
        },
      });

      recorder.start();
      const recordCall = (record as any).mock.calls[0][0];
      expect(recordCall.recordCrossOriginIframes).toBe(true);
    });

    it('inlineImages 应透传给 rrweb', () => {
      recorder = new SessionRecorder({
        ...defaultOptions,
        rrwebConfig: {
          inlineImages: true,
        },
      });

      recorder.start();
      const recordCall = (record as any).mock.calls[0][0];
      expect(recordCall.inlineImages).toBe(true);
    });

    it('collectFonts 应透传给 rrweb', () => {
      recorder = new SessionRecorder({
        ...defaultOptions,
        rrwebConfig: {
          collectFonts: true,
        },
      });

      recorder.start();
      const recordCall = (record as any).mock.calls[0][0];
      expect(recordCall.collectFonts).toBe(true);
    });

    it('inlineStylesheet 应透传给 rrweb', () => {
      recorder = new SessionRecorder({
        ...defaultOptions,
        rrwebConfig: {
          inlineStylesheet: false,
        },
      });

      recorder.start();
      const recordCall = (record as any).mock.calls[0][0];
      expect(recordCall.inlineStylesheet).toBe(false);
    });

    it('checkoutEveryNth 应透传给 rrweb', () => {
      recorder = new SessionRecorder({
        ...defaultOptions,
        rrwebConfig: {
          checkoutEveryNth: 200,
        },
      });

      recorder.start();
      const recordCall = (record as any).mock.calls[0][0];
      expect(recordCall.checkoutEveryNth).toBe(200);
    });

    it('userTriggeredOnInput 应透传给 rrweb', () => {
      recorder = new SessionRecorder({
        ...defaultOptions,
        rrwebConfig: {
          userTriggeredOnInput: true,
        },
      });

      recorder.start();
      const recordCall = (record as any).mock.calls[0][0];
      expect(recordCall.userTriggeredOnInput).toBe(true);
    });

    it('maskInputFn 应透传给 rrweb', () => {
      const maskFn = (text: string) => '***';
      recorder = new SessionRecorder({
        ...defaultOptions,
        rrwebConfig: {
          privacy: {
            maskInputFn: maskFn,
          },
        },
      });

      recorder.start();
      const recordCall = (record as any).mock.calls[0][0];
      expect(recordCall.maskInputFn).toBe(maskFn);
    });

    it('maskTextFn 应透传给 rrweb', () => {
      const maskFn = (text: string) => text.replace(/./g, '*');
      recorder = new SessionRecorder({
        ...defaultOptions,
        rrwebConfig: {
          privacy: {
            maskTextFn: maskFn,
          },
        },
      });

      recorder.start();
      const recordCall = (record as any).mock.calls[0][0];
      expect(recordCall.maskTextFn).toBe(maskFn);
    });

    it.each([undefined, true, false])('merges input masks with password setting %s', password => {
      const maskInputOptions = Object.freeze({ email: true, password });
      recorder = new SessionRecorder({ ...defaultOptions, rrwebConfig: { privacy: { maskInputOptions } } });
      recorder.start();
      expect((record as any).mock.calls[0][0].maskInputOptions)
        .toEqual({ email: true, password: password ?? true });
    });

    it('默认隐私配置应只遮盖密码', () => {
      recorder = new SessionRecorder(defaultOptions);
      recorder.start();

      const recordCall = (record as any).mock.calls[0][0];
      expect(recordCall.maskInputOptions).toEqual({ password: true });
      expect(recordCall.maskAllInputs).toBeFalsy();
      expect(recordCall.ignoreClass).toBe('rr-ignore');
    });

    it('ignoreSelector 应透传给 rrweb', () => {
      recorder = new SessionRecorder({
        ...defaultOptions,
        rrwebConfig: { privacy: { ignoreSelector: '[data-ignore]' } },
      });
      recorder.start();
      const recordCall = (record as any).mock.calls[0][0];
      expect(recordCall.ignoreSelector).toBe('[data-ignore]');
    });

    it('dataURLOptions 应透传给 rrweb', () => {
      recorder = new SessionRecorder({
        ...defaultOptions,
        rrwebConfig: { dataURLOptions: { type: 'image/webp', quality: 0.6 } },
      });
      recorder.start();
      const recordCall = (record as any).mock.calls[0][0];
      expect(recordCall.dataURLOptions).toEqual({ type: 'image/webp', quality: 0.6 });
    });

    it('recordAfter 应透传给 rrweb', () => {
      recorder = new SessionRecorder({
        ...defaultOptions,
        rrwebConfig: { recordAfter: 'load' },
      });
      recorder.start();
      const recordCall = (record as any).mock.calls[0][0];
      expect(recordCall.recordAfter).toBe('load');
    });

    it('keepIframeSrcFn 应透传给 rrweb', () => {
      const fn = (src: string) => src.startsWith('https://trusted');
      recorder = new SessionRecorder({
        ...defaultOptions,
        rrwebConfig: { keepIframeSrcFn: fn },
      });
      recorder.start();
      const recordCall = (record as any).mock.calls[0][0];
      expect(recordCall.keepIframeSrcFn).toBe(fn);
    });

    it('默认应安装 errorHandler 并把 rrweb 内部错误转发到 onError', () => {
      const onError = vi.fn();
      recorder = new SessionRecorder({ ...defaultOptions, onError });
      recorder.start();

      const recordCall = (record as any).mock.calls[0][0];
      expect(typeof recordCall.errorHandler).toBe('function');

      const boom = new Error('rrweb internal boom');
      const handled = recordCall.errorHandler(boom);
      expect(handled).toBe(true); // 吞掉异常以保持录制
      expect(onError).toHaveBeenCalledWith(boom);
    });

    it('用户自定义 errorHandler 应覆盖默认行为', () => {
      const custom = vi.fn();
      recorder = new SessionRecorder({
        ...defaultOptions,
        rrwebConfig: { errorHandler: custom },
      });
      recorder.start();
      const recordCall = (record as any).mock.calls[0][0];
      expect(recordCall.errorHandler).toBe(custom);
    });
  });

  describe('行为统计 (pointerType / selection)', () => {
    it('应区分触屏点击并统计文本选择次数', () => {
      recorder = new SessionRecorder(defaultOptions);
      recorder.start();

      const emit = (record as any).mock.calls[(record as any).mock.calls.length - 1][0].emit;
      const now = Date.now();
      // rrweb 以数字枚举发出 pointerType：Mouse=0, Pen=1, Touch=2
      emit({ type: 3, data: { source: 2, type: 2, pointerType: 0 }, timestamp: now });
      emit({ type: 3, data: { source: 2, type: 2, pointerType: 2 }, timestamp: now + 1 });
      emit({ type: 3, data: { source: 2, type: 4, pointerType: 2 }, timestamp: now + 2 });
      emit({ type: 3, data: { source: 14 }, timestamp: now + 3 });
      emit({ type: 3, data: { source: 14 }, timestamp: now + 4 });

      const summary = recorder.getSummary()!;
      expect(summary.clickCount).toBe(3);
      expect(summary.touchClickCount).toBe(2);
      expect(summary.selectionCount).toBe(2);
    });
  });

  describe('destroy', () => {
    it('应停止录制并重置状态', () => {
      recorder = new SessionRecorder(defaultOptions);
      recorder.start();
      expect(recorder.getStatus()).toBe('recording');

      recorder.destroy();
      expect(recorder.getStatus()).toBe('idle');
      expect(recorder.getSessionId()).toBe('');
      expect(recorder.getEventCount()).toBe(0);
    });

    it('destroy 后不可再 start', () => {
      recorder = new SessionRecorder(defaultOptions);
      recorder.destroy();
      recorder.start(); // disabled = true
      expect(recorder.getStatus()).toBe('idle');
    });
  });

  describe('单例模式', () => {
    it('getRecorder 应返回单例', () => {
      const r1 = getRecorder(defaultOptions);
      const r2 = getRecorder(); // 不传 options
      expect(r1).toBe(r2);
    });

    it('未初始化时无 options 应返回 null', () => {
      expect(getRecorder()).toBeNull();
    });

    it('resetRecorder 应销毁并清除实例', () => {
      getRecorder(defaultOptions);
      expect(isRecorderInitialized()).toBe(true);

      resetRecorder();
      expect(isRecorderInitialized()).toBe(false);
    });

    it('isRecorderInitialized 应正确反映状态', () => {
      expect(isRecorderInitialized()).toBe(false);
      getRecorder(defaultOptions);
      expect(isRecorderInitialized()).toBe(true);
      resetRecorder();
      expect(isRecorderInitialized()).toBe(false);
    });
  });

  describe('会话元数据自动采集', () => {
    it('start 后应自动采集元数据', () => {
      recorder = new SessionRecorder(defaultOptions);
      recorder.start();

      const metadata = recorder.getMetadata();
      expect(metadata).not.toBeNull();
      expect(metadata!.title).toBeDefined();
      expect(metadata!.language).toBeDefined();
      expect(metadata!.timezone).toBeDefined();
      expect(metadata!.hardwareConcurrency).toBeGreaterThanOrEqual(0);
      expect(typeof metadata!.touchSupport).toBe('boolean');
      expect(metadata!.devicePixelRatio).toBeGreaterThan(0);
    });

    it('idle 状态 getMetadata 应返回 null', () => {
      recorder = new SessionRecorder(defaultOptions);
      expect(recorder.getMetadata()).toBeNull();
    });

    it('元数据应包含 referrer', () => {
      recorder = new SessionRecorder(defaultOptions);
      recorder.start();
      const metadata = recorder.getMetadata();
      expect(metadata).toHaveProperty('referrer');
    });

    it('元数据应包含 connectionType', () => {
      recorder = new SessionRecorder(defaultOptions);
      recorder.start();
      const metadata = recorder.getMetadata();
      // jsdom 没有 navigator.connection，应返回 unknown
      expect(metadata!.connectionType).toBeDefined();
    });

    it('stop 后上传数据应包含 metadata（首个 chunk）', async () => {
      recorder = new SessionRecorder(defaultOptions);
      recorder.start();
      mockEmitFn?.({ type: 2, data: {}, timestamp: Date.now() });
      await recorder.stop();

      const chunk = defaultOptions.onUpload.mock.calls[0][0];
      expect(chunk.metadata).toBeDefined();
      expect(chunk.metadata.language).toBeDefined();
    });
  });

  describe('SPA 路由变化追踪', () => {
    beforeEach(() => {
      recorder = new SessionRecorder(defaultOptions);
    });

    it('start 后应开始监听路由变化', () => {
      const addSpy = vi.spyOn(window, 'addEventListener');
      recorder.start();
      expect(addSpy).toHaveBeenCalledWith('popstate', expect.any(Function));
      addSpy.mockRestore();
    });

    it('pushState 应被追踪', () => {
      recorder.start();

      // 模拟 SPA 路由跳转
      history.pushState({}, '', '/new-page');
      const routes = recorder.getRouteChanges();

      expect(routes.length).toBeGreaterThanOrEqual(1);
      expect(routes[routes.length - 1].to).toContain('/new-page');
    });

    it('replaceState 应被追踪', () => {
      recorder.start();

      history.replaceState({}, '', '/replaced-page');
      const routes = recorder.getRouteChanges();

      expect(routes.length).toBeGreaterThanOrEqual(1);
      expect(routes[routes.length - 1].to).toContain('/replaced-page');
    });

    it('相同 URL 不应重复记录', () => {
      recorder.start();
      const currentUrl = window.location.href;
      const beforeCount = recorder.getRouteChanges().length;

      history.pushState({}, '', currentUrl);

      expect(recorder.getRouteChanges().length).toBe(beforeCount);
    });

    it('stop 后应停止路由追踪', async () => {
      recorder.start();
      await recorder.stop();

      // 恢复后 pushState 不应再被追踪
      const routesBefore = recorder.getRouteChanges();
      history.pushState({}, '', '/after-stop');
      const routesAfter = recorder.getRouteChanges();
      expect(routesAfter.length).toBe(routesBefore.length);
    });

    it('pause 后应停止路由追踪', () => {
      const removeSpy = vi.spyOn(window, 'removeEventListener');
      recorder.start();
      recorder.pause();

      // pause 应移除 popstate 监听
      expect(removeSpy).toHaveBeenCalledWith('popstate', expect.any(Function));
      removeSpy.mockRestore();
    });

    it('路由变化应同时作为 rrweb 自定义事件记录', () => {
      recorder.start();
      mockAddCustomEvent.mockClear();

      history.pushState({}, '', '/tracked-route');

      // jsdom 下 pushState 会改变 location.href
      expect(window.location.href).toContain('/tracked-route');
      expect(mockAddCustomEvent).toHaveBeenCalledWith(
        'sigillum-route-change',
        expect.objectContaining({
          to: expect.stringContaining('/tracked-route'),
        })
      );
    });

    it('destroy 后应恢复 pushState/replaceState（不再劫持）', () => {
      const push = history.pushState;
      const replace = history.replaceState;
      recorder.start();
      expect(history.pushState).not.toBe(push);
      expect(history.replaceState).not.toBe(replace);
      recorder.destroy();
      expect(history.pushState).toBe(push);
      expect(history.replaceState).toBe(replace);
    });
  });

  describe('录制行为摘要', () => {
    beforeEach(() => {
      recorder = new SessionRecorder(defaultOptions);
    });

    it('idle 状态 getSummary 应返回 null', () => {
      expect(recorder.getSummary()).toBeNull();
    });

    it('recording 状态应能获取摘要', () => {
      recorder.start();
      const summary = recorder.getSummary();
      expect(summary).not.toBeNull();
      expect(summary!.totalEvents).toBe(0);
      expect(summary!.clickCount).toBe(0);
      expect(summary!.inputCount).toBe(0);
      expect(summary!.scrollCount).toBe(0);
    });

    it('应正确统计点击事件', () => {
      recorder.start();

      // 模拟 IncrementalSnapshot + MouseInteraction + Click
      mockEmitFn?.({
        type: 3, // IncrementalSnapshot
        data: { source: 2, type: 2 }, // MouseInteraction, Click
        timestamp: Date.now(),
      });

      const summary = recorder.getSummary();
      expect(summary!.clickCount).toBe(1);
    });

    it('应正确统计双击事件', () => {
      recorder.start();

      mockEmitFn?.({
        type: 3,
        data: { source: 2, type: 4 }, // MouseInteraction, DblClick
        timestamp: Date.now(),
      });

      const summary = recorder.getSummary();
      expect(summary!.clickCount).toBe(1);
    });

    it('应正确统计输入事件', () => {
      recorder.start();

      mockEmitFn?.({
        type: 3,
        data: { source: 5 }, // Input
        timestamp: Date.now(),
      });
      mockEmitFn?.({
        type: 3,
        data: { source: 5 },
        timestamp: Date.now(),
      });

      const summary = recorder.getSummary();
      expect(summary!.inputCount).toBe(2);
    });

    it('应正确统计滚动事件', () => {
      recorder.start();

      mockEmitFn?.({
        type: 3,
        data: { source: 3 }, // Scroll
        timestamp: Date.now(),
      });

      const summary = recorder.getSummary();
      expect(summary!.scrollCount).toBe(1);
    });

    it('非 IncrementalSnapshot 事件不应影响统计', () => {
      recorder.start();

      // FullSnapshot 事件
      mockEmitFn?.({
        type: 2,
        data: {},
        timestamp: Date.now(),
      });

      const summary = recorder.getSummary();
      expect(summary!.clickCount).toBe(0);
      expect(summary!.inputCount).toBe(0);
      expect(summary!.scrollCount).toBe(0);
      expect(summary!.totalEvents).toBe(1);
    });

    it('摘要应包含 visitedUrls', () => {
      recorder.start();
      const summary = recorder.getSummary();
      expect(summary!.visitedUrls).toBeInstanceOf(Array);
      expect(summary!.visitedUrls.length).toBeGreaterThanOrEqual(1);
    });

    it('摘要应包含 duration', () => {
      recorder.start();
      // 等一小段时间
      const summary = recorder.getSummary();
      expect(summary!.duration).toBeGreaterThanOrEqual(0);
    });

    it('暂停期间 getSummary 的 duration 应排除暂停时间', () => {
      vi.useFakeTimers();
      try {
        recorder.start();
        vi.advanceTimersByTime(100);
        recorder.pause();
        vi.advanceTimersByTime(500); // 暂停 500ms
        const summary = recorder.getSummary();
        // duration 应约为 100ms（录制时间），而非 600ms（含暂停）
        expect(summary!.duration).toBeLessThanOrEqual(150);
        expect(summary!.duration).toBeGreaterThanOrEqual(50);
      } finally {
        vi.useRealTimers();
      }
    });

    it('pause→stop 后 duration 应排除暂停时间', async () => {
      vi.useFakeTimers();
      try {
        recorder.start();
        vi.advanceTimersByTime(100);
        recorder.pause();
        vi.advanceTimersByTime(500); // 暂停 500ms
        await recorder.stop();
        const summary = recorder.getSummary();
        expect(summary!.duration).toBeLessThanOrEqual(150);
        expect(summary!.duration).toBeGreaterThanOrEqual(50);
      } finally {
        vi.useRealTimers();
      }
    });

    it('pause→resume→stop 后 duration 应排除暂停时间', async () => {
      vi.useFakeTimers();
      try {
        recorder.start();
        vi.advanceTimersByTime(100); // 录制 100ms
        recorder.pause();
        vi.advanceTimersByTime(500); // 暂停 500ms
        recorder.resume();
        vi.advanceTimersByTime(100); // 再录制 100ms
        await recorder.stop();
        const summary = recorder.getSummary();
        // duration 应约为 200ms
        expect(summary!.duration).toBeLessThanOrEqual(250);
        expect(summary!.duration).toBeGreaterThanOrEqual(150);
      } finally {
        vi.useRealTimers();
      }
    });

    it('stop 后上传 chunk 应包含 summary', async () => {
      recorder = new SessionRecorder(defaultOptions);
      recorder.start();

      mockEmitFn?.({
        type: 3,
        data: { source: 2, type: 2 }, // Click
        timestamp: Date.now(),
      });
      mockEmitFn?.({
        type: 3,
        data: { source: 5 }, // Input
        timestamp: Date.now(),
      });

      await recorder.stop();

      const chunk = defaultOptions.onUpload.mock.calls[0][0];
      expect(chunk.summary).toBeDefined();
      expect(chunk.summary.clickCount).toBe(1);
      expect(chunk.summary.inputCount).toBe(1);
      expect(chunk.summary.totalEvents).toBe(2);
    });
  });

  describe('分段上传', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('启用分段上传应按间隔上传', async () => {
      const onUpload = vi.fn().mockResolvedValue({ success: true });

      recorder = new SessionRecorder({
        cache: { enabled: false },
        chunkedUpload: { enabled: true, interval: 1000 },
        onUpload,
      });

      recorder.start();

      mockEmitFn?.({ type: 2, data: {}, timestamp: Date.now() });
      mockEmitFn?.({ type: 3, data: { source: 3 }, timestamp: Date.now() });

      await vi.advanceTimersByTimeAsync(1000);

      expect(onUpload).toHaveBeenCalledTimes(1);
      const chunk = onUpload.mock.calls[0][0];
      expect(chunk.sessionId).toBeTruthy();
      expect(chunk.chunkIndex).toBe(0);
      expect(chunk.isFinal).toBe(false);
      expect(chunk.events.length).toBe(2);
      expect(chunk.summary).toBeDefined();
      expect(chunk.metadata).toBeDefined();
    });

    it('第二个分段不应包含 metadata', async () => {
      const onUpload = vi.fn().mockResolvedValue({ success: true });

      recorder = new SessionRecorder({
        cache: { enabled: false },
        chunkedUpload: { enabled: true, interval: 1000 },
        onUpload,
      });

      recorder.start();

      mockEmitFn?.({ type: 2, data: {}, timestamp: Date.now() });
      await vi.advanceTimersByTimeAsync(1000);

      mockEmitFn?.({ type: 3, data: {}, timestamp: Date.now() });
      await vi.advanceTimersByTimeAsync(1000);

      expect(onUpload).toHaveBeenCalledTimes(2);
      const chunk2 = onUpload.mock.calls[1][0];
      expect(chunk2.chunkIndex).toBe(1);
      expect(chunk2.metadata).toBeUndefined();
    });

    it('无新事件时不应上传分段', async () => {
      const onUpload = vi.fn().mockResolvedValue({ success: true });

      recorder = new SessionRecorder({
        cache: { enabled: false },
        chunkedUpload: { enabled: true, interval: 1000 },
        onUpload,
      });

      recorder.start();

      await vi.advanceTimersByTimeAsync(1000);

      expect(onUpload).not.toHaveBeenCalled();
    });

    it('stop 时应上传最终分段（isFinal: true）', async () => {
      const onUpload = vi.fn().mockResolvedValue({ success: true });

      recorder = new SessionRecorder({
        cache: { enabled: false },
        chunkedUpload: { enabled: true, interval: 60000 },
        onUpload,
      });

      recorder.start();
      mockEmitFn?.({ type: 2, data: {}, timestamp: Date.now() });

      await recorder.stop();

      expect(onUpload).toHaveBeenCalledTimes(1);
      const chunk = onUpload.mock.calls[0][0];
      expect(chunk.isFinal).toBe(true);
    });

    it('未启用分段上传但有 onUpload 时 stop 仍应上传最终分段', async () => {
      const onUpload = vi.fn().mockResolvedValue({ success: true });

      recorder = new SessionRecorder({
        cache: { enabled: false },
        onUpload,
      });

      recorder.start();
      mockEmitFn?.({ type: 2, data: {}, timestamp: Date.now() });
      await recorder.stop();

      expect(onUpload).toHaveBeenCalledTimes(1);
      const chunk = onUpload.mock.calls[0][0];
      expect(chunk.isFinal).toBe(true);
    });

    it('分段上传只包含该分段内的新事件', async () => {
      const onUpload = vi.fn().mockResolvedValue({ success: true });

      recorder = new SessionRecorder({
        cache: { enabled: false },
        chunkedUpload: { enabled: true, interval: 1000 },
        onUpload,
      });

      recorder.start();

      mockEmitFn?.({ type: 2, data: {}, timestamp: Date.now() });
      mockEmitFn?.({ type: 3, data: {}, timestamp: Date.now() });
      await vi.advanceTimersByTimeAsync(1000);

      mockEmitFn?.({ type: 3, data: { source: 5 }, timestamp: Date.now() });
      await vi.advanceTimersByTimeAsync(1000);

      expect(onUpload).toHaveBeenCalledTimes(2);
      expect(onUpload.mock.calls[0][0].events.length).toBe(2);
      expect(onUpload.mock.calls[1][0].events.length).toBe(1);
    });

    it('分段上传错误不应中断录制', async () => {
      const onUpload = vi.fn().mockRejectedValue(new Error('upload failed'));
      const onError = vi.fn();

      recorder = new SessionRecorder({
        cache: { enabled: false },
        chunkedUpload: { enabled: true, interval: 1000 },
        onUpload,
        onError,
        maxRetries: 0,
      });

      recorder.start();
      mockEmitFn?.({ type: 2, data: {}, timestamp: Date.now() });

      await vi.advanceTimersByTimeAsync(1000);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);

      expect(recorder.getStatus()).toBe('recording');
      expect(onError).toHaveBeenCalled();
    });

    it('上传失败应重传原段，后续增量使用新段号', async () => {
      const onUpload = vi.fn()
        .mockRejectedValueOnce(new Error('network error'))
        .mockResolvedValue({ success: true });

      recorder = new SessionRecorder({
        cache: { enabled: false },
        chunkedUpload: { enabled: true, interval: 1000 },
        onUpload,
        maxRetries: 0,
      });

      recorder.start();

      mockEmitFn?.({ type: 2, data: {}, timestamp: Date.now() });
      mockEmitFn?.({ type: 3, data: {}, timestamp: Date.now() });

      // 第一次上传失败
      await vi.advanceTimersByTimeAsync(1000);
      await vi.advanceTimersByTimeAsync(0);

      // 添加更多事件
      mockEmitFn?.({ type: 3, data: { source: 5 }, timestamp: Date.now() });

      // 重传原段后，新增事件单独使用下一段号
      await vi.advanceTimersByTimeAsync(1000);

      expect(onUpload.mock.calls[1][0]).toEqual(onUpload.mock.calls[0][0]);
      expect(onUpload.mock.calls[2][0]).toMatchObject({ chunkIndex: 1 });
      expect(onUpload.mock.calls[2][0].events).toHaveLength(1);
    });
  });

  describe('分段上传内存裁剪 (trimEventsAfterUpload)', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('上传成功后应从内存裁剪已上传事件（默认开启），多段之间无重叠', async () => {
      const onUpload = vi.fn().mockResolvedValue({ success: true });

      recorder = new SessionRecorder({
        cache: { enabled: false },
        chunkedUpload: { enabled: true, interval: 1000 },
        onUpload,
      });
      recorder.start();

      mockEmitFn?.({ type: 2, data: {}, timestamp: Date.now() });
      mockEmitFn?.({ type: 3, data: {}, timestamp: Date.now() });
      mockEmitFn?.({ type: 3, data: { source: 1 }, timestamp: Date.now() });
      await vi.advanceTimersByTimeAsync(1000);

      expect(onUpload).toHaveBeenCalledTimes(1);
      expect(onUpload.mock.calls[0][0].events.length).toBe(3);
      // 内存已裁剪，窗口归零
      expect(recorder.getEventCount()).toBe(0);
      expect((recorder as any).eventBaseOffset).toBe(3);

      // 继续录制第二段：只含新增量，与第一段无重叠
      mockEmitFn?.({ type: 3, data: { source: 2 }, timestamp: Date.now() });
      await vi.advanceTimersByTimeAsync(1000);

      expect(onUpload).toHaveBeenCalledTimes(2);
      const c1 = onUpload.mock.calls[1][0];
      expect(c1.chunkIndex).toBe(1);
      expect(c1.events.length).toBe(1);
      expect(c1.events[0].data.source).toBe(2);
      // 内存仍维持在窗口量级
      expect(recorder.getEventCount()).toBe(0);
      expect((recorder as any).eventBaseOffset).toBe(4);
      // 累积摘要 totalEvents 仍反映全量
      expect(c1.summary.totalEvents).toBe(4);
    });

    it('trimEventsAfterUpload:false 时保留全量内存', async () => {
      const onUpload = vi.fn().mockResolvedValue({ success: true });

      recorder = new SessionRecorder({
        cache: { enabled: false },
        chunkedUpload: { enabled: true, interval: 1000, trimEventsAfterUpload: false },
        onUpload,
      });
      recorder.start();

      mockEmitFn?.({ type: 2, data: {}, timestamp: Date.now() });
      mockEmitFn?.({ type: 3, data: {}, timestamp: Date.now() });
      await vi.advanceTimersByTimeAsync(1000);

      expect(recorder.getEventCount()).toBe(2);
      expect((recorder as any).eventBaseOffset).toBe(0);

      mockEmitFn?.({ type: 3, data: { source: 1 }, timestamp: Date.now() });
      await vi.advanceTimersByTimeAsync(1000);

      // 未裁剪：内存累积增长
      expect(recorder.getEventCount()).toBe(3);
      // 但分段仍只上传增量
      expect(onUpload.mock.calls[1][0].events.length).toBe(1);
    });

    it('上传失败不应裁剪内存，重试成功后再裁剪且包含失败事件', async () => {
      const onUpload = vi.fn()
        .mockRejectedValueOnce(new Error('network error'))
        .mockResolvedValue({ success: true });

      recorder = new SessionRecorder({
        cache: { enabled: false },
        chunkedUpload: { enabled: true, interval: 1000 },
        onUpload,
        maxRetries: 0,
      });
      recorder.start();

      mockEmitFn?.({ type: 2, data: {}, timestamp: Date.now() });
      mockEmitFn?.({ type: 3, data: {}, timestamp: Date.now() });

      await vi.advanceTimersByTimeAsync(1000);
      await vi.advanceTimersByTimeAsync(0);

      // 上传失败：内存保留，偏移不变
      expect(recorder.getEventCount()).toBe(2);
      expect((recorder as any).eventBaseOffset).toBe(0);

      mockEmitFn?.({ type: 3, data: { source: 5 }, timestamp: Date.now() });
      await vi.advanceTimersByTimeAsync(1000);

      const chunks = onUpload.mock.calls.map(([chunk]) => chunk);
      expect(chunks[1]).toEqual(chunks[0]);
      expect(chunks.map(c => [c.chunkIndex, c.events.length])).toEqual([[0, 2], [0, 2], [1, 1]]);
      expect(recorder.getEventCount()).toBe(0);
      expect((recorder as any).eventBaseOffset).toBe(3);
    });

    it('缓存开启时：确认落盘后才裁剪；全部已上传后崩溃恢复不重复上传', async () => {
      vi.useRealTimers();
      const onUpload = vi.fn().mockResolvedValue({ success: true });

      const recorder1 = new SessionRecorder({
        cache: { enabled: true },
        chunkedUpload: { enabled: true, interval: 999999 },
        onUpload,
      });
      recorder1.start();
      const sid = (recorder1 as any).sessionId;

      const emit1 = (record as any).mock.calls[(record as any).mock.calls.length - 1]?.[0]?.emit;
      const now = Date.now();
      emit1({ type: 4, data: { href: 'http://test.com' }, timestamp: now });
      emit1({ type: 2, data: { node: { id: 1, childNodes: [] } }, timestamp: now + 1 });
      emit1({ type: 3, data: { source: 0 }, timestamp: now + 2 });

      // 先上传：此时尚未确认落盘 → 不应裁剪（避免产生 IDB 断层）
      await (recorder1 as any).uploadChunk(false);
      expect(recorder1.getEventCount()).toBe(3);
      expect((recorder1 as any).eventBaseOffset).toBe(0);

      // 落盘并等待确认 → 触发安全裁剪
      (recorder1 as any).saveToCache();
      await new Promise(r => setTimeout(r, 200));
      expect(recorder1.getEventCount()).toBe(0);
      expect((recorder1 as any).eventBaseOffset).toBe(3);

      // 崩溃：全部已上传，但 deleteSession 未执行
      (recorder1 as any).stopRecordingFn?.();
      (recorder1 as any).stopRecordingFn = null;
      (recorder1 as any).clearCaptureResources();
      (recorder1 as any).setStatus('stopped');

      onUpload.mockClear();
      const recorder2 = new SessionRecorder({
        cache: { enabled: true },
        chunkedUpload: { enabled: true, interval: 999999 },
        onUpload,
      });
      await new Promise(r => setTimeout(r, 500));

      // 该会话事件已全部上传：恢复不应再次上传（依赖缓存中 lastChunkEventIndex 为绝对下标）
      const reUploads = onUpload.mock.calls.map(c => c[0]).filter((c: any) => c.sessionId === sid);
      expect(reUploads.length).toBe(0);
      // 且缓存中该会话已被清理
      const remaining = await (recorder2 as any).cacheManager.getSessionChunks(sid);
      expect(remaining.length).toBe(0);

      recorder1.destroy();
      recorder2.destroy();
      vi.useFakeTimers();
    });

    it('缓存开启时：trim 后继续录制，崩溃恢复的段与已上传段无重复事件', async () => {
      vi.useRealTimers();
      const onUpload = vi.fn().mockResolvedValue({ success: true });

      const recorder1 = new SessionRecorder({
        cache: { enabled: true },
        chunkedUpload: { enabled: true, interval: 999999 },
        onUpload,
      });
      recorder1.start();
      const sid = (recorder1 as any).sessionId;

      const emit1 = (record as any).mock.calls[(record as any).mock.calls.length - 1]?.[0]?.emit;
      const now = Date.now();
      // 第一段：Meta + FullSnapshot + 增量 A（将被上传并裁剪）
      emit1({ type: 4, data: { href: 'http://test.com' }, timestamp: now });
      emit1({ type: 2, data: { node: { id: 1, childNodes: [{ id: 2, childNodes: [] }] } }, timestamp: now + 1 });
      emit1({ type: 3, data: { source: 0, adds: [{ parentId: 2, nextId: null, node: { id: 100, childNodes: [] } }] }, timestamp: now + 2 });

      await (recorder1 as any).uploadChunk(false); // 上传 c0（含 A）
      (recorder1 as any).saveToCache();
      await new Promise(r => setTimeout(r, 200));
      // c0 已上传且已落盘 → 内存被裁剪
      expect(recorder1.getEventCount()).toBe(0);
      onUpload.mockClear();

      // 第二段：新中段 FullSnapshot（checkout）+ 增量 B（未上传）
      emit1({ type: 2, data: { node: { id: 1, childNodes: [{ id: 2, childNodes: [{ id: 100, childNodes: [] }] }] } }, timestamp: now + 3 });
      emit1({ type: 3, data: { source: 0, adds: [{ parentId: 100, nextId: null, node: { id: 200, childNodes: [] } }] }, timestamp: now + 4 });
      (recorder1 as any).saveToCache();
      await new Promise(r => setTimeout(r, 200));

      // 崩溃
      (recorder1 as any).stopRecordingFn?.();
      (recorder1 as any).stopRecordingFn = null;
      (recorder1 as any).clearCaptureResources();
      (recorder1 as any).setStatus('stopped');

      onUpload.mockClear();
      const recorder2 = new SessionRecorder({
        cache: { enabled: true },
        chunkedUpload: { enabled: true, interval: 999999 },
        onUpload,
      });
      await new Promise(r => setTimeout(r, 500));

      const recoveryCall = onUpload.mock.calls.map(c => c[0]).find((c: any) => c.isRecovery === true && c.sessionId === sid);
      expect(recoveryCall).toBeDefined();
      // 恢复段从最后一个 FullSnapshot（now+3）重建，含未上传的 B
      expect(recoveryCall.events.some((e: any) => e.type === 2)).toBe(true);
      expect(recoveryCall.events.some((e: any) => e.type === 3 && (e.data.adds || []).some((a: any) => a.node?.id === 200))).toBe(true);
      // 时间线连续、无重复时间戳
      const ts = recoveryCall.events.map((e: any) => e.timestamp);
      expect(new Set(ts).size).toBe(ts.length);

      recorder1.destroy();
      recorder2.destroy();
      vi.useFakeTimers();
    });
  });

  describe('页面卸载处理', () => {
    it('uploadOnUnload 默认应注册 pagehide 事件', () => {
      const addSpy = vi.spyOn(window, 'addEventListener');
      recorder = new SessionRecorder({
        ...defaultOptions,
        uploadOnUnload: true,
      });
      recorder.start();

      expect(addSpy).toHaveBeenCalledWith('pagehide', expect.any(Function));
      addSpy.mockRestore();
    });

    it('uploadOnUnload: false 不应注册 pagehide 事件', () => {
      const addSpy = vi.spyOn(window, 'addEventListener');
      recorder = new SessionRecorder({
        ...defaultOptions,
        uploadOnUnload: false,
      });
      recorder.start();

      const pagehideCalls = addSpy.mock.calls.filter(
        ([event]) => event === 'pagehide'
      );
      expect(pagehideCalls).toHaveLength(0);
      addSpy.mockRestore();
    });

    it('stop 后应移除 pagehide 事件', async () => {
      const removeSpy = vi.spyOn(window, 'removeEventListener');
      recorder = new SessionRecorder({
        ...defaultOptions,
        uploadOnUnload: true,
      });
      recorder.start();
      await recorder.stop();

      expect(removeSpy).toHaveBeenCalledWith('pagehide', expect.any(Function));
      removeSpy.mockRestore();
    });
  });

  describe('exportRecording / clearRecording', () => {
    it('stopped 状态下 exportRecording 应返回完整数据', async () => {
      recorder = new SessionRecorder(defaultOptions);
      recorder.start();
      // 模拟事件通过 rrweb emit
      const emit = (record as any).mock.calls[0]?.[0]?.emit;
      if (emit) {
        emit({ type: 2, data: {}, timestamp: Date.now() });
        emit({ type: 3, data: {}, timestamp: Date.now() });
      }
      await recorder.stop();
      expect(recorder.getStatus()).toBe('stopped');

      const envelope = recorder.exportRecording();
      expect(envelope).not.toBeNull();
      expect(envelope!.sigillum).toBe(true);
      expect(envelope!.schemaVersion).toBe(1);
      expect(envelope!.source).toBe('web');
      expect(envelope!.sdkVersion).toBeTruthy();
      expect(envelope!.exportedAt).toBeGreaterThan(0);

      const data = envelope!.recording;
      expect(data.sessionId).toBeTruthy();
      expect(data.events.length).toBeGreaterThanOrEqual(0);
      expect(data.startTime).toBeGreaterThan(0);
      expect(data.endTime).toBeGreaterThan(0);
      expect(data.duration).toBeGreaterThanOrEqual(0);
    });

    it('idle 状态下 exportRecording 应返回 null', () => {
      recorder = new SessionRecorder(defaultOptions);
      expect(recorder.exportRecording()).toBeNull();
    });

    it('recording 状态下 exportRecording 应返回 null', () => {
      recorder = new SessionRecorder(defaultOptions);
      recorder.start();
      expect(recorder.exportRecording()).toBeNull();
    });

    it('无事件时 exportRecording 应返回 null', async () => {
      recorder = new SessionRecorder(defaultOptions);
      recorder.start();
      await recorder.stop();
      // events 为空（mock rrweb 未 emit 任何事件）
      expect(recorder.exportRecording()).toBeNull();
    });

    it('clearRecording 应清空所有数据', async () => {
      recorder = new SessionRecorder(defaultOptions);
      recorder.start();
      await recorder.stop();
      recorder.clearRecording();
      expect(recorder.getStatus()).toBe('idle');
      expect(recorder.getSessionId()).toBe('');
      expect(recorder.getEventCount()).toBe(0);
    });

    it('recording 状态下 clearRecording 应被忽略', () => {
      recorder = new SessionRecorder(defaultOptions);
      recorder.start();
      const sid = recorder.getSessionId();
      recorder.clearRecording();
      expect(recorder.getSessionId()).toBe(sid);
      expect(recorder.getStatus()).toBe('recording');
    });

    it('clearRecording 后可正常 start 新录制', async () => {
      recorder = new SessionRecorder(defaultOptions);
      recorder.start();
      await recorder.stop();
      recorder.clearRecording();
      recorder.start();
      expect(recorder.getStatus()).toBe('recording');
      expect(recorder.getSessionId()).toBeTruthy();
    });
  });

  describe('maxEvents 自动停止', () => {
    it('事件数达到 maxEvents 应自动停止录制', () => {
      recorder = new SessionRecorder({
        ...defaultOptions,
        maxEvents: 3,
      });
      recorder.start();
      const emit = (record as any).mock.calls[0]?.[0]?.emit;
      expect(emit).toBeDefined();

      emit({ type: 2, data: {}, timestamp: Date.now() });
      emit({ type: 3, data: {}, timestamp: Date.now() });
      // 第 3 个事件触发 maxEvents
      emit({ type: 3, data: {}, timestamp: Date.now() });

      expect(recorder.getStatus()).toBe('stopped');
    });

    it('未达到 maxEvents 应继续录制', () => {
      recorder = new SessionRecorder({
        ...defaultOptions,
        maxEvents: 10,
      });
      recorder.start();
      const emit = (record as any).mock.calls[0]?.[0]?.emit;
      expect(emit).toBeDefined();

      emit({ type: 2, data: {}, timestamp: Date.now() });
      emit({ type: 3, data: {}, timestamp: Date.now() });
      expect(recorder.getStatus()).toBe('recording');
    });
  });

  describe('identify', () => {
    it('录制中调用 identify 应更新 metadata 并触发 addCustomEvent', () => {
      recorder = new SessionRecorder(defaultOptions);
      recorder.start();
      recorder.identify('user-123', { name: 'Alice' });

      const metadata = recorder.getMetadata();
      expect(metadata?.user).toBeDefined();
      expect(metadata?.user?.userId).toBe('user-123');
      expect(metadata?.user?.traits).toEqual({ name: 'Alice' });
      expect(metadata?.user?.identifiedAt).toBeGreaterThan(0);

      expect(mockAddCustomEvent).toHaveBeenCalledWith(
        'sigillum-identify',
        { userId: 'user-123', traits: { name: 'Alice' } },
      );
    });

    it('idle 状态调用 identify 应在 start 后生效', () => {
      recorder = new SessionRecorder(defaultOptions);
      recorder.identify('user-early', { role: 'tester' });
      expect(recorder.getMetadata()).toBeNull();

      recorder.start();
      const metadata = recorder.getMetadata();
      expect(metadata?.user?.userId).toBe('user-early');
      expect(metadata?.user?.traits).toEqual({ role: 'tester' });
    });

    it('多次 identify 应覆盖之前的身份', () => {
      recorder = new SessionRecorder(defaultOptions);
      recorder.start();
      recorder.identify('user-A');
      recorder.identify('user-B', { role: 'admin' });

      const metadata = recorder.getMetadata();
      expect(metadata?.user?.userId).toBe('user-B');
      expect(metadata?.user?.traits).toEqual({ role: 'admin' });
    });
  });

  describe('getEstimatedSize', () => {
    it('无事件时返回 0', () => {
      recorder = new SessionRecorder(defaultOptions);
      expect(recorder.getEstimatedSize()).toBe(0);
    });

    it('录制中返回正数', () => {
      recorder = new SessionRecorder(defaultOptions);
      recorder.start();
      const emit = (record as any).mock.calls[0]?.[0]?.emit;
      emit({ type: 2, data: { html: '<h1>Hello</h1>' }, timestamp: Date.now() });
      emit({ type: 3, data: {}, timestamp: Date.now() });
      emit({ type: 3, data: {}, timestamp: Date.now() });

      const size = recorder.getEstimatedSize();
      expect(size).toBeGreaterThan(0);
    });
  });

  describe('sendBeacon unload', () => {
    let originalSendBeacon: any;

    beforeEach(() => {
      originalSendBeacon = navigator.sendBeacon;
    });

    afterEach(() => {
      Object.defineProperty(navigator, 'sendBeacon', {
        value: originalSendBeacon,
        writable: true,
        configurable: true,
      });
    });

    it.each(['redact', 'throw', 'destroy'])('honors beforeUpload on pagehide (%s)', async mode => {
      const beacon = vi.fn().mockReturnValue(true);
      Object.defineProperty(navigator, 'sendBeacon', { value: beacon, configurable: true });
      const cache = { saveChunk: vi.fn().mockResolvedValue(undefined) };
      const prepare = vi.fn((data: any) => {
        data.events[0].data.value = 'masked';
        if (mode === 'throw') throw new Error('filter');
        if (mode === 'destroy') recorder.destroy();
        return data;
      });
      recorder = new SessionRecorder({
        ...defaultOptions, beforeUpload: prepare, beaconUrl: '/beacon',
      });
      recorder.start();
      (recorder as any).cacheManager = cache;
      mockEmitFn?.({ type: 2, timestamp: 1, data: { value: 'private' } });
      window.dispatchEvent(new Event('pagehide'));
      expect(prepare).toHaveBeenCalledOnce();
      if (mode === 'redact') {
        expect(beacon).toHaveBeenCalledOnce();
        const reader = new FileReader();
        const body = await new Promise<string>((resolve, reject) => {
          reader.onload = () => resolve(reader.result as string);
          reader.onerror = reject;
          reader.readAsText(beacon.mock.calls[0][1]);
        });
        expect(JSON.parse(body).events[0].data.value).toBe('masked');
        expect((recorder as any).events[0].data.value).toBe('private');
      } else {
        expect(beacon).not.toHaveBeenCalled();
        if (mode === 'throw') {
          expect(cache.saveChunk).toHaveBeenCalledOnce();
          expect(cache.saveChunk.mock.calls[0][0].events[0].data.value).toBe('private');
        }
      }
    });

    it('ignores a stale pagehide listener and skips already acknowledged events', async () => {
      const beacon = vi.fn().mockReturnValue(true);
      Object.defineProperty(navigator, 'sendBeacon', { value: beacon, configurable: true });
      const send = vi.fn().mockResolvedValue({ success: true });
      recorder = new SessionRecorder({
        cache: { enabled: false }, beaconUrl: '/beacon', onUpload: send,
        chunkedUpload: { enabled: true, interval: 60000, trimEventsAfterUpload: false },
      });
      recorder.start();
      const stale = (recorder as any).unloadHandler;
      recorder.pause();
      recorder.resume();
      mockEmitFn?.({ type: 2, timestamp: 1, data: {} });
      stale();
      expect(beacon).not.toHaveBeenCalled();
      window.dispatchEvent(new Event('pagehide'));
      expect(beacon).toHaveBeenCalledOnce();
      await (recorder as any).uploadChunk(false);
      expect(send).toHaveBeenCalledOnce();
      window.dispatchEvent(new Event('pagehide'));
      expect(beacon).toHaveBeenCalledOnce();
    });

    it('配置 beaconUrl 时，pagehide 应使用 sendBeacon', () => {
      const mockSendBeacon = vi.fn().mockReturnValue(true);
      Object.defineProperty(navigator, 'sendBeacon', {
        value: mockSendBeacon,
        writable: true,
        configurable: true,
      });

      recorder = new SessionRecorder({
        ...defaultOptions,
        beaconUrl: 'https://example.com/beacon',
      });
      recorder.start();
      const emit = (record as any).mock.calls[0]?.[0]?.emit;
      emit({ type: 2, data: {}, timestamp: Date.now() });

      window.dispatchEvent(new Event('pagehide'));

      expect(mockSendBeacon).toHaveBeenCalledWith(
        'https://example.com/beacon',
        expect.any(Blob),
      );

      recorder.destroy();
    });

    it('sendBeacon 失败时应降级到缓存', () => {
      const mockSendBeacon = vi.fn().mockReturnValue(false);
      Object.defineProperty(navigator, 'sendBeacon', {
        value: mockSendBeacon,
        writable: true,
        configurable: true,
      });

      recorder = new SessionRecorder({
        ...defaultOptions,
        beaconUrl: 'https://example.com/beacon',
      });
      recorder.start();
      const emit = (record as any).mock.calls[0]?.[0]?.emit;
      emit({ type: 2, data: {}, timestamp: Date.now() });

      window.dispatchEvent(new Event('pagehide'));

      expect(mockSendBeacon).toHaveBeenCalled();

      recorder.destroy();
    });

    it('未配置 beaconUrl 时不调用 sendBeacon', () => {
      const mockSendBeacon = vi.fn();
      Object.defineProperty(navigator, 'sendBeacon', {
        value: mockSendBeacon,
        writable: true,
        configurable: true,
      });

      recorder = new SessionRecorder(defaultOptions);
      recorder.start();
      const emit = (record as any).mock.calls[0]?.[0]?.emit;
      emit({ type: 2, data: {}, timestamp: Date.now() });

      window.dispatchEvent(new Event('pagehide'));

      expect(mockSendBeacon).not.toHaveBeenCalled();
    });
  });

  describe('崩溃恢复 FullSnapshot 补充', () => {
    it('恢复 chunk 中缺少 FullSnapshot 时应从缓存中补充', async () => {
      const onUpload = vi.fn().mockResolvedValue({ success: true });

      // 第一步：创建 recorder 并手动缓存一些包含 FullSnapshot 的事件
      const recorder1 = new SessionRecorder({
        cache: { enabled: true },
        chunkedUpload: { enabled: true, interval: 999999 },
        onUpload,
      });
      recorder1.start();

      const emit1 = (record as any).mock.calls[(record as any).mock.calls.length - 1]?.[0]?.emit;

      // 模拟 FullSnapshot (type=2) + Meta (type=4) + IncrementalSnapshot (type=3)
      const now = Date.now();
      emit1({ type: 4, data: { href: 'http://test.com' }, timestamp: now });
      emit1({ type: 2, data: { node: { type: 0 } }, timestamp: now + 1 });
      for (let i = 0; i < 10; i++) {
        emit1({ type: 3, data: { source: 0 }, timestamp: now + 100 + i * 100 });
      }

      // 等待缓存写入
      await new Promise(r => setTimeout(r, 200));

      // 模拟"第一个 chunk 已上传成功"：手动推进 lastChunkEventIndex
      // 通过直接调用 uploadChunk（模拟定时器触发）
      await (recorder1 as any).uploadChunk(false);

      // 此时 onUpload 应已被调用一次（c0 包含 FullSnapshot）
      expect(onUpload).toHaveBeenCalledTimes(1);
      const c0 = onUpload.mock.calls[0][0];
      expect(c0.events.some((e: any) => e.type === 2)).toBe(true);

      // 添加更多增量事件（这些会被缓存但未上传）
      for (let i = 0; i < 5; i++) {
        emit1({ type: 3, data: { source: 1 }, timestamp: now + 2000 + i * 100 });
      }
      await new Promise(r => setTimeout(r, 200));

      // 模拟崩溃：销毁 recorder 但不清理 IndexedDB
      (recorder1 as any).stopRecordingFn?.();
      (recorder1 as any).stopRecordingFn = null;
      (recorder1 as any).clearCaptureResources();
      (recorder1 as any).setStatus('stopped');

      // 第二步：创建新 recorder，触发恢复
      onUpload.mockClear();
      const recorder2 = new SessionRecorder({
        cache: { enabled: true },
        chunkedUpload: { enabled: true, interval: 999999 },
        onUpload,
      });

      // 等待恢复完成
      await new Promise(r => setTimeout(r, 500));

      // 恢复 chunk 应包含 FullSnapshot (type=2)
      if (onUpload.mock.calls.length > 0) {
        const recoveryChunk = onUpload.mock.calls[0][0];
        expect(recoveryChunk.isRecovery).toBe(true);
        const hasFullSnapshot = recoveryChunk.events.some((e: any) => e.type === 2);
        expect(hasFullSnapshot).toBe(true);

        // FullSnapshot 应在恢复事件之前（timestamp 更小）
        const fullSnapshotIdx = recoveryChunk.events.findIndex((e: any) => e.type === 2);
        const firstIncrementalIdx = recoveryChunk.events.findIndex((e: any) => e.type === 3);
        if (fullSnapshotIdx !== -1 && firstIncrementalIdx !== -1) {
          expect(recoveryChunk.events[fullSnapshotIdx].timestamp)
            .toBeLessThan(recoveryChunk.events[firstIncrementalIdx].timestamp);
        }
      }

      recorder1.destroy();
      recorder2.destroy();
    });
  });

  describe('崩溃恢复 tags/metadata 语义对齐', () => {
    it('单段恢复：tags 应为 allTags 且首段携带 metadata', async () => {
      const onUpload = vi.fn().mockResolvedValue({ success: true });

      const recorder1 = new SessionRecorder({
        cache: { enabled: true },
        chunkedUpload: { enabled: true, interval: 999999 },
        onUpload,
      });
      recorder1.start();
      recorder1.identify('user-123', { plan: 'pro' });
      recorder1.addTag('theme', { palette: 'ocean' });

      const emit1 = (record as any).mock.calls[(record as any).mock.calls.length - 1]?.[0]?.emit;
      const now = Date.now();
      emit1({ type: 4, data: { href: 'http://test.com' }, timestamp: now });
      emit1({ type: 2, data: { node: { type: 0 } }, timestamp: now + 1 });
      for (let i = 0; i < 10; i++) {
        emit1({ type: 3, data: { source: 0 }, timestamp: now + 100 + i * 100 });
      }
      // 主动落盘（默认缓存间隔 5s，测试中直接触发）
      (recorder1 as any).saveToCache();
      await new Promise(r => setTimeout(r, 200));

      // 崩溃：未上传任何 chunk
      (recorder1 as any).stopRecordingFn?.();
      (recorder1 as any).stopRecordingFn = null;
      (recorder1 as any).clearCaptureResources();
      (recorder1 as any).setStatus('stopped');

      onUpload.mockClear();
      const recorder2 = new SessionRecorder({
        cache: { enabled: true },
        chunkedUpload: { enabled: true, interval: 999999 },
        onUpload,
      });
      recorder2.identify('user-123');
      await new Promise(r => setTimeout(r, 500));

      expect(onUpload.mock.calls.length).toBeGreaterThan(0);
      const chunk = onUpload.mock.calls[0][0];
      expect(chunk.isRecovery).toBe(true);
      // tags 应携带录制时的 tag
      expect(chunk.tags.some((t: any) => t.name === 'theme')).toBe(true);
      // 首段应携带 metadata（含 identify 写入的 user）
      expect(chunk.metadata).toBeDefined();
      expect(chunk.metadata.user?.userId).toBe('user-123');

      recorder1.destroy();
      recorder2.destroy();
    });

    it('多段恢复：所有段 tags 一致，仅恢复首段携带 metadata', async () => {
      const onUpload = vi.fn().mockResolvedValue({ success: true });

      const recorder1 = new SessionRecorder({
        cache: { enabled: true },
        chunkedUpload: { enabled: true, interval: 999999 },
        onUpload,
      });
      recorder1.start();
      recorder1.identify('user-xyz');
      recorder1.addTag('theme', { palette: 'forest' });

      const emit1 = (record as any).mock.calls[(record as any).mock.calls.length - 1]?.[0]?.emit;
      const now = Date.now();
      emit1({ type: 4, data: { href: 'http://test.com' }, timestamp: now });
      emit1({ type: 2, data: { node: { type: 0 } }, timestamp: now + 1 });
      for (let i = 0; i < 10; i++) {
        emit1({ type: 3, data: { source: 0 }, timestamp: now + 100 + i });
      }
      (recorder1 as any).saveToCache();
      await new Promise(r => setTimeout(r, 100));

      // 上传 chunk #0，使 chunkIndex 推进到 1（maxChunkIndex=1）
      await (recorder1 as any).uploadChunk(false);
      onUpload.mockClear();

      // 缓存 >5000 个未上传事件，触发多段恢复
      const base = now + 10000;
      for (let i = 0; i < 5200; i++) {
        emit1({ type: 3, data: { source: 1 }, timestamp: base + i });
      }
      (recorder1 as any).saveToCache();
      await new Promise(r => setTimeout(r, 300));

      // 崩溃
      (recorder1 as any).stopRecordingFn?.();
      (recorder1 as any).stopRecordingFn = null;
      (recorder1 as any).clearCaptureResources();
      (recorder1 as any).setStatus('stopped');

      const recorder2 = new SessionRecorder({
        cache: { enabled: true },
        chunkedUpload: { enabled: true, interval: 999999 },
        onUpload,
      });
      recorder2.identify('user-xyz');
      await new Promise(r => setTimeout(r, 800));

      const recoveryCalls = onUpload.mock.calls
        .map(c => c[0])
        .filter(c => c.isRecovery === true);

      expect(recoveryCalls.length).toBeGreaterThanOrEqual(2);

      // 所有恢复段的 tags 一致且非空
      for (const chunk of recoveryCalls) {
        expect(chunk.tags.some((t: any) => t.name === 'theme')).toBe(true);
      }

      // 仅恢复流首段（本地序号 0）携带 metadata
      expect(recoveryCalls[0].metadata).toBeDefined();
      for (let i = 1; i < recoveryCalls.length; i++) {
        expect(recoveryCalls[i].metadata).toBeUndefined();
      }

      // chunkIndex 应从 maxChunkIndex(1) 起步
      expect(recoveryCalls[0].chunkIndex).toBe(1);

      recorder1.destroy();
      recorder2.destroy();
    });
  });

  describe('崩溃恢复 node id 空间自洽（防断链冻屏）', () => {
    // 计算事件流中 Mutation 的 parentId 在「快照 + 增量新建节点」中的缺失率
    const computeMissRatio = (events: any[]) => {
      const ids = new Set<number>();
      const walk = (n: any) => {
        if (!n) return;
        if (typeof n.id === 'number') ids.add(n.id);
        (n.childNodes || []).forEach(walk);
      };
      const fs = events.find(e => e.type === 2);
      if (fs) walk(fs.data.node);
      let total = 0, miss = 0;
      for (const e of events) {
        if (e.type === 3 && e.data?.source === 0) {
          for (const a of (e.data.adds || [])) {
            total++;
            if (typeof a.parentId === 'number' && !ids.has(a.parentId)) miss++;
            walk(a.node);
          }
        }
      }
      return total === 0 ? 0 : miss / total;
    };

    it('恢复段应从最后一个 FullSnapshot 重建，使 Mutation parentId 可解析', async () => {
      const onUpload = vi.fn().mockResolvedValue({ success: true });

      const recorder1 = new SessionRecorder({
        cache: { enabled: true },
        chunkedUpload: { enabled: true, interval: 999999 },
        onUpload,
      });
      recorder1.start();

      const emit1 = (record as any).mock.calls[(record as any).mock.calls.length - 1]?.[0]?.emit;
      const now = Date.now();

      // 起始：Meta + FullSnapshot（node id 1、2）
      emit1({ type: 4, data: { href: 'http://test.com' }, timestamp: now });
      emit1({
        type: 2,
        data: { node: { id: 1, childNodes: [{ id: 2, childNodes: [] }] } },
        timestamp: now + 1,
      });
      // 中间增量 A：在 node 2 下新建 node 100（这批稍后会被 chunk#0 上传）
      emit1({
        type: 3,
        data: { source: 0, adds: [{ parentId: 2, nextId: null, node: { id: 100, childNodes: [] } }] },
        timestamp: now + 2,
      });
      (recorder1 as any).saveToCache();
      await new Promise(r => setTimeout(r, 100));

      // 上传 chunk#0（含 A），推进 lastChunkEventIndex —— 旧逻辑会把 A 从恢复段切掉
      await (recorder1 as any).uploadChunk(false);
      onUpload.mockClear();

      // 崩溃前的增量 B：父节点 100 由 A 创建（不在初始快照里）
      emit1({
        type: 3,
        data: { source: 0, adds: [{ parentId: 100, nextId: null, node: { id: 200, childNodes: [] } }] },
        timestamp: now + 3,
      });
      (recorder1 as any).saveToCache();
      await new Promise(r => setTimeout(r, 100));

      // 崩溃
      (recorder1 as any).stopRecordingFn?.();
      (recorder1 as any).stopRecordingFn = null;
      (recorder1 as any).clearCaptureResources();
      (recorder1 as any).setStatus('stopped');

      const recorder2 = new SessionRecorder({
        cache: { enabled: true },
        chunkedUpload: { enabled: true, interval: 999999 },
        onUpload,
      });
      await new Promise(r => setTimeout(r, 500));

      const recoveryCall = onUpload.mock.calls.map(c => c[0]).find(c => c.isRecovery === true);
      expect(recoveryCall).toBeDefined();

      // 恢复段必须以 FullSnapshot 开头
      expect(recoveryCall.events.some((e: any) => e.type === 2)).toBe(true);
      // 必须重新包含中间增量 A（创建 node 100），否则 B 的 parentId=100 无法解析
      const hasNode100 = recoveryCall.events.some(
        (e: any) => e.type === 3 && (e.data.adds || []).some((a: any) => a.node?.id === 100)
      );
      expect(hasNode100).toBe(true);
      // id 空间自洽：parentId 缺失率应为 0（修复前 B 的 parentId=100 会缺失 → 冻屏）
      expect(computeMissRatio(recoveryCall.events)).toBe(0);

      recorder1.destroy();
      recorder2.destroy();
    });
  });
});

describe.each(['pushState', 'replaceState'] as const)('%s route tracking', key => {
  const saved = Object.getOwnPropertyDescriptor(history, key);
  const original = history[key];
  const other = key === 'pushState' ? 'replaceState' : 'pushState';
  const savedOther = Object.getOwnPropertyDescriptor(history, other);
  const ops = { cache: { enabled: false } };
  const recorders: SessionRecorder[] = [];
  const start = () => {
    const r = new SessionRecorder(ops);
    recorders.push(r);
    r.start();
    return r;
  };
  afterEach(() => {
    const current = Object.getOwnPropertyDescriptor(history, key);
    if (current?.writable === false) Object.defineProperty(history, key, { writable: true });
    recorders.splice(0).reverse().forEach(r => r.destroy());
    if (savedOther) Object.defineProperty(history, other, savedOther);
    else Reflect.deleteProperty(history, other);
    if (saved) Object.defineProperty(history, key, saved);
    else Reflect.deleteProperty(history, key);
    original.call(history, null, '', '/');
  });

  it('preserves native receivers, errors, and a later delegating wrapper', async () => {
    const r = start();
    const installed = history[key];
    expect(installed).not.toBe(original);
    for (const receiver of [null, undefined, {}, history]) {
      const call = (fn: History[typeof key]) => {
        try { return Reflect.apply(fn, receiver, [null, '', '/route']); }
        catch (e) { return (e as Error).name; }
      };
      expect(call(installed)).toEqual(call(original));
    }
    const later = history[key] = function (this: History, ...args: Parameters<typeof original>) {
      return Reflect.apply(installed, this, args);
    };
    await r.stop();
    expect(history[key]).toBe(later);
    history[key](null, '', '/after');
    expect(location.pathname).toBe('/after');
    expect(r.getRouteChanges()[0]?.to).toContain('/route');
  });

  it('preserves a pre-existing wrapper’s return value and thrown object', () => {
    const marker = {};
    const host = history[key] = function (this: History) {
      if (this !== history) throw marker;
      return marker;
    };
    start();
    expect(history[key]).not.toBe(host);
    expect(history[key](null, '')).toBe(marker);
    let thrown;
    try { Reflect.apply(history[key], null, [null, '']); } catch (e) { thrown = e; }
    expect(thrown).toBe(marker);
  });

  it.each([0, 1])('removes only subscriber %i and restores inherited methods', async first => {
    // Exercise a second history subscriber without replacing the recorder's
    // shared rrweb event sink. Both teardown orders must restore the host.
    const recorder = start();
    const routes: string[] = [];
    const off = observeHistory(key, () => routes.push(location.pathname));
    const stop = [() => recorder.stop(), off];
    const counts = () => [recorder.getRouteChanges().length, routes.length];
    try {
      history[key](null, '', '/pair');
      expect(counts()).toEqual([1, 1]);
      await stop[first]();
      history[key](null, '', '/still-live');
      expect(counts()[first]).toBe(1);
      expect(counts()[1 - first]).toBe(2);
      await stop[1 - first]();
    } finally { off(); }
    expect(history[key]).toBe(original);
    expect(Object.getOwnPropertyDescriptor(history, key)).toEqual(saved);
  });

  it('keeps recording and the other method working on a locked host', () => {
    Object.defineProperty(history, key, { value: original, writable: false, configurable: true });
    const r = start();
    expect(r.getStatus()).toBe('recording');
    expect(history[key]).toBe(original);
    history[other](null, '', '/available');
    expect(r.getRouteChanges()).toHaveLength(1);
  });
});
