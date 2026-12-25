// Run from the source checkout with npm run example:observation.
// 在源码目录运行 npm run example:observation。存储和接收端均为本地模拟。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { detectRecordingSource } from 'sigillum-js';
import { createStructureArchive, createRecordingIndex, locateFeedback, exportRecordingDiagnostics, ActionJournal, createMiniAppStorage, readLegacyChunks, readRecording } from 'sigillum-js/observation';

// A 2.x hint can classify a partial stream. Check the strict result before playback.
const partial = { events: [{ type: 3, timestamp: 1, data: {} }] };
assert.equal(detectRecordingSource(partial), 'web');
assert.equal(readRecording(partial).source, null);
const row = { sessionId: 'old', cacheChunkIndex: 0, startTime: 0, updatedAt: 2,
  events: [{ type: 4, timestamp: 1, data: { href: 'about:blank' } }] };
assert.equal(readLegacyChunks([row]).source, 'web');
// Check the declared range before routing. A malformed segment cannot fall back to raw events.
// 先校验声明的范围，错误分片不能退回裸事件模式。
const part = { sigillum: true, schemaVersion: 2, source: 'web', engine: 'rrweb',
  engineVersion: '2', sdkVersion: '3', exportedAt: 2, recordingId: 'rec',
  policyVersion: 'p', integrity: 'complete', index: 0, firstSeq: 0, lastSeq: 0,
  recording: { events: row.events } };
assert.equal(readRecording(part).source, 'web');
assert.equal(readRecording({ ...part, lastSeq: 1, events: row.events }).source, null);
assert.equal(readRecording({ ...part, schemaVersion: 3, events: row.events }).source, null);
// Preserve the recorder's guard on both sides of a pause. Synthetic data only.
const guard = { sessionId: 'old', token: 'a'.repeat(32) };
const first = { ...row, recoveryGuard: guard };
const last = { ...first, cacheChunkIndex: 1, startTime: 10, updatedAt: 13,
  events: [{ type: 3, timestamp: 12, data: {} }] };
const recovered = readLegacyChunks([last, first]);
assert.equal(recovered.source, 'web');
assert.deepEqual(recovered.recording.events, [...first.events, ...last.events]);
const other = { ...last, recoveryGuard: { ...guard, token: 'b'.repeat(32) } };
assert.equal(readLegacyChunks([first, other]).source, null);

// Single-writer test adapter. Real storage must persist across restarts.
const entries = new Map();
const storage = createMiniAppStorage({
  getStorageSync: key => entries.get(key) ?? '',
  setStorageSync: (key, value) => { entries.set(key, value); },
  getStorageInfoSync: () => ({ keys: [...entries.keys()] }),
});
// Reject a clock reversal before writing, then save two snapshots taken in the same millisecond.
const capture = new AbortController();
const archive = createStructureArchive({ scope:'demo',identityEpoch:1,recordingId:'web',policyVersion:'p',
  signal:capture.signal,persist:true,storage });
const structure = times => ({ sigillum:true,schemaVersion:1,source:'web',sdkVersion:'3',exportedAt:10,
  recording:{ captureMode:'structure',sessionId:'demo',startTime:0,endTime:10,
    events:times.map(timestamp => ({ type:2,timestamp,data:{ node:{ type:0,id:1,childNodes:[] } } })) } });
assert.equal(archive.save(structure([2,1])), false);
assert.equal(archive.save(structure([1,1])), true);
assert.equal(JSON.parse(exportRecordingDiagnostics(JSON.stringify(archive.read()),true)).state, 'ready');
capture.abort();
assert.equal(archive.read(), undefined);

const consent = new AbortController();
const options = {
  scope: 'demo', identityEpoch: 1, sessionId: 's1', recordingId: 'rec1',
  policyVersion: 'p1', actions: true, persist: true, send: true, signal: consent.signal,
  storage, sha256: bytes => createHash('sha256').update(bytes).digest('hex'),
};
const journal = new ActionJournal(options);
assert.ok(journal.seal(() => [{ type: 'tap', timestamp: 1700000000000, data: { text: 'OMIT_ME' } }]));
// The next segment may start at the previous timestamp but never earlier.
// 时间倒退的段不会占用段号，切换时钟后需使用新的录像编号。
assert.equal(journal.seal(() => [{ type: 'tap', timestamp: 1699999999999 }]), false);
assert.ok(journal.close());
assert.equal(journal.diagnosticState(), 'queued');
let pending;
assert.equal(await journal.flush(async segment => {
  pending = segment;
  return { status: 'accepted' }; // Incomplete receipt, keep the same bytes.
}), false);
assert.equal(pending.bytes.includes('OMIT_ME'), false);
assert.equal(readRecording(JSON.parse(pending.bytes)).schemaVersion, 2);
journal.dispose();
assert.equal(journal.diagnosticState(), 'forbidden');

// This demo grants the second owner its own signal for the same queue.
// 使用独立信号交接同一队列。若需共同撤权，两个实例可使用同一授权信号。
const nextConsent = new AbortController();
const resumed = new ActionJournal({ ...options,signal:nextConsent.signal });
consent.abort();
assert.equal(resumed.diagnosticState(), 'queued');
try {
  assert.ok(await resumed.flush(async segment => {
    assert.deepEqual(segment, pending);
    // Simulated receiver. Only acknowledge durable writes in production.
    return { version: 1, scope: options.scope, identityEpoch: options.identityEpoch,
      recordingId: options.recordingId, index: segment.index,
      sha256: segment.sha256, status: 'duplicate', durable: true };
  }));
  // A closed queue accepts receipts, but never another segment.
  // 分段全部确认后，已关闭的队列仍不再接收动作。
  assert.equal(resumed.diagnosticState(), 'unindexed');
  assert.equal(resumed.seal(() => [{ type: 'tap', timestamp: 1700000000001 }]), false);
  nextConsent.abort();
  assert.ok(resumed.erase());
  assert.equal(resumed.seal(() => []), false);
  console.log('Sigillum OK · legacy cache, strict read, projection, retry and local erasure');
} finally {
  resumed.dispose();
}

const file = JSON.stringify({ sessionId:'demo', events:[{ type:'tap', timestamp:10, data:{ value:'SECRET' } }] });
const report = exportRecordingDiagnostics(file, true);
assert.equal(JSON.parse(report).source, 'miniapp');
assert.ok(!report.includes('SECRET'));
assert.equal(exportRecordingDiagnostics(file, false), undefined);

const ranges = createRecordingIndex({ allowed:() => true, allowExport:() => true });
let elapsedMs = 0, viewId = 'v1';
const snapshot = () => ({ version:1, scope:'demo', identityEpoch:1, sessionId:'s1', runtimeId:'rt',
  policyVersion:'p1',viewId,occurredAtMs:10000 + elapsedMs, elapsedMs,
  clockEpoch:0,clockQuality:'monotonic',sampleRate:1 });
const detach = ranges.connect(snapshot);
const span = ranges.begin('rec1',0);
elapsedMs = 100;
const points = JSON.stringify({ version:1,kind:'feedback',points:[{ id:'R1',link:snapshot() }] });
elapsedMs = 200;
assert.ok(span.end(200));
const locate = () => locateFeedback('R1', points, ranges.exportJSON(), { scope:'demo',identityEpoch:1,policyVersion:'p1',
  feedbackAllowed:() => true, recordingAllowed:id => id === 'rec1' });
const result = locate();
assert.equal(result.state,'unique');
assert.equal(result.hitMs,100);
// An accidental offset reset on another visit makes a precise jump unreliable.
// 同一录像跨访问时需沿用播放器偏移。误从零开始时只显示候选。
viewId = 'v2';
const another = ranges.begin('rec1',0);
elapsedMs = 400;
assert.ok(another.end(200));
const uncertain = locate();
assert.equal(uncertain.state,'approximate');
assert.ok(!('seekMs' in uncertain));
// Stale callbacks do not close a replacement reader.
// 连接被替换后，旧回调不能关闭新连接。
const stale = ranges.begin('rec1', 200);
const disconnect = ranges.connect(snapshot);
detach();
assert.equal(stale.end(300),false);
assert.deepEqual(JSON.parse(ranges.exportJSON()).intervals,[]);
disconnect();
assert.equal(ranges.exportJSON(),undefined);
ranges.dispose();

// Hand off while the network is blocked. Only the next owner can acknowledge this row.
// 网络请求尚未结束时交接。迟到回执不能推进新实例的队列。
const handoff = { ...options, recordingId: 'rec2', signal: new AbortController().signal };
const sender = new ActionJournal(handoff);
assert.ok(sender.seal(() => [{ type: 'tap', timestamp: 10 }]));
let complete;
const inFlight = sender.flush(item => new Promise(resolve => {
  complete = () => resolve({ ...item, version: 1, status: 'accepted', durable: true,
    scope: handoff.scope, identityEpoch: handoff.identityEpoch, recordingId: handoff.recordingId });
}));
await Promise.resolve();
sender.dispose();
assert.equal(await inFlight, false);
const successor = new ActionJournal(handoff);
complete();
await Promise.resolve();
assert.equal(successor.diagnosticState(), 'queued');
assert.ok(successor.erase());
