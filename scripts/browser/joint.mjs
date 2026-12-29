// Additional integration evidence only. Never rebuild or substitute either SDK.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { archive, engines, output, verify } from '../candidate.mjs';
import { buildViewer } from '../../examples/offline/build.mjs';
import { check as checkProfile } from '../wechat/package/check.mjs';
import { prepare } from '../wechat/arms/prepare.mjs';
import { sample as sceneSample } from '../../examples/wechat/surfaces/replay.mjs';
import { historicalFile } from '../wechat/history/check.mjs';
import { scrollSample } from '../../examples/wechat/scroll.mjs';
import { capture } from '../wechat/arms/verify.mjs';
import { pixels, measure } from './replay-evidence.mjs';
import { sample } from '../../examples/offline/samples.mjs';

assert.equal(process.env.GITHUB_ACTIONS, 'true', 'Only run on an isolated Actions runner');
assert.equal(process.env.HOSTED_RUNNER, 'github-hosted');
assert.equal(process.platform, 'linux');
assert.match(process.env.CANDIDATE_SHA256 ?? '', /^[0-9a-f]{64}$/);
const sigillum = verify();
const partner = join(output,'aemeath');
const packed = join(partner,'package.tgz');
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const aemeath = JSON.parse(readFileSync(join(partner,'manifest.json'),'utf8'));
assert.deepEqual(aemeath, {
  schemaVersion:1, name:'aemeath-js', version:'3.0.0-beta.1', workspaceClean:true,
  commit:'c1ff26d6d19ff6e16dec623257058f549ef1266f',
  lockHash:'15e8c9be787df50a87d05b7498f750337cb3d7a7dfed90eab56c50774634c61d',
  archiveHash:'4675e2319a08490264929f8d0f5d205d385c2c7f6d73083f86abea2fa7050ceb',
});
assert.equal(digest(packed), aemeath.archiveHash);
const dir = join(output,'joint');
mkdirSync(dir, { recursive:true });
const extract = (file, name) => execFileSync('tar',['-xOzf',file,'package/dist/' + name]);
const sdk = extract(archive,'observation.js');
const entry = join(output,'observation.js');
writeFileSync(entry, sdk);
await buildViewer(dir, entry);
const viewer = join(dir,'standalone.html');
const modules = new Map([
  ['/s/observation.js',sdk],
  ['/s/index.js',extract(archive,'index.js')],
  ['/rrweb.js',readFileSync('node_modules/rrweb/dist/rrweb.js')],
  ['/remount.mjs',readFileSync('scripts/browser/remount.mjs')],
  ...['scripts/browser/joint-host.mjs','scripts/browser/business.mjs','examples/offline/rollout.mjs'].map(path => ['/' + path,readFileSync(path)]),
]);
for (const file of execFileSync('tar',['-tzf',packed],{ encoding:'utf8' }).split('\n')) {
  const match = /^package\/dist\/((?:observation|core\/Logger|plugins\/(?:OfflinePersistencePlugin|UploadPlugin)|chunk-[\w-]+)\.js)$/.exec(file);
  if (match) modules.set('/a/' + match[1],extract(packed,match[1]));
}
// Separate from both packages. Load only the pinned compiler, recorder and
// player archive for this integration lab. No SDK entry imports the engine.
const wechat = join(output,'wechat');
const lock = JSON.parse(readFileSync('scripts/wechat/upstream.lock.json'));
const upstream = join(output,'arms.tgz');
assert.equal(lock.url,'https://registry.npmjs.org/@arms/miniapp-replay/-/miniapp-replay-0.1.0.tgz');
execFileSync('curl',['--fail','--silent','--show-error','--max-time','60','--retry','2','-o',upstream,lock.url]);
await prepare(upstream,'examples/wechat/fixture',JSON.parse(readFileSync('examples/wechat/policy.json')),wechat);
const replayFile = JSON.stringify({version:1,recordingId:'demo',index:0,events:await capture(wechat)});
for (const name of ['index','view','upstream']) {
  modules.set('/wechat/'+name+'.mjs',readFileSync(join(wechat,'browser',name+'.mjs')));
}
writeFileSync(join(dir,'wechat-sample.json'),replayFile);
writeFileSync(join(dir,'wechat-build.json'),readFileSync(join(wechat,'manifest.json')));

const legacy = historicalFile();
assert.equal(replayFile,legacy);
const scroll = await scrollSample(wechat);
writeFileSync(join(dir,'wechat-scroll.json'),scroll);

const scene = join(output,'scene');
const scenePath = 'examples/wechat/surfaces';
await prepare(upstream,scenePath+'/fixture',JSON.parse(readFileSync(scenePath+'/policy.json')),scene);
for (const name of ['index','view','upstream']) {
  assert.deepEqual(readFileSync(join(scene,'browser',name+'.mjs')),modules.get('/wechat/'+name+'.mjs'));
}
const visits = await sceneSample(scene);
writeFileSync(join(dir,'visits.json'),JSON.stringify(visits));
writeFileSync(join(dir,'scene-build.json'),readFileSync(join(scene,'manifest.json')));

// Private consumer profile only. Keep the verified SDKs and existing scenes intact.
let nativeVisits;
const scratch = mkdtempSync(join(tmpdir(),'wechat-profile-'));
try {
  const profile = await checkProfile(upstream,join(scratch,'local'));
  assert.equal(profile.evidence.base, sigillum.archiveHash);
  assert.equal(profile.evidence.upstream, lock.sha256);
  assert.deepEqual(profile.visits, visits);
  nativeVisits = profile.native;
  writeFileSync(join(dir,'native-visits.json'),JSON.stringify(nativeVisits));
  modules.set('/profile.mjs',profile.player);
  writeFileSync(join(dir,'wechat-profile.json'),JSON.stringify(profile.evidence,null,2)+'\n');
} finally { rmSync(scratch,{recursive:true,force:true}); }

async function verifyScenes(page,engine,profile=false) {
  await page.goto(origin+'/');
  const moments=[0,800,1600,2400,3200,4000,4500,4800,5000,5800,6600,7400,8200,9000,9500,7400,2400,800,0];
  const trace = await page.evaluate(async ({visits,moments,profile})=>{
    const {createJourney}=await import(profile?'/profile.mjs':'/wechat/index.mjs');
    const root=document.querySelector('main'), grant=new AbortController();
    const player=createJourney(root,visits,grant.signal);
    const frame=root.firstElementChild,doc=frame.contentDocument;
    frame.style.width='320px';
    frame.style.height='420px';
    const result=[];
    for (const time of moments) {
      player.seek(time);
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      const row=doc.querySelector('main').children;
      const status=player.status();
      if (!status.complete || status.position!==time || status.visible!==!!row.length)
        throw Error('Invalid page boundary '+time);
      if(doc.querySelector('style[src],script,img,input,button,form,[href],[src]') ||
         window.scrollY!==0 || frame.contentWindow.scrollY!==0)
        throw Error('Unexpected host effect '+time);
      if(!row.length){ result.push([time,status.page]);continue; }
      const rect=row[1].getBoundingClientRect();
      result.push([time,status.page,row[1].scrollTop,row[3].scrollTop,row[2].textContent,
        row[1].querySelectorAll('[data-kind="image"]').length,
        rect.left,rect.top,rect.width,rect.height,
        frame.contentWindow.getComputedStyle(row[2]).borderRadius,row[0].dataset.tone]);
    }
    grant.abort();
    if(root.children.length)throw Error('View still mounted');
    return result;
  },{visits,moments,profile});
  writeFileSync(join(dir,engine+(profile?'-profile.json':'-scene.json')),JSON.stringify(trace));
  assert.deepEqual(trace,moments.map(time=>{
    const second=time>=5000,t=time%5000,visit=Number(second);
    if(t>=4500)return [time,visit];
    return [time,visit,t>=800&&t<4000?(second?64:124):0,t>=1600?(second?88:52):0,
      (t>=3200)!==second?'ON':'OFF',t>=2400?6:5,10,72,280,second?156:204,'22px',second?'teal':'ink'];
  }));
}

async function verifyWechatHistory(page,engine) {
  await page.goto(origin+'/');
  const observed = await page.evaluate(async ({legacy,scroll}) => {
    const {createPlayer} = await import('/wechat/index.mjs');
    const root = document.querySelector('main');
    const grant = new AbortController();
    const a = createPlayer(root,legacy,'demo',grant.signal);
    const b = createPlayer(root,scroll,'scroll',grant.signal);
    const [oldFrame,frame] = root.children;
    const trace = [];
    for (const ms of [0,10,20,30,40,50,30,20,10,0]) {
      a.seek(ms);
      b.seek(ms);
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      trace.push([ms,oldFrame.contentWindow.scrollY,frame.contentWindow.scrollY,b.status().scrollTop,
        frame.contentDocument.querySelectorAll('[data-kind="image"]').length,window.scrollY]);
      if (a.status().visible !== (ms!==50) || b.status().visible !== (ms!==50))
        throw Error('Unexpected history state at '+ms);
    }
    grant.abort();
    if (root.childElementCount) throw Error('Retained versioned frame');
    return trace;
  },{legacy,scroll});
  writeFileSync(join(dir,engine+'-scroll.json'),JSON.stringify(observed));
  assert.deepEqual(observed,[0,10,20,30,40,50,30,20,10,0].map(ms=>{
    const top=[0,96,96,192,0,0][ms/10];
    return [ms,0,top,top,[8,8,9,9,9,0][ms/10],0];
  }));
}

async function verifyWechat(page) {
  await page.goto(origin+'/');
  await page.evaluate(async file=>{
    const {createPlayer}=await import('/wechat/index.mjs');
    const root=document.querySelector('main');
    const a=new AbortController(), b=new AbortController();
    a.signal.addEventListener('abort',e=>e.stopImmediatePropagation());
    const first=createPlayer(root,file,'demo',a.signal);
    const second=createPlayer(root,file,'demo',b.signal);
    const [left,right]=root.children;
    const count=(frame,kind)=>frame.contentDocument.querySelectorAll('[data-kind="'+kind+'"]').length;
    if (left.getAttribute('sandbox')!=='allow-same-origin'||count(right,'image')!==2)
      throw Error('Unexpected baseline');
    for (const [at,kind,n] of [[10,'button',1],[20,'image',3],[30,'image',3],[40,'map',1],
      [50,'map',0],[0,'image',2],[30,'image',3]]) {
      first.seek(at);
      if (count(left,kind)!==n || first.status().visible!==(at!==50) ||
          first.status().label!==(at===30?'mark':'') || count(right,'image')!==2)
        throw Error('Wrong WeChat state at '+at);
      if (left.contentDocument.querySelector('script,img,button,form,[src],[href]'))
        throw Error('Unexpected replay content');
    }
    first.setSpeed(2);
    first.play();
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    first.pause();
    a.abort();
    first.seek(0);
    if (!first.status().disposed || root.childElementCount!==1) throw Error('Interrupted cleanup');
    b.abort();
    if (root.childElementCount) throw Error('Retained document');
  },replayFile);
}

const { default: playwright } = await import('playwright');
const origin = 'https://example.invalid';
const pageHTML = '<!doctype html><button>Refresh</button><main></main>';
const scenarios = ['logging-first','replay-first','offline-viewer','wechat-replay','wechat-history','wechat-scenes','wechat-subpaths','business','wechat-layout','remount','wechat-pixels','large-replay'];

async function layout(page, engine) {
  await page.goto(origin+'/');
  const actual = await page.evaluate(async visits => {
    const {createJourney} = await import('/profile.mjs');
    const root = document.querySelector('main');
    const grant = new AbortController();
    const player = createJourney(root,visits,grant.signal);
    const frame = root.firstElementChild;
    const doc = frame.contentDocument;
    const trace = [];
    for (const n of [0,1,2,1,0]) {
      player.seek(1000*n+250);
      await new Promise(resolve=>requestAnimationFrame(resolve));
      const boxes = [...doc.querySelector('main').children];
      if (doc.querySelector('canvas,map,video,[src],[href],script,object') || !player.status().complete)
        throw Error('Unexpected native replay content');
      trace.push([player.status().page, ...boxes.map(box=>box.dataset.tone),
        frame.contentWindow.getComputedStyle(boxes[0]).borderTopLeftRadius,
        boxes[0].getBoundingClientRect().top, boxes[1].getBoundingClientRect().height]);
    }
    grant.abort();
    if (root.childElementCount) throw Error('Layout survived withdrawal');
    return trace;
  }, nativeVisits);
  assert.deepEqual(actual,[0,1,2,1,0].map(n=>[n,'teal','mist','ink','paper',[8,10,11][n]+'px',50,90]));
  writeFileSync(join(dir,engine+'-layout.json'),JSON.stringify(actual));
}

async function checkRemount(page, engine) {
  const rows = [];
  for (const mode of ['none', 'logging', 'replay', 'both']) {
    await page.goto(origin + '/');
    const result = await page.evaluate(async mode => {
      const { remount } = await import('/remount.mjs');
      const logging = mode === 'logging' || mode === 'both' ? {
        ...await import('/a/core/Logger.js'),
        ...await import('/a/plugins/OfflinePersistencePlugin.js'),
        ...await import('/a/plugins/UploadPlugin.js'),
      } : undefined;
      const SessionRecorder = mode === 'replay' || mode === 'both'
        ? (await import('/s/index.js')).SessionRecorder : undefined;
      return remount({ logging, SessionRecorder });
    }, mode);
    assert.deepEqual(result.trace, ['Saved 1', '#after-1', 'Saved 2', '#after-2']);
    assert.equal(result.persisted, mode === 'logging' || mode === 'both' ? 2 : 0);
    assert.equal(result.sessions, mode === 'replay' || mode === 'both' ? 2 : 0);
    rows.push({ mode, ...result });
  }
  writeFileSync(join(dir, engine + '-remount.json'), JSON.stringify(rows, null, 2) + '\n');
}

async function business(page, engine) {
  const results = [];
  for (const mode of ['none','logging','replay','both']) {
    await page.goto(origin + '/');
    results.push(await page.evaluate(async mode => {
      const { checkout } = await import('/scripts/browser/business.mjs');
      return checkout({ mode, document, request:path => fetch(path),
        logging:['logging','both'].includes(mode) ? await import('/a/observation.js') : undefined,
        replay:['replay','both'].includes(mode) ? await import('/s/observation.js') : undefined,
        resource:() => new Promise(resolve => {
          const image = new Image();
          image.onload = () => resolve('unexpected');
          image.onerror = () => resolve('image-error');
          image.src = '/missing.png';
        }),
      });
    },mode));
  }
  for (const row of results) assert.deepEqual(row.trace,results[0].trace);
  assert.deepEqual(results.map(row => row.hitMs),[null,null,null,6200]);
  writeFileSync(join(dir,engine + '-business.json'),JSON.stringify(results,null,2)+'\n');
}

async function host(page, order) {
  await page.goto(origin + '/');
  await page.evaluate(() => {
    const button = document.querySelector('button');
    window.count = 0;
    window.business = function(event) {
      if (event.isTrusted && this === button && event.currentTarget === button) window.count++;
    };
    button.addEventListener('click',window.business);
  });
  const check = async expected => {
    await page.click('button');
    assert.equal(await page.evaluate(() => window.count),expected);
  };
  await check(1);
  const files = await page.evaluate(async order => {
    const load = () => import('/a/observation.js');
    const play = () => import('/s/observation.js');
    const [logging,replay] = order === 'logging-first' ? [await load(),await play()] : [await play(),await load()].reverse();
    const { start } = await import('/scripts/browser/joint-host.mjs');
    const { feedback, recordings, detach } = start(logging,replay,document);
    window.detach = detach;
    // A real second frame must notice revocation even if event delivery was stopped.
    const box = document.createElement('div');
    const controller = new AbortController();
    controller.signal.addEventListener('abort', e => e.stopImmediatePropagation(), { capture:true });
    const player = replay.createSafeReplay(box,JSON.stringify({ events:[0,60000].map(timestamp =>
      ({ type:2,timestamp,data:{ node:{ type:0,id:1,childNodes:[] } } })) }),controller.signal);
    try {
      player.play();
      controller.abort();
      if (!box.childElementCount) throw Error('Expected a pending projection before the next frame');
      await new Promise(resolve => requestAnimationFrame(resolve));
      if (box.childElementCount || !player.status().disposed) throw Error('Stale projection after frame');
    } finally { player.destroy(); }
    return { feedback, recordings };
  },order);
  const fixture = sample('late');
  for (const key of ['feedback','recordings'])
    assert.deepEqual(JSON.parse(files[key]),JSON.parse(fixture[key]),key + ' fixture drift');
  await check(2);
  await page.evaluate(() => window.detach());
  await check(3);
  await page.evaluate(() => document.querySelector('button').removeEventListener('click',window.business));
  await check(3);
  return files;
}

async function offline(page, engine, files) {
  assert.ok(files, 'missing exported SDK indexes');
  await page.goto(pathToFileURL(viewer).href);
  const panel = page.locator('article');
  const content = async () => { await panel.waitFor({ state:'visible' }); return panel.textContent(); };
  const empty = async () => {
    assert.ok(await panel.isHidden());
    assert.equal((await panel.textContent()).trim(),'');
  };
  for (const [key, pattern] of [['late',/1200 ms.*6200 ms/s],['explicit',/take-b.*500 ms/s],
    ['overlap',/重叠.*take-a.*take-c/s],['gap',/未找到覆盖/]]) {
    await page.click('[data-case="' + key + '"]');
    assert.match(await content(),pattern);
    if (key === 'gap' || key === 'overlap') assert.doesNotMatch(await content(),/建议起播/);
    if (key === 'late') {
      for (const width of [1024,375]) {
        await page.setViewportSize({ width,height:800 });
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        await page.screenshot({ path:join(dir,engine + '-' + width + '.png'),fullPage:true });
      }
    }
  }
  for (const field of ['feedback','recordings'])
    await page.setInputFiles('#' + field, { name:field + '.json',mimeType:'application/json',buffer:Buffer.from(files[field]) });
  for (const [field,value] of Object.entries({ ticket:'R1',scope:'demo',epoch:'1',policy:'p1' }))
    await page.fill('#' + field,value);
  const grant = page.locator('#grant');
  assert.ok(!await grant.isChecked());
  await empty();
  await grant.check();
  await page.click('button[type=submit]');
  assert.match(await content(),/本地文件.*demo-3.*demo-6.*take-a.*1200 ms.*6200 ms/s);
  await grant.uncheck();
  await empty();
  await grant.check();
  await page.fill('#scope','other');
  assert.ok(!await grant.isChecked());
  await grant.check();
  await page.click('button[type=submit]');
  assert.match(await content(),/范围不匹配/);
  assert.doesNotMatch(await content(),/demo-|take-/);
  await page.click('button[type=reset]');
  await empty();
  assert.ok(!await grant.isChecked());
}

const failures = [];
for (const engine of engines) {
  const browser = await playwright[engine].launch();
  const passed = [];
  let files;
  try {
    for (const test of scenarios) {
      const context = await browser.newContext({ serviceWorkers:'block' });
      const page = await context.newPage();
      const errors = [];
      page.setDefaultTimeout(8000);
      page.on('pageerror',error => errors.push(error.message));
      await context.route('**/*',route => {
        const url = new URL(route.request().url());
        if (test === 'offline-viewer' && url.href === pathToFileURL(viewer).href) return route.continue();
        if (test !== 'offline-viewer' && url.origin === origin) {
          if (test === 'business') {
            if (url.pathname === '/offline') return route.abort('failed');
            if (url.pathname === '/checkout') return route.fulfill({ status:503,body:'unavailable' });
            if (url.pathname === '/missing.png') return route.fulfill({ status:404,body:'' });
          }
          if (test === 'remount' && url.pathname === '/') return route.fulfill({
            contentType:'text/html',
            body:'<!doctype html><script type="importmap">{"imports":{"rrweb":"/rrweb.js"}}</script><main></main>',
          });
          if (url.pathname === '/') return route.fulfill({ contentType:'text/html',body:pageHTML });
          if (modules.has(url.pathname)) return route.fulfill({ contentType:'text/javascript',body:modules.get(url.pathname) });
        }
        errors.push('Unexpected request ' + url.pathname);
        return route.abort();
      });
      try {
        if (test === 'offline-viewer') await offline(page,engine,files);
        else if (test === 'wechat-replay') await verifyWechat(page);
        else if (test === 'wechat-history') await verifyWechatHistory(page,engine);
        else if (test === 'wechat-scenes') await verifyScenes(page,engine);
        else if (test === 'wechat-subpaths') await verifyScenes(page,engine,true);
        else if (test === 'wechat-layout') await layout(page,engine);
        else if (test === 'business') await business(page,engine);
        else if (test === 'remount') await checkRemount(page,engine);
        else if (test === 'wechat-pixels') await pixels(page,origin,nativeVisits,engine,dir);
        else if (test === 'large-replay') await measure(page,origin,engine,dir);
        else files = await host(page,test);
        assert.deepEqual(errors,[]);
        passed.push(test);
        console.log(engine,test,'passed');
      } catch (error) {
        console.error(engine,test,errors,error);
        failures.push(engine + '/' + test);
        await page.screenshot({ path:join(dir,engine + '-' + test + '-failure.png') }).catch(() => {});
      } finally { await context.close(); }
    }
    const report = { engine, browser:browser.version(), passed, sigillum, aemeath, viewerHash:digest(viewer) };
    writeFileSync(join(dir,engine + '.json'),JSON.stringify(report,null,2) + '\n');
    if (passed.length === scenarios.length) assert.deepEqual(passed,scenarios);
  } finally { await browser.close(); }
}
assert.deepEqual(failures,[]);
