// Migration rehearsal. Only previously reviewed, pinned archives may supply old code.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { migrateCache } from './browser/cache-upgrade.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const sha = data => createHash('sha256').update(data).digest('hex');
const name = 'sigillum-js';
const approved = new Map([
  ['9f4e176cfc2483472827037256df8e590cda92161e4417e22650378093afcb8b', '2.1.0-beta.5'],
  ['b26cea0e5623869856eb4cb3c8e51a0adfa768f7bb25725f88dfc7148bd901a9', '2.1.0-beta.6'],
]);

// Exercise the package's own export map. The checkout only supplies runtime dependencies.
export async function withPackages(previous, test) {
  const work = mkdtempSync(join(tmpdir(), name + '-upgrade-'));
  const load = (bytes, version) => {
    const dir = mkdtempSync(join(work,'consumer-'));
    execFileSync('tar',['-xzf','-','-C',dir],{input:bytes});
    const file = join(dir,'package/package.json');
    assert.equal(json(file).name,name);
    assert.equal(json(file).version,version);
    symlinkSync(join(root,'node_modules'),join(dir,'node_modules'),'dir');
    const require = createRequire(file);
    return { version, dist: join(dir, 'package/dist'), get:(suffix = '') => require(name + suffix) };
  };
  try {
    const manifest = json(join(root,'.release-candidate/manifest.json'));
    const archive = readFileSync(join(root,'.release-candidate/package.tgz'));
    assert.equal(manifest.name,name);
    assert.equal(manifest.version,json(join(root,'package.json')).version);
    assert.equal(manifest.archiveHash,sha(archive));
    assert.equal(manifest.lockHash,sha(readFileSync(join(root,'package-lock.json'))));
    assert.equal(manifest.commit,execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim());
    if (process.env.GITHUB_ACTIONS === 'true') {
      assert.equal(manifest.workspaceClean, true);
      assert.equal(manifest.commit, process.env.GITHUB_SHA);
      assert.equal(manifest.archiveHash, process.env.CANDIDATE_SHA256);
    }
    const bytes = readFileSync(previous);
    const version = approved.get(sha(bytes));
    assert.ok(version, 'Unknown historical archive');
    const older = load(bytes,version);
    const current = load(archive,manifest.version);
    console.log(name,version,'→',current.version,manifest.archiveHash);
    await test(older,current);
  } finally { rmSync(work,{recursive:true,force:true}); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const prepare = process.argv[2] === '--prepare-browser';
  const files = process.argv.slice(prepare ? 3 : 2);
  assert.ok(files.length, 'Pass at least one approved 2.x package.tgz path');
  const remaining = new Set(approved.values());
  for (const file of files) {
    await withPackages(file, async (older, current) => {
      assert.ok(remaining.delete(older.version), 'Duplicate historical version');
      await run(older, current);
      if (prepare) {
        const dest = join(root, '.release-candidate/upgrade', older.version, 'dist');
        cpSync(older.dist, dest, { recursive: true, force: false, errorOnExist: true });
      }
    });
  }
  if (prepare) assert.equal(remaining.size, 0, 'Missing historical version');
}

async function run(older,current) {
  for (const [from,to] of [[older,current],[current,older]]) {
    await verifyCache(from, to, current);
    const hides = new Set(), shows = new Set();
    const prior = Object.getOwnPropertyDescriptor(globalThis,'wx');
    const wx = { onAppHide:fn=>hides.add(fn), offAppHide:fn=>hides.delete(fn),
      onAppShow:fn=>shows.add(fn),offAppShow:fn=>shows.delete(fn) };
    Object.defineProperty(globalThis,'wx',{configurable:true,value:wx});
    const sent = [];
    let recorder;
    try {
      recorder = from.get('/miniapp').createMiniAppRecorder({
        onUpload:async file => { sent.push(JSON.stringify(file)); return {success:true}; },
      });
      recorder.start();
      assert.equal(hides.size,1);
      assert.equal(shows.size,1);
      recorder.track('tap',{type:'tap',timeStamp:10});
      await recorder.stop();
      assert.equal(sent.length,1);
      const data = JSON.parse(sent[0]);
      assert.equal(data.schemaVersion,1);
      const target = to.get();
      const payload = target.unwrapRecording(data).recording;
      assert.equal(target.detectRecordingSource(payload),'miniapp');
      assert.ok(payload.events.some(event=>event.type==='tap'));
      if (to === current) {
        const api = current.get('/observation');
        assert.equal(api.readRecording(data).source,'miniapp');
        assert.equal(JSON.parse(api.exportRecordingDiagnostics(sent[0],true)).source,'miniapp');
        assert.equal(api.exportRecordingDiagnostics(sent[0],false),undefined);
      }
      assert.equal(JSON.stringify(data),sent[0]);
    } finally {
      try { recorder?.destroy(); }
      finally {
        if (prior) Object.defineProperty(globalThis,'wx',prior);
        else delete globalThis.wx;
      }
    }
    assert.equal(hides.size + shows.size,0);
    console.log('PASS',from.version,'→',to.version,'v1 action file, one upload, lifecycle released');
  }
}

async function verifyCache(from, to, current) {
  const { IDBFactory, IDBKeyRange } = await import('fake-indexeddb');
  // Recovery does not start DOM capture. A minimal host keeps this check
  // usable before Node 20.19, which is below the jsdom development floor.
  const writer = from.get(), reader = to.get();
  const { readLegacyChunks } = current.get('/observation');
  const saved = new Map();
  const indexedDB = new IDBFactory();
  const window = { indexedDB, IDBKeyRange, location: new URL('https://example.test/') };
  const host = { window, document: {}, indexedDB, IDBKeyRange,
    MutationObserver: class {}, requestAnimationFrame: callback => setTimeout(callback, 0) };
  try {
    for (const [key, value] of Object.entries(host)) {
      saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
      Object.defineProperty(globalThis, key, { configurable: true, value });
    }
    await migrateCache(writer, reader, readLegacyChunks, 'migration');
    console.log('PASS', from.version, '→', to.version, 'Web cache: read-only import, snapshot recovery and owner isolation');
  } finally {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
}
