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

it('retires a player even when removing its abort listener throws', () => {
  const box = document.createElement('div');
  const consent = new AbortController();
  const player = createSafeReplay(box,recording,consent.signal)!;
  vi.spyOn(consent.signal,'removeEventListener').mockImplementation(() => { throw Error('unavailable'); });
  try {
    expect(() => player.destroy()).not.toThrow();
    player.destroy();
    expect(box.childElementCount).toBe(0);
    expect(player.status()).toMatchObject({ disposed:true, visual:false });
  } finally { vi.restoreAllMocks(); }
});

it('leaves no active view when the host loses its frame scheduler', () => {
  const box = document.createElement('div');
  const consent = new AbortController();
  const longFile = JSON.stringify({ events:[event,{ ...event, timestamp:5000 }] });
  const player = createSafeReplay(box,longFile,consent.signal)!;
  let late: FrameRequestCallback | undefined;
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => { late = fn; return 1; });
  vi.stubGlobal('cancelAnimationFrame', () => { throw Error('no scheduler'); });
  try {
    player.play();
    expect(late).toBeTypeOf('function');
    expect(() => player.destroy()).not.toThrow();
    late!(100);
    expect(box.childElementCount).toBe(0);
    expect(player.status()).toMatchObject({ disposed:true, visual:false });
  } finally { vi.unstubAllGlobals(); }
});

it('rolls back listener registration if the host throws after adding it', () => {
  const box = document.createElement('div');
  const signal = new AbortController().signal;
  const add = signal.addEventListener.bind(signal);
  const remove = vi.spyOn(signal,'removeEventListener');
  vi.spyOn(signal,'addEventListener').mockImplementation((type,handler,options) => {
    add(type,handler,options);
    throw Error('subscription failed');
  });
  try {
    expect(createSafeReplay(box,recording,signal)).toBeUndefined();
    expect(remove).toHaveBeenCalledOnce();
    expect(box.childElementCount).toBe(0);
  } finally { vi.restoreAllMocks(); }
});

it.each(['abort','throw'])('rolls back interrupted mounting without clearing another player: %s', fault => {
  const box = document.createElement('div');
  const survivor = createSafeReplay(box,recording,new AbortController().signal)!;
  const consent = new AbortController();
  const error = Error('mount failed');
  const append = box.append.bind(box);
  const off = vi.spyOn(consent.signal,'removeEventListener');
  vi.spyOn(box,'append').mockImplementation((...nodes) => {
    if (fault === 'abort') consent.abort();
    append(...nodes);
    if (fault === 'throw') throw error;
  });
  try {
    const mount = () => createSafeReplay(box,recording,consent.signal);
    if (fault === 'throw') expect(mount).toThrow(error);
    else expect(mount()).toBeUndefined();
    expect(off).toHaveBeenCalledOnce();
    expect(box.childElementCount).toBe(1);
    expect(survivor.status().visual).toBe(true);
  } finally { vi.restoreAllMocks(); survivor.destroy(); }
});

it('stops a redraw if a host revokes permission during a DOM update', () => {
  const box = document.createElement('div');
  const consent = new AbortController();
  const player = createSafeReplay(box,recording,consent.signal)!;
  player.seek(5);
  const append = Element.prototype.append;
  const hook = vi.spyOn(Element.prototype, 'append').mockImplementationOnce(function (this: Element, ...nodes) {
    append.apply(this,nodes);
    consent.abort();
  });
  try {
    expect(() => player.seek(15)).not.toThrow();
    expect(hook).toHaveBeenCalled();
    expect(player.status()).toMatchObject({ disposed:true, visual:false });
    expect(box.childElementCount).toBe(0);
  } finally { vi.restoreAllMocks(); player.destroy(); }
});

it('preserves a host mount error even when the inserted node cannot remove itself', () => {
  const box = document.createElement('div');
  const cause = Error('mount interrupted');
  const append = box.append.bind(box);
  vi.spyOn(box,'append').mockImplementation((...nodes) => {
    append(...nodes);
    vi.spyOn(box.lastElementChild!,'remove').mockImplementation(() => { throw Error('remove failed'); });
    throw cause;
  });
  try {
    let thrown: unknown;
    try { createSafeReplay(box,recording,new AbortController().signal); }
    catch (error) { thrown = error; }
    expect(thrown).toBe(cause);
    expect(box.childElementCount).toBe(0);
  } finally { vi.restoreAllMocks(); }
});
