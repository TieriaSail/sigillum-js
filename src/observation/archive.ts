import { projectionJSON } from './projectionJSON';
import { abortListener, revocableWrite } from './revocableWrite';
import { hasStructureTimeline, projectWebEvent } from '../webAccess';
import type { EventWithTime } from '../types';
import { counter, identifier } from './link';
import type { SegmentStorage } from './journal';

export interface StructureArchiveOptions {
  scope: string;
  identityEpoch: number;
  recordingId: string;
  policyVersion: string;
  persist: boolean;
  /** Use the same revocation signal as the local recorder. */
  signal: AbortSignal;
  storage: SegmentStorage;
}

function field(value: unknown, key: string) {
  if (!value || typeof value !== 'object') return undefined;
  return Object.getOwnPropertyDescriptor(value, key)?.value;
}

// Always project again. Exported objects and persisted bytes are untrusted.
function project(input: unknown, live: () => boolean) {
  if (!live() || field(input, 'sigillum') !== true || field(input, 'schemaVersion') !== 1 ||
      field(input, 'source') !== 'web') return;
  const sdkVersion = field(input, 'sdkVersion'), exportedAt = field(input, 'exportedAt');
  const recording = field(input, 'recording');
  if (!identifier(sdkVersion) || !counter(exportedAt) || field(recording, 'captureMode') !== 'structure') return;
  const raw = field(recording, 'events');
  const sessionId = field(recording, 'sessionId');
  const startTime = field(recording, 'startTime'), endTime = field(recording, 'endTime');
  if (!identifier(sessionId) || !counter(startTime) || !counter(endTime) || endTime < startTime ||
      endTime - startTime > 1800000 || !Array.isArray(raw) || raw.length > 60) return;
  const events: EventWithTime[] = [];
  let remaining = 20000;
  for (let i = 0; i < raw.length; i++) {
    if (!live()) return;
    const result = projectWebEvent(field(raw, String(i)), remaining);
    if (!result) return;
    remaining -= result.nodes;
    events.push(result.event);
  }
  if (!live() || !hasStructureTimeline(events, startTime, endTime)) return;
  return { sigillum: true, schemaVersion: 1, source: 'web', sdkVersion, exportedAt,
    recording: { captureMode: 'structure', sessionId, startTime, endTime, duration: endTime - startTime, events } };
}

const tombstone = '{"deleted":true}';
const limit = 2 * 1024 * 1024;

/** An explicit one-shot local archive. Never invokes the legacy cache or a sender.
 * dispose releases an owner. erase is terminal and returns false on storage failure. */
export function createStructureArchive(options: StructureArchiveOptions) {
  let enabled = false;
  let occupied = false;
  let key = '';
  let policy = '';
  let signal: AbortSignal | undefined;
  let storage: SegmentStorage | undefined;
  const live = () => enabled && signal?.aborted === false;
  // A detached listener may still fire after another owner has reopened this key.
  const listener = abortListener(() => { if (enabled) erase(); });
  function dispose() {
    if (!enabled) return;
    enabled = false;
    listener.detach();
    try { signal?.removeEventListener('abort', listener.notify); } catch { /* already detached */ }
  }
  function matches(data: { key?: unknown; policy?: unknown }) {
    return data?.key === key && data.policy === policy;
  }
  const writes = revocableWrite(removeStored);
  function erase() {
    dispose();
    return writes.erase();
  }
  function removeStored() {
    if (!key || !storage) return false;
    try {
      const raw = storage.read(key);
      if (raw === tombstone) return true;
      if (raw !== null && (raw.length > limit || !matches(JSON.parse(raw)))) return false;
      return storage.replace(key, raw, tombstone) === true;
    } catch { return false; }
  }
  try {
    const scope = field(options, 'scope'), epoch = field(options, 'identityEpoch');
    const recordingId = field(options, 'recordingId'), version = field(options, 'policyVersion');
    signal = field(options, 'signal');
    if (field(options, 'persist') === true && identifier(scope) && counter(epoch) &&
        identifier(recordingId) && identifier(version) && typeof AbortSignal !== 'undefined' &&
        signal instanceof AbortSignal && !signal.aborted) {
      key = projectionJSON(['sigillum-structure-v1', scope, epoch, recordingId]);
      policy = version;
      storage = field(options, 'storage');
      enabled = true;
      signal.addEventListener('abort', listener.notify, { once: true });
      if (signal.aborted) listener.notify();
    }
  } catch { dispose(); }
  return {
    save(snapshot: unknown): boolean {
      try {
        if (!live() || !storage || occupied) return false;
        const prior = storage.read(key);
        if (prior !== null) {
          occupied = true;
          if (prior === tombstone) dispose();
          return false;
        }
        if (!live()) return false;
        const value = project(snapshot, live);
        if (!value) return false;
        const bytes = projectionJSON({ key, policy, value });
        const port = storage;
        if (bytes.length > limit || !live() || !writes.write(() => port.replace(key, null, bytes) === true)) return false;
        occupied = true;
        return live();
      } catch { return false; }
    },
    read() {
      try {
        if (!live() || !storage) return;
        const raw = storage.read(key);
        if (raw === tombstone) { dispose(); return; }
        if (!live() || typeof raw !== 'string' || raw.length > limit) return;
        occupied = true;
        const data = JSON.parse(raw);
        if (!matches(data)) return;
        const value = project(data.value, live);
        if (value && projectionJSON({ key, policy, value }) === raw && live()) return value;
      } catch { /* incomplete or incompatible data */ }
      return undefined;
    },
    erase, dispose,
  };
}
