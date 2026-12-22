import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex');
export const output = resolve('.release-candidate');
export const archive = join(output, 'package.tgz');
export const engines = ['chromium', 'firefox', 'webkit'];
export const scenarios = ['start-stop', 'retry', 'two-tab-cache', 'ui-replay', 'action-replay'];
const ci = process.env.GITHUB_ACTIONS === 'true';

export function route(version, tag, branch, commit, tip) {
  assert.equal(tag, 'v' + version, 'wrong tag');
  assert.match(commit, /^[a-f0-9]{40}$/);
  assert.equal(commit, tip, 'tag must point at the release branch tip');
  if (branch === 'main' && /^1\.\d+\.\d+$/.test(version)) return 'latest';
  if (branch === 'v2-dev' && /^2\.\d+\.\d+-beta\.\d+$/.test(version)) return 'beta';
  throw new Error('not an approved release line');
}

function source() {
  const pkg = json('package.json');
  const lock = json('package-lock.json');
  assert.equal(pkg.name, 'sigillum-js');
  for (const value of [lock, lock.packages['']]) {
    assert.equal(value.name, pkg.name);
    assert.equal(value.version, pkg.version, 'lockfile version mismatch');
  }
  const commit = git('rev-parse', 'HEAD');
  const workspaceClean = git('status', '--porcelain') === '';
  if (ci) {
    assert.equal(workspaceClean, true, 'unclean CI checkout');
    assert.equal(process.env.GITHUB_SHA, commit);
  }
  return {
    name: pkg.name, version: pkg.version, commit, workspaceClean,
    lockHash: sha('package-lock.json'), packageHash: sha('package.json'),
    run: ci ? process.env.GITHUB_RUN_ID : 'local',
  };
}

function create() {
  const metadata = source();
  mkdirSync(output, { recursive: true });
  const stage = mkdtempSync(join(output, 'pack-'));
  try {
    const [packed] = JSON.parse(execFileSync('npm', [
      'pack', '--ignore-scripts', '--json', '--pack-destination', stage, '--cache', join(stage, 'cache'),
    ], { encoding: 'utf8' }));
    assert.equal(packed.name, metadata.name);
    assert.equal(packed.version, metadata.version);
    assert.ok(packed.files.every(f => /^(dist\/|package\.json$|LICENSE$|README(?:\.zh_CN)?\.md$)/.test(f.path)));
    renameSync(join(stage, packed.filename), archive);
    const manifest = { ...metadata, archiveHash: sha(archive) };
    writeFileSync(join(output, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

export function verify(dir = output, expected = process.env.CANDIDATE_SHA256) {
  const manifest = json(join(dir, 'manifest.json'));
  const archiveHash = sha(join(dir, 'package.tgz'));
  assert.deepEqual(manifest, { ...source(), archiveHash }, 'candidate identity mismatch');
  if (expected !== undefined) assert.equal(archiveHash, expected, 'workflow artifact mismatch');
  return manifest;
}

export function checkReports(manifest, reports) {
  assert.equal(reports.length, engines.length);
  for (const engine of engines) {
    const matches = reports.filter(r => r.engine === engine);
    assert.equal(matches.length, 1, 'missing or duplicate engine');
    assert.deepEqual(matches[0], { engine, manifest, passed: scenarios });
  }
}

export function releaseChannel(m) {
  assert.ok(ci && process.env.GITHUB_REF_TYPE === 'tag', 'release requires tag workflow');
  const branch = m.version.startsWith('1.') ? 'main' : 'v2-dev';
  const tip = git('ls-remote', '--exit-code', 'origin', 'refs/heads/' + branch).split(/\s/)[0];
  return route(m.version, process.env.GITHUB_REF_NAME, branch, m.commit, tip);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const action = process.argv[2];
  assert.ok(['create', 'verify', 'reports', 'publish-check'].includes(action));
  if (action === 'create') create();
  if (ci && action !== 'create') assert.match(process.env.CANDIDATE_SHA256 ?? '', /^[0-9a-f]{64}$/);
  const manifest = verify();
  console.log('Verified candidate', manifest);
  if (action === 'reports' || action === 'publish-check') {
    checkReports(manifest, engines.map(engine => json(join(output, engine + '.json'))));
  }
  if (action === 'publish-check') {
    const channel = releaseChannel(manifest);
    writeFileSync(process.env.GITHUB_OUTPUT, 'channel=' + channel + '\n', { flag: 'a' });
  }
}
