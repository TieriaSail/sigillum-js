import { maxActions, readActions } from './actions';
import { FieldMapper } from '../FieldMapper';
import type { FieldMapping } from '../types';
import { field } from './fields';
import type { DetectResult, SigillumRecordingSource } from '../core/types';
import { counter, identifier, readRecordingLink, type RecordingLink } from './link';

export const RECORDING_ENVELOPE_VERSION = 2;
interface SegmentHeader {
  sigillum: true;
  schemaVersion: 2;
  engineVersion: string;
  sdkVersion: string;
  exportedAt: number;
  recordingId: string;
  policyVersion: string;
  link?: RecordingLink;
  index: number;
  firstSeq: number;
  lastSeq: number;
  integrity: 'complete' | 'gap';
}

type SegmentData = { events: unknown[]; startTime?: number; endTime?: number; duration?: number };
export type RecordingV2 = SegmentHeader & (
  | { source: 'miniapp'; engine: 'actions'; recording: SegmentData & { sessionId: string } }
  | { source: 'web'; engine: 'rrweb'; recording: SegmentData & { sessionId?: string } }
);

export type RecordingRead =
  | { source: SigillumRecordingSource; schemaVersion: number | null; recording: object;
      reason?: undefined; link?: RecordingLink }
  | { source: null; reason: string; recording?: undefined };

const fail = (reason: string): RecordingRead => ({ source: null, reason });

/** Decode once. An explicit but unsupported header must never fall back to heuristics. */
export function readRecording(data: unknown, mapping?: FieldMapping[]): RecordingRead {
  return decodeRecording(data, mapping, false);
}

// Only the isolated projector can consume incremental-only v2 segments.
// This is never a license to hand them to a full player.
export function readForProjection(data: unknown): RecordingRead {
  return decodeRecording(data, undefined, true);
}

function decodeRecording(data: unknown, mapping: FieldMapping[] | undefined, project: boolean): RecordingRead {
  try {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return fail('Invalid recording');
    const h = data as Record<string, unknown>;
    const explicit = 'sigillum' in h || 'schemaVersion' in h;
    const own = (key: string) => {
      const prop = Object.getOwnPropertyDescriptor(h, key);
      return !!prop && 'value' in prop;
    };
    if (explicit && !own('schemaVersion')) return fail('Unreadable recording');
    const version = explicit ? h.schemaVersion : null;
    let link: RecordingLink | undefined;
    if (explicit) {
      if (!['sigillum', 'source', 'sdkVersion', 'exportedAt', 'recording'].every(own))
        return fail('Invalid recording header');
      if (h.sigillum !== true || (version !== 1 && version !== 2)) return fail('Unsupported recording version');
      if (h.source !== 'web' && h.source !== 'miniapp') return fail('Invalid recording source');
      if (!identifier(h.sdkVersion) || !counter(h.exportedAt)) return fail('Invalid recording header');
    }
    const payload = explicit ? h.recording : h;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return fail('Invalid recording payload');
    if (version === 2) {
      if (!['engine', 'engineVersion', 'recordingId', 'policyVersion', 'index',
        'firstSeq', 'lastSeq', 'integrity'].every(own) || ('link' in h && !own('link')))
        return fail('Invalid segment header');
      if (h.engine !== (h.source === 'web' ? 'rrweb' : 'actions') || 'templateHash' in h ||
          !identifier(h.engineVersion) || !(h.source === 'web' ? /^2(?:[.]\d+){0,2}$/ : /^1(?:[.]\d+){0,2}$/)
            .test(h.engineVersion)) return fail('Unsupported recording engine');
      if (!identifier(h.recordingId) || !identifier(h.policyVersion) || !counter(h.index) ||
          !counter(h.firstSeq) || !counter(h.lastSeq) || h.lastSeq < h.firstSeq ||
          (h.integrity !== 'complete' && h.integrity !== 'gap')) return fail('Invalid segment header');
      // Complete streams start at sequence zero. Every preceding segment
      // contributes at least one event, independent of the recording engine.
      if (h.firstSeq < h.index || (h.index === 0 && h.firstSeq !== 0)) return fail('Invalid segment offset');
      if (h.integrity === 'gap') return fail('Recording has a gap');
      const events = Object.getOwnPropertyDescriptor(payload, 'events')?.value;
      if (!Array.isArray(events) || events.length !== h.lastSeq - h.firstSeq + 1) return fail('Invalid segment range');
      if ('link' in h) {
        link = readRecordingLink(h.link);
        if (!link || h.policyVersion !== link.policyVersion) return fail('Invalid recording link');
      }
      if (h.engine === 'actions') {
        // Sequence numbers start at zero and every earlier action segment
        // accounts for at least one and at most maxActions events.
        if (h.firstSeq > h.index * maxActions) return fail('Invalid action offset');
        const recording = readActions(payload, events);
        if (!recording) return fail('Invalid action projection');
        return { source: 'miniapp', schemaVersion: 2, recording, ...(link ? { link } : {}) };
      }
      // In a segment identity tuple, JSON encodes both absent and null as null.
      const sessionId = field(payload, 'sessionId');
      if (sessionId !== undefined && (typeof sessionId !== 'string' || !sessionId))
        return fail('Invalid Web session');
    }
    const recording = version !== 2 && mapping?.length
      ? new FieldMapper(mapping).fromServer(payload) : payload;
    const result = detectStream(recording, project && version === 2 && h.engine === 'rrweb');
    if (!result.source) return fail(result.reason);
    if (result.source === 'miniapp') {
      const sessionId = field(recording, 'sessionId');
      if (typeof sessionId !== 'string' || !sessionId) return fail('Missing action session');
    }
    if (explicit && result.source !== h.source) return fail('Recording source mismatch');
    return { source: result.source, schemaVersion: version as number | null, recording, ...(link ? { link } : {}) };
  } catch { return fail('Unreadable recording'); }
}

const actionTypes = new Set<string>([
  'session_start', 'session_end', 'page_enter', 'page_leave', 'tap',
  'longpress', 'input', 'input_focus', 'input_blur', 'scroll',
  'scroll_depth', 'swipe', 'touch_start', 'touch_move', 'touch_end',
  'drag_start', 'drag_move', 'drag_end', 'app_hide', 'app_show',
  'network_request', 'error', 'custom', 'identify',
]);

// rrweb 2.x asset events accompany a recognized Web recording. An asset
// on its own cannot establish a Web stream or a playable snapshot.
function asset(data: object): boolean {
  if (typeof field(data, 'url') !== 'string') return false;
  const payload = field(data, 'payload'), failed = field(data, 'failed');
  return failed === undefined ? typeof field(payload, 'rr_type') === 'string' :
    payload === undefined && typeof field(failed, 'message') === 'string';
}

// Keep the 2.x public first-event helper separate from strict routing.
function detectStream(raw: object, projection: boolean): DetectResult {
  const events = field(raw, 'events');
  if (!Array.isArray(events) || !events.length) return { source: null, reason: 'Missing events' };
  const actions = typeof field(field(events, '0'), 'type') === 'string';
  const sessionId = field(raw, 'sessionId');
  const start = field(raw, 'startTime'), end = field(raw, 'endTime');
  const historical = typeof sessionId === 'string' && !!sessionId &&
    Number.isFinite(start) && Number.isFinite(end) && end >= start && field(raw, 'duration') === end - start;
  let webMarker = false, interaction = false;
  let previous = 0;
  for (let i = 0; i < events.length; i++) {
    const event = field(events, String(i));
    const type = field(event, 'type'), data = field(event, 'data');
    const timestamp = field(event, 'timestamp');
    if (!counter(timestamp) || timestamp < previous || !data || typeof data !== 'object' || Array.isArray(data)) {
      return { source: null, reason: 'Malformed event' };
    }
    previous = timestamp;
    if (actions) {
      if (!actionTypes.has(type)) return { source: null, reason: 'Unknown or mixed action stream' };
    } else {
      if (!counter(type) || type > 7 || (type === 7 && !asset(data))) {
        return { source: null, reason: 'Unknown or mixed numeric stream' };
      }
      if (type === 3 && counter(field(data, 'source')) && field(data, 'source') <= 16) interaction = true;
      if ((type === 4 && (typeof field(data, 'href') === 'string' || historical)) ||
          (type === 2 && Number.isInteger(field(field(data, 'node'), 'id')))) webMarker = true;
    }
  }
  if (actions) return { source: 'miniapp' };
  return webMarker || (projection && interaction) ? { source: 'web' } : { source: null, reason: 'Ambiguous numeric event stream' };
}
