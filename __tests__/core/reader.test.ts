import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { readRecording, readRecordingLink } from '../../src/observation';

const vectors = JSON.parse(readFileSync('contracts/examples.json', 'utf8'));
const link = vectors.valid[0];
const raw = { sessionId: 'old', events: [{ type: 'tap', timestamp: 0, data: {} }] };
const legacy = { sigillum: true, source: 'miniapp', schemaVersion: 1, sdkVersion: '2.1.0-beta.5',
  exportedAt: 0, recording: raw };
const envelope = { ...legacy, schemaVersion: 2, engine: 'actions', engineVersion: '1',
  recordingId: 'id', index: 0, firstSeq: 0, lastSeq: 0, integrity: 'complete', policyVersion: 'p-1', link };

it('projects the same isolated v1 vectors without loading a logger', () => {
  for (const v of vectors.valid) expect(readRecordingLink(v)).toBeDefined();
  for (const v of vectors.invalid) expect(readRecordingLink(v)).toBeUndefined();
  expect(readRecordingLink(vectors.valid[1])).toEqual(link);
  expect(readRecordingLink(Object.create(link))).toBeUndefined();
  expect(readRecordingLink({ ...link, actionId: undefined })).toBeUndefined();
});

it('keeps historical payloads read-only, including field aliases', () => {
  const web = Object.freeze({ items: [{ type: 4, timestamp: 1, data: { href: 'about:blank' } }] });
  for (const data of [web, { ...legacy, source: 'web', recording: web }]) {
    expect(readRecording(data, [['events', 'items']])).toMatchObject({
      source: 'web', recording: { events: web.items },
    });
  }
  for (const data of [raw, legacy, envelope]) {
    expect(readRecording(data)).toMatchObject({ source: 'miniapp', recording: raw });
  }
  expect(readRecording(envelope)).toMatchObject({ link });
  expect(readRecording(raw)).not.toHaveProperty('link');
});

it('never falls back from invalid version, source, engine, binding or segment', () => {
  for (const change of [{ source: 'web' }, { schemaVersion: 3 }, { engine: 'visual' },
    { templateHash: 't' }, { index: -1 }, { lastSeq: 3 }, { integrity: 'gap' },
    { link: { ...link, version: 2 } }, { policyVersion: 'other' }]) {
    expect(readRecording({ ...envelope, ...change, events: raw.events })).toMatchObject({
      source: null, reason: expect.any(String),
    });
  }
  expect(readRecording({ get schemaVersion() { throw Error('PRIVATE'); } })).toEqual({
    source: null, reason: 'Unreadable recording',
  });
});

it('rejects unsupported engine majors and a missing old action session before rendering', () => {
  expect(readRecording({ ...envelope, engineVersion: '99' }).source).toBeNull();
  expect(readRecording({ events: raw.events }).source).toBeNull();
});

it('rejects inherited envelope data and does not route action v2 fields outside the projected format', () => {
  expect(readRecording(Object.create(envelope)).source).toBeNull();
  for (const event of [{ type: 'tap', timestamp: 0, data: { value: 'PRIVATE' } },
    { type: 'input', timestamp: 0, data: {} }]) {
    expect(readRecording({ ...envelope, recording: { ...raw, events: [event] } }).source).toBeNull();
  }
});


it('does not trust partially inherited v2 headers or action metadata', () => {
  const copy = { ...envelope } as any;
  delete copy.engine;
  expect(readRecording(Object.assign(Object.create({ engine: 'actions' }), copy)).source).toBeNull();
  const privateData = { ...raw, events: [{ type: 'tap', data: {}, timestamp: 1, text: 'PRIVATE' }] };
  expect(readRecording({ ...envelope, recording: privateData }).source).toBeNull();
});

it('does not send unidentified numeric events to rrweb', () => {
  expect(readRecording({ sessionId: 'old', events: [{ type: 1 }] }).source).toBeNull();
  expect(readRecording({ sessionId: 'old', events: [{ type: 4, data: {}, timestamp: 0 }] }).source).toBeNull();
});

it('rejects mixed and unknown action streams', () => {
  const tap = { type: 'tap', timestamp: 0, data: {} };
  expect(readRecording({ sessionId: 'old', events: [tap, { ...tap, type: 2 }] }).source).toBeNull();
  expect(readRecording({ sessionId: 'old', events: [{ ...tap, type: 'other' }] }).source).toBeNull();
});

it('requires an own action session and rejects accessor data before routing v2', () => {
  let reads = 0;
  const getter = () => { reads++; return raw.events; };
  for (const recording of [
    { ...raw, sessionId: 'not an opaque identifier' },
    Object.assign(Object.create({ sessionId: 'old' }), { events: raw.events }),
    Object.defineProperty({ sessionId: 'old' }, 'events', { get: getter }),
    { ...raw, events: Object.defineProperty([], '0', { get() { reads++; return raw.events[0]; } }) },
  ]) expect(readRecording({ ...envelope, recording }).source).toBeNull();
  expect(reads).toBe(0);
});

it('only hands projected action fields to the v2 player, even after the input changes', () => {
  const data = Object.create({ text: 'PRIVATE' });
  const recording = { ...raw, events: [{ type: 'tap', timestamp: 1, data }],
    metadata: { platform: 'PRIVATE' } };
  const decoded = readRecording({ ...envelope, recording });
  expect(decoded.source).toBe('miniapp');
  recording.events[0].type = 'input';
  expect(decoded.recording).not.toHaveProperty('metadata');
  expect(decoded.recording).toMatchObject({ events: [{ type: 'tap' }] });
  expect(decoded.recording).not.toHaveProperty('events.0.data.text');
});

it('recognizes rrweb 2 asset records only within an identifiable Web stream', () => {
  const meta = { type: 4, timestamp: 1, data: { href: 'about:blank' } };
  const asset = { type: 7, timestamp: 2, data: { url: 'about:blank', payload: { rr_type: 'CssText', cssTexts: [] } } };
  const missed = { type: 7, timestamp: 3, data: { url: 'about:blank', failed: { message: 'offline' } } };
  const recording = { events: [meta, asset, missed] };
  expect(readRecording(recording).source).toBe('web');
  expect(readRecording({ ...legacy, source: 'web', recording }).source).toBe('web');
  expect(readRecording({ ...envelope, source: 'web', engine: 'rrweb', engineVersion: '2.0.1',
    lastSeq: 2, recording }).source).toBe('web');
  expect(readRecording({ events: [asset] }).source).toBeNull();
  for (const extra of [{ ...asset, data: {} }, { ...asset, type: 8 }]) {
    expect(readRecording({ events: [meta, extra] }).source).toBeNull();
  }
});

it('refuses impossible v2 action offsets while allowing an independently read later segment', () => {
  for (const [index, firstSeq] of [[0, 1], [2, 1], [1, 201]]) {
    expect(readRecording({ ...envelope, index, firstSeq, lastSeq: firstSeq }).source).toBeNull();
  }
  expect(readRecording({ ...envelope, index: 1, firstSeq: 200, lastSeq: 200 }).source).toBe('miniapp');
});

it('does not execute getters or custom iterators while identifying unmapped event data', () => {
  let reads = 0;
  const meta = { type: 4, timestamp: 1, data: { href: 'about:blank' } };
  const array = [meta, { ...meta, type: 99 }];
  Object.defineProperty(array, Symbol.iterator, { value: function* () { reads++; yield meta; } });
  for (const events of [
    [Object.create(meta)], array,
    [Object.defineProperty({ ...meta }, 'type', { get() { reads++; return 4; } })],
    [Object.defineProperty({ ...meta }, 'data', { get() { reads++; return meta.data; } })],
    Object.defineProperty([], '0', { get() { reads++; return meta; } }),
  ]) expect(readRecording({ events }).source).toBeNull();
  expect(reads).toBe(0);
});

it('rejects impossible Web segment offsets without applying the action size limit', () => {
  const web = { ...envelope, source: 'web', engine: 'rrweb', engineVersion: '2',
    recording: { events: [{ type: 4, timestamp: 1, data: { href: 'about:blank' } }] } };
  for (const [index, firstSeq] of [[0, 1], [3, 2]]) {
    expect(readRecording({ ...web, index, firstSeq, lastSeq: firstSeq }).source).toBeNull();
  }
  expect(readRecording({ ...web, index: 1, firstSeq: 300, lastSeq: 300 }).source).toBe('web');
});
