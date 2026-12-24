// Host-side example. Supply optional module namespaces only when those entries exist.
// No eager import of a 3.x subpath in an application that may still ship 2.x.
export function attachIfAvailable(options) {
  let feedback, recordings, detach, stopped = false;
  function dispose() {
    if (stopped) return;
    stopped = true;
    try { detach?.(); } catch { /* continue independent cleanup */ }
    try { recordings?.dispose(); } catch { /* borrowed recorder remains untouched */ }
    try { feedback?.dispose(); } catch { /* borrowed logger remains untouched */ }
  }
  const standalone = reason => {
    dispose();
    return { state:'standalone', reason, dispose };
  };
  try {
    if (options?.enabled !== true) return standalone('disabled');
    const { session, logging, replay, feedbackGrant, recordingGrant } = options;
    if (typeof session?.snapshot !== 'function' || typeof logging?.createFeedbackIndex !== 'function' ||
        typeof replay?.createRecordingIndex !== 'function') return standalone('unavailable');
    const permitted = () => feedbackGrant?.allowed?.() === true && recordingGrant?.allowed?.() === true;
    if (!permitted()) return standalone('forbidden');
    feedback = logging.createFeedbackIndex(session,feedbackGrant);
    recordings = replay.createRecordingIndex(recordingGrant);
    detach = feedback.attach(recordings);
    // A snapshot provider can revoke access while attach is in progress.
    if (!permitted()) return standalone('forbidden');
    if (typeof detach !== 'function') return standalone('unavailable');
    return { state:'linked', feedback, recordings, dispose };
  } catch { return standalone('failed'); }
}
