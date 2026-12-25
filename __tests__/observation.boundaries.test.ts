import { expect, it } from 'vitest';
import { createRecordingIndex, locateFeedback, readLegacyChunks, readRecording, readRecordingLink } from '../src/observation';
import { readForProjection } from '../src/observation/reader';

const tap = { type: 'tap', timestamp: 1, data: {} };
const meta = { type: 4, timestamp: 1, data: { href: 'about:blank' } };
const raw = { sessionId: 'old', events: [tap] };
const segment = { sigillum: true, source: 'miniapp', schemaVersion: 2, sdkVersion: '3.0.0-beta.1',
  exportedAt: 0, recording: raw, engine: 'actions', engineVersion: '1',
  recordingId: 'id', index: 0, firstSeq: 0, lastSeq: 0, integrity: 'complete', policyVersion: 'p' };
const web = { ...segment, source: 'web', engine: 'rrweb', engineVersion: '2', recording: { events: [meta] } };
const row = { sessionId: 'old', cacheChunkIndex: 0, startTime: 0, updatedAt: 2, events: [meta] };

function shorter<T>(items: T[]) {
  return new Proxy(items, { get(target, key) {
    return key === 'length' ? 1 : Reflect.get(target, key);
  } });
}

it('does not promote an unknown version through ordinary reads', () => {
  const input = new Proxy({ ...segment, schemaVersion: 3 }, {
    get(target, key) { return key === 'schemaVersion' ? 2 : Reflect.get(target, key); },
  });
  expect(readRecording(input).source).toBeNull();
});

it('reads a valid header without invoking a get trap', () => {
  let reads = 0;
  const input = new Proxy(segment, { get() { reads++; throw Error('adapter'); } });
  expect(readRecording(input).source).toBe('miniapp');
  expect(reads).toBe(0);
});

it('never downgrades an own version to a raw stream', () => {
  const input = new Proxy({ ...raw, schemaVersion: 3 }, { has: () => false });
  expect(readRecording(input).source).toBeNull();
});

it('does not omit the last action to fit a shorter range', () => {
  const events = shorter([tap, tap]);
  expect(readRecording({ ...segment, recording: { ...raw, events } }).source).toBeNull();
});

it('does not omit the last Web event to fit a shorter range', () => {
  expect(readRecording({ ...web, recording: { events: shorter([meta, meta]) } }).source).toBeNull();
});

it('routes the Web array whose range was checked', () => {
  const recording = new Proxy({ events: [tap] }, {
    getOwnPropertyDescriptor(target, key) {
      if (key === 'events' && reads++ > 0) return { configurable: true, value: [meta] };
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });
  let reads = 0;
  expect(readRecording({ ...web, recording }).source).toBeNull();
  expect(reads).toBe(1);
});

it('does not manufacture a Web interaction from two different source values', () => {
  let reads = 0;
  const data = new Proxy({ source: 17 }, { getOwnPropertyDescriptor(target, key) {
    if (key === 'source' && reads++ > 0) return { configurable: true, value: 1 };
    return Reflect.getOwnPropertyDescriptor(target, key);
  } });
  const recording = { events: [{ type: 3, timestamp: 1, data }] };
  expect(readForProjection({ ...web, recording }).source).toBeNull();
});

it('checks all legacy rows even if length reads hide a foreign session', () => {
  expect(readLegacyChunks(shorter([row, { ...row, sessionId: 'other', cacheChunkIndex: 1 }])).source).toBeNull();
});

it('checks every legacy event even if length reads hide a mixed stream', () => {
  expect(readLegacyChunks([{ ...row, events: shorter([meta, tap]) }]).source).toBeNull();
});

const link = { version: 1, scope: 'demo', identityEpoch: 1, runtimeId: 'rt', sessionId: 's', policyVersion: 'p',
  clockEpoch: 0, clockQuality: 'monotonic', sampleRate: 1, elapsedMs: 1, occurredAtMs: 1 };
const access = { ...link, feedbackAllowed: () => true, recordingAllowed: () => true };
function inherited<T>(key: string, run: () => T): T {
  const old = Object.getOwnPropertyDescriptor(Object.prototype, key);
  try {
    Object.defineProperty(Object.prototype, key, { value: 'inherited', configurable: true });
    return run();
  } finally {
    if (old) Object.defineProperty(Object.prototype, key, old);
    else Reflect.deleteProperty(Object.prototype, key);
  }
}

it('ignores inherited optional ids when validating a link', () => {
  expect(inherited('observedViewId', () => readRecordingLink(link))).toEqual(link);
});

it('requires an own view to begin a recording interval', () => {
  const index = createRecordingIndex({ allowed: () => true, allowExport: () => true });
  index.connect(() => link);
  try {
    expect(inherited('viewId', () => index.begin('r', 0))).toBeUndefined();
  } finally { index.dispose(); }
});

it('does not synthesize feedback from an inherited view', () => {
  const feedback = JSON.stringify({ version: 1, kind: 'feedback', points: [{ id: 'f', link }] });
  expect(inherited('viewId', () => locateFeedback('f', feedback, undefined, access)).state).toBe('invalid');
});

it('does not turn an inherited recording id into an explicit match', () => {
  const start = { ...link, viewId: 'page' }, end = { ...start, elapsedMs: 2, occurredAtMs: 2 };
  const feedback = JSON.stringify({ version: 1, kind: 'feedback', points: [{ id: 'f', link: start }] });
  const recordings = JSON.stringify({ version: 1, kind: 'recordings', gaps: 0,
    intervals: [{ recordingId: 'inherited', start, end, startMs: 0, endMs: 1 }] });
  expect(inherited('recordingId', () => locateFeedback('f', feedback, recordings, access)).state).toBe('unique');
});

it('keeps projection-only fragments separate from complete playback', () => {
  const recording = { events: [{ type: 3, timestamp: 1, data: { source: 1 } }] };
  expect(readRecording({ ...web, recording }).source).toBeNull();
  expect(readForProjection({ ...web, recording }).source).toBe('web');
  expect(readRecording({ ...segment, recording: { ...raw, events: [{ ...tap, data: { text: 'x' } }] } }).source).toBeNull();
});

it('validates action keys and values in the same pass', () => {
  let reads = 0;
  const item = new Proxy({ ...tap, type: 'input' }, {
    getOwnPropertyDescriptor(target, key) {
      if (key === 'type' && reads++ > 0) return { configurable: true, value: 'tap' };
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });
  expect(readRecording({ ...segment, recording: { ...raw, events: [item] } }).source).toBeNull();
});

it('requires the recording id in the interval itself', () => {
  const start = { ...link, viewId: 'page' }, end = { ...start, elapsedMs: 2, occurredAtMs: 2 };
  const feedback = JSON.stringify({ version: 1, kind: 'feedback', points: [{ id: 'f', link: start }] });
  const recordings = JSON.stringify({ version: 1, kind: 'recordings', gaps: 0,
    intervals: [{ start, end, startMs: 0, endMs: 1 }] });
  expect(inherited('recordingId', () => locateFeedback('f', feedback, recordings, access)).state).toBe('invalid');
});

it('rejects an own template marker even if a wrapper hides it from in', () => {
  const input = new Proxy({ ...segment, templateHash: 't' }, {
    has(target, key) { return key !== 'templateHash' && Reflect.has(target, key); },
  });
  expect(readRecording(input).source).toBeNull();
});
