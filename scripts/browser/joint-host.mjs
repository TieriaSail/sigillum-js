import { attachIfAvailable } from '../../examples/offline/rollout.mjs';

function expect(value, step) {
  if (!value) throw Error('Host check failed at ' + step);
}

// Both modules are optional in the application. Import order is controlled by the caller.
export function start(logging, replay, document) {
  let time = 0, serial = 0, permitted = true;
  const boundary = { scope:'demo', identityEpoch:1, policyVersion:'p1' };
  const session = new logging.ObservationSession({ ...boundary, id:() => 'demo-' + ++serial,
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
  const slow = session.startAction('refresh').request();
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
  expect(!link.feedback.mark('R1', slow.completion()) && !second.end(1000), 'repeat completion');
  const feedback = link.feedback.exportJSON(), recordings = link.recordings.exportJSON();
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
      session.destroy();
    },
  };
}
