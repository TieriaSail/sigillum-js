import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
import { historicalFile } from './check.mjs';
import { scrollSample } from '../../../examples/wechat/scroll.mjs';

export async function compatibility(folder, events) {
  const original = historicalFile();
  assert.equal(
    JSON.stringify({ version: 1, recordingId: 'demo', index: 0, events }),
    original,
    'Default writer changed. Review the protocol instead of regenerating the archive.',
  );
  const scroll = readFileSync(new URL('scroll-v2.json', import.meta.url), 'utf8');
  assert.equal(
    createHash('sha256').update(scroll).digest('hex'),
    '84a6430adb2d3c196248638d94520dc5ad6a64e223ce4d5bc7721e40d8716a52',
  );
  assert.equal(await scrollSample(folder), scroll, 'Version 2 output changed');
  const updated = JSON.parse(scroll);
  assert.deepEqual(
    updated.events.map((e) => e.data.scrollTop ?? null),
    [null, 0, 96, null, 96, 192, 0, null],
  );
  const { createPlayer } = await import(pathToFileURL(join(folder, 'browser/index.mjs')));
  const { record, createSegments, templateMap } = createRequire(import.meta.url)(
    join(folder, 'miniapp/index.js'),
  );
  const dom = new JSDOM('<main></main>');
  const root = dom.window.document.querySelector('main');
  const open = (file, id) => createPlayer(root, file, id, new AbortController().signal);
  try {
    for (const [id, file] of [
      ['demo', original],
      ['scroll', scroll],
    ]) {
      const player = open(file, id);
      const doc = root.firstChild.contentDocument;
      for (const ms of [0, 10, 20, 30, 40, 50, 40, 30, 20, 10, 0]) {
        player.seek(ms);
        const expected = id === 'demo' ? 0 : [0, 96, 96, 192, 0, 0][ms / 10];
        assert.equal(player.status().scrollTop, expected);
        assert.equal((doc.scrollingElement ?? doc.documentElement).scrollTop, expected);
        assert.equal(player.status().visible, ms !== 50);
        assert.equal(
          doc.querySelectorAll('[data-kind="image"]').length,
          (id === 'demo' ? [2, 0, 3, 3, 0, 0] : [8, 8, 9, 9, 9, 0])[ms / 10],
        );
      }
      player.destroy();
      for (const version of [0, 3, '1', null, id === 'demo' ? 2 : 1]) {
        assert.throws(() => open(JSON.stringify({ ...JSON.parse(file), version }), id));
      }
      assert.equal(root.childElementCount, 0);
    }
    const mutated = JSON.parse(scroll);
    for (const value of [-1, 1.5, 1000001, '5', null]) {
      mutated.events[2].data.scrollTop = value;
      assert.throws(() => open(JSON.stringify(mutated), 'scroll'));
    }
    let value = null;
    const config = {
      recordingId: 'scroll',
      scope: 'lab',
      policyVersion: 'p',
      identityEpoch: 1,
      version: 2,
      batchSize: 1,
      permitted: () => true,
      sha256: (s) => createHash('sha256').update(s).digest('hex'),
      storage: {
        read: () => value,
        replace(_k, old, next) {
          if (old !== value) return false;
          value = next;
          return true;
        },
      },
    };
    const queue = createSegments(config);
    for (const e of updated.events) assert.ok(queue.emit(e));
    const head = queue.peek();
    queue.dispose();
    const prior = value;
    assert.equal(createSegments({ ...config, version: 1 }).status(), 'gap');
    assert.equal(value, prior);
    const resumed = createSegments(config);
    assert.deepEqual(resumed.peek(), head);
    const tops = [];
    while (resumed.peek()) {
      const { index, bytes, sha256 } = resumed.peek();
      const file = JSON.parse(bytes);
      assert.equal(file.version, 2);
      tops.push(file.events[1].data.scrollTop);
      const segment = open(bytes, 'scroll');
      segment.seek(1e6);
      assert.equal(segment.status().scrollTop, [96, 96, 192, 0, 0][index]);
      segment.destroy();
      assert.ok(resumed.acknowledge({ ...config, index, sha256, durable: true, status: 'accepted' }));
    }
    assert.deepEqual(tops, [0, 96, 96, 192, 0]);
    assert.ok(resumed.erase());
    console.log('PASS immutable v1, opt-in v2, mixed versions rejected, 22 seeks, five recovered segments');
  } finally {
    dom.window.close();
  }
  let permitted = true,
    checks = 0;
  const delivered = [];
  const stop = record({
    templateMap,
    permitted: () => permitted,
    actions: () => {
      if (++checks === 3) permitted = false;
      return true;
    },
    emit: (e) => delivered.push(e.type),
  });
  stop.ready(() => ({ ready: true, busy: false, products: [] }));
  await new Promise(setImmediate);
  stop.action('tap');
  assert.equal(checks, 3);
  assert.deepEqual(delivered, [4, 2]);
  assert.equal(stop.status(), 'closed');
  console.log('PASS visual permission revoked by the final action check');
}
