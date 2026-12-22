import { DEFAULT_MAX_AGE, type CacheManager } from '../CacheManager';
import { claimCache, forgetDiscard, recoveryDecision, unconfirmedDeletes } from '../cacheOwnership';
import { copyChunk } from '../copyChunk';
import type { EventWithTime, RecordingChunk, TagInfo } from '../types';
import { uploadDecision } from '../uploadResult';
import { discardRecording } from './CacheJournal';
import { belongsTo, type RecordingIdentity } from './Identity';
import { seal, type Transport } from './UploadQueue';

interface RecoveryPort extends Transport {
  allowed(): boolean;
  identity: Pick<RecordingIdentity, 'revision' | 'current'>;
  maxAge?: number;
  defer(): void;
  log(...args: unknown[]): void;
}

// Recovery acquires its own lease. Never borrow the current recording's
// upload index or event window. Recheck ownership before every dispatch.
export async function recoverRecordings(cache: CacheManager, port: RecoveryPort): Promise<void> {
  const sessions = await cache.getAllSessions();
  if (sessions.length === 0) return;

  port.log(`Found ${sessions.length} cached sessions, recovering...`);

  for (const session of sessions) {
    const sessionId = session.sessionId;
    if (!port.allowed()) return;
    if (unconfirmedDeletes().has(sessionId)) continue;
    const lease = claimCache(sessionId);
    try {
      const granted = typeof lease.ready === 'boolean' ? lease.ready : await lease.ready;
      if (!granted || !port.allowed()) continue;
      const rows = await cache.getSessionChunks(sessionId);
      // Cleanup runs concurrently. Recheck retention on every row, including
      // sessions with a fresh tail and expired earlier snapshots.
      const now = Date.now();
      const maxAge = port.maxAge ?? DEFAULT_MAX_AGE;
      const chunks = rows.filter(row => now - row.updatedAt <= maxAge);
      if (!port.allowed()) return;
      // An empty read can also mean a failed transaction. Never delete on it.
      if (!chunks.length) continue;
      // Never combine a conflicting legacy record and a newer stream.
      if (rows.length > 1 && rows.some(row => !row.sessionId && row.id === sessionId)) continue;
      const decision = recoveryDecision(sessionId, rows);
      if (decision.action === 'skip') continue;
      if (decision.action === 'discard' && decision.guard) {
        await discardRecording(cache, sessionId, decision.guard, false, rows);
        forgetDiscard(decision.guard);
        continue;
      }
      if (!belongsTo(rows, port.identity.current)) {
        port.defer();
        continue;
      }
      const identityVersion = port.identity.revision;
      const owner = port.identity.current;
      const stillCurrent = () => port.allowed() && identityVersion === port.identity.revision &&
        owner === port.identity.current;
      const checkpoint = chunks.find(row => 'pendingDelivery' in row);
      const delivery = checkpoint && 'pendingDelivery' in checkpoint ? checkpoint.pendingDelivery : undefined;
      if (delivery && delivery !== 'final') continue;

      chunks.sort((a, b) => a.cacheChunkIndex - b.cacheChunkIndex);

      const allEvents: EventWithTime[] = [];
      const tagCounts = new Map<string, number>();
      const allTags: TagInfo[] = [];
      const sessionStartTime = chunks[0].startTime;
      let latestUpdatedAt = 0;
      const firstChunk = chunks[0];

      for (const cached of chunks) {
        // Chunk indices already order disjoint writes. Different rrweb
        // mutations can have the same type and millisecond timestamp.
        for (const event of cached.events) allEvents.push(event);
        if (cached.tags) {
          // Tags are cumulative snapshots, unlike events. Keep each occurrence
          // within a row, but don't replay that prefix for every subsequent row.
          const occurrences = new Map<string, number>();
          for (const tag of cached.tags) {
            const tagKey = `${tag.timestamp}-${tag.name}`;
            const count = (occurrences.get(tagKey) ?? 0) + 1;
            occurrences.set(tagKey, count);
            if (count > (tagCounts.get(tagKey) ?? 0)) {
              tagCounts.set(tagKey, count);
              allTags.push(tag);
            }
          }
        }
        if (cached.updatedAt > latestUpdatedAt) latestUpdatedAt = cached.updatedAt;
      }

      // The confirmation count is absolute. After eviction it cannot be
      // interpreted as an offset into the surviving events.
      const complete = chunks.every((chunk, i) => (chunk.cacheChunkIndex ?? 0) === i);
      // Legacy rows omit positions. Reject malformed values instead of
      // coercing them to numbers and deleting an unconfirmed recording.
      const validPosition = (value: number | undefined) =>
        value === undefined || (Number.isSafeInteger(value) && value >= 0);
      if (chunks.some(row => !validPosition(row.lastChunkEventIndex) || !validPosition(row.chunkIndex) ||
          !validPosition(row.cacheChunkIndex) || (complete && (row.lastChunkEventIndex ?? 0) > allEvents.length))) {
        port.error(new Error('Invalid recording cache position'));
        continue;
      }
      const maxLastChunkIdx = complete
        ? Math.max(...chunks.map(c => c.lastChunkEventIndex ?? 0)) : 0;
      const pendingEvents = maxLastChunkIdx > 0 ? allEvents.slice(maxLastChunkIdx) : allEvents;

      const emptyFinal = delivery === 'final' && pendingEvents.length === 0;
      if (pendingEvents.length === 0 && !emptyFinal) {
        await discardRecording(cache, sessionId, decision.guard, false, rows);
        port.log('Recovered session (all events already uploaded):', sessionId);
        continue;
      }

      // Rebuild the baseline at the first unconfirmed event. Starting at a
      // later checkout would silently discard unacknowledged events.
      let recoveryEvents = pendingEvents;
      const boundary = maxLastChunkIdx;
      const snapshotLimit = allEvents[boundary]?.type === 4 ? boundary + 1 : boundary;
      const lastFullIdx = allEvents.map(e => e.type).lastIndexOf(2, snapshotLimit);
      if (!emptyFinal && lastFullIdx >= 0) {
        let startIdx = lastFullIdx;
        // 带上紧邻在 FullSnapshot 之前的 Meta 事件（rrweb checkout 会成对产生）
        if (startIdx > 0 && allEvents[startIdx - 1].type === 4) {
          startIdx -= 1;
        }
        const candidate = allEvents.slice(startIdx);
        // 防御性校验：快照 id 空间应能覆盖后续 Mutation 的 parentId（计入增量新建的节点）。
        // 若不自洽（如缓存被部分淘汰出现断层），丢弃快照退化为"仅事件"，由业务靠前序段续播。
        if (recoveryStreamConsistent(candidate)) {
          recoveryEvents = candidate;
        } else {
          port.log('Recovery snapshot id-space inconsistent, dropping snapshot prefix');
        }
      }

      const maxChunkIndex = Math.max(...chunks.map(c => c.chunkIndex ?? 0));
      let recoveryChunkIndex = maxChunkIndex;

      const RECOVERY_CHUNK_SIZE = 5000;
      let allSuccess = true;

      for (let i = 0; i < Math.max(1, recoveryEvents.length); i += RECOVERY_CHUNK_SIZE) {
        if (!stillCurrent()) return;
        const slice = recoveryEvents.slice(i, i + RECOVERY_CHUNK_SIZE);
        const isFinal = i + RECOVERY_CHUNK_SIZE >= recoveryEvents.length;

        const chunk: RecordingChunk = {
          sessionId,
          chunkIndex: recoveryChunkIndex,
          isFinal,
          events: slice,
          startTime: slice[0]?.timestamp ?? sessionStartTime,
          endTime: slice[slice.length - 1]?.timestamp ?? latestUpdatedAt,
          tags: allTags,
          summary: {
            totalEvents: slice.length,
            clickCount: 0, touchClickCount: 0, inputCount: 0, scrollCount: 0, selectionCount: 0,
            routeChangeCount: 0, routeChanges: [],
            tagCount: allTags.length,
            duration: latestUpdatedAt - sessionStartTime,
            visitedUrls: firstChunk.url ? [firstChunk.url] : [],
          },
          metadata: i === 0
            ? chunks.find(c => c.metadata?.user)?.metadata ?? firstChunk.metadata : undefined,
          isRecovery: true,
        };

        // A failed transformation must leave the session available for a
        // later attempt. Never fall back to sending the unprocessed recording.
        const processedChunk = port.options.beforeUpload ? seal(chunk, port.options) : chunk;

        const maxRetries = port.options.maxRetries ?? 3;
        let success = false;
        let retries = 0;

        while (retries <= maxRetries) {
          if (!stillCurrent()) return;
          try {
            const result = await port.send(copyChunk(processedChunk));
            if (!port.allowed()) return;
            const decision = uploadDecision(result);
            if (decision === 'confirmed') {
              success = true;
              break;
            }
            if (decision === 'invalid') port.error(new Error('Invalid upload result'));
            if (decision !== 'retry' || retries >= maxRetries) break;
          } catch (error) {
            port.log(`Recovery chunk upload error (attempt ${retries + 1}):`, error);
            if (retries >= maxRetries) break;
          }
          retries++;
          await new Promise(r => setTimeout(r, Math.min(1000 * Math.pow(2, retries - 1), 10000)));
        }

        if (success) {
          recoveryChunkIndex++;
        } else {
          allSuccess = false;
          port.log('Failed to recover session, will retry next time:', sessionId);
          break;
        }
      }

      if (allSuccess) {
        await discardRecording(cache, sessionId, decision.guard, false, rows);
        port.log('Fully recovered session:', sessionId,
          `(${recoveryEvents.length} events from last FullSnapshot)`);
      }
    } catch (error) {
      port.log('Failed to recover cached session:', error);
    } finally {
      lease.release();
    }
  }
}

/**
 * 递归收集 rrweb 序列化节点树上的所有 node id
 */
function collectNodeIds(node: any, out: Set<number>): void {
  if (!node) return;
  if (typeof node.id === 'number') out.add(node.id);
  const children = node.childNodes;
  if (Array.isArray(children)) {
    for (const child of children) collectNodeIds(child, out);
  }
}

/**
 * 校验恢复事件流的 node id 空间是否自洽：
 * 以首个 FullSnapshot 的 id 集合为起点，按增量 add 逐步扩充，
 * 统计 Mutation 引用的 parentId 命中率。命中率过低说明快照与增量不同源
 * （如缓存断层），不应作为自包含 chunk 上传。
 */
function recoveryStreamConsistent(events: EventWithTime[]): boolean {
  if (!events.some(e => e.type === 2)) return false;
  const ids = new Set<number>();

  let total = 0;
  let miss = 0;
  for (const e of events) {
    if (e.type === 2) {
      ids.clear();
      collectNodeIds((e as any).data?.node, ids);
    }
    if (e.type === 3 && (e as any).data?.source === 0) {
      const adds = (e as any).data.adds;
      if (Array.isArray(adds)) {
        for (const add of adds) {
          total++;
          if (typeof add.parentId === 'number' && !ids.has(add.parentId)) miss++;
          // 该 add 创建的节点（及其子树）此后成为合法父节点
          collectNodeIds(add.node, ids);
        }
      }
    }
  }

  return total === 0 || miss / total < 0.5;
}
