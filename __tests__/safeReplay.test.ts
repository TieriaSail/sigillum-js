// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { createSafeReplay, exportRecordingDiagnostics } from '../src/observation';

const event = { type:2, timestamp:5, data:{ node:{ type:0, id:1, childNodes:[
  { type:2, id:2, tagName:'script', attributes:{ src:'https://example.invalid/PRIVATE' } },
  { type:3, id:3, textContent:'PRIVATE' }] } } };
const recording = JSON.stringify({ events:[event, { type:3, timestamp:10, data:{ source:0 } },
  { ...event,timestamp:20 }] });
it('projects untrusted web snapshots, invalidates stale frames and isolates two clocks', () => {
  const el = document.createElement('div');
  const a = new AbortController(), b = new AbortController();
  const create = vi.spyOn(document, 'createElement');
  try {
    const first = createSafeReplay(el, recording,a.signal)!;
    const second = createSafeReplay(el, recording,b.signal)!;
    expect(el.childElementCount).toBe(2);
    expect(create.mock.calls.some(([name]) => name==='script')).toBe(false);
    first.seek(5);
    expect(first.status().visual).toBe(false);
    expect(second.status().visual).toBe(true);
    first.seek(15);
    expect(first.status().visual).toBe(true);
    first.seek(0);
    expect(first.status().position).toBe(0);
    a.abort();
    first.play();
    expect(el.childElementCount).toBe(1);
    expect(createSafeReplay(el,recording,a.signal)).toBeUndefined();
    second.destroy();
    expect(el.children).toHaveLength(0);
  } finally { create.mockRestore(); }
});
it('routes semantic and baseline-free files, exports only aggregate diagnostics', () => {
  const meta = JSON.stringify({ events:[{ type:4, timestamp:1, data:{ href:'PRIVATE' } }] });
  expect(JSON.parse(exportRecordingDiagnostics(meta,true)!).state).toBe('actions-only');
  expect(exportRecordingDiagnostics(recording,false)).toBeUndefined();
  expect(exportRecordingDiagnostics(recording,true)).not.toContain('PRIVATE');
  expect(JSON.parse(exportRecordingDiagnostics('[{}]',true)!).state).toBe('invalid');
  const data = { sessionId:'old',events:[{ type:'tap',timestamp:1,data:{ text:'PRIVATE' } }] };
  const p = createSafeReplay(document.createElement('div'), JSON.stringify(data), new AbortController().signal)!;
  expect(p.status()).toMatchObject({ source:'miniapp', label:'tap', visual:false });
  p.destroy();
});
it('disallows cross-recording splice, keeps gaps visible and rejects overlaps', () => {
  const segment = { sigillum:true, schemaVersion:2, sdkVersion:'2', source:'web', engine:'rrweb',
    engineVersion:'2', exportedAt:5, recordingId:'r', policyVersion:'p', integrity:'complete',
    index:0, firstSeq:0,lastSeq:0,recording:{ events:[event] } };
  const next = { ...segment,index:2,firstSeq:2,lastSeq:2,integrity:'gap' };
  const inspect = (last:unknown) => JSON.parse(exportRecordingDiagnostics(JSON.stringify([segment,last]),true)!);
  expect(inspect(next)).toMatchObject({ state:'actions-only',gaps:1 });
  expect(inspect(segment).state).toBe('invalid');
  expect(inspect({ ...next, recordingId:'other' }).state).toBe('invalid');
});

it('keeps valid isolated rrweb interaction segments without a baseline in actions-only mode', () => {
  const chunk = { sigillum:true, schemaVersion:2, sdkVersion:'2', source:'web', engine:'rrweb',
    engineVersion:'2', exportedAt:5, recordingId:'r', policyVersion:'p', integrity:'complete',
    index:1, firstSeq:1,lastSeq:1,recording:{ events:[{ type:3,timestamp:5,data:{ source:2 } }] } };
  expect(JSON.parse(exportRecordingDiagnostics(JSON.stringify(chunk),true)!))
    .toMatchObject({ state:'actions-only', gaps:1 });
});
