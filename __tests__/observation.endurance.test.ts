// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { createRecordingIndex, createSafeReplay, locateFeedback, type RecordingLink } from '../src/observation';
import { TimelinePlayer } from '../src/replay/TimelinePlayer';

const boundary = { scope: 'demo', identityEpoch: 1, policyVersion: 'p' };
const yes = () => true;
const read = { allowed: yes, allowExport: yes };
const lookup = { ...boundary, feedbackAllowed: yes, recordingAllowed: yes };
function point(elapsedMs: number, view = true): RecordingLink {
  return { ...boundary, version: 1, sessionId: 's', runtimeId: 'r', elapsedMs,
    occurredAtMs: 10000 + elapsedMs, clockEpoch: 1, clockQuality: 'monotonic',
    sampleRate: 1, ...(view ? { viewId: 'v' } : {}) };
}
const feedback = JSON.stringify({ version: 1, kind: 'feedback', points: [{ id: 'ticket', link: point(5) }] });

it.each(['navigation', 'nested'] as const)('withholds a precise seek after a missed range during %s', cause => {
  const index = createRecordingIndex(read);
  let clock = point(0), nested = false;
  index.connect(() => {
    if (nested) { nested = false; index.begin('take', 0); }
    return clock;
  });
  const old = index.begin('take', 0)!;
  clock = point(10);
  expect(old.end(10)).toBe(true);
  expect(locateFeedback('ticket', feedback, index.exportJSON(), lookup).state).toBe('unique');
  if (cause === 'navigation') {
    clock = point(11, false);
    expect(index.begin('take', 0)).toBeUndefined();
  } else {
    nested = true;
    index.exportJSON();
  }
  clock = point(12);
  const result = locateFeedback('ticket', feedback, index.exportJSON(), lookup);
  expect(result.state).toBe('approximate');
  expect(result).not.toHaveProperty('seekMs');
  expect(JSON.parse(index.exportJSON()!).gaps).toBe(1);
});

it('isolates a new recording lease from 128 abandoned spans and stale callbacks', () => {
  const index = createRecordingIndex(read);
  let time = 0;
  const old = index.connect(() => point(time++));
  const handles = Array.from({ length: 128 }, (_, i) => index.begin('r' + i, i)!);
  expect(index.begin('limit', 128)).toBeUndefined();
  expect(JSON.parse(index.exportJSON()!).gaps).toBe(129);
  const next = index.connect(() => point(time++));
  const current = index.begin('new', 0)!;
  old();
  for (const span of handles) {
    expect(span.end(20)).toBe(false);
    expect(span.gap()).toBe(false);
  }
  expect(current.end(1)).toBe(true);
  expect(JSON.parse(index.exportJSON()!)).toMatchObject({ gaps: 0, intervals: [{ recordingId: 'new' }] });
  next();
  expect(index.exportJSON()).toBeUndefined();
});

const file = JSON.stringify({ events: [0, 50, 100].map(timestamp =>
  ({ type: 2, timestamp, data: { node: { type: 0, id: 1, childNodes: [] } } })) });
it.each(['scheduler', 'clock', 'redraw'] as const)('retires only the failed view on a later frame: %s', fault => {
  const host = document.createElement('div');
  const good = createSafeReplay(host, file, new AbortController().signal)!;
  const bad = createSafeReplay(host, file, new AbortController().signal)!;
  const cause = Error(fault);
  const fail = () => { throw cause; };
  let frame!: FrameRequestCallback;
  let phase = 0;
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100);
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => {
    if (phase++ && fault === 'scheduler') fail();
    frame = fn;
    return phase;
  });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  try {
    bad.play();
    expect(phase).toBe(1);
    clock.mockReturnValue(160);
    if (fault === 'clock') clock.mockImplementationOnce(fail);
    if (fault === 'redraw') vi.spyOn(Element.prototype, 'replaceChildren').mockImplementationOnce(fail);
    let thrown: unknown;
    try { frame(60); } catch (error) { thrown = error; }
    expect(thrown).toBe(cause);
    expect(bad.status()).toMatchObject({ disposed: true, visual: false });
    expect(host.childElementCount).toBe(1);
    frame(80);
    good.seek(100);
    expect(good.status()).toMatchObject({ disposed: false, position: 2, visual: true });
  } finally {
    vi.restoreAllMocks(); vi.unstubAllGlobals();
    bad.destroy(); good.destroy();
  }
});

it('preserves the original exception and legacy state for a standalone timeline callback', () => {
  let frame!: FrameRequestCallback;
  const cause = Error('application');
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100);
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => { frame = fn; return 1; });
  const p = new TimelinePlayer({ events: [0, 5].map(timestamp => ({ timestamp, type: 'custom', data: {} })),
    onEvent(_, i) { if (i === 1) throw cause; } });
  try {
    p.play();
    clock.mockReturnValue(105);
    let thrown: unknown;
    try { frame(5); } catch (e) { thrown = e; }
    expect(thrown).toBe(cause);
    expect(p.getStatus()).toBe('playing');
    expect(p.getEvents()).toHaveLength(2);
  } finally { p.destroy(); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

it('stops scheduling when the frame clock becomes non-finite', () => {
  const host = document.createElement('div');
  const player = createSafeReplay(host, file, new AbortController().signal)!;
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100);
  const callbacks: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => callbacks.push(fn));
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  try {
    player.play();
    clock.mockReturnValue(NaN);
    callbacks[0](16);
    expect(callbacks).toHaveLength(1);
    expect(player.status().disposed).toBe(true);
    expect(host.childElementCount).toBe(0);
  } finally { player.destroy(); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

it('does not add a missed range to the next connection during a reentrant replacement', () => {
  const index = createRecordingIndex(read);
  let time = 0;
  index.connect(() => {
    index.connect(() => point(time++));
    return point(2, false);
  });
  expect(index.begin('old', 0)).toBeUndefined();
  expect(index.begin('new', 0)!.end(1)).toBe(true);
  expect(JSON.parse(index.exportJSON()!)).toMatchObject({ gaps: 0, intervals: [{ recordingId: 'new' }] });
});
