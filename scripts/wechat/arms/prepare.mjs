import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'tsup';
import { review } from './review.mjs';
import { compile, withVerifiedPackage } from '../compile.mjs';

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const here = fileURLToPath(new URL('.', import.meta.url));
export { review } from './review.mjs';

export async function writeRuntime(archive, mini, web) {
  // Keep the original recorder in a lexical scope with local registration
  // functions. It never sees a business page, the real wx or its globals.
  withVerifiedPackage(archive, (root) => {
    const source = readFileSync(join(root, 'dist/recorder/index.js'), 'utf8');
    const wrap = `'use strict';
module.exports = function createEngine() {
  const module = { exports: {} };
  let Page = definition => definition, Component = definition => definition;
  const wx = {}, getCurrentPages = () => [];
  (function () {
${source}
  })();
  return { ...module.exports, page: definition => Page(definition) };
};
`;
    writeFileSync(join(mini, 'engine.js'), wrap);
    copyFileSync(join(root, 'dist/player/index.mjs'), join(web, 'upstream.mjs'));
  });
  for (const [entry, format, outDir] of [
    ['runtime', 'cjs', mini],
    ['view', 'esm', web],
  ]) {
    await build({
      config: false,
      entry: { [entry]: join(here, entry + '.ts') },
      outDir,
      platform: 'browser',
      target: 'es2020',
      format: [format],
      outExtension: () => ({ js: format === 'esm' ? '.mjs' : '.js' }),
      splitting: false,
      silent: true,
    });
  }
  writeFileSync(
    join(web, 'index.mjs'),
    `import { Replayer } from './upstream.mjs';
import { mount, journey } from './view.mjs';
export const createJourney = (container, pages, signal) => journey(Replayer, container, pages, signal);
export const createPlayer = (container, file, id, signal) => mount(Replayer, container, file, id, signal);
`,
  );
}

export async function prepare(archive, project, policy, output) {
  const temp = mkdtempSync(join(tmpdir(), 'wechat-reviewed-'));
  try {
    const folder = join(temp, 'compiled');
    const report = compile(archive, project, folder);
    const plan = review(readFileSync(join(folder, 'template-map.json')), report, policy);
    mkdirSync(output);
    const mini = join(output, 'miniapp'),
      web = join(output, 'browser');
    mkdirSync(mini);
    mkdirSync(web);
    for (const dest of [mini, web]) {
      for (const file of ['LICENSE', 'THIRD-PARTY-NOTICES.md'])
        copyFileSync(join(folder, file), join(dest, file));
    }
    await writeRuntime(archive, mini, web);
    writeFileSync(join(mini, 'package.json'), '{"type":"commonjs"}\n');
    writeFileSync(
      join(mini, 'template-map.js'),
      "'use strict';\nmodule.exports = " + JSON.stringify(plan) + ';\n',
    );
    writeFileSync(
      join(mini, 'index.js'),
      `'use strict';
const { bind, createSegments } = require('./runtime.js');
const templateMap = require('./template-map.js');
const record = bind(require('./engine.js'),templateMap);
module.exports = { templateMap, record, createSegments };
`,
    );
    const hashes = Object.fromEntries(
      [
        'miniapp/engine.js',
        'miniapp/template-map.js',
        'miniapp/runtime.js',
        'miniapp/index.js',
        'browser/upstream.mjs',
        'browser/index.mjs',
        'browser/view.mjs',
      ].map((path) => [path, digest(readFileSync(join(output, path)))]),
    );
    writeFileSync(
      join(output, 'manifest.json'),
      JSON.stringify(
        {
          version: 1,
          engine: {
            adapter: 'arms',
            api: 1,
            reads: [1, 2, 3],
            writes: plan.surfaces ? [3] : [1, 2],
            defaultVersion: plan.surfaces ? null : 1,
          },
          report,
          hashes,
        },
        null,
        2,
      ) + '\n',
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  assert.equal(process.argv.length, 6, 'Expected archive, project, policy JSON, new output directory');
  const [archive, project, policy, output] = process.argv.slice(2);
  await prepare(resolve(archive), resolve(project), JSON.parse(readFileSync(policy)), resolve(output));
}
