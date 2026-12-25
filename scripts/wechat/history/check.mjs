import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { assess, inspect, verifyPins } from '../upstream.mjs';

export function historicalFile() {
  const bytes = readFileSync(new URL('structure-v1.json', import.meta.url));
  assert.equal(
    createHash('sha256').update(bytes).digest('hex'),
    'af8bed4e73a723fb99bc1543df32d618d46c0f1425216cc5cce3f3bb4d6df47f',
  );
  return bytes.toString('utf8');
}

export function verifyReview(archive) {
  verifyPins();
  const lock = JSON.parse(readFileSync(new URL('../upstream.lock.json', import.meta.url)));
  const row = {
    version: lock.version,
    'dist.tarball': lock.url,
    'dist.integrity': lock.integrity,
    'dist-tags': { latest: lock.version },
    gitHead: lock.registryGitHead,
    license: lock.license,
  };
  assert.equal(assess(row, row).status, 'current');
  const next = '999.0.0-test';
  const before = { ...row, 'dist-tags': { latest: next } };
  const after = {
    ...before,
    version: next,
    'dist.tarball': lock.url.replace(lock.version, next),
    license: 'unknown',
  };
  assert.deepEqual(assess(before, after), {
    package: lock.package,
    pinned: lock.version,
    latest: next,
    status: 'review-required',
    differences: ['license'],
  });
  for (const change of [
    { gitHead: null },
    { license: null },
    { 'dist.tarball': 'other' },
    { 'dist.integrity': 'bad' },
  ])
    assert.throws(() => assess({ ...row, ...change }, row));
  assert.throws(() => assess(row, after));
  const bytes = readFileSync(archive);
  assert.deepEqual(inspect(bytes, row).files, lock.filesSHA256);
  assert.throws(() => inspect(bytes.subarray(1), row), /integrity mismatch/);
  console.log('PASS independent pins, metadata drift, review-only upgrade and archive inventory');
}
