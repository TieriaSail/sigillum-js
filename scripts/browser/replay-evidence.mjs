// Additional non-release checks. Caller supplies the isolated runner, route and verified packages.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

export async function pixels(page, origin, visits, engine, output) {
  await page.goto(origin + '/');
  await page.evaluate(async visits => {
    const { createJourney } = await import('/profile.mjs');
    const grant = new AbortController();
    const host = document.querySelector('main');
    const player = createJourney(host, visits, grant.signal);
    const frame = host.firstElementChild;
    frame.style.cssText = 'position:fixed;left:0;top:0;width:320px;height:450px;border:0';
    // Build an independent, masked layout from the fixture's four known measurements.
    // No renderer attributes, captured styles, text, geometry or pixels are copied.
    const reference = document.createElement('section');
    reference.style.cssText = 'position:fixed;left:320px;top:0;width:320px;height:450px;' +
      'overflow:hidden;background:#f6f8fb;font:14px system-ui;color:white';
    document.body.append(reference);
    const boxes = ['#08786c', '#e4edef', '#163548', '#fff'].map((tone, index) => {
      const node = document.createElement('section');
      node.style.cssText = 'position:absolute;left:4px;width:300px;height:90px;overflow:hidden;' +
        'background:' + tone + ';top:' + (50 + index * 100) + 'px';
      reference.append(node);
      return node;
    });
    boxes[1].style.borderRadius = '8px';
    boxes[3].style.borderRadius = '3px';
    const text = '<span style="display:inline-block;margin:6px 0;padding:8px;border-radius:6px">•••</span>';
    const card = '<section style="padding:8px;margin:6px 0;border:1px solid #d2dfe7;' +
      'border-radius:6px;background:white;color:#718597">' + text + '</section>';
    window.drawSample = async (n, changed, control) => {
      player.seek(1000 * n + (changed ? 250 : 150));
      boxes[0].style.borderRadius = [8, 10, 11][n] + 'px';
      boxes[0].innerHTML = changed ? text + card + card : card;
      boxes[2].style.left = control ? '16px' : '4px';
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const actual = frame.contentDocument.querySelector('main');
      if (player.status().page !== n || !player.status().complete ||
          actual.querySelectorAll('[data-kind="text"]').length !== (changed ? 3 : 1))
        throw Error('Unexpected masked contents');
    };
    window.disposeSample = () => { grant.abort(); return !host.childElementCount; };
  }, visits);
  const results = [];
  for (const [n, changed, control = false] of [
    [0, false], [0, true], [1, true], [2, true], [1, false], [0, false], [0, false, true],
  ]) {
    await page.evaluate(args => window.drawSample(...args), [n, changed, control]);
    const image = await page.screenshot({ clip: { x: 0, y: 0, width: 640, height: 450 }, scale: 'css' });
    writeFileSync(join(output, engine + '-pair-' + results.length + '.png'), image);
    const difference = await page.evaluate(async src => {
      const sample = new Image();
      sample.src = src;
      await sample.decode();
      if (sample.width !== 640 || sample.height !== 450) throw Error('Invalid reference image');
      const canvas = document.createElement('canvas');
      canvas.width = 640;
      canvas.height = 450;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(sample, 0, 0);
      const left = ctx.getImageData(0, 0, 320, 450).data;
      const right = ctx.getImageData(320, 0, 320, 450).data;
      let count = 0;
      for (let i = 0; i < left.length; i += 4) {
        if (Math.max(Math.abs(left[i] - right[i]), Math.abs(left[i + 1] - right[i + 1]),
          Math.abs(left[i + 2] - right[i + 2])) > 8) count++;
      }
      return count;
    }, 'data:image/png;base64,' + image.toString('base64'));
    results.push({ n, changed, control, difference });
    writeFileSync(join(output, engine + '-pixels.json'), JSON.stringify(results, null, 2));
  }
  assert.ok(await page.evaluate(() => window.disposeSample()));
  assert.ok(results.slice(0, 6).every(row => row.difference <= 48), JSON.stringify(results));
  assert.ok(results[6].difference >= 1800);
}

export async function measure(page, origin, engine, output) {
  await page.goto(origin + '/');
  const result = await page.evaluate(async () => {
    const { createSafeReplay } = await import('/s/observation.js');
    const host = document.querySelector('main');
    const grant = new AbortController();
    const events = Array.from({ length: 18000 }, (_, i) => i % 300 === 0 ?
      { type: 2, timestamp: 1000 + 10 * i, data: { node: { type: 0, id: 1, childNodes: [] } } } :
      { type: 3, timestamp: 1000 + 10 * i, data: { source: 2 } });
    const raw = JSON.stringify({ events });
    const tasks = [];
    const canObserve = globalThis.PerformanceObserver?.supportedEntryTypes.includes('longtask') === true;
    const observer = canObserve ? new PerformanceObserver(list => {
      for (const task of list.getEntries()) tasks.push(task.duration);
    }) : null;
    observer?.observe({ type: 'longtask' });
    const frames = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await frames();
    const t = performance.now();
    const player = createSafeReplay(host, raw, grant.signal);
    const load = performance.now() - t;
    const durations = [];
    for (let i = 0; i < 120; i++) {
      const target = (i * 8999) % events.length;
      const start = performance.now();
      player.seek(target * 10);
      durations.push(performance.now() - start);
      const state = player.status();
      if (state.position !== target || !state.visual || state.events !== events.length ||
          state.label !== (target % 300 === 0 ? 'snapshot' : 'interaction')) throw Error('Seek mismatch');
      if (i % 20 === 19) await frames();
    }
    grant.abort();
    if (host.childElementCount !== 0 || !player.status().disposed) throw Error('Retained player');
    await frames();
    observer?.disconnect();
    durations.sort((a, b) => a - b);
    return { events: events.length, seeks: durations.length, bytes: raw.length, load,
      p95: durations[113], max: durations.at(-1), longTasks: canObserve ? tasks : null };
  });
  assert.equal(result.seeks, 120);
  assert.equal(result.events, 18000);
  writeFileSync(join(output, engine + '-replay-load.json'), JSON.stringify(result, null, 2));
}
