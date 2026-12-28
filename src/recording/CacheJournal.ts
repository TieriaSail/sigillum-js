import { CacheManager, type CachedChunk } from '../CacheManager';
import {
  claimCache, createRecoveryGuard, forgetDiscard, markDiscard, unconfirmedDeletes,
  type CacheLease, type RecoveryGuard,
} from '../cacheOwnership';
import type { EventWithTime } from '../types';

// The public cache API tolerates missing storage. A recorder needs proof
// that a write was possible before discarding any in-memory events.
export class RecordingCache extends CacheManager {
  claim(id: string): CacheLease {
    const lease = claimCache(id);
    let released = false;
    return {
      ready: Promise.resolve(lease.ready).then(async granted => {
        if (released || !granted || !await this.unusedSession(id) || released) return false;
        unconfirmedDeletes().delete(id);
        return true;
      }),
      release() {
        released = true;
        lease.release();
      },
    };
  }

  // Only use this under the session lease. The public best-effort delete
  // resolves even on an aborted read or write, so verify it independently.
  async discard(id: string, guard?: RecoveryGuard, unbound = false, snapshot?: CachedChunk[]): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
      // A different generation must neither be deleted nor marked as delivered.
      if (!snapshot && guard) {
        const rows = await this.getSessionChunks(id);
        for (const row of rows) {
          const owner = (row as CachedChunk & { recoveryGuard?: RecoveryGuard }).recoveryGuard;
          if (owner?.sessionId !== id || owner.token !== guard.token) return;
        }
        if (rows.length) snapshot = rows;
      }
      if (snapshot || !guard) {
        if (await this.deleteRecording(id, snapshot) === 'changed') return;
      }
      if (await this.unusedSession(id)) {
        if (unconfirmedDeletes().delete(id) && guard) forgetDiscard(guard);
        return;
      }
    }
    unconfirmedDeletes().add(id);
    if (guard?.sessionId === id) markDiscard(guard, unbound);
    throw new Error('Could not confirm recording cache cleanup');
  }

  dispose(writing: Promise<void> | null, switching: Set<Promise<void>>): void {
    const close = () => this.disconnect();
    void Promise.all([this.dbReady, writing, ...switching]).then(close, close);
  }

  override async saveChunk(data: Parameters<CacheManager['saveChunk']>[0]): Promise<void> {
    await super.saveChunk(data);
    // The best-effort public API can skip a write after a version change.
    if (!this.connected) throw new Error('Recording cache unavailable');
    const id = data.sessionId;
    const user = data.metadata?.user?.userId;
    if (!user || !unconfirmedDeletes().has(id)) return;

    // Read back the exact write before allowing recovery of a previously
    // unbound prefix. A failed transaction must not lift the block.
    const rows = await this.getSessionChunks(id);
    const guard = (data as { recoveryGuard?: RecoveryGuard }).recoveryGuard;
    const confirmed = rows.some(row => {
      const saved = (row as { recoveryGuard?: RecoveryGuard }).recoveryGuard;
      return row.cacheChunkIndex === data.cacheChunkIndex && row.metadata?.user?.userId === user &&
        saved?.token === guard?.token && saved?.sessionId === guard?.sessionId;
    });
    if (!confirmed) return;
    unconfirmedDeletes().delete(id);
    if (guard) forgetDiscard(guard);
  }
}

export function discardRecording(
  cache: CacheManager, id: string, guard?: RecoveryGuard, unbound = false, snapshot?: CachedChunk[],
): Promise<void> {
  return cache instanceof RecordingCache ? cache.discard(id, guard, unbound, snapshot) : cache.deleteSession(id);
}

interface Row extends Omit<CachedChunk, 'id'> {
  lastChunkEventIndex: number;
  recoveryGuard?: RecoveryGuard;
}

interface Writer {
  makeRow(index: number, events: EventWithTime[]): Row;
  current(): boolean;
  trim(): void;
  flush(): void;
  error(error: unknown): void;
  offset(): number;
}

// Only a successful write advances cached. The reservation may move ahead
// while IndexedDB is busy, but is never a safe memory trimming boundary.
export class CacheJournal {
  guard?: RecoveryGuard;
  cached = 0;
  cachedUser?: string;
  private cachedConfirmation = 0;
  reserved = 0;
  next = 0;
  stopped = false;
  writing: Promise<void> | null = null;
  private queued = false;

  guardFor(id: string): RecoveryGuard | undefined {
    return this.guard ??= createRecoveryGuard(id);
  }

  save(cache: CacheManager, writer: Writer, events: EventWithTime[], confirmed: number, lease?: CacheLease): void {
    if (this.stopped) return;
    if (this.writing) {
      this.queued = true;
      return;
    }
    const offset = writer.offset();
    const start = this.reserved;
    const delta = events.slice(start - offset);
    if (!delta.length && this.cachedConfirmation >= confirmed) return;
    const end = offset + events.length;
    this.reserved = end;
    const index = this.next++;
    const chunk = writer.makeRow(index, delta);
    // Host metadata is optional but can synchronously invalidate this
    // journal. Never enqueue an obsolete write behind the closing tail.
    if (this.stopped || !writer.current()) return;
    const ready = lease?.ready ?? true;
    const save = (granted: boolean) => {
      if (!granted) return Promise.reject(new Error('Recording cache busy'));
      return cache.saveChunk(chunk);
    };
    const writing = (typeof ready === 'boolean' ? save(ready) : ready.then(save)).then(() => {
      this.cached = end;
      this.cachedConfirmation = chunk.lastChunkEventIndex;
      this.cachedUser = chunk.metadata?.user?.userId;
      if (!this.stopped && writer.current()) writer.trim();
    }).catch(() => {
      if (this.stopped || !writer.current()) return;
      this.reserved = Math.min(this.reserved, start);
      // A queued owner marker may already have reserved a later position.
      if (this.next === index + 1) this.next = index;
    }).finally(() => this.finish(writing, writer));
    this.writing = writing;
  }

  private finish(writing: Promise<void>, writer: Writer): void {
    if (this.writing !== writing) return;
    this.writing = null;
    if (this.queued && writer.current() && !this.stopped) {
      this.queued = false;
      writer.flush();
    }
  }

  // A paused recorder may never emit another event. Bind already persisted
  // anonymous rows in write order, even if the first write is still pending.
  bind(cache: CacheManager, writer: Writer): void {
    if (!this.reserved || this.stopped) return;
    const marker = writer.makeRow(this.next++, []);
    if (this.stopped || !writer.current()) return;
    const writing = Promise.resolve(this.writing).then(async () => {
      const user = marker.metadata?.user;
      if (!this.cached || !user) return;
      try {
        await cache.saveChunk(marker);
      } catch {
        // Optional traits or tags can be uncloneable or exceed the quota.
        // Retry the identity alone before giving up on this cached prefix.
        try {
          await cache.saveChunk({
            ...marker, tags: [],
            metadata: { ...marker.metadata!, user: { userId: user.userId, identifiedAt: user.identifiedAt } },
          });
        } catch (error) {
          // Do not leave an identified recording eligible for anonymous replay.
          // This session has a confirmed write and still holds its cache lease.
          try {
            await discardRecording(cache, marker.sessionId, this.guard, true);
          } catch {
            // The cache remains ineligible for recovery here. Report the
            // original write failure even if the subsequent cleanup failed.
            throw error;
          }
          this.cached = 0;
          if (writer.current() && !this.stopped) {
            this.reserved = writer.offset();
          }
          throw error;
        }
      }
      this.cachedUser = user.userId;
    }).catch(writer.error).finally(() => this.finish(writing, writer));
    this.writing = writing;
  }

  async settle(cache: CacheManager, sessionId: string, delivered: boolean,
    tail: Row | null, start: number, cursor: { confirmed: number; index: number },
    canSave: () => boolean,
  ): Promise<void> {
    if (this.writing) await this.writing;
    if (delivered) {
      if (this.cached || !(cache instanceof RecordingCache)) {
        await discardRecording(cache, sessionId, this.guard);
      }
      return;
    }
    if (!tail || !canSave()) return;
    if (this.cached > start) tail.events = tail.events.slice(this.cached - start);
    // Confirmed events alone cannot acknowledge an unsuccessful final send.
    const checkpoint = cursor.confirmed > 0;
    if (tail.events.length || checkpoint || tail.metadata?.user?.userId !== this.cachedUser) {
      const row = {
        ...tail, lastChunkEventIndex: cursor.confirmed, chunkIndex: cursor.index,
        ...(checkpoint ? { pendingDelivery: 'final' } : {}),
      };
      await cache.saveChunk(row);
    }
  }
}
