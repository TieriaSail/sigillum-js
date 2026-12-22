import { IDBFactory } from 'fake-indexeddb';
import { SessionRecorder } from '../src/SessionRecorder';
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import 'fake-indexeddb/auto';
import { CacheManager } from '../src/CacheManager';
import type { CachedChunk } from '../src/CacheManager';

describe('CacheManager', () => {
  let cache: CacheManager;

  beforeEach(async () => {
    cache = new CacheManager(5);
    await new Promise(r => setTimeout(r, 50));
    await cache.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const makeChunk = (
    sessionId: string,
    cacheChunkIndex: number,
    startTime = 1000,
    updatedAt?: number,
  ): Omit<CachedChunk, 'id'> => ({
    sessionId,
    cacheChunkIndex,
    events: [{ type: 2, data: {}, timestamp: startTime }],
    tags: [{ name: 'test', timestamp: startTime + 100 }],
    startTime,
    url: 'https://example.com',
    userAgent: 'test-agent',
    screenResolution: '1920x1080',
    viewport: { width: 1280, height: 720 },
    updatedAt: updatedAt ?? startTime + 500,
  });

  it('treats a denied storage getter as unavailable', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB')!;
    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true, get() { throw new DOMException('Denied', 'SecurityError'); },
    });
    try {
      const denied = new CacheManager();
      await expect((denied as any).dbReady).resolves.toBe(false);
      await expect(denied.getAll()).resolves.toEqual([]);
      await expect(denied.saveChunk(makeChunk('disabled', 0))).resolves.toBeUndefined();
    } finally { Object.defineProperty(globalThis, 'indexedDB', descriptor); }
  });

  describe('rolling upgrades', () => {
    let old: IDBDatabase;
    let current: CacheManager;
    const put = async (sessionId: string, index = 0) => {
      const tx = old.transaction('recordings', 'readwrite');
      tx.objectStore('recordings').put({
        ...makeChunk(sessionId, index), id: sessionId + ':' + index, updatedAt: Date.now(),
      });
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
    };
    const previousKeys = () => new Promise<IDBValidKey[]>((resolve, reject) => {
      const req = old.transaction('recordings').objectStore('recordings').getAllKeys();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });

    // Await the recorder's own discovery. A second recovery can lose the
    // cache lease to the constructor and return before any upload starts.
    function startRecovery(onUpload: () => Promise<{ success: boolean }>) {
      const recover = vi.spyOn(SessionRecorder.prototype as any, 'recoverCachedRecordings');
      try {
        const recorder = new SessionRecorder({ cache: { enabled: true }, onUpload });
        expect(recover).toHaveBeenCalledOnce();
        return { recorder, ready: recover.mock.results[0].value as Promise<void> };
      } finally { recover.mockRestore(); }
    }

    beforeEach(async () => {
      vi.stubGlobal('indexedDB', new IDBFactory());
      old = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open('session-replay-cache', 2);
        req.onupgradeneeded = () => {
          const store = req.result.createObjectStore('recordings', { keyPath: 'id' });
          store.createIndex('sessionId', 'sessionId');
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      await put('previous');
      current = new CacheManager();
      await (current as any).dbReady;
    });
    afterEach(() => {
      (current as any).disconnect();
      old.close();
      vi.unstubAllGlobals();
    });

    it.each(['previous', 'current'])('keeps a refreshed %s row during expiry', async source => {
      await current.getAll();
      const internal = current as any;
      const db: IDBDatabase = source === 'previous' ? old : internal.db;
      const tx = db.transaction('recordings', 'readwrite');
      tx.objectStore('recordings').put({
        ...makeChunk(source, 0), id: source + ':0', updatedAt: 1,
      });
      await new Promise<void>(resolve => { tx.oncomplete = () => resolve(); });
      const remove = internal.deleteRows.bind(current);
      const intercepted = vi.spyOn(internal, 'deleteRows').mockImplementationOnce(async (...args) => {
        if (source === 'previous') await put(source);
        else await current.saveChunk(makeChunk(source, 0));
        await remove(...args);
      });
      await current.getAll();
      expect(intercepted).toHaveBeenCalledOnce();
      expect(await current.getSessionChunks(source)).toHaveLength(1);
    });

    it.each(['append', 'replace'] as const)('preserves a current writer’s %s during recovery', async mode => {
      await current.deleteSession('previous');
      await current.saveChunk(makeChunk('live', 0));
      const upload = vi.fn(async () => {
        await current.saveChunk(makeChunk('live', mode === 'append' ? 1 : 0, 2000));
        return { success: true };
      });
      const { recorder, ready } = startRecovery(upload);
      try {
        await ready;
        expect(upload).toHaveBeenCalledOnce();
        expect((await current.getSessionChunks('live')).map(row => row.startTime).sort())
          .toEqual(mode === 'append' ? [1000, 2000] : [2000]);
      } finally { recorder.destroy(); }
    });

    it('preserves a same-time binary replacement in the previous cache', async () => {
      const write = async (byte: number) => {
        const tx = old.transaction('recordings', 'readwrite');
        tx.objectStore('recordings').put({
          ...makeChunk('previous', 0), id: 'previous:0', updatedAt: updated,
          events: [{ type: 2, timestamp: 1, data: { bytes: new Uint8Array([byte]).buffer } }],
        });
        await new Promise<void>(resolve => { tx.oncomplete = () => resolve(); });
      };
      const updated = Date.now();
      await write(1);
      const upload = vi.fn(async () => { await write(2); return { success: true }; });
      const { recorder, ready } = startRecovery(upload);
      try {
        await ready;
        expect(upload).toHaveBeenCalledOnce();
        expect(await previousKeys()).toEqual(['previous:0']);
      } finally { recorder.destroy(); }
    });

    it('defers a mismatched cache guard without exposing or deleting the recording', async () => {
      await current.deleteSession('previous');
      const row = { ...makeChunk('guarded', 0),
        recoveryGuard: { sessionId: 'different', token: 'a'.repeat(32) } };
      await current.saveChunk(row);
      const upload = vi.fn().mockResolvedValue({ success: true });
      const { recorder, ready } = startRecovery(upload);
      try {
        await ready;
        expect(upload).not.toHaveBeenCalled();
        expect(await current.getSessionChunks('guarded')).toHaveLength(1);
      } finally { recorder.destroy(); }
    });

    it('keeps newly cached recordings invisible to a previous reader', async () => {
      await current.saveChunk(makeChunk('current', 0));
      expect(await previousKeys()).toEqual(['previous:0']);
      expect((await current.getAll()).map(row => row.sessionId).sort()).toEqual(['current', 'previous']);
      await current.deleteSession('previous');
      expect(await previousKeys()).toEqual([]);
      expect(await current.getSessionChunks('current')).toHaveLength(1);
    });

    it('does not join, upload or delete a session appearing in both databases', async () => {
      await current.saveChunk(makeChunk('overlap', 0));
      await put('overlap', 1);
      await current.deleteSession('previous');
      const upload = vi.fn().mockResolvedValue({ success: true });
      const { recorder, ready } = startRecovery(upload);
      try {
        await ready;
        expect(upload).not.toHaveBeenCalled();
        expect(await current.getSessionChunks('overlap')).toEqual([]);
        await current.deleteSession('overlap');
        expect(await previousKeys()).toEqual(['overlap:1']);
        expect(await current.getAll()).toHaveLength(2);
        await current.clear();
        expect(await previousKeys()).toEqual([]);
        expect(await current.getAll()).toEqual([]);
      } finally { recorder.destroy(); }
    });

    it('honors the source when a chunk key exists in both databases', async () => {
      await current.saveChunk(makeChunk('shared', 0));
      await put('shared');
      await current.deleteChunk('shared:0');
      expect(await previousKeys()).toEqual(['previous:0', 'shared:0']);
      expect(await current.getAll()).toHaveLength(3);
      await current.deleteChunk('previous:0');
      expect(await previousKeys()).toEqual(['shared:0']);
    });

    it.each(['append', 'replace'] as const)('preserves a previous writer’s %s during recovery', async mode => {
      const upload = vi.fn(async () => {
        if (mode === 'append') await put('previous', 1);
        else {
          const tx = old.transaction('recordings', 'readwrite');
          tx.objectStore('recordings').put({
            ...makeChunk('previous', 0), id: 'previous:0', updatedAt: Date.now() + 1,
            metadata: { user: { userId: 'other' } },
          });
          await new Promise<void>(resolve => { tx.oncomplete = () => resolve(); });
        }
        return { success: true };
      });
      const { recorder, ready } = startRecovery(upload);
      try {
        await ready;
        expect(upload).toHaveBeenCalledOnce();
        const rows = await current.getSessionChunks('previous');
        if (mode === 'append') expect(rows.map(r => r.cacheChunkIndex)).toContain(1);
        else expect(rows[0]?.metadata?.user?.userId).toBe('other');
        const next = vi.fn().mockResolvedValue({ success: true });
        (recorder as any).uploadFn = next;
        if (mode === 'replace') recorder.identify('other');
        await (recorder as any).recoverCachedRecordings();
        await vi.waitFor(() => expect(next).toHaveBeenCalledOnce());
        await vi.waitFor(async () => expect(await previousKeys()).toEqual([]));
      } finally { recorder.destroy(); }
    });

    it('can still find the previous store when database enumeration is restricted', async () => {
      vi.spyOn(indexedDB, 'databases').mockRejectedValue(new Error('unavailable'));
      const reader = new CacheManager();
      try {
        expect(await reader.getSessionChunks('previous')).toHaveLength(1);
        await reader.saveChunk(makeChunk('next', 0));
        expect(await previousKeys()).toEqual(['previous:0']);
      } finally { (reader as any).disconnect(); }
    });

    it('defers a combined read if the previous transaction aborts', async () => {
      await current.saveChunk(makeChunk('newer', 0));
      const read = IDBObjectStore.prototype.getAll;
      let aborted = 0;
      const spy = vi.spyOn(IDBObjectStore.prototype, 'getAll').mockImplementation(function (this: IDBObjectStore) {
        const req = read.call(this);
        if (this.transaction.db.name === old.name) {
          req.addEventListener('success', () => { aborted++; this.transaction.abort(); });
        }
        return req;
      });
      try {
        expect(await current.getSessionChunks('newer')).toEqual([]);
        expect(aborted).toBeGreaterThan(0);
      } finally { spy.mockRestore(); }
      expect(await current.getSessionChunks('newer')).toHaveLength(1);
      expect(await previousKeys()).toEqual(['previous:0']);
    });
  });

  it('does not create an old database when enumeration is unavailable', async () => {
    const factory = new IDBFactory();
    vi.stubGlobal('indexedDB', factory);
    const enumerate = factory.databases.bind(factory);
    vi.spyOn(factory, 'databases').mockRejectedValue(new Error('unavailable'));
    const reader = new CacheManager();
    try {
      await reader.saveChunk(makeChunk('new', 0));
      expect(await reader.getSessionChunks('new')).toHaveLength(1);
      expect((await enumerate()).map(db => db.name)).toEqual(['sigillum-js-replay-cache']);
    } finally {
      (reader as any).disconnect();
      vi.unstubAllGlobals();
    }
  });

  describe('interrupted storage', () => {
    it('does not expose results when a successful read subsequently aborts', async () => {
      await cache.saveChunk(makeChunk('partial', 0));
      const original = IDBObjectStore.prototype.getAll;
      const read = vi.spyOn(IDBObjectStore.prototype, 'getAll').mockImplementationOnce(function (this: IDBObjectStore) {
        const request = original.call(this);
        request.addEventListener('success', () => this.transaction.abort());
        return request;
      });
      expect(await cache.getSessionChunks('partial')).toEqual([]);
      expect(read).toHaveBeenCalledOnce();
      expect(await cache.getSessionChunks('partial')).toHaveLength(1);
    });

    it('aborts earlier requests if queuing a later deletion throws', async () => {
      for (let index = 0; index < 3; index++) await cache.saveChunk(makeChunk('batch', index));
      const original = IDBObjectStore.prototype.delete;
      let calls = 0;
      const remove = vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (this: IDBObjectStore, id) {
        if (++calls === 2) throw new DOMException('interrupted', 'InvalidStateError');
        return original.call(this, id);
      });
      await cache.deleteSession('batch');
      expect(calls).toBe(2);
      remove.mockRestore();
      expect(await cache.getSessionChunks('batch')).toHaveLength(3);
      await cache.deleteSession('batch');
      expect(await cache.getSessionChunks('batch')).toHaveLength(0);
    });

    it('does not evict a sole recording chunk because of an empty ownership checkpoint', async () => {
      const saved = Object.getOwnPropertyDescriptor(navigator, 'storage');
      Object.defineProperty(navigator, 'storage', {
        configurable: true, value: { estimate: async () => ({ quota: 1000, usage: 950 }) },
      });
      try {
        await cache.saveChunk(makeChunk('only', 0));
        await (cache as any).cleanupByStorageQuota();
        expect(await cache.getSessionChunks('only')).toHaveLength(1);
        await cache.saveChunk({
          ...makeChunk('only', 1), events: [],
          metadata: { user: { userId: 'first', identifiedAt: Date.now() } },
        } as any);
        await (cache as any).cleanupByStorageQuota();
        expect(await cache.getSessionChunks('only')).toHaveLength(2);
        await new Promise(resolve => setTimeout(resolve, 5));
        await cache.saveChunk(makeChunk('latest', 0));
        await (cache as any).cleanupByStorageQuota();
        expect(await cache.getSessionChunks('only')).toHaveLength(0);
        expect(await cache.getSessionChunks('latest')).toHaveLength(1);
      } finally {
        if (saved) Object.defineProperty(navigator, 'storage', saved);
        else Reflect.deleteProperty(navigator, 'storage');
      }
    });
  });

  describe('legacy migration', () => {
    async function insert(...rows: any[]) {
      const tx = (cache as any).db.transaction(['recordings'], 'readwrite');
      const store = tx.objectStore('recordings');
      for (const row of rows) store.put(row);
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
    }
    const legacy = (id: string) => ({
      ...makeChunk(id, 0), id, sessionId: undefined, updatedAt: Date.now(),
      metadata: { user: { userId: 'previous' } },
    });
    const suffix = ':0';

    it('preserves both rows when a session already has a newer chunk', async () => {
      await insert(legacy('shared'), {
        ...makeChunk('shared', 0), id: 'shared' + suffix, updatedAt: Date.now(),
        metadata: { user: { userId: 'current' } },
      });
      await (cache as any).migrateLegacyData();
      const rows = await (cache as any).getAllInternal();
      expect(rows.map((row: any) => row.metadata.user.userId).sort()).toEqual(['current', 'previous']);
    });

    it('moves nested legacy IDs without deleting either recording', async () => {
      await insert(legacy('key'), legacy('key' + suffix));
      const second = new CacheManager();
      try {
        await Promise.all([(cache as any).migrateLegacyData(), (second as any).dbReady]);
        const rows = await (cache as any).getAllInternal();
        expect(rows.map((row: any) => row.sessionId).sort()).toEqual(['key', 'key' + suffix]);
      } finally { (second as any).disconnect(); }
    });

    it('keeps only the original after a delete abort, then migrates exactly once', async () => {
      await insert(legacy('rollback'));
      const original = IDBObjectStore.prototype.delete;
      const injected = vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementationOnce(function (this: IDBObjectStore, key) {
        const request = original.call(this, key);
        request.addEventListener('success', () => this.transaction.abort());
        return request;
      });
      await (cache as any).migrateLegacyData();
      expect(injected).toHaveBeenCalledOnce();
      expect((await (cache as any).getAllInternal()).map((row: any) => row.id)).toEqual(['rollback']);
      await (cache as any).migrateLegacyData();
      expect((await (cache as any).getAllInternal()).map((row: any) => row.id)).toEqual(['rollback' + suffix]);
    });

    it('rejects a new chunk write targeting a different legacy recording', async () => {
      await insert(legacy('protected' + suffix));
      await expect(cache.saveChunk(makeChunk('protected', 0))).rejects.toThrow();
      const rows = await (cache as any).getAllInternal();
      expect(rows).toHaveLength(1);
      expect(rows[0].metadata.user.userId).toBe('previous');
    });
  });

  it('preserves a previous owner’s recording when an external session ID is reused', async () => {
    const owned = { ...makeChunk('shared', 0), metadata: { user: { userId: 'first' } } };
    await cache.saveChunk(owned as any);
    const send = vi.fn().mockResolvedValue({ success: true });
    const recorder = new SessionRecorder({ cache: { enabled: true }, onUpload: send });
    try {
      recorder.identify('second');
      recorder.setSessionId('shared');
      recorder.start();
      expect(recorder.getStatus()).toBe('recording');
      (recorder as any).saveToCache();
      await (recorder as any).cacheWrite;
      await recorder.stop();
      const rows = await cache.getSessionChunks('shared');
      expect(rows).toHaveLength(1);
      expect(rows[0].metadata?.user?.userId).toBe('first');
      expect(send).toHaveBeenCalledOnce();
      expect(send.mock.calls[0][0].metadata.user.userId).toBe('second');
    } finally {
      recorder.destroy();
    }
  });

  it('closes on database version changes without confirming further writes', async () => {
    const recorder = new SessionRecorder({ cache: { enabled: true } });
    const store = (recorder as any).cacheManager;
    try {
      expect(await store.dbReady).toBe(true);
      const db = store.db;
      const close = vi.spyOn(db, 'close');
      db.dispatchEvent(new IDBVersionChangeEvent('versionchange', { oldVersion: 2, newVersion: 3 }));
      expect(close).toHaveBeenCalledOnce();
      await expect(store.saveChunk(makeChunk('late', 0))).rejects.toThrow('unavailable');
    } finally {
      recorder.destroy();
    }
  });

  it.each(['opening', 'ready'])('releases an IndexedDB connection on recorder destruction while %s', async phase => {
    const recorder = new SessionRecorder({ cache: { enabled: true } });
    const current = (recorder as any).cacheManager;
    const close = vi.spyOn(IDBDatabase.prototype, 'close');
    if (phase === 'ready') await current.dbReady;
    recorder.destroy();
    await current.dbReady;
    await new Promise(ok => setTimeout(ok, 0));
    expect(close).toHaveBeenCalledOnce();
    expect(current.db).toBeNull();
  });

  it('settles a blocked open and closes a late success', async () => {
    const req = {} as any;
    vi.spyOn(indexedDB, 'open').mockReturnValueOnce(req);
    const manager = new CacheManager();
    req.onblocked?.();
    const state = await Promise.race([
      (manager as any).dbReady,
      new Promise(ok => setTimeout(() => ok('timeout'), 50)),
    ]);
    const close = vi.fn();
    req.result = { close };
    req.onsuccess();
    expect(state).toBe(false);
    expect(close).toHaveBeenCalledOnce();
    expect((manager as any).db).toBeNull();
  });

  it('does not delete another session by treating a chunk key as a legacy id', async () => {
    await cache.saveChunk(makeChunk('other', 0));
    const [chunk] = await cache.getSessionChunks('other');
    await cache.delete(chunk.id);
    expect(await cache.getSessionChunks('other')).toHaveLength(1);
  });

  it.each(['cleanup', 'quota', 'getAll'])('protects an active session from %s eviction', async mode => {
    const recorder = new SessionRecorder({ cache: { enabled: false } });
    (recorder as any).cacheManager = cache;
    const previous = Object.getOwnPropertyDescriptor(navigator, 'storage');
    try {
      recorder.start();
      const id = recorder.getSessionId();
      await cache.saveChunk(makeChunk(id, 0));
      await cache.saveChunk(makeChunk(id, 1));
      recorder.pause();
      if (mode === 'quota') {
        Object.defineProperty(navigator, 'storage', {
          configurable: true, value: { estimate: async () => ({ quota: 1000, usage: 950 }) },
        });
        await (cache as any).cleanupByStorageQuota();
      } else if (mode === 'getAll') {
        (cache as any).maxAge = -1;
        expect(await cache.getAll()).toEqual([]);
      } else {
        (cache as any).maxItems = 0;
        await (cache as any).cleanup();
      }
      expect(await cache.getSessionChunks(id)).toHaveLength(2);
      recorder.destroy();
      await (cache as any).cleanup();
      expect(await cache.getSessionChunks(id)).toHaveLength(0);
    } finally {
      recorder.destroy();
      if (previous) Object.defineProperty(navigator, 'storage', previous);
      else Reflect.deleteProperty(navigator, 'storage');
    }
  });


  describe('saveChunk & getSessionChunks', () => {
    it.each(['deleteSession', 'clear'] as const)('settles %s on abort and keeps the entire session for retry', async op => {
      await cache.saveChunk(makeChunk('cancelled', 0));
      await cache.saveChunk(makeChunk('cancelled', 1));
      const method = op === 'clear' ? 'clear' : 'delete';
      const original = IDBObjectStore.prototype[method];
      const injected = vi.spyOn(IDBObjectStore.prototype, method).mockImplementationOnce(
        function (this: IDBObjectStore, ...args: unknown[]) {
          const request = Reflect.apply(original, this, args);
          request.addEventListener('success', () => this.transaction.abort());
          return request;
        },
      );
      const outcome = await Promise.race([
        (op === 'clear' ? cache.clear() : cache.deleteSession('cancelled')).then(() => 'done'),
        new Promise(resolve => setTimeout(() => resolve('pending'), 500)),
      ]);
      expect(injected).toHaveBeenCalled();
      expect(outcome).toBe('done');
      expect(await cache.getSessionChunks('cancelled')).toHaveLength(2);
      await cache.deleteSession('cancelled');
      expect(await cache.getSessionChunks('cancelled')).toEqual([]);
    });

    it('settles a write if the transaction aborts after a successful put', async () => {
      const put = IDBObjectStore.prototype.put;
      const injected = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(function (this: IDBObjectStore, data) {
        const request = put.call(this, data);
        request.addEventListener('success', () => this.transaction.abort());
        return request;
      });
      const outcome = await Promise.race([
        cache.saveChunk(makeChunk('cancelled', 0)).then(() => 'success', () => 'failed'),
        new Promise(resolve => setTimeout(() => resolve('pending'), 500)),
      ]);
      expect(injected).toHaveBeenCalledOnce();
      expect(outcome).toBe('failed');
      expect(await cache.getSessionChunks('cancelled')).toEqual([]);
    });

    it('应保存并读取增量 chunk', async () => {
      await cache.saveChunk(makeChunk('session-1', 0));

      const chunks = await cache.getSessionChunks('session-1');
      expect(chunks).toHaveLength(1);
      expect(chunks[0].sessionId).toBe('session-1');
      expect(chunks[0].cacheChunkIndex).toBe(0);
      expect(chunks[0].id).toBe('session-1:0');
    });

    it('应保存多个 chunk 到同一个 session', async () => {
      await cache.saveChunk(makeChunk('session-1', 0));
      await cache.saveChunk(makeChunk('session-1', 1, 2000));
      await cache.saveChunk(makeChunk('session-1', 2, 3000));

      const chunks = await cache.getSessionChunks('session-1');
      expect(chunks).toHaveLength(3);
    });

    it('不同 session 的 chunk 应独立', async () => {
      await cache.saveChunk(makeChunk('session-1', 0));
      await cache.saveChunk(makeChunk('session-2', 0));

      const chunks1 = await cache.getSessionChunks('session-1');
      const chunks2 = await cache.getSessionChunks('session-2');
      expect(chunks1).toHaveLength(1);
      expect(chunks2).toHaveLength(1);
    });

    it('相同 id 应覆盖而非新增', async () => {
      await cache.saveChunk(makeChunk('session-1', 0));
      await cache.saveChunk({
        ...makeChunk('session-1', 0),
        url: 'https://updated.com',
      });

      const chunks = await cache.getSessionChunks('session-1');
      expect(chunks).toHaveLength(1);
      expect(chunks[0].url).toBe('https://updated.com');
    });
  });

  describe('getAllSessions', () => {
    it('应返回所有不同 sessionId', async () => {
      await cache.saveChunk(makeChunk('session-1', 0));
      await cache.saveChunk(makeChunk('session-1', 1, 2000));
      await cache.saveChunk(makeChunk('session-2', 0));

      const sessions = await cache.getAllSessions();
      expect(sessions).toHaveLength(2);
      const ids = sessions.map(s => s.sessionId).sort();
      expect(ids).toEqual(['session-1', 'session-2']);
    });

    it('无缓存时返回空数组', async () => {
      const sessions = await cache.getAllSessions();
      expect(sessions).toHaveLength(0);
    });
  });

  describe('deleteChunk', () => {
    it('应删除单个 chunk', async () => {
      await cache.saveChunk(makeChunk('session-1', 0));
      await cache.saveChunk(makeChunk('session-1', 1, 2000));

      await cache.deleteChunk('session-1:0');

      const chunks = await cache.getSessionChunks('session-1');
      expect(chunks).toHaveLength(1);
      expect(chunks[0].cacheChunkIndex).toBe(1);
    });

    it('删除不存在的 chunk 不应报错', async () => {
      await expect(cache.deleteChunk('nonexistent:0')).resolves.toBeUndefined();
    });
  });

  describe('deleteSession', () => {
    it('应删除指定 session 的所有 chunk', async () => {
      await cache.saveChunk(makeChunk('session-1', 0));
      await cache.saveChunk(makeChunk('session-1', 1, 2000));
      await cache.saveChunk(makeChunk('session-2', 0));

      await cache.deleteSession('session-1');

      const chunks1 = await cache.getSessionChunks('session-1');
      const chunks2 = await cache.getSessionChunks('session-2');
      expect(chunks1).toHaveLength(0);
      expect(chunks2).toHaveLength(1);
    });
  });

  describe('clear', () => {
    it('应清空所有缓存', async () => {
      await cache.saveChunk(makeChunk('session-1', 0));
      await cache.saveChunk(makeChunk('session-2', 0));

      await cache.clear();

      const sessions = await cache.getAllSessions();
      expect(sessions).toHaveLength(0);
    });
  });

  describe('分段上传进度持久化', () => {
    it('应保存并恢复分段进度字段', async () => {
      await cache.saveChunk({
        ...makeChunk('chunk-session', 0),
        lastChunkEventIndex: 100,
        chunkIndex: 5,
      });

      const chunks = await cache.getSessionChunks('chunk-session');
      expect(chunks).toHaveLength(1);
      expect(chunks[0].lastChunkEventIndex).toBe(100);
      expect(chunks[0].chunkIndex).toBe(5);
    });

    it('未提供分段字段时默认为 undefined', async () => {
      await cache.saveChunk(makeChunk('session-1', 0));

      const chunks = await cache.getSessionChunks('session-1');
      expect(chunks[0].lastChunkEventIndex).toBeUndefined();
      expect(chunks[0].chunkIndex).toBeUndefined();
    });
  });

  describe('IndexedDB 不可用时的降级', () => {
    it('indexedDB undefined 时应优雅降级', async () => {
      const originalIndexedDB = globalThis.indexedDB;
      // @ts-ignore
      delete globalThis.indexedDB;

      const fallbackCache = new CacheManager();

      await expect(
        fallbackCache.saveChunk(makeChunk('s1', 0))
      ).resolves.toBeUndefined();
      const sessions = await fallbackCache.getAllSessions();
      expect(sessions).toEqual([]);
      await expect(fallbackCache.deleteSession('s1')).resolves.toBeUndefined();
      await expect(fallbackCache.clear()).resolves.toBeUndefined();

      globalThis.indexedDB = originalIndexedDB;
    });
  });

  describe('过期清理 (maxAge)', () => {
    it('getAllSessions 应过滤掉超过 maxAge 的条目', async () => {
      const realNow = Date.now();
      const maxAge = 3000;
      const expiredCache = new CacheManager(10, maxAge);
      await new Promise(r => setTimeout(r, 50));
      await expiredCache.clear();

      vi.spyOn(Date, 'now').mockReturnValue(realNow - 5000);
      await expiredCache.saveChunk(makeChunk('old', 0, 100));
      await new Promise(r => setTimeout(r, 30));

      vi.spyOn(Date, 'now').mockReturnValue(realNow);
      await expiredCache.saveChunk(makeChunk('new', 0, 200));
      await new Promise(r => setTimeout(r, 30));

      vi.restoreAllMocks();

      const sessions = await expiredCache.getAllSessions();
      expect(sessions).toHaveLength(1);
      expect(sessions[0].sessionId).toBe('new');
    });

    it('默认 maxAge 为 7 天', async () => {
      const realNow = Date.now();
      const defaultCache = new CacheManager(10);
      await new Promise(r => setTimeout(r, 50));
      await defaultCache.clear();

      vi.spyOn(Date, 'now').mockReturnValue(realNow - 6 * 24 * 60 * 60 * 1000);
      await defaultCache.saveChunk(makeChunk('recent', 0, 100));
      await new Promise(r => setTimeout(r, 30));

      vi.spyOn(Date, 'now').mockReturnValue(realNow - 8 * 24 * 60 * 60 * 1000);
      await defaultCache.saveChunk(makeChunk('old', 0, 200));
      await new Promise(r => setTimeout(r, 30));

      vi.restoreAllMocks();

      const sessions = await defaultCache.getAllSessions();
      expect(sessions).toHaveLength(1);
      expect(sessions[0].sessionId).toBe('recent');
    });

    it('初始化时应执行一次过期清理', async () => {
      const realNow = Date.now();
      const setupCache = new CacheManager(10, 999999999);
      await new Promise(r => setTimeout(r, 50));
      await setupCache.clear();

      vi.spyOn(Date, 'now').mockReturnValue(realNow - 5000);
      await setupCache.saveChunk(makeChunk('expired', 0, 100));
      await new Promise(r => setTimeout(r, 30));

      vi.spyOn(Date, 'now').mockReturnValue(realNow);
      await setupCache.saveChunk(makeChunk('valid', 0, 200));
      await new Promise(r => setTimeout(r, 30));

      vi.restoreAllMocks();

      const strictCache = new CacheManager(10, 2000);
      await new Promise(r => setTimeout(r, 150));

      const sessions = await strictCache.getAllSessions();
      expect(sessions).toHaveLength(1);
      expect(sessions[0].sessionId).toBe('valid');
    });
  });

  describe('条数淘汰', () => {
    it('超过 maxItems 时初始化清理应淘汰最旧的 session', async () => {
      const setupCache = new CacheManager(100);
      await new Promise(r => setTimeout(r, 50));
      await setupCache.clear();

      const now = Date.now();
      await setupCache.saveChunk(makeChunk('s1', 0, 100, now - 3000));
      await setupCache.saveChunk(makeChunk('s2', 0, 200, now - 2000));
      await setupCache.saveChunk(makeChunk('s3', 0, 300, now - 1000));
      await setupCache.saveChunk(makeChunk('s4', 0, 400, now));
      await new Promise(r => setTimeout(r, 50));

      // maxItems=3 的新 cache 初始化时应清理 s1
      const smallCache = new CacheManager(3);
      await new Promise(r => setTimeout(r, 150));

      const sessions = await smallCache.getAllSessions();
      const ids = sessions.map(s => s.sessionId).sort();
      expect(ids).not.toContain('s1');
      expect(sessions.length).toBeLessThanOrEqual(3);
    });
  });

  describe('存储空间预警清理', () => {
    it('navigator.storage.estimate 不可用时不报错', async () => {
      const newCache = new CacheManager(10, 1000);
      await new Promise(r => setTimeout(r, 100));
      await expect(newCache.getAllSessions()).resolves.toBeDefined();
    });

    it('存储使用率低于阈值时不清理', async () => {
      const mockEstimate = vi.fn().mockResolvedValue({
        usage: 100,
        quota: 1000,
      });
      vi.stubGlobal('navigator', {
        ...globalThis.navigator,
        storage: { estimate: mockEstimate },
      });

      const now = Date.now();
      await cache.saveChunk(makeChunk('s1', 0, 100, now));
      await cache.saveChunk(makeChunk('s2', 0, 200, now));

      const newCache = new CacheManager(10);
      await new Promise(r => setTimeout(r, 100));

      const sessions = await newCache.getAllSessions();
      expect(sessions.length).toBe(2);
    });
  });
});
