// Copied to an isolated consumer, outside the checkout. Only public subpaths work here.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRecorder, createSegments } from 'sigillum-js/wechat/recorder';
import { compile } from 'sigillum-js/wechat/compiler';
import { createPlayer, createJourney } from 'sigillum-js/wechat/player';
import { play } from './play.mjs';
import { start } from './record.cjs';

const require = createRequire(import.meta.url);
const [fixtures, domModule] = process.argv.slice(2);
const dir = join(fixtures, 'surfaces');
const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
const policy = read(join(dir, 'policy.json'));
const plan = read('plan.json');
const project = join(dir, 'fixture');
const { sampleWith } = await import(pathToFileURL(join(dir, 'replay.mjs')));
const { JSDOM } = require(domModule);
const cjs = require('sigillum-js/wechat/recorder');
assert.equal(cjs.createRecorder, createRecorder);
assert.equal(cjs.createSegments, createSegments);
assert.equal(require('sigillum-js/wechat/compiler').compile, compile);
assert.deepEqual(compile(project, policy), plan);
assert.throws(() => compile(project, { ...policy, flags: [] }));
assert.doesNotMatch(JSON.stringify(plan), /privateLabel|entry.title|products|PRIVATE/);
for (const id of [
  'sigillum-js/wechat',
  'sigillum-js/wechat/compiler/upstream',
  'sigillum-js/dist/wechat/recorder/engine.js',
]) {
  assert.throws(() => require(id), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
  await assert.rejects(import(id), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
}
// A build policy may be reused for the next page. Later edits must not
// expand the first plan's read permissions.
const flatPolicy = read(join(fixtures, 'policy.json'));
const flat = compile(join(fixtures, 'fixture'), flatPolicy);
flatPolicy.flags.push('notApproved');
flatPolicy.listLengths.push('unapprovedList');
let extraReads = 0;
const approved = new Proxy(
  { ready: true, busy: false, products: [], notApproved: true, unapprovedList: [] },
  {
    getOwnPropertyDescriptor(target, key) {
      if (key === 'notApproved' || key === 'unapprovedList') extraReads++;
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  },
);
const old = createRecorder({ templateMap: flat, permitted: () => true, emit: () => true });
assert.ok(old.ready(() => approved));
old();
assert.equal(extraReads, 0, 'policy changes after compile must not expand read permissions');

const tick = () => new Promise(setImmediate);
let reads = 0;
const denied = {
  get data() {
    reads++;
    throw Error('unapproved');
  },
};
assert.equal(
  start(
    denied,
    plan,
    () => false,
    () => assert.fail(),
  ),
  undefined,
);
assert.equal(reads, 0);
const page = {
  data: { busy: false, groups: [] },
  setData(p, done) {
    Object.assign(this.data, p);
    return done?.call(this);
  },
};
const events = [];
const stop = start(
  page,
  plan,
  () => true,
  (e) => events.push(e),
);
assert.ok(stop);
await tick();
assert.equal(stop.status(), 'ready');
assert.ok(stop.scrollView(1, () => 18));
stop.hide();
assert.deepEqual(
  events.map((e) => e.data.source ?? e.type),
  [4, 2, 8, 4],
);

// Delivery and capture share a writer. A failed probe or an invalid
// acknowledgement must not discard a different, unsealed tail.
function checkReceipts(events) {
  for (const mode of ['probe', 'invalid', 'array', 'dispose', 'withdraw', 'ordinary', 'write-error']) {
    let disk = null, denied = false, readError = false, writing = true, late = 0;
    const binding = { scope: 'sample', recordingId: 'visit', policyVersion: 'p', identityEpoch: 1 };
    const queue = createSegments({
      ...binding,
      version: 3,
      permitted: () => !denied,
      sha256: bytes => createHash('sha256').update(bytes).digest('hex'),
      storage: {
        read() { if (readError) throw Error('offline'); return disk; },
        replace(key, previous, next) {
          if (!writing || previous !== disk) return false;
          disk = next;
          return true;
        },
      },
    });
    const [meta, frame, scroll, end] = events;
    assert.ok(queue.emit(meta) && queue.emit(frame) && queue.flush());
    const head = queue.peek();
    assert.ok(head && queue.emit(scroll));
    const ack = { ...binding, index: head.index, sha256: head.sha256, durable: true, status: 'accepted' };
    const original = disk;
    if (mode === 'probe') {
      readError = true;
      assert.equal(queue.peek(), undefined);
      readError = false;
    } else if (mode === 'array') {
      assert.equal(queue.acknowledge(Object.assign([], ack)), false);
    } else if (mode === 'ordinary') {
      assert.equal(queue.acknowledge({ ...ack, index: 7 }), false);
    } else if (mode === 'write-error') {
      writing = false;
      assert.equal(queue.acknowledge(ack), false);
      assert.equal(queue.status(), 'gap');
      assert.equal(disk, original);
      queue.dispose();
      continue;
    } else {
      let entered = false;
      const hostile = new Proxy(ack, {
        getOwnPropertyDescriptor(target, key) {
          if (entered) late++;
          entered = true;
          if (mode === 'invalid') throw Error('bad receipt');
          if (mode === 'dispose') queue.dispose();
          if (mode === 'withdraw') denied = true;
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
      });
      assert.equal(queue.acknowledge(hostile), false);
      assert.ok(entered);
      assert.equal(late, 0, 'no receipt access after retirement');
      if (mode !== 'invalid') {
        assert.equal(queue.status(), 'closed');
        assert.equal(disk, mode === 'dispose' ? original : '{"deleted":true}');
        continue;
      }
    }
    assert.equal(queue.status(), 'recording', mode);
    assert.equal(disk, original);
    assert.deepEqual(queue.peek(), head);
    assert.ok(queue.acknowledge(ack));
    assert.ok(queue.emit(end));
    const tail = queue.peek();
    assert.equal(tail.index, 1);
    assert.deepEqual(JSON.parse(tail.bytes).events.slice(-2), [scroll, end]);
    queue.dispose();
  }
}
checkReceipts(events);

// A storage adapter can commit, revoke and throw before returning to us.
for (const reject of [false, true]) {
  let disk = null, granted = true, withdrawing = false;
  const queue = createSegments({
    version: 3, scope: 'sample', recordingId: 'close', identityEpoch: 1, policyVersion: 'p',
    permitted: () => granted,
    sha256: bytes => createHash('sha256').update(bytes).digest('hex'),
    storage: {
      read: () => disk,
      replace(key, expected, next) {
        if (expected !== disk) return false;
        if (withdrawing && granted) {
          granted = false;
          if (reject) return false;
          disk = next;
          throw Error('interrupted');
        }
        disk = next;
        return true;
      },
    },
  });
  for (const event of events.slice(0, 2)) assert.ok(queue.emit(event));
  assert.ok(queue.flush() && queue.emit(events[2]));
  withdrawing = true;
  assert.equal(queue.flush(), false);
  assert.equal(queue.status(), 'closed');
  assert.equal(disk, '{"deleted":true}');
}

// Both module systems must agree on ownership and preserve native callback behavior.
const original = page.setData;
const yes = () => true;
const options = {
  templateMap: plan,
  version: 3,
  permitted: yes,
  layoutPermitted: yes,
  scrollPermitted: yes,
  componentsPermitted: yes,
  emit: () => true,
};
const refused = createRecorder(options);
const ignored = new Proxy(page, { defineProperty: () => true });
assert.equal(refused.observe(ignored, original), false);
assert.equal(refused.status(), 'gap');
assert.equal(page.setData, original);
refused();

const first = createRecorder(options),
  other = cjs.createRecorder(options);
assert.ok(first.observe(page, original));
await tick();
const installed = page.setData;
assert.notEqual(installed, original);
assert.equal(other.observe(page, installed), false);
assert.equal(page.setData, installed);
const marker = {};
assert.equal(
  page.setData({ busy: true }, function () {
    assert.equal(this, page);
    return marker;
  }),
  marker,
);
assert.throws(
  () =>
    page.setData({ busy: false }, () => {
      throw marker;
    }),
  (e) => e === marker,
);
assert.equal(page.setData, original);
first();
other();

const dom = new JSDOM('<main></main>', { pretendToBeVisual: true });
try {
  const root = dom.window.document.querySelector('main');
  const legacy = require('sigillum-js/wechat/player');
  for (const [api, interrupted] of [
    [{ createPlayer, createJourney }, false],
    [legacy, true],
  ]) {
    const visits = await sampleWith(
      { templateMap: plan, record: createRecorder, createSegments },
      interrupted,
    );
    const grant = new AbortController();
    const single = api.createPlayer(root, visits[0].segments[0], visits[0].recordingId, grant.signal);
    const whole = api.createJourney(root, visits, grant.signal);
    assert.equal(root.childElementCount, 2);
    assert.equal(whole.status().complete, !interrupted);
    for (const [ms, n] of [
      [7400, 1],
      [4500, 0],
      [0, 0],
    ]) {
      whole.seek(ms);
      assert.equal(whole.status().page, n);
      assert.equal(whole.status().visible, ms !== 4500);
    }
    assert.equal(single.status().position, 0);
    grant.abort();
    assert.equal(root.childElementCount, 0);
    assert.equal(play(root, visits, grant.signal), undefined);
    assert.throws(() => api.createJourney(root, visits.slice().reverse(), new AbortController().signal));
    assert.equal(root.childElementCount, 0);
    if (!interrupted) process.stdout.write(JSON.stringify(visits));
  }
} finally {
  dom.window.close();
}
