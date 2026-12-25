// Run against the generated WeChat directory. No network, account or real user data.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function demo(folder) {
  const { record, templateMap, createSegments } = createRequire(import.meta.url)(
    join(folder, 'miniapp/index.js'),
  );
  const rows = new Map();
  const storage = {
    read: (key) => rows.get(key) ?? null,
    replace(key, expected, next) {
      if (this.read(key) !== expected) return false;
      rows.set(key, next);
      return true;
    },
  };
  const binding = { scope: 'demo', identityEpoch: 1, policyVersion: 'p1', recordingId: 'take1' };
  let allowed = true;
  const permitted = () => allowed;
  const config = {
    ...binding,
    permitted,
    storage,
    batchSize: 2,
    sha256: (bytes) => createHash('sha256').update(bytes).digest('hex'),
  };
  const queue = createSegments(config);
  const page = {
    data: { ready: true, busy: false, products: [{ name: 'PRIVATE' }] },
    setData(patch, done) {
      Object.assign(this.data, patch);
      return done?.call(this);
    },
  };
  const original = page.setData;
  const stop = record({ templateMap, permitted, actions: permitted, emit: queue.emit });
  assert.ok(stop.observe(page, original));
  assert.notEqual(page.setData, original);
  page.setData({ busy: true });
  await new Promise(setImmediate);
  stop.action('tap');
  page.setData({ busy: false, products: [] });
  stop.addCustomEvent('mark');
  stop.hide();
  assert.equal(page.setData, original);
  assert.ok(queue.flush());
  const head = queue.peek();
  queue.dispose();

  // Reopen only to drain the same grant. Preserve exact bytes after a lost response.
  const reopened = createSegments(config);
  assert.deepEqual(reopened.peek(), head);
  const files = [];
  while (reopened.peek()) {
    const { index, bytes, sha256 } = reopened.peek();
    assert.ok(!bytes.includes('PRIVATE'));
    assert.equal(index, files.length);
    assert.equal(config.sha256(bytes), sha256);
    files.push(bytes);
    // Synthetic receipt only. In an application require the recipient's durable response.
    assert.ok(
      reopened.acknowledge({
        ...binding,
        index,
        sha256,
        durable: true,
        status: index ? 'accepted' : 'duplicate',
      }),
    );
  }
  assert.equal(files.length, 3);
  allowed = false;
  assert.ok(reopened.erase());
  assert.deepEqual([...rows.values()], ['{"deleted":true}']);
  return files.length;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log('Projected visual segments verified', await demo(resolve(process.argv[2])));
