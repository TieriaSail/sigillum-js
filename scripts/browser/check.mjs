import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { archive, engines, output, scenarios, verify } from '../candidate.mjs';

assert.equal(process.env.GITHUB_ACTIONS, 'true', 'Only run on an isolated Actions runner');
assert.equal(process.env.HOSTED_RUNNER, 'github-hosted');
assert.equal(process.platform, 'linux');
const engine = process.argv[2];
assert.ok(engines.includes(engine));
const manifest = verify();
const { default: playwright } = await import('playwright');
const browser = await playwright[engine].launch({headless: true});
const sdk = execFileSync('tar', ['-xOzf', archive, 'package/dist/index.js']);
const rrweb = readFileSync('node_modules/rrweb/dist/rrweb.js');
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
        contentType: 'text/html', body: '<!doctype html><script type="importmap">{"imports":{"rrweb":"/rrweb.js"}}</script><button>Test</button>',
      });
      if (path !== '/sdk.js' && path !== '/rrweb.js') return route.abort();
      return route.fulfill({ contentType: 'text/javascript', body: path === '/sdk.js' ? sdk : rrweb });
    });
    try {
      await page.goto('https://example.invalid/');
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
        const v2 = version.startsWith('2.');
        if (v2 && mod.SDK_VERSION !== version) throw new Error('wrong runtime version');
        const recorder = new mod.SessionRecorder({
          cache: {enabled: false}, maxRetries: 1,
          chunkedUpload: {enabled: true, interval: 60000},
          ...(v2 ? {onUpload: upload} : {onChunkUpload: upload}),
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
