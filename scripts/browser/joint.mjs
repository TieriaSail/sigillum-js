// Additional integration evidence only. Never rebuild or substitute either SDK.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { archive, engines, output, verify } from '../candidate.mjs';
import { buildViewer } from '../../examples/offline/build.mjs';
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
  commit:'a32938ffaa5682c5e471587c3760c48ddc2a48b2',
  lockHash:'15e8c9be787df50a87d05b7498f750337cb3d7a7dfed90eab56c50774634c61d',
  archiveHash:'1a7865ec47c1dde9a378aa08280bc4b108dbd3fa0f5f816870276e0c41b10182',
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
  ...['scripts/browser/joint-host.mjs','examples/offline/rollout.mjs'].map(path => ['/' + path,readFileSync(path)]),
]);
for (const file of execFileSync('tar',['-tzf',packed],{ encoding:'utf8' }).split('\n')) {
  const match = /^package\/dist\/((?:observation|chunk-[\w-]+)\.js)$/.exec(file);
  if (match) modules.set('/a/' + match[1],extract(packed,match[1]));
}
const { default: playwright } = await import('playwright');
const origin = 'https://example.invalid';
const pageHTML = '<!doctype html><button>Refresh</button><main></main>';
const scenarios = ['logging-first','replay-first','offline-viewer'];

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
          if (url.pathname === '/') return route.fulfill({ contentType:'text/html',body:pageHTML });
          if (modules.has(url.pathname)) return route.fulfill({ contentType:'text/javascript',body:modules.get(url.pathname) });
        }
        errors.push('Unexpected request ' + url.pathname);
        return route.abort();
      });
      try {
        if (test === 'offline-viewer') await offline(page,engine,files);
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
