import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'tsup';
import { compile, withVerifiedPackage } from '../compile.mjs';

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const here = fileURLToPath(new URL('.', import.meta.url));
const tags = new Set([
  'view',
  'text',
  'block',
  'button',
  'scroll-view',
  'image',
  'video',
  'canvas',
  'map',
  'camera',
  'web-view',
]);
const plain = (name) =>
  typeof name === 'string' &&
  /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name) &&
  !(name in Object.prototype) &&
  !['prototype', 'true', 'false', 'null', 'undefined', 'item', 'index'].includes(name);

// Reject unknown syntax instead of changing its meaning by stripping tokens.
function condition(raw, flags) {
  assert.ok(typeof raw === 'string' && raw.length <= 512, 'Unsupported condition');
  const tokens = raw.match(/\w+|&&|\|\||[^\s]/g) ?? [];
  let operand = true,
    depth = 0;
  for (const token of tokens) {
    if (operand) {
      if (token === '(') depth++;
      else if (token !== '!') {
        assert.ok(flags.includes(token), 'Unapproved condition');
        operand = false;
      }
    } else if (token === ')') assert.ok(--depth >= 0);
    else {
      assert.ok(token === '&&' || token === '||', 'Unsupported operator');
      operand = true;
    }
  }
  assert.ok(!operand && !depth, 'Incomplete condition');
  return raw;
}

export function review(bytes, report, { page, flags, listLengths = [] }) {
  assert.ok(report.coverage === 'static-only' && digest(bytes) === report.mapSha256, 'Template mismatch');
  const map = JSON.parse(bytes);
  assert.ok(map.version === '1.1.0' && map.hash === report.templateHash && Object.hasOwn(map.pages, page));
  assert.ok(Array.isArray(flags) && Array.isArray(listLengths));
  const fields = [...flags, ...listLengths];
  assert.ok(fields.length <= 32 && fields.every(plain) && new Set(fields).size === fields.length);
  const { template, conditionRenders: rules } = map.pages[page];
  const used = new Set();
  let count = 0,
    index = 0;
  function visit(nodes, depth, repeat) {
    assert.ok(Array.isArray(nodes) && depth <= 24);
    return nodes.map((node) => {
      count += repeat;
      assert.ok(count <= 512, 'Template too large');
      if (node.type === 'text') return { type: 'text', segments: ['***'] };
      assert.ok(node.type === 'element' && tags.has(node.tag) && !node.component, 'Unsupported node');
      for (const attrs of [node.attrs, node.dynamicAttrs]) {
        for (const key of Object.keys(attrs ?? {}))
          assert.ok(
            ['class', 'id', 'src', 'alt', 'mode'].includes(key) || /^(?:bind|catch|data-)/.test(key),
            'Unsupported attribute',
          );
      }
      const safe = { type: 'element', tag: node.tag };
      if (node.condition) {
        const raw = condition(node.condition.raw, flags);
        const rule = rules[index++];
        assert.ok(rule?.condition === raw && ['if', 'elif', 'else'].includes(rule.type));
        for (const name of raw.match(/\w+/g)) used.add(name);
        safe.condition = { raw };
      }
      let times = repeat;
      if (node.for) {
        const { list, item, index: local } = node.for;
        assert.ok(
          repeat === 1 && listLengths.includes(list.raw) && item === 'item' && local === 'index',
          'Only reviewed list lengths are supported',
        );
        used.add(list.raw);
        times = 64;
        count += times - 1;
        assert.ok(count <= 512);
        safe.for = { list: { raw: list.raw }, item, index: local };
      }
      if (node.children) safe.children = visit(node.children, depth + 1, times);
      return safe;
    });
  }
  const tree = visit(template, 1, 1);
  assert.ok(count && index === rules.length && fields.every((k) => used.has(k)), 'Review field list');
  const conditionRenders = rules.map((r, i) => ({
    id: 'index#c' + i,
    selector: 'view',
    type: r.type,
    condition: r.condition,
  }));
  return {
    flags,
    listLengths,
    map: {
      version: map.version,
      hash: map.hash,
      generatedAt: map.generatedAt,
      pages: { index: { template: tree, conditionRenders } },
    },
  };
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
    writeFileSync(
      join(web, 'index.mjs'),
      `import { Replayer } from './upstream.mjs';
import { mount } from './view.mjs';
export const createPlayer = (container, file, id, signal) => mount(Replayer, container, file, id, signal);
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
          engine: { adapter: 'arms', api: 1, reads: [1, 2], writes: [1, 2], defaultVersion: 1 },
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
