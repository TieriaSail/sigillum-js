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

export function review(bytes, report, { page, flags, listLengths = [], groups = [], surfaces }) {
  assert.ok(report.coverage === 'static-only' && digest(bytes) === report.mapSha256, 'Template mismatch');
  const map = JSON.parse(bytes);
  assert.ok(map.version === '1.1.0' && map.hash === report.templateHash && Object.hasOwn(map.pages, page));
  assert.ok(Array.isArray(flags) && Array.isArray(listLengths));
  assert.ok(Array.isArray(groups));
  for (const g of groups) {
    assert.ok(
      surfaces &&
        plain(g.field) &&
        plain(g.child) &&
        Number.isInteger(g.maxGroups) &&
        g.maxGroups > 0 &&
        g.maxGroups <= 16 &&
        Number.isInteger(g.maxItems) &&
        g.maxItems > 0 &&
        g.maxItems <= 32,
      'Invalid group bounds',
    );
  }
  const fields = [...flags, ...listLengths, ...groups.map((g) => g.field)];
  assert.ok(fields.length <= 32 && fields.every(plain) && new Set(fields).size === fields.length);
  const { template, conditionRenders: rules } = map.pages[page];
  // Version 3 pins a stable, ordered root for every measured surface.
  // Local IDs are checked here and do not enter the replay or generated plan.
  if (surfaces !== undefined) {
    assert.ok(
      Array.isArray(surfaces) &&
        surfaces.length > 0 &&
        surfaces.length <= 16 &&
        template.length === surfaces.length,
    );
    const ids = surfaces.map((s) => s.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const [i, s] of surfaces.entries()) {
      const n = template[i];
      assert.ok(
        plain(s.id) &&
          n.type === 'element' &&
          n.attrs?.id === s.id &&
          !n.dynamicAttrs?.id &&
          !n.for &&
          !n.condition,
        'Unstable surface',
      );
      if (s.kind === 'component') {
        assert.ok(n.component && n.tag === s.tag && !n.children?.length, 'Expected reviewed component');
      } else {
        assert.ok(['view', 'scroll-view'].includes(s.kind) && n.tag === s.kind && !n.component);
        if (s.kind === 'scroll-view') assert.equal(n.attrs['scroll-y'], 'true');
      }
    }
  }
  const used = new Set(),
    expanded = new Set();
  let count = 0,
    index = 0;
  function visit(nodes, depth, repeat, outer) {
    assert.ok(Array.isArray(nodes) && depth <= 24);
    return nodes.map((node, position) => {
      count += repeat;
      assert.ok(count <= 512, 'Template too large');
      if (node.type === 'text') return { type: 'text', segments: ['***'] };
      const slot = depth === 1 ? surfaces?.[position] : undefined;
      if (slot?.kind === 'component') {
        // Do not execute or serialize the component, attributes, or slot data.
        for (const attrs of [node.attrs, node.dynamicAttrs])
          for (const key of Object.keys(attrs ?? {}))
            assert.ok(!['hidden', 'style'].includes(key), 'Unsupported component visibility');
        return { type: 'element', tag: 'view', children: [] };
      }
      assert.ok(node.type === 'element' && tags.has(node.tag) && !node.component, 'Unsupported node');
      for (const attrs of [node.attrs, node.dynamicAttrs]) {
        for (const key of Object.keys(attrs ?? {}))
          assert.ok(
            ['class', 'id', 'src', 'alt', 'mode'].includes(key) ||
              (key === 'scroll-y' && slot?.kind === 'scroll-view' && attrs === node.attrs) ||
              /^(?:bind|catch|data-)/.test(key),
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
      let times = repeat,
        context = outer;
      if (node.for) {
        const { list, item, index: local } = node.for;
        assert.equal(local, 'index');
        if (outer) {
          const { rule, alias } = outer;
          assert.ok(
            rule &&
              list.raw === alias + '.' + rule.child &&
              (item === 'item' || plain(item)) &&
              item !== alias &&
              !fields.includes(item),
            'Unsupported nested loop',
          );
          times = repeat * rule.maxItems;
          expanded.add(rule.field);
          context = {};
        } else {
          const rule = groups.find((g) => g.field === list.raw);
          if (rule) {
            assert.ok((item === 'item' || plain(item)) && !fields.includes(item));
            times = rule.maxGroups;
          } else {
            assert.ok(
              listLengths.includes(list.raw) && item === 'item',
              'Only reviewed list lengths are supported',
            );
            times = 64;
          }
          used.add(list.raw);
          context = { rule, alias: item };
        }
        count += times - repeat;
        assert.ok(count <= 512, 'Template too large');
        safe.for = { list: { raw: list.raw }, item, index: local };
      }
      if (node.children) safe.children = visit(node.children, depth + 1, times, context);
      return safe;
    });
  }
  const tree = visit(template, 1, 1);
  assert.ok(
    groups.every((g) => expanded.has(g.field)),
    'Missing reviewed nested loop',
  );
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
    ...(surfaces
      ? {
          surfaces: surfaces.map((s) => s.kind),
          groups: groups.map(({ field, child, maxGroups, maxItems }) => ({
            field,
            child,
            maxGroups,
            maxItems,
          })),
        }
      : {}),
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
import { mount, journey } from './view.mjs';
export const createJourney = (container, pages, signal) => journey(Replayer, container, pages, signal);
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
