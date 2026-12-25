import { counter, hasView, identifier, readRecordingLink, type RecordingLink } from './link';
import { continuous, sameSession, type RecordingInterval } from './intervals';

export interface LookupAccess {
  scope: string;
  identityEpoch: number;
  policyVersion: string;
  /** Evaluate current host permission, independently of the imported files. */
  feedbackAllowed(): boolean;
  recordingAllowed(id: string): boolean;
}
type Candidate = { recordingId: string; startMs: number; endMs: number };
export type FeedbackLookup =
  | { state: 'forbidden' | 'invalid' | 'missing' | 'no-feedback' }
  | { state: 'feedback-only' | 'gap'; link: RecordingLink }
  | { state: 'ambiguous' | 'approximate'; link: RecordingLink; candidates: Candidate[] }
  | { state: 'explicit' | 'unique'; link: RecordingLink; recordingId: string;
      seekMs: number; hitMs: number; endMs: number };

// The input is JSON. Only fields present in the imported file are evidence.
function own(row: object, key: string) {
  return Object.getOwnPropertyDescriptor(row, key)?.value;
}

function parse(text: string, kind: string) {
  if (typeof text !== 'string' || text.length > 524288) throw Error();
  const data = JSON.parse(text);
  if (own(data, 'version') !== 1 || own(data, 'kind') !== kind) throw Error();
  return data;
}

function readInterval(raw: RecordingInterval): RecordingInterval {
  const recordingId = own(raw, 'recordingId'), startMs = own(raw, 'startMs'), endMs = own(raw, 'endMs');
  const start = readRecordingLink(own(raw, 'start')), end = readRecordingLink(own(raw, 'end'));
  if (!identifier(recordingId) || !counter(startMs) || !counter(endMs) || endMs <= startMs ||
      !start || !end || !continuous(start, end)) throw Error();
  return { recordingId, start, end, startMs, endMs };
}

/** A local index lookup, never an authorization decision or an instruction to load a URL. */
export function locateFeedback(id: string, feedback: string | undefined, recordings: string | undefined,
  access: LookupAccess): FeedbackLookup {
  const denied = { state: 'forbidden' } as const;
  try {
    if (!identifier(id)) return { state: 'invalid' };
    if (access.feedbackAllowed() !== true) return denied;
    if (feedback === undefined) return { state: 'no-feedback' };
    const points = own(parse(feedback, 'feedback'), 'points');
    if (!Array.isArray(points) || points.length > 128) return { state: 'invalid' };
    const ids = new Set<string>();
    let link: RecordingLink | undefined;
    let target: string | undefined;
    for (const point of points) {
      const origin = readRecordingLink(own(point, 'link'));
      const key = own(point, 'id'), recordingId = own(point, 'recordingId');
      if (!identifier(key) || ids.has(key) || !hasView(origin) ||
          (recordingId !== undefined && !identifier(recordingId))) return { state: 'invalid' };
      ids.add(key);
      if (key === id) { link = origin; target = recordingId; }
    }
    if (!link) return { state: 'missing' };
    const origin = link;
    const sameOwner = () => origin.scope === access.scope && origin.identityEpoch === access.identityEpoch &&
      origin.policyVersion === access.policyVersion;
    if (!sameOwner()) return denied;
    if (recordings === undefined) return { state: 'feedback-only', link };
    const file = parse(recordings, 'recordings');
    const intervals = own(file, 'intervals'), gaps = own(file, 'gaps');
    if (!counter(gaps) || !Array.isArray(intervals) || intervals.length > 128) return { state: 'invalid' };
    const ranges: RecordingInterval[] = [];
    const matches: RecordingInterval[] = [];
    const permitted = (recordingId: string) => access.recordingAllowed(recordingId) === true &&
      sameOwner() && access.feedbackAllowed() === true && sameOwner();
    for (const row of intervals) {
      const range = readInterval(row);
      ranges.push(range);
      const { start, end, recordingId } = range;
      if (!sameSession(start, link) || link.viewId !== start.viewId ||
          link.clockEpoch !== start.clockEpoch || (target && target !== recordingId) ||
          link.elapsedMs < start.elapsedMs || link.elapsedMs >= end.elapsedMs) continue;
      if (!permitted(recordingId)) return denied;
      matches.push(range);
    }
    if (access.feedbackAllowed() !== true || !sameOwner()) return denied;
    if (!matches.length) return { state: 'gap', link };
    // A later host callback can revoke an earlier recording. Check the
    // matched set again before returning any IDs, ranges or seek offsets.
    // Reject the whole lookup: dropping a row could make an overlap look unique.
    for (let i = matches.length - 1; i >= 0; i--) {
      if (!permitted(matches[i].recordingId)) return denied;
    }
    const candidates = matches.map(({ recordingId, startMs, endMs }) => ({ recordingId, startMs, endMs }));
    if (matches.length > 1) return { state: 'ambiguous', candidates, link };
    const { recordingId, start, end, startMs, endMs } = matches[0];
    // Distinct visits can map to the same playback offsets after a recorder
    // restart. Even an explicit ID cannot disambiguate that part of the file.
    const reused = ranges.some(other => other !== matches[0] && other.recordingId === recordingId &&
      other.start.scope === start.scope && other.start.identityEpoch === start.identityEpoch &&
      other.start.policyVersion === start.policyVersion && other.startMs < endMs && startMs < other.endMs);
    // An open or lost range may overlap this otherwise unique candidate.
    const anchors = [link, start, end];
    const origins = anchors.map(p => p.occurredAtMs - p.elapsedMs);
    // Use the session clock's two-second drift bound across all three observations.
    if (reused || gaps > 0 || Math.max(...origins) - Math.min(...origins) > 2000 ||
        anchors.some(p => p.clockQuality !== 'monotonic' || !p.sampleRate || p.sampleRate !== origin.sampleRate) ||
        end.elapsedMs - start.elapsedMs !== endMs - startMs) {
      return { state: 'approximate', candidates, link };
    }
    const hitMs = startMs + (link.elapsedMs - start.elapsedMs);
    return { state: target ? 'explicit' : 'unique', link, recordingId,
      seekMs: Math.max(startMs, hitMs - 5000), hitMs, endMs };
  } catch { return { state: 'invalid' }; }
}
