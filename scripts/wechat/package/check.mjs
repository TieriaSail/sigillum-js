// Exercise a real pack in a clean consumer without granting access to checkout imports.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  writeFileSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { archive, verify } from '../../candidate.mjs';
import { assemble } from './build.mjs';

const require = createRequire(import.meta.url);
// Use the builder that tsup resolves in this checkout. No consumer dependency.
const { buildSync } = createRequire(require.resolve('tsup'))('esbuild');
const here = fileURLToPath(new URL('.', import.meta.url));
const fixtures = resolve(here, '../../../examples/wechat');
const hash = (b) => createHash('sha256').update(b).digest('hex');
const read = (path) => JSON.parse(readFileSync(path));
const entries = ['recorder', 'player', 'compiler'];

function unpack(bytes, dir) {
  const pkg = join(dir, 'node_modules', 'sigillum-js');
  mkdirSync(pkg, { recursive: true });
  execFileSync('tar', ['-xzf', '-', '-C', pkg, '--strip-components=1'], { input: bytes });
  return pkg;
}
function files(dir, base = '') {
  return readdirSync(join(dir, base), { withFileTypes: true })
    .flatMap((e) => {
      const path = base + e.name;
      if (e.isDirectory()) return files(dir, path + '/');
      assert.ok(e.isFile(), path);
      return [path];
    })
    .sort();
}
function bundle(dir, path, format) {
  const name = JSON.stringify('sigillum-js' + path.slice(1));
  const contents = format === 'esm' ? 'export * from ' + name : 'module.exports = require(' + name + ')';
  const { outputFiles, metafile } = buildSync({
    absWorkingDir: dir,
    stdin: { contents, resolveDir: dir },
    bundle: true,
    write: false,
    platform: 'browser',
    format,
    metafile: true,
    logLevel: 'silent',
    external: ['react', 'react-dom', 'vue', 'rrweb', '@tarojs/*'],
  });
  return {
    bytes: outputFiles[0].contents,
    files: Object.keys(metafile.inputs).filter((p) => p !== '<stdin>'),
  };
}

function isolation(before, after) {
  const prefix = 'node_modules/sigillum-js/';
  const from = join(before, prefix),
    to = join(after, prefix);
  const normal = read(join(from, 'package.json')),
    preview = read(join(to, 'package.json'));
  assert.equal(preview.private, true);
  assert.equal(preview.publishConfig, undefined);
  assert.equal(Object.keys(normal.exports).length, 8);
  assert.deepEqual(
    Object.keys(preview.exports).slice(8),
    entries.map((n) => './wechat/' + n),
  );
  assert.deepEqual(
    Object.keys(preview.exports['./wechat/compiler']),
    ['node', 'types'],
    'compiler must be node-only',
  );
  for (const n of entries) delete preview.exports['./wechat/' + n];
  delete normal.publishConfig;
  assert.deepEqual(preview, { ...normal, private: true });
  const old = files(from);
  assert.deepEqual(
    files(to).filter((p) => !p.startsWith('dist/wechat/')),
    old,
  );
  for (const path of old)
    if (path !== 'package.json')
      assert.deepEqual(readFileSync(join(from, path)), readFileSync(join(to, path)), path);
  const lock = read(join(here, '../upstream.lock.json'));
  assert.equal(
    hash(readFileSync(join(to, 'dist/wechat/player/upstream.mjs'))),
    lock.filesSHA256['package/dist/player/index.mjs'],
  );
  for (const name of ['LICENSE', 'THIRD-PARTY-NOTICES.md'])
    assert.equal(hash(readFileSync(join(to, 'dist/wechat', name))), lock.filesSHA256['package/' + name]);
  const unchanged = {},
    isolated = {};
  let player;
  for (const format of ['esm', 'cjs']) {
    for (const path of Object.keys(normal.exports)) {
      const result = bundle(after, path, format);
      assert.deepEqual(result, bundle(before, path, format), format + ' ' + path);
      unchanged[format + ' ' + path] = hash(result.bytes);
    }
    // Failing on transitive Node built-ins would mask an exposed compiler.
    assert.throws(
      () => bundle(after, './wechat/compiler', format),
      (error) =>
        error.errors?.length === 1 &&
        error.errors[0].location?.file === '<stdin>' &&
        error.errors[0].text === 'Could not resolve "sigillum-js/wechat/compiler"',
    );
    for (const name of ['recorder', 'player']) {
      const result = bundle(after, './wechat/' + name, format);
      assert.ok(
        result.files.length && result.files.every((f) => f.startsWith(prefix + 'dist/wechat/' + name + '/')),
      );
      const key = format + ' ' + name;
      isolated[key] = { hash: hash(result.bytes), files: result.files };
      if (name === 'player' && format === 'esm') player = Buffer.from(result.bytes);
    }
  }
  return { unchanged, isolated, player };
}

export function checkProfile(base, report, folder) {
  const dir = mkdtempSync(join(tmpdir(), 'wechat-consumer-'));
  try {
    const before = join(dir, 'original'),
      after = join(dir, 'preview');
    const sdk = readFileSync(base),
      profile = readFileSync(join(folder, 'sigillum-js-wechat-preview.tgz'));
    assert.equal(hash(sdk), report.base);
    assert.equal(hash(profile), report.sha256);
    unpack(sdk, before);
    unpack(profile, after);
    const { unchanged, isolated, player } = isolation(before, after);
    for (const name of ['compile.mjs', 'record.cjs', 'play.mjs', 'visits.mjs'])
      copyFileSync(join(fixtures, 'package', name), join(after, name));
    copyFileSync(join(here, 'consumer.mjs'), join(after, 'consumer.mjs'));
    const run = (...args) => execFileSync(process.execPath, args, { cwd: after, encoding: 'utf8' });
    run(
      'compile.mjs',
      join(fixtures, 'surfaces/fixture'),
      join(fixtures, 'surfaces/policy.json'),
      'plan.json',
    );
    copyFileSync(join(here, 'native.mjs'), join(after, 'native.mjs'));
    const native = JSON.parse(run('native.mjs', join(fixtures, 'package/native'), require.resolve('jsdom')));
    assert.equal(native.length, 3);
    const visits = JSON.parse(run('consumer.mjs', fixtures, require.resolve('jsdom')));
    assert.deepEqual(
      visits.map((v) => v.segments.length),
      [3, 3],
    );
    for (const ext of ['mts', 'cts']) copyFileSync(join(here, 'types.ts'), join(after, 'check.' + ext));
    run(
      require.resolve('typescript/bin/tsc'),
      '--noEmit',
      '--strict',
      '--module',
      'NodeNext',
      '--target',
      'ES2020',
      'check.mts',
      'check.cts',
    );
    // A WeChat-only project should not need DOM or Node global declarations.
    writeFileSync(
      join(after, 'mini.cts'),
      `
import { createRecorder, type TemplateMap } from 'sigillum-js/wechat/recorder';
declare const templateMap: TemplateMap;
createRecorder({ templateMap, permitted: () => false, emit: () => {} })();
`,
    );
    run(
      require.resolve('typescript/bin/tsc'),
      '--noEmit',
      '--strict',
      '--module',
      'NodeNext',
      '--target',
      'ES2020',
      '--lib',
      'ES2020',
      'mini.cts',
    );
    const evidence = { ...report, native: hash(JSON.stringify(native)), unchanged, isolated, sample: hash(JSON.stringify(visits)) };
    return { evidence, visits, player, native };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function check(upstream, output) {
  const base = verify();
  const report = await assemble(archive, base, upstream, output);
  const result = checkProfile(archive, report, output);
  assert.deepEqual(verify(), base);
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  assert.equal(process.argv.length, 4, 'Expected upstream archive and a new output directory');
  const { evidence } = await check(resolve(process.argv[2]), resolve(process.argv[3]));
  console.log(JSON.stringify(evidence, null, 2));
}
