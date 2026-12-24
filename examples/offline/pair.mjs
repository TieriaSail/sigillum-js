// Optional consumer example. Install both packages in the caller's project.
// 组合示例仅在调用项目安装双库，两个 SDK 均不依赖对方。
import { createFeedbackIndex, ObservationSession } from 'aemeath-js/observation';
import { createRecordingIndex, locateFeedback } from 'sigillum-js/observation';

export function attachDiagnostics(session, feedbackGrant, recordingGrant) {
  const feedback = createFeedbackIndex(session, feedbackGrant);
  const recordings = createRecordingIndex(recordingGrant);
  const detach = feedback.attach(recordings);
  return {
    feedback, recordings,
    dispose() { detach?.(); feedback.dispose(); recordings.dispose(); },
  };
}

// Reopen the same route. R1 finishes after the visit changed, R2 finishes first.
export function demo() {
  let time = 0, serial = 0;
  const boundary = { scope:'demo', identityEpoch:1, policyVersion:'p1' };
  const session = new ObservationSession({ ...boundary, id:() => 'demo-' + ++serial,
    monotonic:() => time, wall:() => 1700000000000 + time,
    grant:{mode:'send',policyVersion:'p1'} }); // no transport, timers or network hooks
  const grant = { allowed:() => true, allowExport:() => true };
  session.startView('home');
  const { feedback, recordings, dispose } = attachDiagnostics(session, grant, { ...grant });
  try {
    const first = recordings.begin('take-a', 0);
    time = 6200;
    const slow = session.startAction('refresh').request();
    time = 7000;
    first.end(7000);
    session.startView('home');
    const second = recordings.begin('take-b', 0);
    time = 7500;
    const fast = session.startResource();
    time = 7600;
    feedback.mark('R2', fast.completion(), 'take-b');
    time = 8000;
    feedback.mark('R1', slow.completion());
    second.end(1000);
    const points = feedback.exportJSON(), ranges = recordings.exportJSON();
    const lookup = id => locateFeedback(id, points, ranges, { ...boundary,
      feedbackAllowed:() => true, recordingAllowed:id => ['take-a','take-b'].includes(id) });
    return { points, ranges, lookup };
  } finally { dispose(); session.destroy(); }
}
