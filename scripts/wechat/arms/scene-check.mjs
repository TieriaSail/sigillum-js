import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { boxes, sample } from '../../../examples/wechat/surfaces/replay.mjs';
import { queryLayout } from '../../../examples/wechat/surfaces/measure.mjs';
import { prepare, review } from './prepare.mjs';
import { compile } from '../compile.mjs';

export async function verifyScene(archive, root, dir) {
  const example = join(root, 'surfaces'),
    app = join(example, 'fixture');
  const policy = JSON.parse(readFileSync(join(example, 'policy.json')));
  const folder = join(dir, 'surfaces');
  await prepare(archive, app, policy, folder);
  const raw = join(dir, 'map-src');
  const report = compile(archive, app, raw);
  const bytes = readFileSync(join(raw, 'template-map.json'));
  for (const change of [
    (p) => p.surfaces.reverse(),
    (p) => (p.surfaces[2].tag = 'other'),
    (p) => (p.surfaces[0].id = 'products'),
    (p) => (p.groups[0].child = 'wrong'),
    (p) => (p.groups[0].maxGroups = 16),
    (p) => (p.groups[0].maxItems = 0),
    (p) => delete p.surfaces,
    (p) => p.flags.push('groups'),
  ]) {
    const copy = structuredClone(policy);
    change(copy);
    assert.throws(() => review(bytes, report, copy));
  }
  const browser = await import(pathToFileURL(join(folder, 'browser/index.mjs')));
  const mini = createRequire(import.meta.url)(join(folder, 'miniapp'));
  assert.doesNotMatch(
    JSON.stringify(mini.templateMap),
    /PRIVATE|privateLabel|entry.title|entry.url|products|lab-badge/,
  );
  const pages = await sample(folder);
  assert.doesNotMatch(
    JSON.stringify(pages),
    /PRIVATE|products|privateLabel|badge|groups|entry|label|items|onListScroll|rgb\(/,
  );
  assert.deepEqual(
    pages.map((p) => p.segments.length),
    [3, 3],
  );
  const dom = new JSDOM('<main></main>'),
    host = dom.window.document.querySelector('main');
  const play = (input) => browser.createJourney(host, input, new AbortController().signal);
  try {
    const player = play(pages);
    assert.equal(player.status().complete, true);
    const moments = [
      0, 799, 800, 1600, 2399, 2400, 3200, 4000, 4500, 4900, 5000, 5800, 6600, 7400, 8200, 9000, 9500,
    ];
    const doc = host.firstChild.contentDocument;
    for (const time of [...moments, ...moments.reverse()]) {
      player.seek(time);
      const second = time >= 5000,
        at = time % 5000;
      const nodes = doc.querySelector('main').children;
      assert.equal(player.status().page, Number(second));
      assert.equal(nodes.length, at >= 4500 ? 0 : 4);
      if (at >= 4500) continue;
      assert.equal(nodes[1].scrollTop, at >= 800 && at < 4000 ? (second ? 64 : 124) : 0);
      assert.equal(nodes[3].scrollTop, at >= 1600 ? (second ? 88 : 52) : 0);
      assert.equal(nodes[2].textContent, at >= 3200 !== second ? 'ON' : 'OFF');
      assert.equal(nodes[1].style.height, second ? '156px' : '204px');
      assert.equal(nodes[1].querySelectorAll('[data-kind=image]').length, at >= 2400 ? 6 : 5);
      assert.equal(doc.querySelector('[src],[href],script,img,button,canvas,input,form'), null);
    }
    player.destroy();
    const interrupted = play(await sample(folder, true));
    interrupted.seek(99999);
    assert.equal(interrupted.status().complete, false);
    assert.equal(interrupted.status().visible, true);
    assert.equal(host.firstChild.contentDocument.querySelector('main').children[3].scrollTop, 88);
    interrupted.destroy();
    for (const mutate of [
      (p) => p.reverse(),
      (p) => p[0].segments.splice(1, 1),
      (p) => p[0].segments.pop(),
      (p) => (p[1].recordingId = p[0].recordingId),
      (p) => p[1].segments.push(p[1].segments[2]),
    ]) {
      const copy = structuredClone(pages);
      mutate(copy);
      assert.throws(() => play(copy));
      assert.equal(host.childElementCount, 0);
    }
    for (const mutate of [
      (a) => (a[0].events[2].data.nodes[1].rect.tone = 'url(example)'),
      (a) => (a[0].events[2].data.nodes[0].rect.width = Infinity),
      (a) => a[0].events[2].data.nodes.reverse(),
      (a) => (a[0].events[3].data.fields.raw = 'PRIVATE'),
      (a) => (a[0].events[3].data.componentId = 's1'),
      (a) => (a[0].events[4].data.scrollId = 's2'),
      (a) => (a[1].events[1].data.surfaces[1].scrollTop = 12),
      (a) => (a[2].events[1].data.surfaces[1].box.radius = 10),
    ]) {
      const copy = structuredClone(pages),
        parts = copy[0].segments.map((s) => JSON.parse(s));
      mutate(parts);
      copy[0].segments = parts.map((s) => JSON.stringify(s));
      assert.throws(() => play(copy));
      assert.equal(host.childElementCount, 0);
    }
  } finally {
    dom.window.close();
  }
  console.log('PASS two pages, six segments, 34 seeks, interrupted tail and malformed histories');
  await exerciseRecorder(mini);
}

async function exerciseRecorder({ record, templateMap }) {
  const events = [];
  let reads = 0,
    granted = true,
    reply;
  const allow = () => true,
    options = {
      version: 3,
      templateMap,
      permitted: allow,
      layoutPermitted: () => granted,
      scrollPermitted: allow,
      componentsPermitted: allow,
      emit: (e) => events.push(e),
    };
  const stop = record(options);
  const source = () => ({
    busy: false,
    groups: [
      {
        get unrelated() {
          reads++;
        },
        items: new Proxy([{}, {}], {
          get() {
            reads++;
            throw Error('element read');
          },
          ownKeys() {
            reads++;
            throw Error('enumeration');
          },
        }),
      },
    ],
  });
  assert.ok(stop.ready(source));
  await new Promise(setImmediate);
  const requests = [];
  const fake = {
    createSelectorQuery() {
      return {
        select(id) {
          return {
            fields(args) {
              assert.deepEqual(args.computedStyle, ['borderRadius', 'backgroundColor']);
              requests.push(id.slice(1));
            },
          };
        },
        exec(fn) {
          reply = fn;
        },
      };
    },
  };
  const stale = stop.measure();
  assert.ok(queryLayout(stop, fake, 10));
  assert.equal(
    stale(() => {
      reads++;
      return [];
    }),
    false,
  );
  const run = reply;
  run(
    boxes().map((b, i) => ({
      ...b,
      id: requests[i],
      top: b.top - 10,
      borderRadius: '12px',
      backgroundColor: 'rgb(8, 120, 108)',
      get data() {
        reads++;
      },
    })),
  );
  assert.equal(events.at(-1).data.nodes[0].rect.top, 12);
  assert.equal(events.at(-1).data.nodes[0].rect.tone, 'teal');
  const delayed = stop.measure();
  stop.update(source);
  assert.equal(
    delayed(() => {
      reads++;
      return [];
    }),
    false,
  );
  for (const y of [10, 20, 30, 30, 0]) assert.ok(stop.scrollView(1, () => y));
  assert.deepEqual(
    events.filter((e) => e.data.source === 8).map((e) => e.data.scrollTop),
    [10, 20, 30, 0],
  );
  const late = stop.measure();
  granted = false;
  assert.equal(
    late(() => {
      reads++;
      return [];
    }),
    false,
  );
  assert.equal(stop.status(), 'closed');
  assert.equal(reads, 0);
  granted = true;
  for (const read of [
    () => ({ busy: false, groups: [{ items: Array(17) }] }),
    () => ({ busy: false, groups: Array(7) }),
    () => ({
      busy: false,
      groups: [
        {
          get items() {
            reads++;
            return [];
          },
        },
      ],
    }),
  ]) {
    const instance = record(options);
    assert.equal(instance.ready(read), false);
    assert.equal(instance.status(), 'gap');
  }
  assert.equal(reads, 0);
  console.log(
    'PASS scoped layout query, stale and revoked samples, real ARMS source 8, nested limits and masked component',
  );
}
