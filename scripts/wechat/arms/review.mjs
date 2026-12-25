import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

// Shared by the standalone CLI and the Node-only package entry.
export function generate({ generateTemplateMap, computeHash }, project) {
  assert.ok(typeof project === 'string' && project.trim(), 'Expected a trusted project directory');
  const { templateMap, stats, warnings } = generateTemplateMap(resolve(project));
  assert.ok(stats.pageCount > 0, 'No usable templates');
  assert.equal(templateMap.hash, computeHash(templateMap.pages));
  const map = JSON.stringify(templateMap) + '\n';
  return {
    map,
    report: {
      templateHash: templateMap.hash,
      mapSha256: digest(map),
      stats,
      coverage: warnings.length ? 'gap' : 'static-only',
      warnings,
    },
  };
}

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
  assert.ok(
    map.version === '1.1.0' &&
      map.hash === report.templateHash &&
      Object.prototype.hasOwnProperty.call(map.pages, page),
  );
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
      if (s.kind === 'placeholder') {
        assert.ok(
          ['canvas', 'video', 'map'].includes(s.tag) && n.tag === s.tag && !n.component && !n.children?.length,
          'Expected reviewed opaque surface',
        );
      } else if (s.kind === 'component') {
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
      if (slot?.kind === 'component' || slot?.kind === 'placeholder') {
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
    // Reusing a policy for the next build must never expand this plan.
    flags: [...flags],
    listLengths: [...listLengths],
    ...(surfaces
      ? {
          surfaces: surfaces.map((s) => s.kind === 'placeholder' ? 'view' : s.kind),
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

// A reviewed ID-only subset, not a CSS interpreter. No text, selectors, paths
// or raw declarations survive in the output. Reject partial matches.
export function compileStyles(wxss, policy) {
  const slots = policy.surfaces;
  assert.ok(typeof wxss === 'string' && wxss.length <= 8192, 'Expected bounded static WXSS');
  assert.ok(Array.isArray(slots) && slots.length > 0 && slots.length <= 16);
  const ids = slots.map((s) => s.id);
  assert.ok(ids.every(plain) && ids.length === new Set(ids).size);
  const palette = new Map([
    ['#ffffff', 'paper'],
    ['#08786c', 'teal'],
    ['#163548', 'ink'],
    ['#e4edef', 'mist'],
  ]);
  const styles = new Map();
  const rule = /#([a-zA-Z_][a-zA-Z0-9_]{0,63})\s*\{([^{}]*)\}/y;
  let input = wxss.trim();
  while (input) {
    rule.lastIndex = 0;
    const match = rule.exec(input);
    assert.ok(match && ids.includes(match[1]) && !styles.has(match[1]), 'Unreviewed WXSS selector');
    const style = {};
    for (const part of match[2].trim().replace(/;$/, '').split(';')) {
      const declaration = part.trim();
      const color = /^background-color\s*:\s*(#[a-fA-F0-9]{6})$/.exec(declaration);
      const radius = /^border-radius\s*:\s*(0|[1-9]\d{0,2})(r?px)$/.exec(declaration);
      if (color) {
        const tone = palette.get(color[1].toLowerCase());
        assert.ok(tone && !style.tone, 'Unexpected color');
        style.tone = tone;
      } else {
        assert.ok(radius && !style.unit && Number(radius[1]) <= 128, 'Unexpected WXSS declaration');
        style.radius = Number(radius[1]);
        style.unit = radius[2];
      }
    }
    assert.ok(style.tone && style.unit, 'Expected tone and radius');
    styles.set(match[1], style);
    input = input.slice(rule.lastIndex).trimStart();
  }
  assert.equal(styles.size, ids.length, 'Missing style');
  return ids.map((key) => styles.get(key));
}
