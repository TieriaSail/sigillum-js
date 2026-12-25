// Maintenance only. Neither command installs a package or updates a lock.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const read = (name) => readFileSync(new URL(name, import.meta.url), 'utf8');
const lock = JSON.parse(read('./upstream.lock.json'));
const registry = 'https://registry.npmjs.org';
const url = (version) => registry + '/@arms/miniapp-replay/-/miniapp-replay-' + version + '.tgz';
const digest = (bytes, algorithm = 'sha256', encoding = 'hex') =>
  createHash(algorithm).update(bytes).digest(encoding);
const version = (value) => typeof value === 'string' && /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(value);

export function verifyPins() {
  assert.equal(lock.package, '@arms/miniapp-replay');
  assert.ok(version(lock.version));
  assert.equal(lock.url, url(lock.version));
  // Maintain an independent pin in each networked CI path.
  for (const file of ['../../.github/workflows/release-validation.yml', '../browser/joint.mjs']) {
    const pins = read(file).match(
      /https:\/\/registry\.npmjs\.org\/@arms\/miniapp-replay\/-\/miniapp-replay-[\w.-]+\.tgz/g,
    );
    assert.deepEqual(pins, [lock.url], 'Review upstream pin in ' + file);
  }
}

export function assess(pinned, latest) {
  for (const row of [pinned, latest]) {
    assert.ok(version(row.version));
    assert.equal(row['dist.tarball'], url(row.version));
    assert.match(row['dist.integrity'], /^sha512-[A-Za-z0-9+/]{86}==$/);
    assert.equal(row['dist-tags'].latest, latest.version, 'Registry changed during review');
  }
  assert.equal(pinned.version, lock.version);
  const changed = (row) =>
    ['gitHead', 'license', 'dist.integrity'].filter(
      (key) =>
        row[key] !==
        { gitHead: lock.registryGitHead, license: lock.license, 'dist.integrity': lock.integrity }[key],
    );
  assert.deepEqual(changed(pinned), [], 'Pinned metadata changed');
  const current = latest.version === lock.version;
  if (current) assert.deepEqual(changed(latest), [], 'Inconsistent latest metadata');
  return {
    package: lock.package,
    pinned: lock.version,
    latest: latest.version,
    status: current ? 'current' : 'review-required',
    differences: changed(latest),
  };
}

function metadata(tag) {
  return JSON.parse(
    execFileSync(
      'npm',
      [
        'view',
        lock.package + '@' + tag,
        'version',
        'dist-tags',
        'dist.tarball',
        'dist.integrity',
        'gitHead',
        'license',
        '--json',
        '--registry=' + registry,
        '--prefer-online',
        '--fetch-retries=1',
        '--fetch-timeout=15000',
      ],
      { encoding: 'utf8', timeout: 50000 },
    ),
  );
}

// Read members via stdout only. Never extract or evaluate an unapproved candidate.
export function inspect(bytes, expected) {
  assert.equal(
    'sha512-' + digest(bytes, 'sha512', 'base64'),
    expected['dist.integrity'],
    'Candidate integrity mismatch',
  );
  const tar = (...args) => execFileSync('tar', args, { input: bytes, maxBuffer: 8388608, timeout: 10000 });
  const names = tar('-tzf', '-').toString().trimEnd().split('\n');
  assert.ok(names.length <= 128 && new Set(names).size === names.length);
  const files = {};
  let pkg;
  for (const name of names) {
    assert.ok(
      /^package\/(?:[\w.-]+\/)*[\w.-]+$/.test(name) && !name.split('/').some((n) => n === '.' || n === '..'),
    );
    const contents = tar('-xOzf', '-', name);
    if (name === 'package/package.json') pkg = JSON.parse(contents);
    files[name] = digest(contents);
  }
  assert.equal(pkg?.name, lock.package);
  assert.equal(pkg.version, expected.version);
  assert.equal(pkg.license, expected.license);
  const base = lock.filesSHA256;
  const result = {
    version: pkg.version,
    license: pkg.license,
    sha256: digest(bytes),
    added: names.filter((path) => !Object.hasOwn(base, path)),
    changed: names.filter((path) => Object.hasOwn(base, path) && base[path] !== files[path]),
    removed: Object.keys(base).filter((path) => !Object.hasOwn(files, path)),
    files,
  };
  if (pkg.version === lock.version) {
    assert.equal(result.sha256, lock.sha256);
    assert.deepEqual(files, base);
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, path, ...extra] = process.argv.slice(2);
  assert.ok(
    !extra.length && ((command === 'check' && !path) || (command === 'inspect' && path)),
    'Use check or inspect <latest.tgz>',
  );
  verifyPins();
  const pinned = metadata(lock.version),
    latest = metadata('latest');
  const report = assess(pinned, latest);
  if (path) report.archive = inspect(readFileSync(path), latest);
  console.log(JSON.stringify(report, null, 2));
  if (report.status !== 'current') process.exitCode = 2;
}
