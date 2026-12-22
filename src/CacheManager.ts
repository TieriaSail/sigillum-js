/**
 * IndexedDB 缓存管理器
 * 用于防止页面崩溃/刷新时丢失录制数据
 *
 * 存储模式（v1.4.0+）：
 * 每次 saveToCache 写入一个新的 chunk 条目（增量），而非覆盖一个不断膨胀的大条目。
 * key 格式：{sessionId}:{cacheChunkIndex}
 *
 * 清理策略（按优先级执行）：
 * 1. 过期清理 — 超过 maxAge 的缓存条目自动删除
 * 2. 条数限制 — 超过 maxItems 时淘汰最旧条目
 * 3. 存储空间预警 — 当 IndexedDB 使用量超过配额 80% 时淘汰最旧条目
 */

import type { EventWithTime, TagInfo, SessionMetadata } from './types';

import { evictInactive } from './cacheOwnership';

// Previous Web clients recover every row in their database without checking
// ownership. Keep new writes out of that namespace, including anonymous rows.
const DB_NAME = 'sigillum-js-replay-cache';
const PREVIOUS_DB = 'session-replay-cache';
const DB_VERSION = 2;
const STORE_NAME = 'recordings';
export const DEFAULT_MAX_AGE = 7 * 24 * 60 * 60 * 1000; // 7 days
const STORAGE_USAGE_THRESHOLD = 0.8; // 80%

// IndexedDB uses structured clones. JSON serialization drops undefined
// fields and treats all ArrayBuffers as {}. Keep unfamiliar values on disk
// when equality cannot be established.
function sameStoredValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const kind = Object.prototype.toString.call(a);
  if (kind !== Object.prototype.toString.call(b)) return false;
  if (kind === '[object ArrayBuffer]') {
    const left = new Uint8Array(a as ArrayBuffer);
    const right = new Uint8Array(b as ArrayBuffer);
    return left.length === right.length && left.every((byte, i) => byte === right[i]);
  }
  if (ArrayBuffer.isView(a) && ArrayBuffer.isView(b)) {
    return a.byteOffset === b.byteOffset && a.byteLength === b.byteLength && sameStoredValue(a.buffer, b.buffer);
  }
  if (kind === '[object Date]') return Object.is(Number(a), Number(b));
  if (kind === '[object Array]') {
    if ((a as unknown[]).length !== (b as unknown[]).length) return false;
  } else if (kind !== '[object Object]') return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key =>
    Object.prototype.hasOwnProperty.call(b, key) && sameStoredValue(Reflect.get(a, key), Reflect.get(b, key)));
}

/** 增量缓存 chunk 条目 */
export interface CachedChunk {
  /** 复合 key：{sessionId}:{cacheChunkIndex} */
  id: string;
  sessionId: string;
  cacheChunkIndex: number;
  events: EventWithTime[];
  tags: TagInfo[];
  startTime: number;
  url: string;
  userAgent: string;
  screenResolution: string;
  viewport: { width: number; height: number };
  updatedAt: number;
  /** 已通过分段上传成功的事件截止索引 */
  lastChunkEventIndex?: number;
  /** 下一个待上传的 chunk 序号 */
  chunkIndex?: number;
  /** 会话元数据 */
  metadata?: SessionMetadata;
}

/** 旧版全量缓存格式（v1.3.x 兼容） */
interface LegacyCachedRecording {
  metadata?: CachedChunk['metadata'];
  id: string;
  events: EventWithTime[];
  tags: TagInfo[];
  startTime: number;
  url: string;
  userAgent: string;
  screenResolution: string;
  viewport: { width: number; height: number };
  updatedAt: number;
  lastChunkEventIndex?: number;
  chunkIndex?: number;
}

/**
 * 缓存管理器
 */
export class CacheManager {
  private db: IDBDatabase | null = null;
  private previous: IDBDatabase | null = null;
  private readonly previousRows = new WeakSet<object>();
  protected readonly dbReady: Promise<boolean>;
  private maxItems: number;
  private maxAge: number;

  constructor(maxItems: number = 10, maxAge: number = DEFAULT_MAX_AGE) {
    this.maxItems = maxItems;
    this.maxAge = maxAge;
    // Recovery must not observe a partially migrated store.
    this.dbReady = this.initDB().then(async ready => {
      if (ready) {
        await this.attachPrevious();
        try { await this.migrateLegacyData(); } catch { /* leave unreadable legacy rows intact */ }
      }
      return ready;
    });
    this.dbReady.then(ready => {
      if (ready) void this.cleanup();
    });
  }

  protected disconnect(): void {
    const connections = [this.db, this.previous];
    this.db = this.previous = null;
    for (const db of connections) {
      try { db?.close(); } catch { /* unavailable host */ }
    }
  }

  protected get connected(): boolean {
    return !!this.db;
  }

  // An externally supplied ID can refer to an older recording. A read
  // failure must not be interpreted as permission to replace it.
  protected async unusedSession(id: string): Promise<boolean> {
    if (!await this.dbReady || !this.db) return false;
    if (this.previous) {
      const rows = await this.readRows(this.previous);
      if (!rows || rows.some(row => row.id === id || row.sessionId === id)) return false;
    }
    try {
      const tx = this.db.transaction([STORE_NAME], 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const legacy = store.count(id);
      const chunks = store.index('sessionId').count(id);
      return await new Promise<boolean>(resolve => {
        tx.onabort = tx.onerror = () => resolve(false);
        tx.oncomplete = () => resolve(legacy.result === 0 && chunks.result === 0);
      });
    } catch {
      return false;
    }
  }


  // Attach only an existing store. Do not create, upgrade or copy a previous
  // database: old tabs can still be using it. New installations need no second
  // connection. A failed lookup never redirects new writes to the old store.
  private async attachPrevious(): Promise<void> {
    try {
      if (typeof indexedDB.databases === 'function') {
        const databases = await indexedDB.databases();
        if (!databases.some(item => item.name === PREVIOUS_DB)) return;
      }
    } catch { /* Some hosts restrict enumeration but allow open(). */ }
    if (!this.db) return;
    await new Promise<void>(resolve => {
      try {
        const request = indexedDB.open(PREVIOUS_DB);
        let blocked = false;
        request.onupgradeneeded = () => request.transaction?.abort();
        request.onblocked = () => { blocked = true; resolve(); };
        request.onerror = event => {
          event.preventDefault();
          event.stopPropagation();
          resolve();
        };
        request.onsuccess = () => {
          const db = request.result;
          if (blocked || !this.db || db.version > DB_VERSION || !db.objectStoreNames.contains(STORE_NAME)) {
            db.close();
          } else {
            this.previous = db;
            db.onversionchange = () => this.disconnect();
          }
          resolve();
        };
      } catch { resolve(); }
    });
  }

  private initDB(): Promise<boolean> {
    return new Promise((resolve) => {
      try {
        // Even reading the global can throw in a storage-restricted frame.
        const request = indexedDB.open(DB_NAME, DB_VERSION);

        let blocked = false;
        request.onblocked = () => {
          blocked = true;
          resolve(false);
        };
        request.onerror = () => {
          resolve(false);
        };

        request.onsuccess = () => {
          if (blocked) {
            request.result.close();
            return;
          }
          this.db = request.result;
          this.db.onversionchange = () => this.disconnect();
          resolve(true);
        };

        request.onupgradeneeded = (event) => {
          const db = (event.target as IDBOpenDBRequest).result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
            store.createIndex('sessionId', 'sessionId', { unique: false });
          } else {
            const transaction = (event.target as IDBOpenDBRequest).transaction!;
            const store = transaction.objectStore(STORE_NAME);
            if (!store.indexNames.contains('sessionId')) {
              store.createIndex('sessionId', 'sessionId', { unique: false });
            }
          }
        };
      } catch {
        resolve(false);
      }
    });
  }

  /**
   * 将 v1.3.x 的旧格式数据迁移为增量 chunk 格式
   */
  private async migrateLegacyData(): Promise<void> {
    if (!this.db) return;
    const rows = await this.readRows(this.db);
    if (!rows) return;
    // A legacy ID can itself be the destination key of another legacy ID.
    const ids = rows.filter(row => !row.sessionId && typeof row.id === 'string')
      .map(row => row.id as string).sort((a, b) => b.length - a.length);
    for (const id of ids) await this.moveLegacy(id);
  }

  private moveLegacy(id: string): Promise<void> {
    if (!this.db) return Promise.resolve();
    return new Promise(resolve => {
      try {
        const tx = this.db!.transaction([STORE_NAME], 'readwrite');
        tx.oncomplete = tx.onabort = () => resolve();
        const store = tx.objectStore(STORE_NAME);
        const source = store.get(id);
        const chunks = store.index('sessionId').count(id);
        chunks.onsuccess = () => {
          // Re-read under the write transaction in case another tab migrated
          // or deleted the row. Never merge old data into an existing stream.
          if (!source.result || source.result.sessionId || chunks.result) return;
          const legacy = source.result as LegacyCachedRecording;
          try {
            const chunk: CachedChunk = {
              id: id + ':0', sessionId: id, cacheChunkIndex: 0,
              events: legacy.events || [], tags: legacy.tags || [],
              startTime: legacy.startTime, updatedAt: legacy.updatedAt,
              url: legacy.url, userAgent: legacy.userAgent,
              screenResolution: legacy.screenResolution, viewport: legacy.viewport,
              metadata: legacy.metadata, chunkIndex: legacy.chunkIndex,
              lastChunkEventIndex: legacy.lastChunkEventIndex,
            };
            store.add(chunk);
            store.delete(id);
          } catch { tx.abort(); }
        };
      } catch { resolve(); }
    });
  }

  /**
   * 综合清理：过期 + 条数 + 存储空间
   */
  private async cleanup(): Promise<void> {
    if (!this.db) return;

    try {
      const all = await this.getAllInternal();
      if (all.length === 0) return;

      const now = Date.now();
      const toDelete: string[] = [];

      for (const item of all) {
        if (now - item.updatedAt > this.maxAge) {
          toDelete.push(item.id);
        }
      }

      // 按 session 分组计数
      const remaining = all.filter((item) => !toDelete.includes(item.id));
      const sessionIds = new Set(remaining.map(c => (c as CachedChunk).sessionId || c.id));
      if (sessionIds.size > this.maxItems) {
        const sessionUpdatedAt = new Map<string, number>();
        for (const item of remaining) {
          const sid = (item as CachedChunk).sessionId || item.id;
          const existing = sessionUpdatedAt.get(sid) || 0;
          if (item.updatedAt > existing) sessionUpdatedAt.set(sid, item.updatedAt);
        }
        const sorted = [...sessionUpdatedAt.entries()].sort((a, b) => a[1] - b[1]);
        const excess = sorted.length - this.maxItems;
        const sessionsToDelete = new Set(sorted.slice(0, excess).map(s => s[0]));
        for (const item of remaining) {
          const sid = (item as CachedChunk).sessionId || item.id;
          if (sessionsToDelete.has(sid)) {
            toDelete.push(item.id);
          }
        }
      }

      if (toDelete.length > 0) {
        await evictInactive(all, toDelete, keys => this.deleteRows(all, keys));
      }

      await this.cleanupByStorageQuota();
    } catch {
      // 静默处理
    }
  }

  private async cleanupByStorageQuota(): Promise<void> {
    if (typeof navigator === 'undefined' || !navigator.storage?.estimate) return;

    try {
      const estimate = await navigator.storage.estimate();
      if (!estimate.quota || !estimate.usage) return;

      const usageRatio = estimate.usage / estimate.quota;
      if (usageRatio < STORAGE_USAGE_THRESHOLD) return;

      const all = await this.getAllInternal() as CachedChunk[];
      if (all.length <= 1) return;

      // 按 session 分组，整体删除最旧的 session（避免部分删导致 session 残缺）
      const sessionUpdatedAt = new Map<string, number>();
      for (const item of all) {
        const sid = item.sessionId || item.id;
        const existing = sessionUpdatedAt.get(sid) || 0;
        if (item.updatedAt > existing) sessionUpdatedAt.set(sid, item.updatedAt);
      }

      // An empty ownership or delivery checkpoint must not turn a single
      // recording chunk into a multi-chunk eviction candidate.
      if (sessionUpdatedAt.size === 1 && all.filter(row => row.events?.length).length <= 1) return;
      const sorted = [...sessionUpdatedAt.entries()].sort((a, b) => a[1] - b[1]);
      const sessionsToDelete = new Set(sorted.slice(0, Math.max(1, Math.ceil(sorted.length / 2))).map(s => s[0]));

      const toDelete = all
        .filter(item => sessionsToDelete.has(item.sessionId || item.id))
        .map(item => item.id);
      if (toDelete.length > 0) {
        await evictInactive(all, toDelete, keys => this.deleteRows(all, keys));
      }
    } catch {
      // 静默处理
    }
  }

  private readRows(db: IDBDatabase): Promise<CachedChunk[] | null> {
    return new Promise(resolve => {
      try {
        const tx = db.transaction([STORE_NAME], 'readonly');
        tx.onabort = () => resolve(null);
        const request = tx.objectStore(STORE_NAME).getAll();
        // Request success can still be followed by a transaction abort.
        tx.oncomplete = () => resolve(request.result);
        request.onerror = () => resolve(null);
      } catch { resolve(null); }
    });
  }

  private async getAllInternal(): Promise<CachedChunk[]> {
    if (!this.db) return [];
    const [current, previous] = await Promise.all([
      this.readRows(this.db),
      this.previous ? this.readRows(this.previous) : [],
    ]);
    // A partial result can hide a second owner for the same session.
    if (!current || !previous || !this.db) return [];
    for (const row of previous) this.previousRows.add(row);
    return current.concat(previous);
  }

  private ambiguous(rows: CachedChunk[]): boolean {
    return rows.some(row => this.previousRows.has(row)) &&
      rows.some(row => !this.previousRows.has(row));
  }

  private putInternal(data: CachedChunk): Promise<void> {
    if (!this.db) return Promise.resolve();

    return new Promise<void>((resolve, reject) => {
      try {
        const transaction = this.db!.transaction([STORE_NAME], 'readwrite');
        const store = transaction.objectStore(STORE_NAME);
        const existing = store.get(data.id);
        // The initial lease check cannot cover another context without Web
        // Locks. Check both an existing key and the stream on every append.
        const owner = store.index('sessionId').openCursor(data.sessionId, 'prev');
        owner.onsuccess = () => {
          try {
            const guard = (data as CachedChunk & { recoveryGuard?: unknown }).recoveryGuard;
            if ((existing.result && (existing.result.sessionId !== data.sessionId ||
                !sameStoredValue(existing.result.recoveryGuard, guard))) ||
                (owner.result && !sameStoredValue(owner.result.value.recoveryGuard, guard))) {
              transaction.abort();
              return;
            }
            store.put(data);
          } catch { transaction.abort(); }
        };
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(new Error('IndexedDB put failed'));
        transaction.onabort = () => reject(new Error('IndexedDB put aborted'));
      } catch (e) {
        reject(e);
      }
    });
  }

  // Only the rows that were actually uploaded can be acknowledged. An old
  // tab does not participate in our locks and can append or replace chunks
  // during the callback. Compare and delete in one read/write transaction.
  protected async deleteRecording(id: string, snapshot?: CachedChunk[]): Promise<'changed' | void> {
    if (!snapshot?.length) {
      const rows = await this.getSessionChunks(id);
      if (!rows.some(row => this.previousRows.has(row))) {
        await this.deleteRows(rows, rows.map(row => row.id));
      }
      return;
    }
    // Direct CacheManager users can also change the current store without a lease.
    if (this.ambiguous(snapshot)) return 'changed';
    const db = this.previousRows.has(snapshot[0]) ? this.previous : this.db;
    if (!db) return;
    return new Promise<'changed' | void>(resolve => {
      try {
        const tx = db.transaction([STORE_NAME], 'readwrite');
        let changed = false;
        tx.onabort = () => resolve();
        tx.oncomplete = () => resolve(changed ? 'changed' : undefined);
        const store = tx.objectStore(STORE_NAME);
        const request = store.getAll();
        request.onsuccess = () => {
          try {
            const current = request.result.filter(row => (row.sessionId || row.id) === id);
            if (!current.length) return;
            changed = true;
            if (current.length !== snapshot.length) return;
            for (let i = 0; i < current.length; i++) {
              if (!sameStoredValue(current[i], snapshot[i])) return;
            }
            changed = false;
            for (const row of current) store.delete(row.id);
          } catch { tx.abort(); }
        };
      } catch { resolve(); }
    });
  }

  private async deleteRows(rows: CachedChunk[], ids: string[], explicit = false): Promise<void> {
    const keys = new Set(ids);
    const selected = rows.filter(row => keys.has(row.id));
    if (!this.db || !selected.length || this.ambiguous(selected)) return;
    const db = this.previousRows.has(selected[0]) ? this.previous : this.db;
    if (!db) return;

    return new Promise<void>((resolve) => {
      try {
        const transaction = db.transaction([STORE_NAME], 'readwrite');
        const store = transaction.objectStore(STORE_NAME);
        transaction.oncomplete = transaction.onabort = () => resolve();
        try {
          // The retention scan predates the lease. A previous tab or a
          // direct writer may already have refreshed one of these keys.
          for (const row of selected) {
            if (explicit) {
              store.delete(row.id);
              continue;
            }
            const read = store.get(row.id);
            read.onsuccess = () => {
              try {
                if (!read.result) return;
                if (!sameStoredValue(read.result, row)) {
                  transaction.abort();
                  return;
                }
                store.delete(row.id);
              } catch { transaction.abort(); }
            };
          }
        } catch {
          // A synchronous failure does not automatically roll back prior deletes.
          transaction.abort();
        }
      } catch {
        resolve();
      }
    });
  }

  // ==================== 公开 API ====================

  /**
   * 保存增量 chunk
   */
  async saveChunk(data: Omit<CachedChunk, 'id'>): Promise<void> {
    const ready = await this.dbReady;
    if (!ready || !this.db) return;

    const chunk: CachedChunk = {
      ...data,
      id: `${data.sessionId}:${data.cacheChunkIndex}`,
      updatedAt: Date.now(),
    };

    await this.putInternal(chunk);
  }

  /**
   * 获取所有不同 sessionId 的列表
   */
  async getAllSessions(): Promise<{ sessionId: string; updatedAt: number }[]> {
    const ready = await this.dbReady;
    if (!ready || !this.db) return [];

    const all = await this.getAllInternal() as CachedChunk[];
    const now = Date.now();
    const sessionMap = new Map<string, number>();

    for (const item of all) {
      if (now - item.updatedAt > this.maxAge) continue;
      const sid = item.sessionId || item.id;
      const existing = sessionMap.get(sid) || 0;
      if (item.updatedAt > existing) sessionMap.set(sid, item.updatedAt);
    }

    return [...sessionMap.entries()].map(([sessionId, updatedAt]) => ({ sessionId, updatedAt }));
  }

  /**
   * 获取指定 session 的所有缓存 chunk
   */
  async getSessionChunks(sessionId: string): Promise<CachedChunk[]> {
    const ready = await this.dbReady;
    if (!ready || !this.db) return [];

    const all = await this.getAllInternal() as CachedChunk[];
    const rows = all.filter(item =>
      (item.sessionId === sessionId) ||
      (!item.sessionId && item.id === sessionId)
    );
    // An old tab may reuse an ID after the new recorder started.
    return this.ambiguous(rows) ? [] : rows;
  }

  /**
   * 删除单个 chunk 条目
   */
  async deleteChunk(id: string): Promise<void> {
    const ready = await this.dbReady;
    if (!ready || !this.db) return;
    await this.deleteRows(await this.getAllInternal(), [id], true);
  }

  /**
   * 删除指定 session 的所有缓存 chunk
   */
  async deleteSession(sessionId: string): Promise<void> {
    const ready = await this.dbReady;
    if (!ready || !this.db) return;

    const chunks = await this.getSessionChunks(sessionId);
    const ids = chunks.map(c => c.id);
    await this.deleteRows(chunks, ids, true);
  }

  /**
   * 获取所有缓存条目（兼容旧 API）
   */
  async getAll(): Promise<CachedChunk[]> {
    const ready = await this.dbReady;
    if (!ready || !this.db) return [];

    const all = await this.getAllInternal() as CachedChunk[];
    if (all.length === 0) return [];

    const now = Date.now();
    const valid: CachedChunk[] = [];
    const expired: string[] = [];

    for (const item of all) {
      if (now - item.updatedAt > this.maxAge) {
        expired.push(item.id);
      } else {
        valid.push(item);
      }
    }

    if (expired.length > 0) {
      await evictInactive(all, expired, keys => this.deleteRows(all, keys));
    }

    return valid;
  }

  /**
   * @deprecated Use deleteSession instead
   */
  async delete(sessionId: string): Promise<void> {
    return this.deleteSession(sessionId);
  }

  /**
   * 清空所有缓存
   */
  async clear(): Promise<void> {
    const ready = await this.dbReady;
    if (!ready || !this.db) return;

    await Promise.all([this.db, this.previous].map(db => {
      if (!db) return;
      return this.clearStore(db);
    }));
  }

  private clearStore(db: IDBDatabase): Promise<void> {
    return new Promise<void>((resolve) => {
      try {
        const transaction = db.transaction([STORE_NAME], 'readwrite');
        const store = transaction.objectStore(STORE_NAME);
        store.clear();
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => resolve();
        transaction.onabort = () => resolve();
      } catch {
        resolve();
      }
    });
  }
}
