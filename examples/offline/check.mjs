import assert from 'node:assert/strict';
import { demo } from './pair.mjs';
const { points, ranges, lookup } = demo();
const first = lookup('R1'), second = lookup('R2');
assert.equal(first.state,'unique');
assert.equal(first.recordingId,'take-a');
assert.equal(first.hitMs,6200);
assert.equal(first.seekMs,1200);
assert.equal(second.state,'explicit');
assert.equal(second.recordingId,'take-b');
assert.equal(second.hitMs,500);
assert.equal(second.seekMs,0);
assert.notEqual(first.link.viewId,second.link.viewId);
assert.equal(first.link.observedViewId,second.link.viewId);
assert.equal(lookup('unknown').state,'missing');
assert.doesNotMatch(points + ranges, /refresh|home/);
console.log('PASS · late R1 → take-a +6200ms, R2 → take-b +500ms');
if (process.argv[2]) {
  const { writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  for (const [name,data] of [['feedback',points],['recordings',ranges]])
    writeFileSync(join(process.argv[2],name+'.json'),data,{flag:'wx'});
}
