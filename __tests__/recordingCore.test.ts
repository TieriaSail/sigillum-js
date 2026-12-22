import { afterEach, describe, expect, it, vi } from 'vitest';
import 'fake-indexeddb/auto';
import { CacheManager, type CachedChunk } from '../src/CacheManager';
import { inUse } from '../src/cacheOwnership';
import { RecordingLifecycle } from '../src/recording/Lifecycle';
import { RecordingIdentity, belongsTo } from '../src/recording/Identity';
import { UploadQueue } from '../src/recording/UploadQueue';
import { CacheJournal } from '../src/recording/CacheJournal';
import { recoverRecordings } from '../src/recording/Recovery';
import type { RecordingChunk, SessionMetadata } from '../src/types';

class TestCache extends CacheManager {
  async close(): Promise<void> {
    await this.dbReady;
    this.disconnect();
  }
}
const open = new Set<TestCache>();
function testCache() {
  const cache = new TestCache();
  open.add(cache);
  return cache;
}
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all([...open].map(cache => cache.close()));
  open.clear();
});

const owner = { userId: 'first', identifiedAt: 100 };
const event = { type: 2, timestamp: 10, data: {} };
const metadata: SessionMetadata = {
  title: '', referrer: '', language: '', timezone: '', connectionType: '', connectionEffectiveType: '',
  deviceMemory: 0, hardwareConcurrency: 0, touchSupport: false, devicePixelRatio: 1,
};
const makeRow = (cacheChunkIndex: number, events = [event]) => ({
  sessionId: 'isolated-journal', cacheChunkIndex, startTime: 10, events, tags: [],
  url: '', screenResolution: '', userAgent: '', viewport: { width: 1, height: 1 },
  updatedAt: Date.now(), lastChunkEventIndex: 0,
});

describe('recording core', () => {
  it('drains each setup only once and never restarts a disabled recorder', () => {
    const life = new RecordingLifecycle();
    const run = life.beginSetup();
    const action = vi.fn();
    life.controls!.push(action);
    run();
    run();
    expect(action).toHaveBeenCalledOnce();
    expect(life.transition('recording')).toBe(true);
    expect(life.transition('stopped')).toBe(true);
    expect(life.transition('recording')).toBe(false);
    life.disabled = true;
    life.reset();
    expect(life.transition('recording')).toBe(false);
  });

  it('keeps owner changes separate from metadata already handed to the queue', () => {
    const identity = new RecordingIdentity();
    const context = { live: true, hasDelivery: false, detaching: false };
    identity.begin({ ...metadata });
    expect(identity.change(owner, context)).toBe('bind');
    const outgoing = identity.metadata!;
    expect(identity.change({ ...owner, identifiedAt: 101 }, context)).toBe('update');
    expect(identity.revision).toBe(1);
    expect(outgoing.user).toEqual(owner);
    expect(identity.change({ ...owner, userId: 'second' }, context)).toBe('rotate');
    expect(identity.revision).toBe(2);
    expect(identity.metadata?.user?.userId).toBe('first');
    identity.clearSession();
    identity.begin({ ...metadata });
    expect(identity.metadata?.user?.userId).toBe('second');
    expect(belongsTo([{ metadata: outgoing, events: [] }], identity.current)).toBe(false);
  });

  it('does not confirm a retired queue even when the transport resolves successfully', async () => {
    const queue = new UploadQueue();
    const checkpoint = vi.fn();
    const sent = vi.fn(async () => {
      queue.cancel();
      return { success: true };
    });
    const snapshot = {
      sessionId: 'closing', startTime: 10, endTime: 11, offset: 0, events: [event], tags: [], isFinal: false,
      summary: { totalEvents: 1, clickCount: 0, touchClickCount: 0, inputCount: 0, scrollCount: 0,
        selectionCount: 0, routeChangeCount: 0, routeChanges: [], tagCount: 0, duration: 1, visitedUrls: [] },
    };
    const port = { options: {}, revision: () => 0, disabled: () => false, send: sent, error: vi.fn(), checkpoint };
    expect(await queue.enqueue(snapshot, port)).toBe(false);
    expect(await queue.enqueue(snapshot, port)).toBe(false);
    expect(sent).toHaveBeenCalledOnce();
    expect(checkpoint).not.toHaveBeenCalled();
    expect(queue.confirmed).toBe(0);
    expect(queue.index).toBe(0);
  });

  it('rolls back a rejected reservation and serializes a queued append', async () => {
    const cache = testCache();
    const journal = new CacheJournal();
    const write = vi.spyOn(cache, 'saveChunk').mockRejectedValueOnce(Error('quota')).mockResolvedValue(undefined);
    const trim = vi.fn();
    const writer = {
      makeRow, offset: () => 0, current: () => true, error: vi.fn(), trim,
      flush: () => journal.save(cache, writer, [event, event], 0),
    };
    try {
      journal.save(cache, writer, [event], 0);
      expect(journal.reserved).toBe(1);
      expect(journal.cached).toBe(0);
      journal.save(cache, writer, [event, event], 0);
      expect(write).toHaveBeenCalledOnce();
      while (journal.writing) await journal.writing;
      expect(write.mock.calls.map(([row]) => [row.cacheChunkIndex, row.events.length])).toEqual([[0, 1], [0, 2]]);
      expect(journal.cached).toBe(2);
      expect(trim).toHaveBeenCalledOnce();
    } finally { write.mockRestore(); }
  });

  it('releases recovery ownership and retains the source on an account switch between slices', async () => {
    const cache = testCache();
    const row: CachedChunk = { ...makeRow(0), id: 'isolated-journal:0', metadata: { ...metadata, user: owner },
      events: Array.from({ length: 5001 }, (_, timestamp) => ({ type: 5, data: {}, timestamp })) };
    vi.spyOn(cache, 'getAllSessions').mockResolvedValue([{ ...row }]);
    vi.spyOn(cache, 'getSessionChunks').mockResolvedValue([row]);
    const discard = vi.spyOn(cache, 'deleteSession').mockResolvedValue(undefined);
    const identity = { current: owner.userId, revision: 0 };
    let held = false;
    const send = vi.fn(async (chunk: RecordingChunk) => {
      held = inUse(chunk.sessionId);
      identity.revision++;
      identity.current = 'second';
      return { success: true };
    });
    await recoverRecordings(cache, { identity, options: { maxRetries: 0 }, allowed: () => true, send,
      defer: vi.fn(), error: vi.fn(), log: vi.fn() });
    expect(held).toBe(true);
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0][0].events).toHaveLength(5000);
    expect(identity.current).toBe('second');
    expect(discard).not.toHaveBeenCalled();
    expect(inUse(row.sessionId)).toBe(false);
  });
});
