import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { verify, route, checkReports, output, engines, scenarios } from './candidate.mjs';

const manifest = verify();
const { commit } = manifest;
const dir = mkdtempSync(join(tmpdir(), 'candidate-control-'));
try {
  const archive = join(dir, 'package.tgz');
  const metadata = join(dir, 'manifest.json');
  const write = value => writeFileSync(metadata, JSON.stringify(value));
  assert.throws(() => verify(dir));
  write(manifest);
  assert.throws(() => verify(dir));
  copyFileSync(join(output, 'package.tgz'), archive);
  verify(dir);
  for (const key of Object.keys(manifest)) {
    write({ ...manifest, [key]: 'unexpected' });
    assert.throws(() => verify(dir));
  }
  write(manifest);
  assert.throws(() => verify(dir, 'wrong hash'));
  writeFileSync(archive, 'invalid');
  assert.throws(() => verify(dir));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
const reports = engines.map(engine => ({ engine, manifest, passed: scenarios }));
checkReports(manifest, reports);
for (const invalid of [
  ...['ui-replay', 'action-replay'].map(name => [
    { ...reports[0], passed: scenarios.filter(s => s !== name) }, ...reports.slice(1),
  ]),
  reports.slice(1), [reports[1], reports[1], reports[2]],
  [{ ...reports[0], passed: [] }, ...reports.slice(1)],
  [{ ...reports[0], manifest: { ...manifest, archiveHash: 'wrong' } }, ...reports.slice(1)],
]) assert.throws(() => checkReports(manifest, invalid));
for (const [version, line, channel] of [['1.2.3','main','latest'],['2.0.1-beta.2','v2-dev','beta']]) {
  const tag = 'v' + version;
  assert.equal(route(version, tag, line, commit, commit), channel);
  for (const wrong of ['dev', line === 'main' ? 'v2-dev' : 'main']) {
    assert.throws(() => route(version, tag, wrong, commit, commit));
  }
  assert.throws(() => route(version, tag, line, commit, 'not-tip'));
  assert.throws(() => route(version, 'v0.0.0', line, commit, commit));
}
assert.throws(() => route('3.0.0-beta.1', 'v3.0.0-beta.1', 'v2-dev', commit, commit));
console.log('Rejected missing or altered candidates, missing reports, wrong tags, branches and commits.');
