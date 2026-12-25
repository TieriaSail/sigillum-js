import { compatibility } from '../history/compatibility.mjs';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const read = (path) => JSON.parse(readFileSync(path));
export async function capture(folder) {
  const { record, templateMap } = require(join(folder, 'miniapp/index.js'));
  const events = [];
  let now = 100,
    forbidden = 0;
  const data = { ready: true, busy: false, products: [{}, {}] };
  const guard = (value) =>
    new Proxy(value, {
      ownKeys() {
        forbidden++;
        throw Error('enumeration');
      },
      get() {
        forbidden++;
        throw Error('read');
      },
      getOwnPropertyDescriptor(target, key) {
        if (!['ready', 'busy', 'products', 'length'].includes(key)) forbidden++;
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
  const source = () =>
    guard({
      ready: data.ready,
      busy: data.busy,
      products: guard(data.products),
      get name() {
        forbidden++;
      },
    });
  const stop = record({
    templateMap,
    permitted: () => true,
    actions: () => true,
    emit: (e) => events.push(e),
    now: () => now,
    checkpointMaxMutations: 2,
  });
  stop.ready(source);
  // The real recorder emits its first snapshot asynchronously.
  now = 110;
  data.busy = true;
  stop.update(source);
  now = 120;
  data.busy = false;
  data.products.push({});
  stop.update(source);
  await new Promise(setImmediate);
  now = 130;
  stop.action('tap');
  stop.addCustomEvent('mark');
  now = 140;
  data.ready = false;
  stop.update(source);
  now = 150;
  stop.hide();
  stop();
  stop();
  assert.equal(forbidden, 0);
  assert.deepEqual(
    events.slice(0, 3).map((e) => [e.type, e.timestamp]),
    [
      [4, 100],
      [2, 100],
      [3, 110],
    ],
  );
  assert.equal(events[2].data.source, 9);
  assert.equal(events.filter((e) => e.type === 2 && e.data.checkpoint?.reason === 'count').length, 1);
  assert.equal(events.filter((e) => e.type === 5).length, 1);
  assert.equal(events.at(-1).data.viewEnd, true);
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE|name|cover|products|catalog|busy|item\.|ready/);
  return events;
}

export async function verify(archive, root, dir) {
  const { prepare } = await import('./prepare.mjs');
  const app = join(root, 'fixture'),
    policy = read(join(root, 'policy.json'));
  const folder = join(dir, 'replay');
  await prepare(archive, app, policy, folder);
  const events = await capture(folder);
  const { Replayer } = await import(pathToFileURL(join(folder, 'browser/upstream.mjs')));
  const seen = [];
  const raw = new Replayer(events, { onEvent: (e) => seen.push(e) });
  raw.seek(30);
  assert.equal(seen[0].type, '__RESET__');
  assert.equal(seen.find((e) => e.type === 2).data.checkpoint.reason, 'count');
  raw.destroy();
  await exercisePlayer(folder, events);
  await compatibility(folder, events);
  await loop(folder);
  await lifetimes(folder);
  await hostContracts(folder);
  await policyChecks(archive, root, dir);
  console.log('PASS pinned recorder, DOM channel, count checkpoint, original Replayer and reset');
}

export async function exercisePlayer(folder, events) {
  const { JSDOM } = await import('jsdom');
  const { createPlayer } = await import(pathToFileURL(join(folder, 'browser/index.mjs')));
  const dom = new JSDOM('<main></main>');
  const root = dom.window.document.querySelector('main');
  const file = JSON.stringify({ version: 1, recordingId: 'demo', index: 0, events });
  const controller = new AbortController();
  controller.signal.addEventListener('abort', (e) => e.stopImmediatePropagation());
  const player = createPlayer(root, file, 'demo', controller.signal);
  const doc = root.firstElementChild.contentDocument;
  try {
    for (const [ms, expected] of [
      [0, 'image:2'],
      [10, 'button:1'],
      [20, 'image:3'],
      [30, 'image:3'],
      [40, 'map:1'],
      [50, 'map:0'],
      [30, 'image:3'],
      [10, 'button:1'],
      [0, 'image:2'],
    ]) {
      player.seek(ms);
      const [name, n] = expected.split(':');
      assert.equal(doc.querySelectorAll('[data-kind="' + name + '"]').length, Number(n));
      assert.equal(player.status().visible, ms !== 50);
      assert.equal(player.status().label, ms === 30 ? 'mark' : '');
      assert.equal(doc.querySelector('img,a,script,button,canvas,form,[src],[href]'), null);
    }
    controller.abort();
    player.seek(10);
    assert.equal(root.childElementCount, 0);
    assert.equal(player.status().disposed, true);
    const reject = (mutate) => {
      const obj = JSON.parse(file);
      mutate(obj);
      assert.throws(() => createPlayer(root, JSON.stringify(obj), 'demo', new AbortController().signal));
      assert.equal(root.childElementCount, 0);
    };
    reject((o) => (o.events[1].data.dom[0].attrs.src = 'https://example.invalid/'));
    reject((o) => (o.events[1].data.dom[0].tag = 'script'));
    reject((o) => (o.events[2].data.patches[0].path = [999]));
    reject((o) => (o.events[3].timestamp = 0));
    reject((o) => o.events.splice(1, 1));
    reject((o) => (o.recordingId = 'other'));
    reject((o) => (o.events[6].data.payload = 'PRIVATE'));
    console.log('PASS player state, masked structure, rewind, interrupted abort and invalid files');
  } finally {
    player.destroy();
    dom.window.close();
  }
}

async function loop(folder) {
  const { record, templateMap } = require(join(folder, 'miniapp/index.js'));
  const { createPlayer } = await import(pathToFileURL(join(folder, 'browser/index.mjs')));
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<section></section>'),
    root = dom.window.document.querySelector('section');
  const events = [],
    oracle = [];
  let now = 1,
    reads = 0;
  const stop = record({
    templateMap,
    emit: (e) => events.push(e),
    permitted: () => true,
    now: () => now,
    checkpointMaxMutations: 27,
  });
  const make = (ready, busy, n) => () => {
    const items = new Proxy(Array(n), {
      get() {
        reads++;
        throw Error('unapproved item access');
      },
      ownKeys() {
        reads++;
        throw Error('enumeration');
      },
      getOwnPropertyDescriptor(t, k) {
        if (k !== 'length') reads++;
        return Reflect.getOwnPropertyDescriptor(t, k);
      },
    });
    return {
      ready,
      busy,
      products: items,
      get phone() {
        reads++;
        throw Error('unapproved');
      },
    };
  };
  try {
    for (let i = 0; i < 96; i++) {
      const n = i === 0 ? 64 : (i * 7) % 11,
        ready = i % 9 !== 2,
        busy = i % 7 === 4;
      now = i + 1;
      oracle.push(ready && !busy ? [n, 0, 0] : busy ? [0, 1, 0] : [0, 0, 1]);
      if (!i) {
        assert.ok(stop.ready(make(ready, busy, n)));
        await new Promise(setImmediate);
      } else assert.ok(stop.update(make(ready, busy, n)));
    }
    assert.equal(reads, 0);
    assert.equal(stop.status(), 'ready');
    assert.equal(events.filter((e) => e.data.checkpoint).length, 3);
    const file = JSON.stringify({ version: 1, recordingId: 'loop', index: 0, events });
    const c = new AbortController(),
      player = createPlayer(root, file, 'loop', c.signal);
    const doc = root.firstChild.contentDocument;
    for (const i of [...oracle.keys(), ...[...oracle.keys()].reverse()]) {
      player.seek(i);
      assert.deepEqual(
        ['image', 'button', 'map'].map((tag) => doc.querySelectorAll('[data-kind="' + tag + '"]').length),
        oracle[i],
        'model at ' + i,
      );
    }
    c.abort();
    assert.equal(root.childElementCount, 0);
    let denied = 0;
    assert.equal(stop.update(make(true, true, 65)), false);
    assert.equal(stop.status(), 'gap');
    stop.update(() => {
      denied++;
      return {};
    });
    assert.equal(denied, 0);
    console.log(
      'PASS list projection, 192 independent state checks, 64 items, overflow, no item or private reads',
    );
  } finally {
    stop();
    dom.window.close();
  }
}

async function lifetimes(folder) {
  const { record, templateMap } = require(join(folder, 'miniapp/index.js'));
  const sample = () => ({ ready: true, busy: false, products: [] });
  const options = { templateMap, permitted: () => true, actions: () => true };
  const old = [globalThis.Page, globalThis.Component, globalThis.wx];
  for (const reason of ['bytes', 'interval']) {
    let now = 1;
    const left = [],
      right = [];
    const first = record({ ...options, emit: (e) => left.push(e) });
    const second = record({
      ...options,
      emit: (e) => right.push(e),
      now: () => now,
      ...(reason === 'bytes' ? { checkpointMaxBytes: 1 } : { checkpointMaxIntervalMs: 2 }),
    });
    try {
      first.ready(sample);
      second.ready(sample);
      first();
      await new Promise(setImmediate);
      assert.deepEqual(
        left.map((e) => e.type),
        [4],
      );
      now += 10;
      second.update(() => ({ ...sample(), busy: true }));
      assert.equal(right.at(-1).data.checkpoint.reason, reason);
      assert.deepEqual([globalThis.Page, globalThis.Component, globalThis.wx], old);
    } finally {
      first();
      second();
    }
  }
  let grant = true,
    actions = true,
    reads = 0;
  const events = [];
  const stop = record({
    ...options,
    permitted: () => grant,
    actions: () => actions,
    emit: (e) => events.push(e),
  });
  stop.ready(sample);
  stop.action('tap');
  actions = false;
  await new Promise(setImmediate);
  stop.addCustomEvent('mark');
  grant = false;
  stop.update(() => {
    reads++;
    return sample();
  });
  assert.equal(stop.status(), 'closed');
  assert.deepEqual(
    events.map((e) => e.type),
    [4, 2],
  );
  assert.equal(reads, 0);
  let armed = false;
  actions = true;
  const last = record({
    ...options,
    actions: () => actions,
    get emit() {
      if (armed) actions = false;
      return (e) => events.push(e);
    },
  });
  last.ready(sample);
  await new Promise(setImmediate);
  armed = true;
  last.action('tap');
  last();
  assert.deepEqual(
    events.map((e) => e.type),
    [4, 2, 4, 2],
  );
  console.log(
    'PASS isolated recorder instances, byte and interval checkpoints, revocation before asynchronous delivery',
  );
}

async function hostContracts(folder) {
  const { record, templateMap } = require(join(folder, 'miniapp/index.js'));
  const data = { ready: true, busy: false, products: [] };
  const native = function (patch, done) {
    if (this === page) Object.assign(this.data, patch);
    return done.call(this, patch);
  };
  const page = { data, setData: native };
  const events = [];
  const config = { templateMap, permitted: () => true, emit: (e) => events.push(e) };
  const stop = record(config);
  assert.ok(stop.observe(page, native));
  const saved = page.setData;
  assert.notEqual(saved, native);
  const patch = { busy: true },
    foreign = {};
  const done = function (value) {
    assert.equal(value, patch);
    return this;
  };
  for (const receiver of [undefined, null, 7, foreign]) {
    assert.equal(
      Reflect.apply(saved, receiver, [patch, done]),
      Reflect.apply(native, receiver, [patch, done]),
    );
  }
  assert.equal(page.setData(patch, done), page);
  await new Promise(setImmediate);
  assert.equal(events.filter((e) => e.data.source === 9).length, 1);
  const other = record(config);
  assert.equal(other.observe(page, saved), false);
  assert.equal(page.setData, saved);
  const failure = Error('business');
  assert.throws(
    () =>
      page.setData({}, () => {
        throw failure;
      }),
    (e) => e === failure,
  );
  assert.equal(stop.status(), 'gap');
  assert.equal(page.setData, native);
  const n = events.length;
  assert.equal(saved.call(page, patch, done), page);
  assert.equal(events.length, n);
  const next = record(config);
  assert.ok(next.observe(page, native));
  const third = () => 7;
  page.setData = third;
  next();
  assert.equal(page.setData, third);
  assert.equal(record(config).observe(Object.create({ data, setData: native }), native), false);
  console.log(
    'PASS direct and wrapped calls, exact errors, duplicate observation, later owner and inherited method',
  );
}

async function policyChecks(archive, root, dir) {
  const { compile } = await import('../compile.mjs');
  const { review } = await import('./prepare.mjs');
  const app = join(root, 'fixture'),
    policy = read(join(root, 'policy.json'));
  const build = join(dir, 'reviewed');
  const report = compile(archive, app, build);
  const bytes = readFileSync(join(build, 'template-map.json'));
  assert.throws(() => review(bytes, report, { ...policy, flags: ['busy'] }));
  assert.throws(() => review(bytes, report, { ...policy, listLengths: [] }));
  assert.throws(() => review(bytes, report, { ...policy, page: 'missing' }));
  assert.throws(() => review(bytes, { ...report, mapSha256: '0'.repeat(64) }, policy));
  assert.throws(() => review(bytes, { ...report, coverage: 'gap' }, policy));
  const usable = review(bytes, report, policy);
  assert.doesNotMatch(JSON.stringify(usable), /PRIVATE|item.name|item.cover|catalog/);
  const { demo } = await import(pathToFileURL(join(root, 'replay.mjs')));
  assert.equal(await demo(join(dir, 'replay')), 3);
  console.log('PASS approved field checks, offline segmentation, recovery and cleanup example');
}
