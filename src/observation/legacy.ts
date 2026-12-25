import { counter } from './link';
import { readRecording, type RecordingRead } from './reader';
import { field } from './fields';

/** Read-only import of one already authorized session. Never scans a database,
 * invokes an upload, updates a cursor or removes original cache rows. */
export function readLegacyChunks(input: readonly unknown[]): RecordingRead {
  const invalid = { source: null, reason: 'Incomplete or incompatible Web cache' } as const;
  try {
    if (!Array.isArray(input)) return invalid;
    const length = field(input, 'length');
    if (!counter(length) || !length || length > 4096) return invalid;
    const rows = new Map<number, { events: unknown[]; size: number; start: number }>();
    let sessionId: string | undefined;
    let token: string | undefined;
    let owner: string | undefined;
    let endTime = 0;
    let count = 0;
    const sameOwner = (user: unknown) => {
      const id = field(user, 'userId');
      if (typeof id !== 'string' || !id || (owner !== undefined && id !== owner)) return false;
      owner = id;
      return true;
    };
    for (let i = 0; i < length; i++) {
      const row = field(input, String(i));
      if (!row || typeof row !== 'object' || Array.isArray(row) ||
          'schemaVersion' in row || 'sigillum' in row) return invalid;
      const legacy = length === 1 && !('cacheChunkIndex' in row) && !('sessionId' in row);
      const id = field(row, 'id');
      const key = legacy ? id : field(row, 'sessionId');
      const index = legacy ? 0 : field(row, 'cacheChunkIndex');
      const start = field(row, 'startTime'), updated = field(row, 'updatedAt');
      const events = field(row, 'events');
      if (typeof key !== 'string' || !key || (sessionId !== undefined && sessionId !== key) ||
          !counter(start) || !counter(updated) || updated < start ||
          !counter(index) || index >= length || rows.has(index) || !Array.isArray(events) ||
          (!legacy && id !== undefined && id !== key + ':' + index)) return invalid;
      const guard = field(row, 'recoveryGuard');
      const current = field(guard, 'token');
      if (guard !== undefined && (field(guard, 'sessionId') !== key ||
          typeof current !== 'string' || !/^[a-f0-9]{32}$/.test(current))) return invalid;
      if (i && token !== current) return invalid;
      const user = field(field(row, 'metadata'), 'user');
      if (user !== undefined && !sameOwner(user)) return invalid;
      sessionId = key;
      token = current;
      endTime = Math.max(endTime, updated);
      const size = field(events, 'length');
      if (!counter(size)) return invalid;
      count += size;
      if (count > 50000) return invalid;
      rows.set(index, { events, size, start });
    }
    const startTime = rows.get(0)?.start;
    if (startTime === undefined) return invalid;
    let previous = startTime;
    const events: unknown[] = [];
    for (let i = 0; i < rows.size; i++) {
      const part = rows.get(i);
      // 2.x compensates for paused time on resume. Only the same per-recording
      // guard can establish continuity when that adjusted start has changed.
      if (!part || part.start < previous || (!token && part.start !== startTime)) return invalid;
      previous = part.start;
      for (let j = 0; j < part.size; j++) {
        const event = field(part.events, String(j));
        if (field(event, 'type') === 5) {
          const data = field(event, 'data');
          if (field(data, 'tag') === 'sigillum-identify' && !sameOwner(field(data, 'payload'))) return invalid;
        }
        events.push(event);
      }
    }
    const decoded = readRecording({ sessionId, events, startTime, endTime, duration: endTime - startTime });
    return decoded.source === 'web' ? decoded : invalid;
  } catch { return invalid; }
}
