import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'tsup';
import { archive, engines, output, scenarios, verify } from '../candidate.mjs';

assert.equal(process.env.GITHUB_ACTIONS, 'true', 'Only run on an isolated Actions runner');
assert.equal(process.env.HOSTED_RUNNER, 'github-hosted');
assert.equal(process.platform, 'linux');
const engine = process.argv[2];
assert.ok(engines.includes(engine));
const manifest = verify();
const { default: playwright } = await import('playwright');
const replay = execFileSync('tar', ['-xOzf', archive, 'package/dist/replay/index.js']);
const ui = execFileSync('tar', ['-xOzf', archive, 'package/dist/ui/index.js']);
const sdk = execFileSync('tar', ['-xOzf', archive, 'package/dist/index.js']);
const rrweb = readFileSync('node_modules/rrweb/dist/rrweb.js');
await build({
  config: false, entry: ['scripts/browser/peers.mjs'], outDir: join(output, 'host'),
  silent: true, platform: 'browser', format: ['esm'], noExternal: [/.*/],
  define: { 'process.env.NODE_ENV': '"production"' },
});
const peers = readFileSync(join(output, 'host/peers.js'));
// Source-only WeChat lab. Keep this separate from the immutable SDK under test.
await build({ config:false,entry:['scripts/wechat/player.ts','scripts/wechat/recorder.ts'],outDir:join(output,'visual-lab'),
  silent:true, platform:'browser',format:['esm'],splitting:false });
const lab = readFileSync(join(output,'visual-lab/player.js'));
const observation = execFileSync('tar', ['-xOzf', archive, 'package/dist/observation.js']);
const modules = new Map([
  ['/visual-recorder.js', readFileSync(join(output,'visual-lab/recorder.js'))],
  ['/observation.js', observation], ['/visual-lab.js', lab],
  ['/replay.js', replay], ['/sdk.js', sdk], ['/rrweb.js', rrweb], ['/ui.js', ui], ['/peers.js', peers],
]);
modules.set('/resources.mjs', readFileSync('scripts/browser/resources.mjs'));
modules.set('/owners.mjs', readFileSync('scripts/browser/owners.mjs'));
for (const name of ['react', 'vue']) {
  modules.set('/' + name + '.js', execFileSync('tar', ['-xOzf', archive, 'package/dist/' + name + '.js']));
}
modules.set('/cache-upgrade.js', readFileSync('scripts/browser/cache-upgrade.mjs'));
for (const version of ['2.1.0-beta.5', '2.1.0-beta.6']) {
  modules.set('/' + version + '.js', readFileSync(join(output, 'upgrade', version, 'dist/index.js')));
}
const browser = await playwright[engine].launch({headless: true});
const passed = [];
try {
  for (const scenario of scenarios) {
    const context = await browser.newContext();
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await context.route('**/*', route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/') return route.fulfill({
        contentType: 'text/html', body: '<!doctype html><script type="importmap">{"imports":{"rrweb":"/rrweb.js","react":"/peers.js","react/jsx-runtime":"/peers.js"}}</script><button>Test</button>',
      });
      if (!modules.has(path)) return route.abort();
      return route.fulfill({ contentType: 'text/javascript', body: modules.get(path) });
    });
    try {
      await page.goto('https://example.invalid/');
      if (scenario === 'resource-lifecycle' || scenario === 'session-boundaries') {
        await page.evaluate(async test => {
          const { SessionRecorder } = await import('/sdk.js');
          const { verifyResources, verifySessionBoundaries } = await import('/resources.mjs');
          const verify = test === 'resource-lifecycle' ? verifyResources : verifySessionBoundaries;
          await verify(SessionRecorder);
        }, scenario);
        assert.deepEqual(errors, []);
        passed.push(scenario);
        continue;
      }
      if (scenario === 'framework-owners') {
        const result = await page.evaluate(async () => {
          const { default: React, createRoot } = await import('/peers.js');
          const { checkOwners } = await import('/owners.mjs');
          const react = await import('/react.js');
          const vue = await import('/vue.js');
          const { SessionRecorder } = await import('/sdk.js');
          return checkOwners({ React, createRoot, react, vue, SessionRecorder });
        });
        assert.deepEqual(result, { clicks: 1, seen: ['recording', 'paused', 'recording', 'paused'] });
        assert.deepEqual(errors, []);
        passed.push(scenario);
        continue;
      }
      if (scenario.startsWith('upgrade-')) {
        await page.evaluate(async version => {
          const older = await import('/' + version + '.js');
          const current = await import('/sdk.js');
          const { migrateCache } = await import('/cache-upgrade.js');
          const { readLegacyChunks } = await import('/observation.js');
          if (older.SDK_VERSION !== version) throw Error('Wrong historical SDK');
          await migrateCache(older, current, readLegacyChunks, 'upgrade');
          await migrateCache(current, older, readLegacyChunks, 'rollback');
        }, scenario.slice('upgrade-'.length));
        assert.deepEqual(errors, []);
        passed.push(scenario);
        continue;
      }
      if (scenario === 'action-replay') {
        await page.evaluate(async () => {
          const { default: React, createRoot } = await import('/peers.js');
          const { ActionChainPlayer, TimelinePlayer } = await import('/replay.js');
          const events = [0, 0, 2000].map(timestamp => ({ timestamp, type: 'tap', data: {} }));
          const seen = [];
          const timeline = new TimelinePlayer({
            events, onEvent: (_, index) => { seen.push(index); timeline.destroy(); },
          });
          timeline.play();
          if (seen.length !== 1 || timeline.getStatus() !== 'idle') throw Error('Late timeline event');

          const form = document.body.appendChild(document.createElement('form'));
          let submissions = 0;
          form.addEventListener('submit', event => { event.preventDefault(); submissions++; });
          const highlighted = [];
          const root = createRoot(form);
          try {
            root.render(React.createElement(ActionChainPlayer, {
              data: { sessionId: 'sample', startTime: 0, endTime: 2000, duration: 2000, events },
              onActionHighlight: (_, index) => highlighted.push(index),
            }));
            const deadline = performance.now() + 5000;
            while (!form.querySelector('button')) {
              if (performance.now() > deadline) throw Error('Action player did not mount');
              await new Promise(resolve => setTimeout(resolve, 20));
            }
            form.querySelector('button').click();
          } finally {
            root.unmount();
          }
          await new Promise(resolve => setTimeout(resolve, 150));
          if (submissions || highlighted.length !== 1 || highlighted[0] !== 0) throw Error('Action player affected the host');
        });
        assert.deepEqual(errors, []);
        passed.push(scenario);
        continue;
      }
      if (scenario === 'ui-replay') {
        await page.evaluate(async () => {
          const { SessionRecorder } = await import('/sdk.js');
          const { default: React, createRoot } = await import('/peers.js');
          const { ReplayPlayer } = await import('/ui.js');
          const recorder = new SessionRecorder({ cache: { enabled: false } });
          recorder.start();
          await recorder.stop();
          const data = recorder.exportRecording()?.recording;
          recorder.destroy();
          if (!data?.events.some(e => e.type === 2)) throw Error('Missing full snapshot');
          const target = document.body.appendChild(document.createElement('div'));
          target.style.cssText = 'width:640px;height:480px';
          const root = createRoot(target);
          const render = (data, className) => root.render(React.createElement(ReplayPlayer, {
            data, className, onFinish: () => {},
          }));
          const until = async (ready, label) => {
            const deadline = performance.now() + 5000;
            while (!ready()) {
              if (performance.now() > deadline) throw Error(label);
              await new Promise(resolve => setTimeout(resolve, 20));
            }
          };
          try {
            render({ ...data, events: data.events.slice(0, 1) }, 'invalid');
            await until(() => target.textContent.includes('Failed to load player'), 'Expected a rejected recording');
            render(data, 'valid');
            const frame = () => target.querySelector('iframe');
            const ready = () => frame()?.contentDocument?.querySelector('button')?.textContent === 'Test'
              && target.querySelector('button');
            await until(ready, 'Full snapshot did not recover');
            const first = frame();
            if (first.getAttribute('sandbox') !== 'allow-same-origin') throw Error('Unexpected replay sandbox');
            render(data, 'changed');
            await until(() => target.firstElementChild?.className === 'changed', 'Host did not rerender');
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            if (!first.isConnected || first !== frame() || !ready()) throw Error('Replay restarted after rerender');
          } finally {
            root.unmount();
          }
          if (target.childElementCount) throw Error('Replay retained after unmount');
        });
        assert.deepEqual(errors, []);
        passed.push(scenario);
        continue;
      }
      if (scenario === 'local-structure') {
        const result = await page.evaluate(async () => {
          const { SessionRecorder } = await import('/sdk.js');
          const { createSafeReplay } = await import('/observation.js');
          const parent = document.createElement('div');
          document.body.append(parent);
          const a = new AbortController(), b = new AbortController();
          const file = JSON.stringify({ events:[{ type:2, timestamp:5, data:{ node:{ id:1,type:0,
            childNodes:[{ id:2,type:2,tagName:'script',attributes:{ src:'/forbidden.js' } }] } } },
            { type:3, timestamp:20, data:{ source:0 } }] });
          const first = createSafeReplay(parent, file, a.signal);
          const second = createSafeReplay(parent, file, b.signal);
          first.seek(15);
          if (first.status().visual || !second.status().visual) throw Error('Shared playback state');
          first.seek(0);
          first.play();
          a.abort();
          if (parent.childElementCount !== 1) throw Error('Retained player');
          b.abort();
          if (parent.childElementCount) throw Error('Retained projection');
          const interrupted = new AbortController();
          const partial = createSafeReplay(parent, file, interrupted.signal);
          let attempted = false;
          interrupted.signal.removeEventListener = () => { attempted = true; throw Error('host cleanup failed'); };
          interrupted.abort();
          if (!attempted || parent.childElementCount || !partial.status().disposed || partial.status().visual)
            throw Error('Retained interrupted projection');
          const revoked = new AbortController();
          const append = parent.append.bind(parent);
          parent.append = (...nodes) => { revoked.abort(); append(...nodes); };
          if (createSafeReplay(parent, file, revoked.signal) !== undefined || parent.childElementCount)
            throw Error('Retained revoked mount');
          parent.remove();
          const { createVisualPlayer } = await import('/visual-lab.js');
          const fixture = JSON.stringify({ version:1, templateHash:'demo', recordingId:'r', frames:[
            { atMs:0,seq:0,kind:'initial',stream:1,tree:[{ id:1,visible:true,src:'/forbidden.png' }] },
            { atMs:5,seq:1,kind:'gap',stream:1 },
          ] });
          const plan = { templateHash:'demo',nodes:[{id:1}] };
          const labConsent = new AbortController();
          const box = document.createElement('div');
          document.body.append(box);
          const left = createVisualPlayer(box,fixture,'r',plan,labConsent.signal);
          const right = createVisualPlayer(box,fixture,'r',plan,labConsent.signal);
          left.seek(5);
          const [l,r] = box.querySelectorAll('iframe');
          if (l.contentDocument === r.contentDocument || l.getAttribute('sandbox') !== 'allow-same-origin' ||
              !l.contentDocument.querySelector('main').hidden || r.contentDocument.querySelector('main').hidden ||
              r.contentDocument.querySelector('img,script,form,a,link,[src]')) throw Error('Unsafe visual lab output');
          right.play();
          labConsent.abort();
          if (box.childElementCount) throw Error('Visual lab retained an iframe');
          {
            const { installVisualRecorder } = await import('/visual-recorder.js');
            const host = { Page: d => d, Component: d => d };
            const expected = { ...host };
            const template = { templateHash:'pair', coverage:'static-only',
              nodes:[{id:0,flag:'active'},{id:1,parentId:0,flag:'visible'}] };
            const frames = [];
            const recorder = installVisualRecorder(host, { expected, permitted:() => true,
              templateHash:'pair', template:() => template, emit:f => frames.push({...f,atMs:f.seq}) });
            const native = (patch, done) => done();
            const page = { data:{active:true,visible:false}, setData:native };
            const definition = host.Page({});
            definition.onLoad.call(page);
            if (page.setData === native) throw Error('Missing page hook');
            for (let i=1;i<=128;i++) {
              if (page.setData({visible:i%2===1, text:'OMITTED'}, () => i) !== i)
                throw Error('Lost callback result');
            }
            definition.onUnload.call(page);
            recorder.stop();
            const file = JSON.stringify({version:1,recordingId:'r',templateHash:'pair',frames});
            if (frames.length !== 129 || file.includes('OMITTED') || page.setData !== native ||
                host.Page !== expected.Page || host.Component !== expected.Component) throw Error('Invalid capture');
            const grant = new AbortController();
            grant.signal.addEventListener('abort', event => event.stopImmediatePropagation());
            const mounted = createVisualPlayer(box,file,'r',template,grant.signal);
            const child = box.firstElementChild.contentDocument.querySelector('fieldset fieldset');
            for (let i=128;i>=0;i--) {
              mounted.seek(i);
              if (mounted.status().seq !== i || child.hidden !== (i%2===0)) throw Error('Visual frame '+i);
            }
            grant.abort();
            mounted.seek(0);
            if (box.childElementCount || !mounted.status().disposed) throw Error('Lost revocation');
          }
          const failure = Error('visual mount interrupted');
          const insert = box.append.bind(box);
          box.append = (...nodes) => { insert(...nodes); throw failure; };
          let caught;
          try { createVisualPlayer(box,fixture,'r',plan,new AbortController().signal); }
          catch (error) { caught = error; }
          if (caught !== failure || box.childElementCount) throw Error('Incomplete visual mount rollback');
          box.remove();
          const marker = 'PRIVATE-SAMPLE';
          const button = document.querySelector('button');
          button.textContent = marker;
          button.dataset.sample = marker;
          document.title = marker;
          const original = history.pushState;
          const off = new SessionRecorder({ webAccess: { mode: 'off' } });
          off.start();
          if (off.getStatus() !== 'idle') throw Error('Disabled recorder started');
          off.destroy();
          const controller = new AbortController();
          let calls = 0;
          const local = new SessionRecorder({
            webAccess: { mode: 'local', dom: true, export: true, signal: controller.signal },
            onUpload: async () => { calls++; return { success: true }; },
            onEventEmit: () => { calls++; },
          });
          local.start();
          if (local.getStatus() !== 'recording' || original !== history.pushState) throw Error('Invalid local mode');
          button.click();
          await local.stop();
          const snapshot = local.exportRecording();
          const retained = snapshot?.recording.events.some(e => e.type === 2) === true;
          if (!retained || JSON.stringify(snapshot).includes(marker)) throw Error('Bad local projection');
          local.start();
          controller.abort();
          button.click();
          local.start();
          return [calls, local.getEventCount(), local.getStatus(), local.exportRecording(), original === history.pushState];
        });
        assert.deepEqual(result, [0, 0, 'idle', null, true]);
        assert.deepEqual(errors, []);
        passed.push(scenario);
        continue;
      }
      if (scenario === 'two-tab-cache') {
        const other = await context.newPage();
        other.on('pageerror', error => errors.push(error.message));
        await other.goto('https://example.invalid/');
        await other.evaluate(async () => {
          if (!navigator.locks?.request) throw new Error('Web Locks unavailable');
          // Keep a previous-generation connection open throughout recording.
          // Its raw store must never receive any of the new session's chunks.
          const previous = await new Promise((resolve, reject) => {
            const open = indexedDB.open('session-replay-cache', 2);
            open.onupgradeneeded = () => {
              const store = open.result.createObjectStore('recordings', { keyPath: 'id' });
              store.createIndex('sessionId', 'sessionId');
            };
            open.onsuccess = () => resolve(open.result);
            open.onerror = () => reject(open.error);
          });
          window.previousCount = () => new Promise((resolve, reject) => {
            const tx = previous.transaction('recordings', 'readonly');
            const count = tx.objectStore('recordings').count();
            tx.oncomplete = () => resolve(count.result);
            tx.onabort = () => reject(tx.error);
          });
          const { SessionRecorder } = await import('/sdk.js');
          window.uploads = [];
          const observer = new SessionRecorder({
            cache: { enabled: true }, maxRetries: 0,
            onUpload: async data => {
              window.uploads.push(data.sessionId);
              return { success: true };
            },
          });
          // Drain initial discovery against an empty store before the owner starts.
          if (!await observer.cacheManager.dbReady) throw new Error('no IndexedDB');
          if ((await observer.cacheManager.getAllSessions()).length) throw new Error('dirty store');
          window.recover = async id => {
            await observer.recoverCachedRecordings();
            return {
              uploads: window.uploads.slice(),
              stored: (await observer.cacheManager.getSessionChunks(id)).length,
            };
          };
        });
        const id = await page.evaluate(async () => {
          const { SessionRecorder } = await import('/sdk.js');
          const owner = new SessionRecorder({ cache: { enabled: true, saveInterval: 60000 } });
          window.owner = owner;
          owner.start();
          document.querySelector('button').click();
          owner.saveToCache();
          await owner.cacheWrite;
          owner.pause();
          if (owner.getStatus() !== 'paused') throw new Error('pause failed');
          return owner.getSessionId();
        });
        assert.deepEqual(await other.evaluate(id => window.recover(id), id), { uploads: [], stored: 1 });
        assert.equal(await other.evaluate(() => window.previousCount()), 0);
        await page.evaluate(() => window.owner.destroy());
        await other.evaluate(async () => {
          const { SessionRecorder } = await import('/sdk.js');
          for (const enabled of [false, () => false, () => { throw Error('no consent'); }]) {
            let calls = 0;
            const disabled = new SessionRecorder({
              enabled, cache: { enabled: true }, maxRetries: 0,
              beforeUpload(chunk) { calls++; return chunk; },
              onUpload: async () => { calls++; return { success: true }; },
            });
            try {
              disabled.start();
              await Promise.resolve();
              if (disabled.getStatus() !== 'idle' || disabled.cacheManager || calls) {
                throw Error('disabled recorder accessed cache');
              }
            } finally { disabled.destroy(); }
          }
        });
        assert.deepEqual(await other.evaluate(id => window.recover(id), id), { uploads: [id], stored: 0 });
        assert.deepEqual(await other.evaluate(id => window.recover(id), id), { uploads: [id], stored: 0 });
        await other.close();
        assert.deepEqual(errors, []);
        passed.push(scenario);
        continue;
      }
      const count = await page.evaluate(async ({scenario, version}) => {
        let clicks = 0;
        const button = document.querySelector('button');
        button.addEventListener('click', () => clicks++);
        button.click();
        const methods = ['pushState', 'replaceState'];
        const originals = methods.map(key => history[key]);
        const probe = (method, receiver) => {
          try { return Reflect.apply(method, receiver, [null, '', '#native']); }
          catch (error) { return error.name; }
        };
        const receivers = [null, undefined, {}, history];
        const baseline = originals.map(fn => receivers.map(receiver => probe(fn, receiver)));
        const mod = await import('/sdk.js');
        const sent = [];
        const upload = async chunk => {
          sent.push(JSON.stringify(chunk));
          if (scenario === 'retry' && sent.length === 1) throw new Error('lost reply');
          return {success: true};
        };
        if (mod.SDK_VERSION !== version) throw new Error('wrong runtime version');
        const recorder = new mod.SessionRecorder({
          cache: {enabled: false}, maxRetries: 1,
          chunkedUpload: {enabled: true, interval: 60000},
          onUpload: upload,
        });
        recorder.start();
        if (recorder.getStatus() !== 'recording') throw new Error('not recording');
        for (const [i, key] of methods.entries()) {
          if (history[key] === originals[i]) throw new Error('missing hook ' + key);
          for (const [j, receiver] of receivers.entries()) {
            if (probe(history[key], receiver) !== baseline[i][j]) throw new Error('receiver changed ' + key);
          }
          history[key](null, '', '#' + key);
        }
        if (recorder.getRouteChanges().length < 2) throw new Error('missing route changes');
        const sessionId = recorder.getSessionId();
        recorder.pause();
        if (recorder.getStatus() !== 'paused') throw Error('not paused');
        for (const [i, key] of methods.entries()) {
          if (history[key] !== originals[i]) throw Error('hook survived pause ' + key);
        }
        window.dispatchEvent(new Event('pagehide'));
        if (sent.length) throw Error('upload while paused');
        recorder.resume();
        if (recorder.getStatus() !== 'recording' || recorder.getSessionId() !== sessionId) {
          throw Error('resume lost the recording');
        }
        for (const [i, key] of methods.entries()) {
          if (history[key] === originals[i]) throw Error('missing hook after resume ' + key);
          for (const [j, receiver] of receivers.entries()) {
            if (probe(history[key], receiver) !== baseline[i][j]) throw Error('resume changed receiver ' + key);
          }
        }
        button.click();
        await recorder.stop();
        for (const [i, key] of methods.entries()) {
          if (history[key] !== originals[i]) throw new Error('failed to restore ' + key);
          history[key](null, '', '#after');
        }
        recorder.destroy();
        button.click();
        if (clicks !== 3) throw new Error('host click changed');
        const first = JSON.parse(sent[0]);
        if (first.chunkIndex !== 0 || !first.isFinal || !first.events.some(e => e.type === 2)) {
          throw new Error('missing final segment or full snapshot');
        }
        if (scenario === 'retry' && sent[0] !== sent[1]) throw new Error('retry changed');
        if (scenario === 'start-stop') {
          // Run the actual interval. Clearing while paused inside preparation
          // must retire this generation before its transport is invoked.
          let signal;
          let deadline;
          let dispatches = 0;
          const prepared = new Promise((resolve, reject) => {
            signal = resolve;
            deadline = setTimeout(() => reject(Error('missing scheduled segment')), 3000);
          });
          const interrupted = new mod.SessionRecorder({
            cache: { enabled: false }, maxRetries: 0,
            chunkedUpload: { enabled: true, interval: 25 },
            beforeUpload(chunk) {
              interrupted.pause();
              interrupted.clearRecording();
              signal(chunk);
              return chunk;
            },
            async onUpload() { dispatches++; return { success: true }; },
          });
          try {
            interrupted.start();
            const captured = await prepared;
            await new Promise(resolve => setTimeout(resolve, 0));
            if (captured.isFinal || !captured.events.some(e => e.type === 2) ||
                interrupted.getStatus() !== 'idle' || dispatches !== 0) {
              throw Error('cleared session dispatched a scheduled segment');
            }
          } finally {
            clearTimeout(deadline);
            interrupted.destroy();
          }

          // Exercise the packaged recorder with host properties denied independently.
          const restrict = (target, key) => {
            const descriptor = Object.getOwnPropertyDescriptor(target, key);
            Object.defineProperty(target, key, {
              configurable: true,
              get() { throw new DOMException('restricted', 'SecurityError'); },
            });
            return () => descriptor
              ? Object.defineProperty(target, key, descriptor)
              : Reflect.deleteProperty(target, key);
          };
          const partial = new mod.SessionRecorder({ cache: { enabled: true, saveInterval: 60000 } });
          try {
            const restoreNetwork = restrict(navigator, 'connection');
            try { partial.start(); } finally { restoreNetwork(); }
            if (partial.getStatus() !== 'recording' || partial.getMetadata()?.connectionType !== 'unknown') {
              throw Error('unavailable connection prevented startup');
            }
            window.dispatchEvent(new Event('pagehide'));
            while (partial.cacheWrite) await partial.cacheWrite;
            const read = () => partial.cacheManager.getSessionChunks(partial.getSessionId());
            if (!(await read()).some(row => row.events.some(e => e.type === 2))) throw Error('missing cached baseline');
            partial.pause();
            const restoreScreen = restrict(window, 'screen');
            try {
              partial.identify('fixture-owner');
              while (partial.cacheWrite) await partial.cacheWrite;
              if (!(await read()).some(row => row.metadata?.user?.userId === 'fixture-owner')) {
                throw Error('missing owner after denied screen read');
              }
              await partial.stop();
              const data = partial.exportRecording()?.recording;
              if (data?.metadata?.user?.userId !== 'fixture-owner' || data.screenResolution !== '') {
                throw Error('missing owner on export');
              }
            } finally { restoreScreen(); }
          } finally { partial.destroy(); }

          // Positive control first. Verify that opting out still works when
          // a custom packer would otherwise hide the event source.
          const input = document.body.appendChild(document.createElement('input'));
          const media = document.body.appendChild(document.createElement('video'));
          const scroller = document.body.appendChild(document.createElement('div'));
          let hostChanges = 0;
          input.addEventListener('change', () => hostChanges++);
          for (const enabled of [true, false]) {
            const packed = [];
            const captured = [];
            const probeRecorder = new mod.SessionRecorder({
              cache: { enabled: false },
              rrwebConfig: {
                recordInput: enabled, recordMedia: enabled, recordScroll: enabled,
                packFn(event) {
                  if (event.type === 3) packed.push(event.data.source);
                  return JSON.stringify(event);
                },
              },
              onEventEmit: item => captured.push(JSON.parse(item)),
            });
            try {
              probeRecorder.start();
              if (probeRecorder.getStatus() !== 'recording') throw Error('capture control failed to start');
              input.value = enabled ? 'allowed' : 'excluded';
              input.dispatchEvent(new Event('change', { bubbles: true }));
              scroller.dispatchEvent(new Event('scroll'));
              media.dispatchEvent(new Event('play'));
              await probeRecorder.stop();
              const observed = captured.filter(event => event.type === 3).map(event => event.data.source);
              if (!captured.some(event => event.type === 2)) throw Error('missing control snapshot');
              for (const source of [3, 5, 7]) {
                if (packed.includes(source) !== enabled || observed.includes(source) !== enabled) {
                  throw Error('incorrect capture option for source ' + source);
                }
              }
            } finally { probeRecorder.destroy(); }
          }
          if (hostChanges !== 2) throw Error('host change handler skipped');

          const password = document.body.appendChild(document.createElement('input'));
          const cleared = document.body.appendChild(document.createElement('textarea'));
          const marker = 'synthetic-private-';
          password.type = 'password';
          password.value = marker + 'initial';
          cleared.defaultValue = marker + 'cleared';
          cleared.value = '';
          const before = [];
          const packed = [];
          const emitted = [];
          let changes = 0;
          password.addEventListener('change', () => changes++);
          const change = value => {
            password.value = value;
            password.dispatchEvent(new Event('change', { bubbles: true }));
          };
          change(marker + 'native');
          const privacy = new mod.SessionRecorder({
            cache: { enabled: false },
            rrwebConfig: {
              privacy: { maskInputOptions: { email: true, textarea: true } },
              plugins: [{ name: 'inspect', options: {}, eventProcessor(event) {
                before.push(JSON.stringify(event));
                return event;
              } }],
              packFn(event) {
                const value = JSON.stringify(event);
                packed.push(value);
                return value;
              },
            },
            onEventEmit: event => emitted.push(event),
          });
          try {
            privacy.start();
            // Trigger change before the mutation observer can mark a revealed password.
            password.type = 'text';
            change(marker + 'changed');
            const added = document.createElement('input');
            added.type = 'email';
            added.defaultValue = marker + 'added';
            added.value = '';
            document.body.appendChild(added);
            await new Promise(resolve => setTimeout(resolve, 50));
            await privacy.stop();
            if (changes !== 2 || password.value !== marker + 'changed' || added.value || cleared.value ||
                added.defaultValue !== marker + 'added' || cleared.defaultValue !== marker + 'cleared') {
              throw Error('host form changed');
            }
            for (const stage of [before, packed, emitted]) {
              if (stage.some(value => value.includes(marker))) throw Error('masked input appeared in recording');
              const events = stage.map(value => JSON.parse(value));
              if (!events.some(e => e.type === 2) || !events.some(e => e.type === 3 && e.data.source === 5) ||
                  !events.some(e => e.data?.adds?.some(a => a.node.tagName === 'input'))) {
                throw Error('missing privacy probe events');
              }
            }
          } finally { privacy.destroy(); }

          const inputs = ['hidden', 'checkbox', 'radio'].map(type => {
            const field = document.body.appendChild(document.createElement('input'));
            field.type = type;
            field.value = marker + type;
            return field;
          });
          const masked = [];
          const allFields = new mod.SessionRecorder({
            cache: { enabled: false },
            rrwebConfig: { privacy: { maskAllInputs: true } },
            onEventEmit: event => masked.push(event),
          });
          try {
            allFields.start();
            for (const field of inputs) {
              field.checked = true;
              field.setAttribute('value', marker + field.type + '-changed');
              field.dispatchEvent(new Event('change', { bubbles: true }));
            }
            await new Promise(resolve => setTimeout(resolve, 50));
            await allFields.stop();
            if (JSON.stringify(masked).includes(marker) || !masked.some(e => e.type === 2) ||
                masked.filter(e => e.type === 3 && e.data.source === 5).length < inputs.length) {
              throw Error('missing or unmasked form controls');
            }
            for (const field of inputs) {
              if (!field.checked || field.value !== marker + field.type + '-changed') throw Error('host input changed');
            }
          } finally { allFields.destroy(); }
        }
        return sent.length;
      }, {scenario, version: manifest.version});
      assert.equal(count, scenario === 'retry' ? 2 : 1);
      assert.deepEqual(errors, []);
      passed.push(scenario);
    } catch (error) {
      await page.screenshot({path: join(output, engine + '-failure.png')}).catch(() => {});
      throw error;
    } finally {
      await context.close();
    }
  }
} finally {
  await browser.close();
}
assert.deepEqual(passed, scenarios);
writeFileSync(join(output, engine + '.json'), JSON.stringify({engine, manifest, passed}) + '\n');
console.log(engine, manifest.archiveHash, passed);
