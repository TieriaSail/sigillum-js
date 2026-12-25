import { maxActions, readActions, type EventStream } from './actions';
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

// Shared with ReplayRouter so probing v1 cannot consume a different version
// from the strict reader. Neither helper is part of the package exports.
interface Header { schema?: PropertyDescriptor; marker?: PropertyDescriptor }
export function recordingHeader(data: object): Header | undefined {
  const schema = Object.getOwnPropertyDescriptor(data, 'schemaVersion');
  const marker = Object.getOwnPropertyDescriptor(data, 'sigillum');
  return schema || marker || 'sigillum' in data || 'schemaVersion' in data ? { schema, marker } : undefined;
}

function decodeRecording(data: unknown, mapping: FieldMapping[] | undefined, project: boolean): RecordingRead {
  try {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return fail('Invalid recording');
    const header = recordingHeader(data);
    return header ? readEnvelope(data, header, mapping, project) : readHistorical(data, mapping);
  } catch { return fail('Unreadable recording'); }
}

export function readEnvelope(data: object, header: Header,
  mapping?: FieldMapping[], project = false): RecordingRead {
  if (Array.isArray(data)) return fail('Invalid recording');
  const { schema, marker } = header;
  if (!schema || !('value' in schema)) return fail('Unreadable recording');
  if (!marker || !('value' in marker)) return fail('Invalid recording header');
  const version = schema.value;
  if (marker.value !== true || (version !== 1 && version !== 2)) return fail('Unsupported recording version');
  const source = field(data, 'source');
  if (source !== 'web' && source !== 'miniapp') return fail('Invalid recording source');
  if (!identifier(field(data, 'sdkVersion')) || !counter(field(data, 'exportedAt')))
    return fail('Invalid recording header');
  const payload = field(data, 'recording');
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return fail('Invalid recording payload');
  return version === 2 ? readSegment(data, source, payload, project) : readHistorical(payload, mapping, source);
}

// Field aliases and first-generation action names belong only to historical inputs.
function readHistorical(payload: object, mapping?: FieldMapping[], expected?: SigillumRecordingSource): RecordingRead {
  const recording = mapping?.length ? new FieldMapper(mapping).fromServer(payload) : payload;
  const stream = readStream(recording);
  if (!stream) return fail('Missing events');
  const result = detectStream(recording, stream, false);
  if (!result.source) return fail(result.reason);
  if (result.source === 'miniapp' && (typeof stream.sessionId !== 'string' || !stream.sessionId))
    return fail('Missing action session');
  if (expected && result.source !== expected) return fail('Recording source mismatch');
  return { source: result.source, schemaVersion: expected ? 1 : null, recording };
}

// Keep the event reference and the checked count together through routing.
function readStream(payload: object): EventStream | undefined {
  const events = field(payload, 'events');
  if (!Array.isArray(events)) return;
  const count = field(events, 'length');
  if (!counter(count) || !count) return;
  return { events, count, sessionId: field(payload, 'sessionId') as unknown };
}

function readSegment(header: object, source: SigillumRecordingSource, payload: object, project: boolean): RecordingRead {
  const engine = field(header, 'engine'), version = field(header, 'engineVersion');
  const web = source === 'web';
  const visual = Object.prototype.hasOwnProperty.call(header, 'templateHash') || 'templateHash' in header;
  if (engine !== (web ? 'rrweb' : 'actions') || visual || !identifier(version) ||
      !(web ? /^2(?:[.]\d+){0,2}$/ : /^1(?:[.]\d+){0,2}$/).test(version)) return fail('Unsupported recording engine');
  const policy = field(header, 'policyVersion'), integrity = field(header, 'integrity');
  const index = field(header, 'index'), first = field(header, 'firstSeq'), last = field(header, 'lastSeq');
  if (!identifier(field(header, 'recordingId')) || !identifier(policy) || !counter(index) ||
      !counter(first) || !counter(last) || last < first ||
      (integrity !== 'complete' && integrity !== 'gap')) return fail('Invalid segment header');
  // Each preceding segment contributes at least one event. Actions have an upper bound too.
  if (first < index || (index === 0 && first !== 0)) return fail('Invalid segment offset');
  if (integrity === 'gap') return fail('Recording has a gap');
  const stream = readStream(payload);
  if (!stream || stream.count !== last - first + 1) return fail('Invalid segment range');
  const prop = Object.getOwnPropertyDescriptor(header, 'link');
  let link: RecordingLink | undefined;
  if (prop || 'link' in header) {
    link = readRecordingLink(prop?.value);
    if (!link || policy !== link.policyVersion) return fail('Invalid recording link');
  }
  if (!web) {
    if (first > index * maxActions) return fail('Invalid action offset');
    const recording = readActions(stream);
    if (!recording) return fail('Invalid action projection');
    return { source, schemaVersion: 2, recording, ...(link ? { link } : {}) };
  }
  const { sessionId } = stream;
  if (sessionId !== undefined && (typeof sessionId !== 'string' || !sessionId)) return fail('Invalid Web session');
  const result = detectStream(payload, stream, project);
  if (!result.source) return fail(result.reason);
  if (result.source !== source) return fail('Recording source mismatch');
  return { source, schemaVersion: 2, recording: payload, ...(link ? { link } : {}) };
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
function detectStream(raw: object, stream: EventStream, projection: boolean): DetectResult {
  const { events, count, sessionId } = stream;
  let actions = false;
  const start = field(raw, 'startTime'), end = field(raw, 'endTime');
  const historical = typeof sessionId === 'string' && !!sessionId &&
    Number.isFinite(start) && Number.isFinite(end) && end >= start && field(raw, 'duration') === end - start;
  let webMarker = false, interaction = false;
  let previous = 0;
  for (let i = 0; i < count; i++) {
    const event = field(events, String(i));
    const type = field(event, 'type'), data = field(event, 'data');
    if (i === 0) actions = typeof type === 'string';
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
      if (type === 3) {
        const source = field(data, 'source');
        if (counter(source) && source <= 16) interaction = true;
      }
      if ((type === 4 && (typeof field(data, 'href') === 'string' || historical)) ||
          (type === 2 && Number.isInteger(field(field(data, 'node'), 'id')))) webMarker = true;
    }
  }
  if (actions) return { source: 'miniapp' };
  return webMarker || (projection && interaction) ? { source: 'web' } : { source: null, reason: 'Ambiguous numeric event stream' };
}
