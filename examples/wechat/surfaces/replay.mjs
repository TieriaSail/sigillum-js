import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function boxes(second = false) {
  const box = (left, top, width, height, tone, radius = 12) => ({ left, top, width, height, tone, radius });
  return [
    box(10, 12, 280, 50, second ? 'teal' : 'ink'),
    box(10, 72, 280, second ? 156 : 204, 'paper'),
    box(10, second ? 238 : 286, 90, 44, second ? 'ink' : 'teal', 22),
    box(110, second ? 238 : 286, 180, 100, 'mist'),
  ];
}

export async function sample(folder, interrupt = false) {
  const api = createRequire(import.meta.url)(join(folder, 'miniapp/index.js'));
  return sampleWith(api, interrupt);
}

// Also exercise the same recording scenario through an installed package.
export async function sampleWith({ templateMap, record, createSegments }, interrupt = false) {
  const pages = [];
  for (let i = 0; i < 2; i++) {
    const recordingId = 'visit-' + i;
    const start = 100 + i * 5000;
    let time = start;
    let raw = null;
    const grants = { visual: true, layout: true, scroll: true, components: true, storage: true };
    const queueOptions = {
      scope: 'lab',
      policyVersion: 'demo',
      identityEpoch: 1,
      recordingId,
      version: 3,
      batchSize: 3,
      persistTail: true,
      permitted: () => grants.visual && grants.layout && grants.scroll && grants.components && grants.storage,
      storage: {
        read: () => raw,
        replace(_key, old, value) {
          if (raw !== old) return false;
          raw = value;
          return true;
        },
      },
      sha256: (bytes) => createHash('sha256').update(bytes).digest('hex'),
    };
    const queue = createSegments(queueOptions);
    const stop = record({
      version: 3,
      templateMap,
      now: () => time,
      permitted: () => grants.visual,
      scrollPermitted: () => grants.scroll,
      layoutPermitted: () => grants.layout,
      componentsPermitted: () => grants.components,
      emit: queue.emit,
      checkpointMaxMutations: 1,
    });
    const rows = (n) => ({ items: Array.from({ length: n }, () => ({ title: 'PRIVATE' })) });
    const data = { groups: [rows(3), rows(2)], busy: !!i };
    try {
      assert.ok(stop.ready(() => data));
      await new Promise(setImmediate);
      const measured = stop.measure();
      assert.ok(measured(() => boxes(!!i)));
      assert.ok(stop.component(2, () => !!i));
      time += 800;
      assert.ok(stop.scrollView(1, () => (i ? 64 : 124)));
      time += 800;
      assert.ok(stop.scrollView(3, () => (i ? 88 : 52)));
      time += 800;
      data.groups = [rows(1), rows(5)];
      assert.ok(stop.update(() => data));
      time += 800;
      assert.ok(stop.component(2, () => !i));
      time += 800;
      assert.ok(stop.scrollView(1, () => 0));
      if (i === 0 || !interrupt) {
        time += 500;
        stop.hide();
        assert.equal(stop.status(), 'closed');
      }
    } finally {
      stop();
      // Simulate losing the live owner. Never flush on the interrupted path.
      queue.dispose();
    }
    const drain = createSegments(queueOptions);
    assert.equal(drain.status(), 'drain');
    const segments = [];
    while (drain.peek()) {
      const part = drain.peek();
      assert.equal(part.index, segments.length);
      segments.push(part.bytes);
      assert.ok(drain.acknowledge({ ...queueOptions, ...part, durable: true, status: 'accepted' }));
    }
    assert.ok(drain.erase());
    pages.push({ recordingId, segments });
  }
  return pages;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(JSON.stringify(await sample(resolve(process.argv[2]))));
