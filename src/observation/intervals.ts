import { projectionJSON } from './projectionJSON';
import { counter, hasView, identifier, readRecordingLink, type RecordingLink } from './link';

export interface RecordingAccess {
  allowed(): boolean;
  allowExport(): boolean;
}

export interface RecordingInterval {
  recordingId: string;
  start: RecordingLink;
  end: RecordingLink;
  startMs: number;
  endMs: number;
}

export function sameSession(a: RecordingLink, b: RecordingLink) {
  return a.scope === b.scope && a.identityEpoch === b.identityEpoch && a.policyVersion === b.policyVersion &&
    a.runtimeId === b.runtimeId && a.sessionId === b.sessionId;
}

export function continuous(a: RecordingLink, b: RecordingLink) {
  return sameSession(a, b) && hasView(a) && hasView(b) && a.viewId === b.viewId && a.clockEpoch === b.clockEpoch &&
    a.elapsedMs < b.elapsedMs && a.clockQuality !== 'discontinuous' && b.clockQuality !== 'discontinuous';
}

type Start = Pick<RecordingInterval, 'recordingId' | 'start' | 'startMs'>;
type Finish = (range: Start, endMs?: number) => boolean;

function once(finish: (endMs?: number) => boolean) {
  let commit: typeof finish | undefined = finish;
  function close(endMs?: number) {
    const run = commit;
    commit = undefined;
    return run?.(endMs) ?? false;
  }
  return { end: (endMs: number) => close(endMs), gap: () => close() };
}

// Old detach functions and unfinished spans may be kept by the application.
// Sever their link to the index before installing a new reader.
function connection(reset: () => void, finish: Finish) {
  let target: { reset: () => void; finish: Finish } | undefined = { reset, finish };
  function span(range: Start) {
    return once(endMs => target?.finish(range, endMs) ?? false);
  }
  return {
    span,
    detach() { target?.reset(); },
    retire() { target = undefined; },
  };
}

/** One lease per index, without global subscriptions or access to raw recorder events. */
export function createRecordingIndex(access: RecordingAccess) {
  const intervals: RecordingInterval[] = [];
  let read: (() => unknown) | undefined;
  let rights: RecordingAccess | undefined = access;
  let lease: ReturnType<typeof connection> | undefined;
  let owner: RecordingLink | undefined;
  let generation = 0, gaps = 0, pending = 0;
  let closed = false, busy = false;

  function reset() {
    generation++;
    lease?.retire();
    lease = undefined;
    owner = read = undefined;
    intervals.length = gaps = pending = 0;
  }
  function current(exporting = false) {
    if (closed || busy || !read) return;
    const token = generation;
    busy = true;
    function linked() {
      if (generation !== token) return false;
      if (rights?.allowed() !== true) {
        if (generation === token) reset();
        return false;
      }
      return generation === token;
    }
    function permitted() {
      if (!linked()) return false;
      if (!exporting) return true;
      const approved = rights?.allowExport() === true;
      // A callback can revoke the link or replace this lease, even when it denies export.
      return linked() && approved;
    }
    try {
      if (!permitted()) return;
      const link = readRecordingLink(read());
      if (!permitted()) return;
      if (!link || (owner && !sameSession(owner, link))) { reset(); return; }
      owner = link;
      return link;
    } catch { if (generation === token) reset(); return; }
    finally { busy = false; }
  }
  function finish(range: Start, endMs?: number) {
    const token = generation;
    pending--;
    const end = current();
    if (token !== generation) return false;
    if (!end || !counter(endMs) || endMs <= range.startMs || !continuous(range.start, end)) {
      gaps++;
      return false;
    }
    intervals.push({ recordingId: range.recordingId, start: range.start, end, startMs: range.startMs, endMs });
    return true;
  }
  return {
    version: 1 as const,
    connect(snapshot: () => unknown) {
      if (closed || typeof snapshot !== 'function') throw Error('Recording index unavailable');
      reset();
      read = snapshot;
      lease = connection(reset, finish);
      return lease.detach;
    },
    /** Offsets are measured on the recorder playback clock. End before a route, pause or gap. */
    begin(recordingId: string, startMs: number) {
      if (!identifier(recordingId) || !counter(startMs)) return;
      // Dropping a possible overlap invalidates proof that another range is unique.
      if (intervals.length + pending >= 128) { gaps++; return; }
      const active = lease;
      if (!active) return;
      const start = current();
      if (active !== lease) return;
      // A start between views or during a nested read is also a lost range.
      if (!hasView(start)) { gaps++; return; }
      pending++;
      return active.span({ recordingId, start, startMs });
    },
    exportJSON() {
      return current(true) ? projectionJSON({ version: 1, kind: 'recordings', intervals, gaps: gaps + pending }) : undefined;
    },
    dispose() { closed = true; rights = undefined; reset(); },
  };
}
