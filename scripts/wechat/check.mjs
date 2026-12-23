import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { selectTemplate } from './select.mjs';
import { compile } from './compile.mjs';

const archive = resolve(process.argv[2]);
const dir = mkdtempSync(join(tmpdir(), 'wechat-fixture-'));
try {
  const template = join(dir, 'index.wxml');
  writeFileSync(join(dir,'app.json'), JSON.stringify({ pages: ['index'] }));
  writeFileSync(template, '<view wx:if="{{active}}">hello {{name}}</view>');
  const run = name => compile(archive, dir, join(dir, name));
  const first = run('first');
  assert.equal(first.coverage, 'static-only');
  assert.deepEqual(first, run('second'));
  for (const file of ['manifest.json', 'template-map.json', 'LICENSE', 'THIRD-PARTY-NOTICES.md']) {
    assert.deepEqual(readFileSync(join(dir, 'first', file)), readFileSync(join(dir, 'second', file)));
  }
  assert.throws(() => run('first'), /EEXIST/);
  writeFileSync(template, '<view wx:if="{{active}}"><view wx:if="{{visible}}"></view></view>');
  const report = run('flags');
  const map = readFileSync(join(dir,'flags','template-map.json'));
  assert.throws(() => selectTemplate(map, first, 'index', ['active','visible']));
  assert.throws(() => selectTemplate(map, report, 'index', ['active']));
  assert.deepEqual(selectTemplate(map, report, 'index', ['active','visible']).nodes,
    [{ id:0, flag:'active' }, { id:1, flag:'visible', parentId:0 }]);
  writeFileSync(template, '<view>changed</view>');
  assert.notEqual(run('changed').templateHash, first.templateHash);
  writeFileSync(template, '<include src="{{file}}"/>');
  const dynamic = run('dynamic');
  assert.equal(dynamic.coverage, 'gap');
  assert.ok(dynamic.warnings.length);
  assert.throws(() => compile(template, dir, join(dir, 'bad')), /Unexpected upstream archive/);
  console.log(JSON.stringify({ first, dynamic }, null, 2));
} finally { rmSync(dir, { recursive: true, force: true }); }
