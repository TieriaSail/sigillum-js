// Synthetic clocks and IDs follow pair.mjs. No file or host permission is used here.
export function sample(name) {
  const common = { version:1, scope:'demo', identityEpoch:1, policyVersion:'p1',
    runtimeId:'demo-1', sessionId:'demo-2', clockEpoch:0, clockQuality:'monotonic', sampleRate:1 };
  const at = (viewId, elapsedMs) => ({ ...common, viewId, elapsedMs, occurredAtMs:1700000000000 + elapsedMs });
  const a = 'demo-3', b = 'demo-6';
  const points = [
    { id:'R2', recordingId:'take-b', link:{ ...at(b,7500), resourceId:'demo-7', observedViewId:b } },
    { id:'R1', link:{ ...at(a,6200), actionId:'demo-4', resourceId:'demo-5', observedViewId:b } },
  ];
  const first = { recordingId:'take-a', start:at(a,0), end:at(a,7000), startMs:0, endMs:7000 };
  const intervals = [first, { recordingId:'take-b', start:at(b,7000), end:at(b,8000), startMs:0, endMs:1000 }];
  if (name === 'overlap') intervals.push({ ...first, recordingId:'take-c' });
  if (name === 'gap') intervals.shift();
  return {
    id: name === 'explicit' ? 'R2' : 'R1',
    feedback: JSON.stringify({ version:1, kind:'feedback', points }),
    recordings: JSON.stringify({ version:1, kind:'recordings', intervals, gaps:0 }),
  };
}
