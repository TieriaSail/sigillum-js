// Run after package validation. Compile both translations against the same
// archive and execute them in an isolated consumer with no network transport.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
import { attachIfAvailable } from '../examples/offline/rollout.mjs';
import { buildViewer } from '../examples/offline/build.mjs';
import { checkViewer } from './check-viewer.mjs';

// Exercise host configuration and cleanup without requiring a logging dependency.
{
  const released = [];
  let allowed = true;
  const grant = { allowed: () => true };
  const options = {
    enabled: true, feedbackGrant: grant, recordingGrant: { allowed: () => allowed },
    session: { snapshot() { allowed = false; } },
    logging: { createFeedbackIndex: session => ({
      attach() { session.snapshot(); return () => released.push('detach'); },
      dispose() { released.push('feedback'); },
    }) },
    replay: { createRecordingIndex: () => ({ dispose() { released.push('recordings'); } }) },
  };
  const result = attachIfAvailable(options);
  assert.equal(result.state, 'standalone');
  assert.equal(result.reason, 'forbidden');
  result.dispose();
  assert.deepEqual(released, ['detach', 'recordings', 'feedback']);
  const unavailable = { ...options, get session() { throw Error('unavailable'); } };
  assert.equal(attachIfAvailable(unavailable).reason, 'failed');
  unavailable.enabled = false;
  assert.equal(attachIfAvailable(unavailable).reason, 'disabled');
  console.log('Rollout example: revocation during setup, cleanup and optional host fields passed');
}

const manifest = JSON.parse(readFileSync('.release-candidate/manifest.json', 'utf8'));
const bytes = readFileSync('.release-candidate/package.tgz');
assert.equal(createHash('sha256').update(bytes).digest('hex'), manifest.archiveHash);
const cwd = mkdtempSync(join(tmpdir(), 'sigillum-js-docs-'));
const modules = join(cwd, 'node_modules');
const pkg = join(modules, 'sigillum-js');
try {
  mkdirSync(pkg, { recursive: true });
  execFileSync('tar', ['-xzf', '-', '--strip-components=1', '-C', pkg], { input: bytes });
  symlinkSync(resolve('node_modules', 'rrweb'), join(modules, 'rrweb'), 'dir');
  await buildViewer(join(cwd, 'viewer'), join(pkg, 'dist/observation.js'));
  await checkViewer(join(cwd, 'viewer'));
  copyFileSync('examples/observation.mjs', join(cwd, 'example.mjs'));
  execFileSync(process.execPath, ['example.mjs'], { cwd, stdio: 'inherit' });

  const sources = [];
  for (const suffix of ['', '.zh_CN']) {
    const doc = 'README' + suffix;
    const markdown = readFileSync(join(pkg, doc + '.md'), 'utf8');
    const blocks = [...markdown.matchAll(/<!-- observation-example -->\s*```ts\r?\n([\s\S]*?)\r?\n```/g)];
    assert.equal(blocks.length, 1, doc + ' needs one marked TypeScript example');
    assert.match(blocks[0][1], /sigillum-js\/observation/);
    for (const ext of ['mts', 'cts']) {
      const file = doc + '.' + ext;
      writeFileSync(join(cwd, file), blocks[0][1]);
      sources.push(file);
    }
  }
  execFileSync(process.execPath, [resolve('node_modules/typescript/bin/tsc'), '--strict',
    '--skipLibCheck', '--module', 'NodeNext', '--target', 'ES2022', ...sources], { cwd, stdio: 'inherit' });
  // Real rrweb, simulated DOM. This check runs only in this Node process.
  const dom = new JSDOM('<!doctype html><body><p>EXAMPLE_PRIVATE</p></body>', {
    url: 'https://example.invalid/', pretendToBeVisual: true,
  });
  try {
    const w = dom.window;
    for (const key of ['window', 'document', 'location', 'history', 'navigator', 'MutationObserver',
      'HTMLInputElement', 'HTMLElement', 'HTMLFormElement', 'HTMLSelectElement', 'HTMLTextAreaElement',
      'HTMLCanvasElement', 'HTMLImageElement', 'HTMLMediaElement', 'SVGElement', 'HTMLStyleElement',
      'HTMLLinkElement', 'Document', 'DocumentFragment', 'Text', 'CSSStyleSheet', 'CustomEvent',
      'Event', 'EventTarget', 'AbortSignal', 'AbortController', 'Node', 'Element', 'NodeList',
      'CSSStyleDeclaration', 'ShadowRoot', 'getComputedStyle', 'requestAnimationFrame',
      'cancelAnimationFrame', 'MouseEvent']) {
      if (w[key] !== undefined) Object.defineProperty(globalThis, key, { value: w[key], configurable: true });
    }
    if (w.document.readyState !== 'complete') await new Promise(done => w.addEventListener('load', done, { once: true }));
    for (const file of sources) {
      const { capture } = await import(pathToFileURL(join(cwd, file.replace(/ts$/, 'js'))));
      const controller = new AbortController();
      const records = new Map();
      const { saved, archive, recorder } = await capture({
        read: key => records.get(key) ?? null,
        replace(key, previous, value) {
          if ((records.get(key) ?? null) !== previous) return false;
          records.set(key, value);
          return true;
        },
      }, controller.signal, file);
      assert.equal(saved, true);
      assert.equal(archive.read().recording.captureMode, 'structure');
      assert.ok(!JSON.stringify([...records.values()]).includes('EXAMPLE_PRIVATE'));
      controller.abort();
      assert.equal(archive.read(), undefined);
      assert.equal(recorder.exportRecording(), null);
      assert.ok(archive.erase());
    }
  } finally { dom.window.close(); }
  console.log('Packed observation examples passed in English and Chinese (ESM + CommonJS)');
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
