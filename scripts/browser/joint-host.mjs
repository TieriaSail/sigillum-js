import { attachIfAvailable } from '../../examples/offline/rollout.mjs';

function expect(value, step) {
  if (!value) throw Error('Host check failed at ' + step);
}

// Both packages own an independent reader. Exercise the same wire values
// through their published entry points, including a changing adapter.
function checkLinks(logging, replay, boundary) {
  const base = { ...boundary, version:1, sessionId:'s', runtimeId:'r', occurredAtMs:8,
    elapsedMs:4, clockEpoch:0, sampleRate:1, clockQuality:'monotonic' };
  const vectors = [
    [base, true],
    [{ ...base, resourceId:'r1', observedViewId:'v2', viewId:'v1' }, true],
    [{ ...base, sampleRate:0, clockQuality:'discontinuous' }, true],
    [{ ...base, observedViewId:'v2' }, false],
    [{ ...base, actionId:undefined }, false],
    [{ ...base, clockEpoch:0.5 }, false],
    [{ ...base, sessionId:'' }, false],
    [{ ...base, sampleRate:NaN }, false],
    [Object.create(base), false],
    [Object.defineProperty({ ...base }, 'viewId', { get() { throw Error('unexpected getter'); } }), false],
  ];
  for (const read of [logging.readLink, replay.readRecordingLink]) {
    for (const [input, valid] of vectors) {
      const parsed = read(input);
      expect(!!parsed === valid, 'link validity');
      if (valid) expect(Object.isFrozen(parsed) && Object.keys(input).length === Object.keys(parsed).length &&
        Object.keys(input).every(key => input[key] === parsed[key]), 'link projection');
    }
    let reads = 0;
    const adapter = new Proxy({ ...base, viewId:'v1' }, {
      getOwnPropertyDescriptor(target, key) {
        if (key === 'viewId' && ++reads > 1) return;
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    expect(read(adapter)?.viewId === 'v1' && reads === 1, 'single view descriptor');
  }
}

// Exercise the packed entry points with deterministic host deliveries and a real DOM.
function checkBoundaries(logging, replay, document, boundary) {
  let reads = 0;
  const clock = new logging.ObservationSession({ ...boundary,grant:{ mode:'local',policyVersion:'p1' },
    wall:() => { clock.pause(); return 1; },
    get monotonic() { reads++; return () => 1; } });
  expect(!clock.snapshot() && clock.status().paused && !reads, 'no clock lookup after pause');
  clock.destroy();
  let push, now = NaN;
  class Observer {
    static supportedEntryTypes = ['resource'];
    constructor(callback) { push = entries => callback({ getEntries:() => entries }); }
    observe() {}
    disconnect() {}
  }
  const diagnostics = logging.startWebDiagnostics({ ...boundary,mode:'local',performance:true,allowExport:true },
    Object.assign(new EventTarget(),{ PerformanceObserver:Observer, performance:{ now:() => now } }));
  const entry = { entryType:'resource', startTime:11, duration:4 };
  try {
    diagnostics.route();
    push([entry]);
    now = 10;
    diagnostics.route();
    push([null,entry]);
    const { points } = JSON.parse(diagnostics.exportJSON());
    expect(points.length === 1 && points[0].view === 3 && points[0].value === 4, 'visit recovery');
  } finally { diagnostics.stop(); }

  // The first observer retires while the sibling continues with the same delivery.
  const callbacks = new Set();
  class Events {
    static supportedEntryTypes = ['event'];
    constructor(cb) { this.cb = cb; }
    observe() { callbacks.add(this.cb); }
    disconnect() { callbacks.delete(this.cb); }
  }
  const host = Object.assign(new EventTarget(), { PerformanceObserver:Events, performance:{ now:() => 0 } });
  const start = () => logging.startWebDiagnostics({ ...boundary,mode:'local',performance:true },host);
  const left = start(), right = start();
  const events = Array.from({ length:200 }, (_, i) =>
    ({ entryType:'event',startTime:1,interactionId:i + 1,duration:i + 1 }));
  const deliver = batch => callbacks.forEach(cb => cb({ getEntries:() => batch }));
  try {
    deliver(events);
    left.stop();
    deliver([{ ...events[0],duration:Number.MAX_VALUE },...events]);
    expect(!left.status().count && right.status().count === 128 && right.status().dropped === 272,
      'independent diagnostics under load');
  } finally { left.stop(); right.stop(); }
  expect(!callbacks.size, 'observer cleanup');

  let bytes = null;
  const control = new AbortController();
  const storage = { read:() => bytes, replace(key,old,next) {
    if (bytes !== old) return false;
    bytes = next;
    return true;
  } };
  const options = { ...boundary,storage,signal:control.signal,recordingId:'structure',persist:true };
  const file = times => ({ sigillum:true,schemaVersion:1,source:'web',sdkVersion:'3',exportedAt:10,
    recording:{ captureMode:'structure',sessionId:'demo',startTime:0,endTime:10,
      events:times.map(timestamp => ({ type:2,timestamp,data:{ node:{ type:0,id:1,childNodes:[] } } })) } });
  const retired = new AbortController();
  // A host adapter can leave a native listener installed after disposal.
  retired.signal.removeEventListener = () => {};
  const archive = replay.createStructureArchive({ ...options,signal:retired.signal });
  expect(!archive.save(file([2,1])) && bytes === null, 'invalid recording left storage untouched');
  expect(archive.save(file([1,1,2])), 'tied timestamps');
  archive.dispose();
  const reopened = replay.createStructureArchive(options);
  retired.abort();
  expect(reopened.read()?.recording.events.length === 3, 'archive ownership after handoff');
  const root = document.querySelector('main');
  const player = replay.createSafeReplay(root,JSON.stringify(reopened.read()),control.signal);
  expect(player.status().position === 1 && player.status().visual, 'reopened baseline');
  player.seek(1);
  expect(player.status().position === 2, 'reopened seek');
  // An earlier host listener can prevent delivery to the second player.
  const interrupted = new AbortController();
  interrupted.signal.addEventListener('abort', event => event.stopImmediatePropagation(), { capture:true });
  const sibling = replay.createSafeReplay(root,JSON.stringify(reopened.read()),interrupted.signal);
  expect(root.childElementCount === 2 && sibling.status().visual, 'mounted sibling');
  interrupted.abort();
  sibling.seek(1);
  expect(root.childElementCount === 1 && sibling.status().disposed && player.status().visual,
    'interrupted abort only releases its own player');
  control.abort();
  expect(!root.childElementCount && !reopened.read() && player.status().disposed, 'release reopened player');
}

// A missed start between visits must invalidate a previously unique jump.
function checkMissingVisit(logging, replay, boundary) {
  let time = 0;
  const session = new logging.ObservationSession({ ...boundary, grant:{ mode:'local',policyVersion:'p1' },
    monotonic:() => time, wall:() => 1000 + time });
  const grant = { allowed:() => true, allowExport:() => true };
  const recording = replay.createRecordingIndex(grant);
  const index = logging.createFeedbackIndex(session,grant);
  try {
    const view = session.startView('first');
    index.attach(recording);
    let allowed = true, reads = 0;
    const probe = logging.createFeedbackIndex({ snapshot() { reads++; return session.snapshot(); } },
      { ...grant, allowed:() => allowed });
    const origin = new Proxy(session.snapshot(), { getOwnPropertyDescriptor(target, key) {
      if (key === 'version') allowed = false;
      return Reflect.getOwnPropertyDescriptor(target, key);
    } });
    try {
      expect(!probe.mark('interrupted',origin) && reads === 0, 'no borrowed read after withdrawal');
    } finally { probe.dispose(); }
    const span = recording.begin('same',0);
    time = 20;
    expect(index.mark('open'), 'mark between anchors');
    time = 50;
    expect(span.end(50), 'close known interval');
    const find = () => replay.locateFeedback('open',index.exportJSON(),recording.exportJSON(),{
      ...boundary,feedbackAllowed:grant.allowed,recordingAllowed:grant.allowed });
    expect(find().state === 'unique', 'good interval before missing visit');
    view.end();
    expect(!recording.begin('same',0), 'no active view');
    session.startView('second');
    const hit = find();
    expect(hit.state === 'approximate' && !('seekMs' in hit), 'no precise jump after missing visit');
    let releases = 0;
    const stale = index.attach({ version:1,connect() {
      session.pause();
      return () => releases++;
    } });
    expect(!stale && releases === 1, 'release interrupted connection');
  } finally { index.dispose(); recording.dispose(); session.destroy(); }
}

// Both modules are optional in the application. Import order is controlled by the caller.
export function start(logging, replay, document) {
  let time = 0, serial = 0, permitted = true;
  const boundary = { scope:'demo', identityEpoch:1, policyVersion:'p1' };
  checkLinks(logging, replay, boundary);
  checkBoundaries(logging,replay,document,boundary);
  checkMissingVisit(logging,replay,boundary);
  let duringId;
  const session = new logging.ObservationSession({ ...boundary, id:() => {
      const run = duringId;
      duringId = undefined;
      run?.();
      return 'demo-' + ++serial;
    },
    monotonic:() => time, wall:() => 1700000000000 + time, grant:{ mode:'send', policyVersion:'p1' } });
  session.startView('home');
  const feedbackGrant = { allowed:() => true, allowExport:() => true };
  const recordingGrant = { ...feedbackGrant, allowed:() => permitted };
  const options = { enabled:true, session, logging, replay, feedbackGrant, recordingGrant };
  expect(attachIfAvailable({ ...options, replay:undefined }).reason === 'unavailable', 'logger alone');
  expect(attachIfAvailable({ ...options, logging:undefined }).reason === 'unavailable', 'recorder alone');
  const link = attachIfAvailable(options);
  expect(link.state === 'linked', 'attach');
  const playerRoot = document.querySelector('main');
  const controller = new AbortController();
  const player = replay.createSafeReplay(playerRoot, JSON.stringify({ events:[
    { type:2, timestamp:0, data:{ node:{ id:1, type:0, childNodes:[] } } },
    { type:3, timestamp:7000, data:{ source:0 } },
  ] }), controller.signal);
  expect(player.status().visual && playerRoot.childElementCount === 1, 'mount');
  const first = link.recordings.begin('take-a', 0);
  time = 6200;
  const refresh = session.startAction('refresh');
  const slow = refresh.request();
  time = 7000;
  expect(first.end(7000), 'first range');
  session.startView('home');
  const second = link.recordings.begin('take-b', 0);
  time = 7500;
  const fast = session.startResource();
  time = 7600;
  expect(link.feedback.mark('R2', fast.completion(), 'take-b'), 'early return');
  time = 8000;
  expect(link.feedback.mark('R1', slow.completion()) && second.end(1000), 'late return');
  expect(refresh.end('success'), 'complete the original action');
  expect(!link.feedback.mark('R1', slow.completion()) && !second.end(1000), 'repeat completion');
  const feedback = link.feedback.exportJSON(), recordings = link.recordings.exportJSON();
  // A host library may be loaded between capture and export. Use a synchronous
  // fixture and restore the original descriptor before returning to the page.
  const previous = Object.getOwnPropertyDescriptor(Array.prototype, 'toJSON');
  try {
    Object.defineProperty(Array.prototype, 'toJSON', { configurable:true, value:() => 'host-array' });
    expect(JSON.stringify([1]) === '"host-array"', 'host serializer installed');
    expect(link.feedback.exportJSON() === feedback, 'feedback survives host serializer');
    expect(link.recordings.exportJSON() === recordings, 'intervals survive host serializer');
    expect(JSON.stringify([2]) === '"host-array"', 'host serializer preserved');
  } finally {
    if (previous) Object.defineProperty(Array.prototype, 'toJSON', previous);
    else Reflect.deleteProperty(Array.prototype, 'toJSON');
  }
  const lookup = id => replay.locateFeedback(id, feedback, recordings, { ...boundary,
    feedbackAllowed:feedbackGrant.allowed, recordingAllowed:recordingGrant.allowed });
  const a = lookup('R1'), b = lookup('R2');
  expect(a.state === 'unique' && a.recordingId === 'take-a' && a.seekMs === 1200 && a.hitMs === 6200 &&
    a.link.viewId !== b.link.viewId && a.link.observedViewId === b.link.viewId, 'origin and completion');
  expect(b.state === 'explicit' && b.hitMs === 500 && b.recordingId === 'take-b', 'explicit recording');
  // Reusing part of the same playback clock on the second visit invalidates a precise seek.
  const conflict = JSON.parse(recordings);
  Object.assign(conflict.intervals[1], { recordingId:'take-a', startMs:6000, endMs:7000 });
  const uncertain = replay.locateFeedback('R1',feedback,JSON.stringify(conflict),{ ...boundary,
    feedbackAllowed:feedbackGrant.allowed, recordingAllowed:recordingGrant.allowed });
  expect(uncertain.state === 'approximate' && !('seekMs' in uncertain), 'overlapping playback clocks');
  return {
    feedback, recordings,
    detach() {
      link.dispose();
      link.dispose();
      expect(!link.feedback.exportJSON() && !link.recordings.exportJSON(), 'detached exports');
      player.seek(a.seekMs);
      expect(player.status().visual && !player.status().disposed && session.snapshot()?.viewId === b.link.viewId,
        'original instances after detach');
      const next = attachIfAvailable(options);
      expect(next.state === 'linked' && next.recordings.begin('take-c', 0), 'reattach');
      permitted = false;
      expect(lookup('R1').state === 'forbidden' && !next.recordings.exportJSON(), 'withdraw recording access');
      next.dispose();
      controller.abort();
      expect(player.status().disposed && !playerRoot.childElementCount, 'cleared projection');
      expect(session.startResource()?.completion()?.viewId === b.link.viewId, 'logger after abort');
      const pending = session.startResource();
      duringId = () => session.startView('replacement');
      expect(!session.startAction('interrupted'), 'view changed during action creation');
      const completion = pending.completion();
      expect(session.status().open === 1 && completion.viewId === b.link.viewId &&
        completion.observedViewId === session.snapshot().viewId, 'preserve a previously dispatched request');
      session.destroy();
    },
  };
}
