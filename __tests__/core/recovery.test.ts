// @vitest-environment jsdom
import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { ActionJournal, createSafeReplay, type SegmentStorage } from '../../src/observation';

const binding = { scope: 'demo', identityEpoch: 2, recordingId: 'r1' };
function fixture(onDigest?: () => void) {
  let row: string | null = null;
  const storage: SegmentStorage = {
    read: () => row,
    replace: (_, before, next) => {
      if (before !== row) return false;
      row = next;
      return true;
    },
  };
  const open = () => new ActionJournal({ ...binding, sessionId: 's', policyVersion: 'p',
    actions: true, send: true, persist: true, storage,
    sha256: bytes => {
      onDigest?.();
      return createHash('sha256').update(bytes).digest('hex');
    } });
  return { open, read: () => row!, restore: (value: string) => { row = value; } };
}
const events = (...times: number[]) => () => times.map(timestamp => ({ type: 'tap', timestamp }));
const ack = async ({ index, sha256 }: { index: number; sha256: string }) =>
  ({ ...binding, index, sha256, version: 1, status: 'accepted', durable: true });

it('does not extend a previously closed queue even if the new row is closed too', async () => {
  const a = fixture(), b = fixture();
  const owner = a.open(), copy = b.open();
  for (const journal of [owner, copy]) expect(journal.seal(events(10))).toBe(true);
  expect(owner.close()).toBe(true);
  expect(copy.seal(events(20))).toBe(true);
  expect(copy.close()).toBe(true);
  const original = a.read();
  a.restore(b.read());
  const send = vi.fn(ack);
  expect(owner.diagnosticState()).toBe('gap');
  expect(await owner.flush(send)).toBe(false);
  expect(send).not.toHaveBeenCalled();
  expect(a.read()).toBe(b.read());
  a.restore(original);
  expect(await owner.flush(send)).toBe(true);
});

it.each(['before', 'during'] as const)('rejects replacement of a verified suffix %s delivery', async when => {
  const a = fixture(), b = fixture();
  const owner = a.open(), other = b.open();
  for (const journal of [owner, other]) expect(journal.seal(events(1))).toBe(true);
  expect(owner.seal(events(2, 5))).toBe(true);
  expect(other.seal(events(4, 5))).toBe(true);
  const original = a.read();
  if (when === 'before') a.restore(b.read());
  const send = vi.fn(async (s: Parameters<typeof ack>[0]) => {
    a.restore(b.read());
    return ack(s);
  });
  expect(await owner.flush(send)).toBe(false);
  expect(send).toHaveBeenCalledTimes(when === 'before' ? 0 : 1);
  expect(a.read()).toBe(b.read());
  expect(owner.diagnosticState()).toBe('gap');
  a.restore(original);
  expect(await owner.flush(ack)).toBe(true);
});

it.each(['time', 'sequence', 'skipped'] as const)('checks the drained boundary for %s before sending', async fault => {
  const a = fixture(), b = fixture();
  const owner = a.open(), other = b.open();
  expect(owner.seal(events(10, 20, 30))).toBe(true);
  expect(other.seal(fault === 'time' ? events(1, 2, 3) : events(1))).toBe(true);
  if (fault === 'skipped') expect(other.seal(events(2, 3))).toBe(true);
  expect(await other.flush(ack)).toBe(true);
  expect(other.seal(events(fault === 'time' ? 29 : 30, 40, 41))).toBe(true);
  a.restore(b.read());
  expect(owner.diagnosticState()).toBe('gap');
  const send = vi.fn(ack);
  expect(await owner.flush(send)).toBe(false);
  expect(send).not.toHaveBeenCalled();
});

it('allows acknowledgements, equal clocks and extension by another holder of the same storage', async () => {
  const a = fixture();
  const reader = a.open(), writer = a.open();
  for (const t of [1, 2, 3]) expect(writer.seal(events(t, t))).toBe(true);
  expect(reader.diagnosticState()).toBe('queued');
  expect(await writer.flush(async s => s.index === 0 ? ack(s) : undefined)).toBe(false);
  expect(writer.seal(events(3))).toBe(true);
  expect(reader.diagnosticState()).toBe('queued');
  expect(await writer.flush(ack)).toBe(true);
  expect(writer.seal(events(4))).toBe(true);
  expect(writer.close()).toBe(true);
  expect(reader.diagnosticState()).toBe('queued');
  expect(await reader.flush(ack)).toBe(true);
  expect(writer.diagnosticState()).toBe('unindexed');
});

const file = JSON.stringify({ events: [0, 5000].map(timestamp =>
  ({ type: 2, timestamp, data: { node: { type: 0, id: 1, childNodes: [] } } })) });
function blockedSignal() {
  const control = new AbortController();
  control.signal.addEventListener('abort', e => e.stopImmediatePropagation(), { capture: true });
  return control;
}
it.each(['status', 'seek', 'play', 'pause', 'speed', 'frame'] as const)(
  'rechecks withdrawn permission at %s even if abort delivery was interrupted', step => {
    const box = document.createElement('div');
    const control = blockedSignal();
    let tick!: FrameRequestCallback;
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { tick = callback; return 1; });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    const player = createSafeReplay(box, file, control.signal)!;
    try {
      if (step === 'frame') player.play();
      control.abort();
      if (step === 'frame') tick(1);
      else if (step === 'seek' || step === 'speed') player[step](2);
      else player[step]();
      expect(box.childElementCount).toBe(0);
      expect(player.status()).toMatchObject({ disposed: true, visual: false, duration: 5000 });
    } finally { player.destroy(); vi.unstubAllGlobals(); }
  });

it('rolls back interrupted permission during append without clearing a sibling', () => {
  const box = document.createElement('div');
  box.append(document.createElement('div'));
  const control = blockedSignal();
  const append = box.append.bind(box);
  const hook = vi.spyOn(box, 'append').mockImplementation((...nodes) => {
    control.abort();
    append(...nodes);
  });
  try {
    expect(createSafeReplay(box, file, control.signal)).toBeUndefined();
    expect(box.childElementCount).toBe(1);
  } finally { hook.mockRestore(); }
});

it('keeps the newest seek when a DOM hook seeks during projection', () => {
  const box = document.createElement('div');
  const player = createSafeReplay(box, file, new AbortController().signal)!;
  const replace = Element.prototype.replaceChildren;
  const hook = vi.spyOn(Element.prototype, 'replaceChildren').mockImplementationOnce(function (this: Element, ...nodes) {
    replace.apply(this, nodes);
    player.seek(0);
  });
  try {
    player.seek(5000);
    expect(hook).toHaveBeenCalled();
    expect(player.status()).toMatchObject({ position: 0, visual: true });
  } finally { hook.mockRestore(); player.destroy(); }
});

it.each(['play', 'pause', 'seek'] as const)('retires a failed scheduler on %s and preserves its exception', step => {
  const box = document.createElement('div');
  const player = createSafeReplay(box, file, new AbortController().signal)!;
  const cause = Error('frame unavailable');
  vi.stubGlobal('requestAnimationFrame', () => {
    if (step === 'play') throw cause;
    return 1;
  });
  vi.stubGlobal('cancelAnimationFrame', () => { throw cause; });
  try {
    if (step !== 'play') player.play();
    let error: unknown;
    try { player[step](5); } catch (e) { error = e; }
    expect(error).toBe(cause);
    expect(player.status().disposed).toBe(true);
    expect(box.childElementCount).toBe(0);
  } finally { player.destroy(); vi.unstubAllGlobals(); }
});

it('never forgets a close from a nested storage validation', () => {
  let onRead: (() => void) | undefined;
  const a = fixture(() => onRead?.());
  const owner = a.open();
  expect(owner.seal(events(2))).toBe(true);
  const previous = a.read();
  onRead = () => { onRead = undefined; owner.close(); };
  owner.diagnosticState();
  expect(JSON.parse(a.read()).closed).toBe(true);
  a.restore(previous);
  expect(owner.diagnosticState()).toBe('gap');
  expect(owner.seal(events(3))).toBe(false);
});

it('removes only the detached view when a host silently ignores remove', () => {
  const box = document.createElement('div');
  const sibling = document.createElement('div');
  box.append(sibling);
  const player = createSafeReplay(box, file, new AbortController().signal)!;
  const hook = vi.spyOn(box.lastElementChild!, 'remove').mockImplementation(() => {});
  try {
    player.destroy();
    expect([...box.children]).toEqual([sibling]);
  } finally { hook.mockRestore(); }
});
