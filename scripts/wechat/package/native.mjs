// Executed only against installed private package subpaths.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { compile, compileStyles } from 'sigillum-js/wechat/compiler';
import { createRecorder, createSegments } from 'sigillum-js/wechat/recorder';
import { createJourney } from 'sigillum-js/wechat/player';
import { pageVisits } from './visits.mjs';

const [fixture, domPath] = process.argv.slice(2);
const require = createRequire(import.meta.url);
const { JSDOM } = require(domPath);
const policy = JSON.parse(readFileSync(join(fixture,'policy.json')));
const sheet = readFileSync(join(fixture,'index.wxss'),'utf8');
const styles = compileStyles(sheet,policy);
const templateMap = compile(fixture,policy);
assert.deepEqual(templateMap.surfaces,['view','view','view','view']);
assert.deepEqual(require('sigillum-js/wechat/compiler').compileStyles(sheet,policy),styles);
assert.deepEqual(compileStyles(sheet.trim().split('\n').reverse().join('\n'),policy),styles);
const privateData = /private|#header|\.wxss|diagram|canvas-id|latitude|longitude|movie/i;
assert.doesNotMatch(JSON.stringify({templateMap,styles}),privateData);
for (const invalid of [
  sheet + sheet, sheet + '/*tail*/', sheet.replace('#08786c','#000001'),
  sheet.replace('16rpx','129px'),sheet.replace('#movie','.movie'),sheet.replace('#movie','#other'),
  sheet.replace('16rpx','calc(2px)'),sheet.replace('16rpx','url(x)'),sheet.replace('16rpx','8px; border-radius:0px'),
  sheet.trim().split('\n').slice(1).join('\n'), ' '.repeat(8200)+sheet,
]) assert.throws(() => compileStyles(invalid,policy));
const wrong = structuredClone(policy);
wrong.surfaces[1].tag='map';
assert.throws(()=>compile(fixture,wrong),/opaque surface/);
let reads=0, tick=100, granted=true;
const data = {busy:false,cards:[{get title(){ reads++; }}],get privateLat(){ reads++; }};
const base = {templateMap,version:3,now:()=>tick,permitted:()=>granted,scrollPermitted:()=>true,layoutPermitted:()=>granted};
const ready=()=>new Promise(setImmediate);
const parts=[];
const owners=pageVisits(page=>{
  if (!granted) return;
  const recordingId='take-'+parts.length;
  let raw=null;
  const queue=createSegments({ scope:'example', policyVersion:'p1', identityEpoch:1, recordingId, version:3,
    permitted:()=>granted, sha256:bytes=>createHash('sha256').update(bytes).digest('hex'),
    storage:{read:()=>raw,replace(key,old,next){if(old!==raw)return false;raw=next;return true;}} });
  const recorder=createRecorder({...base,emit:queue.emit});
  assert.ok(recorder.ready(()=>page.data));
  parts.push({recordingId,queue});
  return recorder;
});
const list={data}, detail={data};
let last;
for (const [i,page] of [list,detail,list].entries()){
  tick=100+i*1000;
  const visit=owners.show(page);
  assert.equal(last?.unload()??false,false);
  last=visit;
  await ready();
  const r=visit.recorder;
  const stale=r.measureLayout(styles,375);
  const styleCopy=structuredClone(styles);
  const accept=r.measureLayout(styleCopy,375+i*75,30);
  styleCopy[0].tone='ink';
  assert.equal(stale(()=>{reads++;}),false);
  const rows=styles.map((_,j)=>({left:4,top:20+j*100,width:300,height:90,
    get dataset(){reads++;}, get radius(){reads++;},get tone(){reads++;}}));
  tick+=100;
  assert.ok(accept(()=>rows));
  assert.equal(accept(()=>{reads++;}),false);
  const late=r.measureLayout(styles,375);
  tick+=100;
  assert.ok(r.update(()=>({busy:true,cards:[{},{}]})));
  assert.equal(late(()=>{reads++;}),false);
  tick+=200;
  if(i!==1) assert.ok(visit.hide());
}
last.hide();
owners.dispose();
assert.equal(owners.show(list),undefined);
const visits=parts.map(({recordingId,queue})=>{
  const part=queue.peek();
  assert.equal(queue.status(),'drain');
  assert.doesNotMatch(part.bytes,privateData);
  queue.dispose();
  return {recordingId,segments:[part.bytes]};
});
const dom=new JSDOM('<main></main>',{pretendToBeVisual:true});
try {
  const root=dom.window.document.querySelector('main');
  const signal=new AbortController();
  const player=createJourney(root,visits,signal.signal);
  for(const n of [0,1,2,0]){
    player.seek(n*1000+250);
    const doc=root.firstChild.contentDocument;
    const row=doc.querySelector('main').children;
    assert.equal(row.length,4);
    assert.deepEqual([...row].map(x=>x.dataset.tone),['teal','mist','ink','paper']);
    assert.equal(row[0].style.top,'50px');
    assert.equal(row[0].style.borderRadius, [8,10,11][n]+'px');
    assert.equal(doc.querySelector('canvas,video,map,img,script,[src],[href]'),null);
    assert.equal(player.status().page,n);
  }
  signal.abort();
  assert.equal(root.childElementCount,0);
} finally {dom.window.close();}
for (const when of ['before','during','disposed','bad-style']) {
  granted=true;
  const stop=createRecorder({...base,emit:()=>true});
  assert.ok(stop.ready(()=>data));
  await ready();
  if (when==='bad-style') {
    assert.equal(stop.measureLayout([{unit:'em',radius:1,tone:'paper'}],375),undefined);
    assert.equal(stop.status(),'gap');
  }else{
    const finish=stop.measureLayout(styles,375);
    if(when==='disposed')stop();
    if(when==='before')granted=false;
    assert.equal(finish(()=>{
      if(when!=='during')reads++;
      granted=false;
      return styles.map(()=>({get left(){reads++;return 10;}}));
    }),false);
  }
  stop();
}
assert.equal(reads,0);
console.log(JSON.stringify(visits));
