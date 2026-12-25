// Explicit, separately authorized page scroll. No global Page hook.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function scrollSample(folder) {
  const { record, templateMap } = createRequire(import.meta.url)(join(folder, 'miniapp/index.js'));
  let time = 100,
    granted = true;
  const events = [];
  const stop = record({
    version: 2,
    templateMap,
    permitted: () => true,
    scrollPermitted: () => granted,
    now: () => time,
    emit: (e) => events.push(e),
    checkpointMaxMutations: 1,
  });
  const page = {
    data: { ready: true, busy: false, products: Array(8) },
    onPageScroll(event) {
      stop.scroll(() => event.scrollTop);
    },
  };
  try {
    assert.ok(stop.ready(() => page.data));
    time += 10;
    page.onPageScroll({ scrollTop: 96.1 });
    await new Promise(setImmediate);
    time += 10;
    page.data.products = Array(9);
    stop.update(() => page.data);
    time += 10;
    page.onPageScroll({ scrollTop: 192 });
    time += 10;
    page.onPageScroll({ scrollTop: 0 });
    time += 10;
    stop.hide();
    assert.equal(stop.status(), 'closed');
    assert.deepEqual(
      events.filter((e) => e.data.source === 1).map((e) => e.data.scrollTop),
      [96, 192, 0],
    );
    return JSON.stringify({ version: 2, recordingId: 'scroll', index: 0, events });
  } finally {
    granted = false;
    stop();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(await scrollSample(resolve(process.argv[2])));
