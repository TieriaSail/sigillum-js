import { counter, identifier, readRecordingLink, type RecordingLink } from './link';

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
  return sameSession(a, b) && !!a.viewId && a.viewId === b.viewId && a.clockEpoch === b.clockEpoch &&
    a.elapsedMs < b.elapsedMs && a.clockQuality !== 'discontinuous' && b.clockQuality !== 'discontinuous';
}

/** One lease per index, without global subscriptions or access to raw recorder events. */
export function createRecordingIndex(access: RecordingAccess) {
  const intervals: RecordingInterval[] = [];
  let read: (() => unknown) | undefined;
  let owner: RecordingLink | undefined;
  let generation = 0, gaps = 0, pending = 0;
  let closed = false, busy = false;

  function reset() {
    generation++;
    owner = read = undefined;
    intervals.length = gaps = pending = 0;
  }
  function current(exporting = false) {
    if (closed || busy || !read) return;
    const token = generation;
    busy = true;
    function linked() {
      if (generation !== token) return false;
      if (access.allowed() !== true) {
        if (generation === token) reset();
        return false;
      }
      return generation === token;
    }
    function permitted() {
      if (!linked()) return false;
      if (!exporting) return true;
      const approved = access.allowExport() === true;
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
  return {
    version: 1 as const,
    connect(snapshot: () => unknown) {
      if (closed || typeof snapshot !== 'function') throw Error('Recording index unavailable');
      reset();
      read = snapshot;
      const token = generation;
      return () => { if (token === generation) reset(); };
    },
    /** Offsets are measured on the recorder playback clock. End before a route, pause or gap. */
    begin(recordingId: string, startMs: number) {
      if (!identifier(recordingId) || !counter(startMs)) return;
      // Dropping a possible overlap invalidates proof that another range is unique.
      if (intervals.length + pending >= 128) { gaps++; return; }
      const start = current();
      if (!start?.viewId) return;
      const token = generation;
      pending++;
      let open = true;
      function finish(endMs?: number) {
        if (!open || generation !== token) return false;
        open = false;
        pending--;
        const end = current();
        if (token !== generation) return false;
        if (!end || !counter(endMs) || endMs <= startMs || !continuous(start!, end)) {
          gaps++;
          return false;
        }
        intervals.push({ recordingId, start: start!, end, startMs, endMs });
        return true;
      }
      return { end: (endMs: number) => finish(endMs), gap: () => finish() };
    },
    exportJSON() {
      return current(true) ? JSON.stringify({ version: 1, kind: 'recordings', intervals, gaps: gaps + pending }) : undefined;
    },
    dispose() { closed = true; reset(); },
  };
}
