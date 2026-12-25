// Generate an installable private profile in a new directory. Never write to
// dist, change the release candidate, or use this archive for publication.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'tsup';
import { archive, verify } from '../../candidate.mjs';
import { patchCompiler, withVerifiedPackage } from '../compile.mjs';
import { writeRuntime } from '../arms/prepare.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const names = ['recorder', 'player', 'compiler'];
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const json = (value) => JSON.stringify(value, null, 2) + '\n';

function entry(name) {
  const path = './dist/wechat/' + name;
  const esm = { types: path + '.d.ts', default: path + '/index.mjs' };
  const cjs = { types: path + '.d.cts', default: path + '/index.cjs' };
  const conditions = { import: esm, require: cjs };
  // The Node-only compiler must fail resolution in client bundles.
  return name === 'compiler' ? { node: conditions, types: esm.types } : conditions;
}

async function generateProfile(upstream, pkg) {
  const root = join(pkg, 'dist/wechat');
  const [mini, web, node] = names.map((name) => join(root, name));
  mkdirSync(root);
  for (const dir of [mini, web, node]) mkdirSync(dir);
  await writeRuntime(upstream, mini, web);
  // Share one module instance across import/require so page ownership and
  // setData restoration work even with mixed module consumers.
  writeFileSync(join(mini, 'package.json'), '{"type":"commonjs"}\n');
  writeFileSync(
    join(mini, 'index.cjs'),
    `'use strict';
const { bind, createSegments } = require('./runtime.js');
const engine = require('./engine.js');
exports.createRecorder = options => bind(engine, options.templateMap)(options);
exports.createSegments = createSegments;
`,
  );
  writeFileSync(join(mini, 'index.mjs'), "export { createRecorder, createSegments } from './index.cjs';\n");
  withVerifiedPackage(upstream, (dir) => {
    writeFileSync(join(node, 'upstream.cjs'), patchCompiler(dir));
    for (const file of ['LICENSE', 'THIRD-PARTY-NOTICES.md']) copyFileSync(join(dir, file), join(root, file));
  });
  for (const [name, file, dir, platform] of [
    ['index', join(web, 'index.mjs'), web, 'browser'],
    ['review', join(here, '../arms/review.mjs'), node, 'node'],
  ]) {
    await build({
      config: false,
      entry: { [name]: file },
      platform,
      target: 'es2020',
      outDir: dir,
      format: ['cjs'],
      outExtension: () => ({ js: '.cjs' }),
      splitting: false,
      minifyWhitespace: true,
      silent: true,
    });
  }
  writeFileSync(
    join(node, 'index.cjs'),
    `'use strict';
const backend = require('./upstream.cjs');
const { generate, review, compileStyles } = require('./review.cjs');
exports.compileStyles = compileStyles;
exports.compile = (project, policy) => {
  const { map, report } = generate(backend, project);
  return review(map, report, policy);
};
`,
  );
  writeFileSync(join(node, 'index.mjs'), "export { compile, compileStyles } from './index.cjs';\n");
  await build({
    config: false,
    entry: Object.fromEntries(names.map((n) => [n, join(here, n + '.ts')])),
    outDir: root,
    format: ['esm', 'cjs'],
    dts: { only: true, compilerOptions: { rootDir: '.' } },
    splitting: false,
    silent: true,
  });
}

// The caller supplies a verified, read-only base. No build step touches it.
export async function assemble(base, metadata, upstream, output) {
  const bytes = readFileSync(base);
  assert.equal(sha(bytes), metadata.archiveHash);
  const tmp = mkdtempSync(join(tmpdir(), 'sigillum-wechat-'));
  try {
    execFileSync('tar', ['-xzf', '-', '-C', tmp], { input: bytes });
    const pkg = join(tmp, 'package');
    const manifest = join(pkg, 'package.json');
    const config = JSON.parse(readFileSync(manifest));
    assert.equal(config.name, 'sigillum-js');
    assert.equal(config.version, metadata.version);
    assert.equal(sha(readFileSync(manifest)), metadata.packageHash);
    for (const name of names) {
      const path = './wechat/' + name;
      assert.ok(!(path in config.exports));
      config.exports[path] = entry(name);
    }
    config.private = true;
    delete config.publishConfig;
    writeFileSync(manifest, json(config));
    // All three entries and the report refer to the same snapshot.
    const input = readFileSync(upstream);
    const pinned = join(tmp, 'upstream.tgz');
    writeFileSync(pinned, input);
    await generateProfile(pinned, pkg);
    copyFileSync(
      join(here, '../../../examples/wechat/package/README.md'),
      join(pkg, 'dist/wechat/README.md'),
    );
    const [result] = JSON.parse(
      execFileSync(
        'npm',
        [
          'pack',
          '--ignore-scripts',
          '--offline',
          '--json',
          '--pack-destination',
          tmp,
          '--cache',
          join(tmp, 'cache'),
        ],
        { cwd: pkg, encoding: 'utf8' },
      ),
    );
    const preview = readFileSync(join(tmp, result.filename));
    const report = {
      name: config.name,
      version: config.version,
      private: true,
      base: metadata.archiveHash,
      commit: metadata.commit,
      upstream: sha(input),
      sha256: sha(preview),
      bytes: preview.length,
      files: result.files.length,
    };
    mkdirSync(output);
    writeFileSync(join(output, 'sigillum-js-wechat-preview.tgz'), preview, { flag: 'wx' });
    writeFileSync(join(output, 'preview.json'), json(report), { flag: 'wx' });
    return report;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  assert.equal(process.argv.length, 4, 'Expected pinned upstream archive and a new output directory');
  console.log(await assemble(archive, verify(), resolve(process.argv[2]), resolve(process.argv[3])));
}
