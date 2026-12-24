import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';

export async function checkViewer(dir) {
  const read = name => readFileSync(join(dir, name), 'utf8');
  const html = read('index.html');
  const script = read('viewer.global.js');
  const { window: w } = new JSDOM(html, { runScripts: 'outside-only' });
  try {
    w.TextDecoder = TextDecoder;
    w.eval(script);
    const get = id => w.document.getElementById(id);
    const form = w.document.querySelector('form'), panel = w.document.querySelector('article');
    const event = (el, name) => el.dispatchEvent(new w.Event(name, { bubbles: true, cancelable: true }));
    const tick = () => new Promise(resolve => setImmediate(resolve));
    const submit = async () => { event(form, 'submit'); await tick(); };
    const mock = (field, read, size = 1) => Object.defineProperty(get(field), 'files',
      { configurable: true, value: [{ size, arrayBuffer: read }] });
    const setup = () => {
      for (const [key, value] of Object.entries({ ticket:'R1', scope:'demo', policy:'p1', epoch:'1' }))
        get(key).value = value;
      get('grant').checked = true;
    };
    const link = { version:1, scope:'demo', runtimeId:'run', sessionId:'s', viewId:'a', identityEpoch:1,
      policyVersion:'p1', elapsedMs:1, occurredAtMs:10, clockEpoch:0, clockQuality:'monotonic', sampleRate:1 };
    const point = Buffer.from(JSON.stringify({ version:1, kind:'feedback', points:[{ id:'R1', link }] }));
    let reads = 0;
    mock('recordings', () => { reads++; return Buffer.from('{}'); });
    const leaks = [];
    for (const [name, change, message] of [
      ['scope', { scope:'other' }, '范围'], ['identity', { epoch:'2' }, '范围'],
      ['policy', { policy:'p2' }, '范围'], ['missing', { ticket:'R3' }, '没有匹配'],
      ['malformed', {}, '格式错误'],
    ]) {
      setup();
      for (const [key, value] of Object.entries(change)) get(key).value = value;
      mock('feedback', () => name === 'malformed' ? Buffer.from('{}') : point);
      reads = 0;
      await submit();
      assert.ok(!panel.hidden && panel.textContent.includes(message), name);
      if (reads) leaks.push(name);
    }
    for (const field of ['scope', 'epoch', 'policy', 'feedback', 'recordings']) {
      setup();
      event(get(field), 'change');
      if (get('grant').checked) leaks.push('stale grant after ' + field);
    }
    assert.deepEqual(leaks, [], 'unnecessary reads or retained permission');
    setup();
    reads = 0;
    mock('feedback', () => { reads++; return point; }, 524289);
    await submit();
    assert.equal(reads, 0);
    assert.match(panel.textContent, /限制/);
    mock('feedback', () => point);
    await submit();
    assert.equal(reads, 1, 'valid feedback must reach the selected recording file');
    mock('feedback', () => Buffer.from([255]));
    await submit();
    assert.equal(reads, 1);
    assert.match(panel.textContent, /格式错误/);
    const empty = () => assert.ok(panel.hidden && panel.textContent.trim() === '');
    for (const stage of ['feedback', 'recordings']) {
      for (const cancel of ['grant', 'pagehide', 'reset', 'ticket', 'sample']) {
        setup();
        let done;
        reads = 0;
        mock('feedback', () => point);
        mock('recordings', () => { reads++; return Buffer.from('{}'); });
        mock(stage, () => new Promise(resolve => { done = resolve; }));
        await submit();
        assert.equal(typeof done, 'function');
        if (cancel === 'pagehide') event(w, cancel);
        else if (cancel === 'reset') form.reset();
        else if (cancel === 'sample') get('samples').querySelector('button').click();
        else { get('grant').checked = cancel !== 'grant'; event(get(cancel), 'input'); }
        done(point);
        await tick();
        assert.equal(reads, 0);
        if (cancel === 'sample') {
          assert.match(panel.textContent, /6200 ms/);
          assert.ok(!get('grant').checked);
        } else empty();
      }
    }
    const buttons = [...get('samples').querySelectorAll('button')];
    assert.equal(buttons.length, 4);
    for (const [i, text] of [/1200 ms.*6200 ms/s, /take-b.*500 ms/s, /重叠.*候选.*候选/s, /未找到覆盖/].entries()) {
      buttons[i].click();
      assert.match(panel.textContent, text);
      assert.equal(!!panel.querySelector('.track'), i < 2);
      assert.equal(panel.textContent.includes('建议起播'), i < 2);
      assert.equal(buttons.filter(b => b.getAttribute('aria-pressed') === 'true').length, 1);
    }
    form.reset();
    empty();
    const single = read('standalone.html');
    const digest = createHash('sha256').update(script).digest('base64');
    assert.ok(single.includes("script-src 'sha256-" + digest + "'"));
    assert.ok(single.includes('<script>' + script + '</script>'));
    assert.doesNotMatch(single, /<script[^>]+src=|script-src 'unsafe-inline'/);
    console.log('Offline viewer passed: scope, consent, in-flight cancellation, four samples and inline digest');
  } finally { w.close(); }
}
