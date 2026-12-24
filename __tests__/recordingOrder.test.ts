// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { createSafeReplay, createStructureArchive, exportRecordingDiagnostics,
  readLegacyChunks, readRecording } from '../src/observation';

const tree = (timestamp:number) => ({ type:2, timestamp, data:{ node:{ type:0,id:1,childNodes:[] } } });
const action = (timestamp:number) => ({ type:'tap',timestamp,data:{} });
const envelope = { sigillum:true,schemaVersion:1,sdkVersion:'3',source:'web',exportedAt:100 };
const snapshot = (...times:number[]) => ({ ...envelope, recording:{ captureMode:'structure',
  sessionId:'demo',startTime:0,endTime:100,duration:100,events:times.map(tree) } });
const inspect = (value:unknown) => JSON.parse(exportRecordingDiagnostics(JSON.stringify(value),true)!).state;
function fixture() {
  let row:string | null = null;
  const signal = new AbortController().signal;
  const open = () => createStructureArchive({ scope:'demo',identityEpoch:1,recordingId:'r',
    policyVersion:'p',persist:true, signal, storage:{
      read:() => row,
      replace(_key,old,next) {
        if (old !== row) return false;
        row = next;
        return true;
      },
    } });
  return { open, reverse() {
    const stored = JSON.parse(row!);
    stored.value.recording.events.reverse();
    row = JSON.stringify(stored);
  } };
}

it('rejects backwards timestamps before consuming a one-shot save, and plays ties', () => {
  const f = fixture();
  const a = f.open();
  expect(inspect(snapshot(2,1))).toBe('invalid');
  expect(a.save(snapshot(2,1))).toBe(false);
  expect(a.save(snapshot(1,1,3))).toBe(true);
  a.dispose();
  const b = f.open();
  const file = b.read();
  expect(inspect(file)).toBe('ready');
  const replay = createSafeReplay(document.createElement('div'),JSON.stringify(file),new AbortController().signal)!;
  try {
    expect(replay.status().position).toBe(1);
    replay.seek(2);
    expect(replay.status().position).toBe(2);
  } finally { replay.destroy(); b.dispose(); }
});

it('revalidates event order after reopening persisted bytes', () => {
  const f = fixture(), a = f.open();
  expect(a.save(snapshot(1,2))).toBe(true);
  a.dispose();
  f.reverse();
  const b = f.open();
  try { expect(b.read()).toBeUndefined(); } finally { b.dispose(); }
});

it.each([snapshot(2,1),{sessionId:'demo',events:[action(2),action(1)]}])(
  'rejects reversed input in the strict reader without sorting the source',file => {
    const before = JSON.stringify(file);
    expect(inspect(file)).toBe('invalid');
    expect(readRecording(file).source).toBeNull();
    expect(JSON.stringify(file)).toBe(before);
  });

it('checks event order across imported cache rows after sorting the chunk indices', () => {
  const row = (cacheChunkIndex:number,t:number) => ({sessionId:'demo',cacheChunkIndex,
    startTime:0,updatedAt:10,events:[tree(t)]});
  expect(readLegacyChunks([row(1,3),row(0,2)]).source).toBe('web');
  expect(readLegacyChunks([row(1,1),row(0,2)]).source).toBeNull();
});

function segments(web:boolean, firstSeq:number) {
  const props = web ? { source:'web',engine:'rrweb',engineVersion:'2' }
    : { source:'miniapp',engine:'actions',engineVersion:'1' };
  const one = web ? tree(1) : action(1);
  const segment = { ...envelope,...props,schemaVersion:2,recordingId:'rec',policyVersion:'p',integrity:'complete' };
  return [{ ...segment,index:0,firstSeq:0,lastSeq:1,recording:{ sessionId:'demo',events:[one,one] } },
    { ...segment,index:2,firstSeq,lastSeq:firstSeq,recording:{ sessionId:'demo',events:[one] } }];
}

it.each([true,false])('requires a missing segment to account for at least one event (web=%s)',web => {
  const invalid = segments(web,2);
  expect(invalid.every(s => readRecording(s).source !== null)).toBe(true);
  expect(inspect(invalid)).toBe('invalid');
  expect(inspect(segments(web,3))).toBe('gap');
});

it('applies the per-segment action limit inside a gap, without limiting web segments', () => {
  expect(inspect(segments(false,202))).toBe('gap');
  expect(inspect(segments(true,203))).toBe('gap');
  expect(inspect(segments(false,203))).toBe('invalid');
});

it.each([null,42,{},''])('rejects a malformed optional Web session (%j) before combining segments',sessionId => {
  const [first,last] = segments(true,2);
  const a = { ...first, recording:{ events:first.recording.events } };
  const b = { ...last, index:1, recording:{ events:last.recording.events } };
  expect(inspect([a,b])).toBe('ready');
  const malformed = { ...b,recording:{ ...b.recording,sessionId } };
  expect(readRecording(malformed).source).toBeNull();
  expect(inspect([a,malformed])).toBe('invalid');
});

it('keeps larger Web session names and detects switched owners', () => {
  const [first,last] = segments(true,2);
  const sessionId = 'legacy session ' + 'v'.repeat(150);
  const a = { ...first,recording:{ ...first.recording,sessionId } };
  const b = { ...last,index:1 };
  expect(inspect([a,b])).toBe('invalid');
  expect(inspect([a,{ ...b,recording:{ ...b.recording,sessionId } }])).toBe('ready');
});

it('compares each gap against its immediate predecessor, including after a real gap', () => {
  const [a,b] = segments(false,4);
  const c = { ...b,index:4,firstSeq:5,lastSeq:5 };
  expect(inspect([a,b,c])).toBe('invalid');
  expect(inspect([a,b,{ ...c,firstSeq:6,lastSeq:6 }])).toBe('gap');
});
