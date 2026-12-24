import { beforeEach, expect, it, vi } from 'vitest';
import { record } from 'rrweb';
import { SessionRecorder } from '../src/SessionRecorder';

const hooks = vi.hoisted(() => ({ stop: vi.fn(), open: vi.fn(), emit: vi.fn() as (event: unknown) => void }));
vi.mock('rrweb', () => ({ record: vi.fn(options => {
  hooks.emit = options.emit;
  return hooks.stop;
}) }));
vi.mock('../src/CacheManager', () => ({ CacheManager: class {
  constructor() { hooks.open(); }
  disconnect() {}
} }));
beforeEach(() => { vi.clearAllMocks(); });
function fixture() {
  const controller = new AbortController();
  const webAccess = { mode: 'local', dom: true, export: true, signal: controller.signal } as const;
  return { controller, webAccess };
}
it('refuses capture before permission or after an abort', () => {
  const { controller, webAccess } = fixture();
  controller.abort();
  for (const access of [webAccess, { ...fixture().webAccess, dom: false }, { mode: 'off' }, null, undefined]) {
    const rec = new SessionRecorder({ webAccess: access, cache: { enabled: false } } as any);
    try { rec.start(); expect(record).not.toHaveBeenCalled(); }
    finally { rec.destroy(); }
  }
});
it('does not create or read a cache in restricted local mode', () => {
  const rec = new SessionRecorder({ webAccess: fixture().webAccess } as any);
  try { expect(hooks.open).not.toHaveBeenCalled(); } finally { rec.destroy(); }
});

const tree = () => ({
  type: 2, timestamp: 2, data: { node: {
    type: 0, id: 1, childNodes: [{ type: 2, id: 2, tagName: 'html', attributes: { title: 'PRIVATE' },
      childNodes: [{ type: 3, id: 3, textContent: 'PRIVATE' },
        { type: 2, id: 4, tagName: 'input', attributes: { value: 'PRIVATE' }, childNodes: [] }] }],
  } },
});
it('projects before storage, ignores plugins and returns detached structural exports only', async () => {
  const { controller, webAccess } = fixture();
  const forbidden = vi.fn(() => { throw Error('PRIVATE'); });
  const rec = new SessionRecorder({ webAccess, cache: { enabled: true }, onUpload: forbidden,
    onEventEmit: forbidden, beforeUpload: forbidden, onError: forbidden, rrwebConfig: { packFn: forbidden } });
  const push = history.pushState;
  try {
    rec.setSessionId('PRIVATE');
    rec.identify('PRIVATE', { token: 'PRIVATE' });
    rec.start();
    expect(record).toHaveBeenCalledTimes(1);
    const opts = vi.mocked(record).mock.calls[0][0]!;
    expect(opts).toMatchObject({ maskTextSelector: '*', maskAllInputs: true, inlineStylesheet: false });
    expect(opts).not.toHaveProperty('packFn');
    expect(history.pushState).toBe(push);
    rec.addTag('PRIVATE');
    const event = tree();
    Object.defineProperty(event.data.node.childNodes[0], 'attributes', { get: forbidden });
    Object.defineProperty(event.data.node.childNodes[0].childNodes[0], 'textContent', { get: forbidden });
    hooks.emit({ type: 4, timestamp: 1, data: { width: 1280, height: 720, href: 'PRIVATE' } });
    hooks.emit(event);
    hooks.emit({ type: 3, timestamp: 3, data: { source: 5, text: 'PRIVATE' } });
    hooks.emit({ type: 5, timestamp: 4, data: { tag: 'PRIVATE' } });
    expect(rec.getMetadata()).toBeNull();
    expect(rec.getEventCount()).toBe(2);
    expect(JSON.stringify((rec as any).events)).not.toContain('PRIVATE');
    expect(rec.exportRecording()).toBeNull();
    await rec.stop();
    const first = rec.exportRecording()!;
    expect(first.recording.captureMode).toBe('structure');
    expect(JSON.stringify(first)).not.toContain('PRIVATE');
    expect(first.recording.events.map(e => e.type)).toEqual([4, 2]);
    first.recording.events[0].data.href = 'PRIVATE';
    expect(JSON.stringify(rec.exportRecording())).not.toContain('PRIVATE');
    expect(forbidden).not.toHaveBeenCalled();
    expect(hooks.open).not.toHaveBeenCalled();
    controller.abort();
    expect(rec.exportRecording()).toBeNull();
    expect(rec.getEventCount()).toBe(0);
  } finally { rec.destroy(); }
});

it('requires an independent export grant and never expands a live grant', async () => {
  const webAccess = { ...fixture().webAccess, export: false };
  const rec = new SessionRecorder({ webAccess });
  try {
    webAccess.export = true;
    rec.start();
    hooks.emit(tree());
    await rec.stop();
    expect(rec.getEventCount()).toBe(1);
    expect(rec.exportRecording()).toBeNull();
  } finally { rec.destroy(); }
});

it('ignores stale emissions and cannot restart an aborted instance even if cleanup throws', () => {
  const { controller, webAccess } = fixture();
  const rec = new SessionRecorder({ webAccess });
  rec.start();
  const late = hooks.emit;
  hooks.emit(tree());
  hooks.stop.mockImplementationOnce(() => { throw Error('cleanup'); });
  controller.abort();
  late(tree());
  rec.start();
  rec.resume();
  rec.destroy();
  expect(rec.getEventCount()).toBe(0);
  expect(record).toHaveBeenCalledTimes(1);
  expect(hooks.stop).toHaveBeenCalledTimes(1);
  expect(rec.getSessionId()).toBe('');
});

it('handles revocation before rrweb returns its stop callback', () => {
  const { controller, webAccess } = fixture();
  const rec = new SessionRecorder({ webAccess });
  vi.mocked(record).mockImplementationOnce((opts: any) => {
    opts.emit(tree());
    controller.abort();
    opts.emit(tree());
    return hooks.stop;
  });
  rec.start();
  expect(hooks.stop).toHaveBeenCalledTimes(1);
  expect(rec.getStatus()).toBe('idle');
  expect(rec.getEventCount()).toBe(0);
  rec.destroy();
});

it('refuses cyclic or oversized source trees without partial or raw fallback', async () => {
  const rec = new SessionRecorder({ webAccess: fixture().webAccess });
  try {
    rec.start();
    const cyclic: any = tree();
    cyclic.data.node.childNodes.push(cyclic.data.node);
    hooks.emit(cyclic);
    hooks.emit({ type: 2, timestamp: 3, data: { node: { id: 1, type: 0, childNodes: Array(20001) } } });
    expect(rec.getEventCount()).toBe(0);
    await rec.stop();
    expect(rec.exportRecording()).toBeNull();
  } finally { rec.destroy(); }
});

it('releases a pending stop when permission is withdrawn during startup', async () => {
  const { controller, webAccess } = fixture();
  const rec = new SessionRecorder({ webAccess });
  let done = false;
  vi.mocked(record).mockImplementationOnce(() => {
    void rec.stop().then(() => { done = true; });
    controller.abort();
    return hooks.stop;
  });
  rec.start();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(done).toBe(true);
  expect(rec.getStatus()).toBe('idle');
});

it('a throwing permission predicate cannot start or leak into legacy options', () => {
  const rec = new SessionRecorder({ webAccess: fixture().webAccess,
    enabled: () => { throw Error('blocked'); } });
  try {
    expect(() => rec.start()).not.toThrow();
    expect(record).not.toHaveBeenCalled();
  } finally { rec.destroy(); }
});


it('stores a separately permitted projection only and removes it on the shared signal', async () => {
  const { createStructureArchive } = await import('../src/observation');
  const { controller, webAccess } = fixture();
  const rec = new SessionRecorder({ webAccess });
  let row: string | null = null;
  const storage = {
    read: vi.fn(() => row),
    replace(_key: string, expected: string | null, next: string) {
      if (expected !== row) return false;
      row = next;
      return true;
    },
  };
  const options = { scope: 'demo', identityEpoch: 1, recordingId: 'r', policyVersion: 'p',
    signal: controller.signal, storage, persist: true };
  try {
    rec.start();
    hooks.emit(tree());
    await rec.stop();
    const snapshot = rec.exportRecording()!;
    const denied = createStructureArchive({ ...options, persist: false });
    expect(denied.save(snapshot)).toBe(false);
    expect(denied.read()).toBeUndefined();
    expect(storage.read).not.toHaveBeenCalled();
    const archive = createStructureArchive(options);
    snapshot.recording.events[0].data.node.childNodes[0].attributes = { secret: 'PRIVATE' };
    expect(archive.save(snapshot)).toBe(true);
    expect(archive.save(snapshot)).toBe(false);
    expect(row).not.toContain('PRIVATE');
    expect(archive.read()?.recording.events).toHaveLength(1);
    const reopened = createStructureArchive(options);
    expect(reopened.read()).toEqual(archive.read());
    const other = createStructureArchive({ ...options, policyVersion: 'other', signal: new AbortController().signal });
    expect(other.read()).toBeUndefined();
    other.dispose();
    controller.abort();
    expect(row).toBe('{"deleted":true}');
    expect(archive.read()).toBeUndefined();
    const stale = createStructureArchive({ ...options, signal: new AbortController().signal });
    expect(stale.save(snapshot)).toBe(false);
    stale.dispose();
  } finally { rec.destroy(); }
});

it('an unrelated policy cannot delete an archived structural snapshot', async () => {
  const { createStructureArchive } = await import('../src/observation');
  const before = JSON.stringify({ policy: 'first', value: {} });
  const replace = vi.fn(() => true);
  const archive = createStructureArchive({ scope: 'demo', identityEpoch: 1, recordingId: 'r',
    policyVersion: 'other', signal: new AbortController().signal, persist: true,
    storage: { read: () => before, replace } });
  expect(archive.erase()).toBe(false);
  expect(replace).not.toHaveBeenCalled();
});

it.each(['pause', 'stop'] as const)('keeps revocation terminal when cleanup reenters %s', async method => {
  const { controller, webAccess } = fixture();
  const rec = new SessionRecorder({ webAccess });
  rec.start();
  hooks.emit(tree());
  hooks.stop.mockImplementationOnce(() => { controller.abort(); });
  try {
    await rec[method]();
    expect(hooks.stop).toHaveBeenCalledTimes(1);
    expect(rec.getStatus()).toBe('idle');
    expect(rec.getEventCount()).toBe(0);
    expect(rec.exportRecording()).toBeNull();
  } finally { rec.destroy(); }
});

it.each(['pause', 'stop'] as const)('fails closed when rrweb cleanup throws during %s', async method => {
  const rec = new SessionRecorder({ webAccess: fixture().webAccess });
  rec.start();
  const emit = hooks.emit;
  hooks.stop.mockImplementationOnce(() => { throw Error('cleanup failed'); });
  try {
    await rec[method]();
    rec.resume();
    emit(tree());
    expect(rec.getStatus()).toBe('idle');
    expect(rec.getEventCount()).toBe(0);
    expect(record).toHaveBeenCalledTimes(1);
  } finally { rec.destroy(); }
  expect(hooks.stop).toHaveBeenCalledTimes(1);
});

it('refuses manual DOM reads from an earlier abort listener before cleanup runs', () => {
  const { controller, webAccess } = fixture();
  const snapshot = vi.fn();
  const original = Object.getOwnPropertyDescriptor(record, 'takeFullSnapshot');
  Object.defineProperty(record, 'takeFullSnapshot', { configurable: true, value: snapshot });
  controller.signal.addEventListener('abort', () => rec.takeFullSnapshot(), { once: true });
  const rec = new SessionRecorder({ webAccess });
  try {
    rec.start();
    rec.takeFullSnapshot();
    expect(snapshot).toHaveBeenCalledTimes(1);
    controller.abort();
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(rec.getStatus()).toBe('idle');
  } finally {
    rec.destroy();
    if (original) Object.defineProperty(record, 'takeFullSnapshot', original);
    else Reflect.deleteProperty(record, 'takeFullSnapshot');
  }
});

it('ignores reentrant recorder controls and snapshots during local cleanup', async () => {
  const rec = new SessionRecorder({ webAccess: fixture().webAccess });
  rec.start();
  hooks.stop.mockImplementationOnce(() => { rec.pause(); });
  try {
    await rec.stop();
    expect(rec.getStatus()).toBe('stopped');
    expect(hooks.stop).toHaveBeenCalledTimes(1);
  } finally { rec.destroy(); }
});

it('cannot read or erase a misplaced archive with a matching policy but a different binding', async () => {
  const { createStructureArchive } = await import('../src/observation');
  let row: string | null = null;
  const options = { scope: 'demo', identityEpoch: 1, recordingId: 'a', policyVersion: 'p',
    persist: true, signal: new AbortController().signal, storage: {
      read: () => row,
      replace(_key: string, before: string | null, next: string) {
        if (row !== before) return false;
        row = next;
        return true;
      },
    } };
  const snapshot = { sigillum: true, schemaVersion: 1, source: 'web', sdkVersion: '3', exportedAt: 2,
    recording: { sessionId: 'session', captureMode: 'structure', startTime: 1, endTime: 2, events: [tree()] } };
  const archive = createStructureArchive(options);
  expect(archive.save(snapshot)).toBe(true);
  const original = row;
  for (const change of [{ scope: 'other' }, { identityEpoch: 3 }, { recordingId: 'b' }]) {
    const misplaced = createStructureArchive({ ...options, ...change });
    expect(misplaced.read()).toBeUndefined();
    expect(misplaced.erase()).toBe(false);
    expect(row).toBe(original);
  }
  row = null;
  expect(archive.save(snapshot)).toBe(false);
  row = original;
  expect(archive.erase()).toBe(true);
});

it('does not reuse a stale structure after observing its deletion', async () => {
  const { createStructureArchive } = await import('../src/observation');
  let row: string | null = null;
  const options = { scope: 'demo', identityEpoch: 1, recordingId: 'guard', policyVersion: 'p',
    signal: new AbortController().signal, persist: true, storage: {
      read: () => row,
      replace(_key: string, before: string | null, next: string) {
        if (row !== before) return false;
        row = next;
        return true;
      },
    } };
  const archive = createStructureArchive(options);
  expect(archive.save({ sigillum: true, schemaVersion: 1, source: 'web', sdkVersion: '3', exportedAt: 2,
    recording: { sessionId: 's', captureMode: 'structure', startTime: 1, endTime: 2, events: [tree()] } })).toBe(true);
  const original = row;
  expect(createStructureArchive(options).erase()).toBe(true);
  expect(archive.read()).toBeUndefined();
  row = original;
  expect(archive.read()).toBeUndefined();
  const prior = JSON.stringify({ policy: 'p', value: JSON.parse(original!).value });
  row = prior;
  const reopened = createStructureArchive(options);
  expect(reopened.read()).toBeUndefined();
  expect(reopened.erase()).toBe(false);
  expect(row).toBe(prior);
});

it.each(['reversed events','reversed duration','equal timestamps'])('checks local recording order on export: %s',async scenario => {
  const rec = new SessionRecorder({ webAccess:fixture().webAccess });
  let stamp = 1000;
  const now = vi.spyOn(Date,'now').mockImplementation(() => stamp);
  try {
    rec.start();
    hooks.emit(tree());
    hooks.emit({ ...tree(), timestamp:scenario === 'reversed events' ? 1 : 2 });
    stamp = scenario === 'reversed duration' ? 999 : 1001;
    await rec.stop();
    const result = rec.exportRecording();
    if (scenario === 'equal timestamps') expect(result?.recording.events).toHaveLength(2);
    else expect(result).toBeNull();
  } finally { now.mockRestore(); rec.destroy(); }
});
