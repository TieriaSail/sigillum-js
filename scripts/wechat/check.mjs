import { verifyScene } from './arms/scene-check.mjs';
import { verifyReview } from './history/check.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { selectTemplate } from './select.mjs';
import { fileURLToPath } from 'node:url';
import { verify } from './arms/verify.mjs';
import { compile } from './compile.mjs';

const archive = resolve(process.argv[2]);
verifyReview(archive);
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
  // A successful compile does not imply that the isolated boolean
  // renderer can represent the result. Exercise both gates on the same input.
  const flags = Array.from({ length:33 }, (_,i) => 'f'+i);
  const open = flag => '<view wx:if="{{'+flag+'}}">';
  const nested = count => flags.slice(0,count).map(open).join('')+'</view>'.repeat(count);
  const cases = [
    ['depth', nested(32), 32],
    ['width', flags.slice(0,32).map(f => open(f)+'</view>').join(''), 32],
    ['repeated', open('f0')+open('f0')+'</view></view>', 2],
    ['limit', nested(33)], ['path', open('profile.visible')+'</view>'],
    ['expression', open('f0 && f1')+'</view>'], ['alternative',nested(1)+'<view wx:else/>'],
    ['loop','<view wx:for="{{items}}" wx:if="{{f0}}"></view>'],
    ['hidden','<view wx:if="{{f0}}" hidden="{{f1}}"></view>'],
    ['style','<view wx:if="{{f0}}" style="display:none"></view>'],
    ['reserved',open('constructor')+'</view>'],
    ['dynamic-template','<template name="t">'+nested(1)+'</template><template is="{{name}}"/>'],
    ...['demo','slot','canvas','map','video','camera','swiper','web-view','image'].map(tag =>
      [tag,open('f0')+'<'+tag+'/></view>']),
  ];
  for (const [name,source,size] of cases) {
    writeFileSync(template, source);
    const report = run(name);
    const bytes = readFileSync(join(dir,name,'template-map.json'));
    const select = () => selectTemplate(bytes,report,'index',flags);
    if (size) {
      const selected = select();
      assert.equal(selected.nodes.length,size,name);
      assert.deepEqual(selected.nodes.map(n => n.parentId),
        selected.nodes.map((_,i) => name === 'width' || i===0 ? undefined : i-1));
    } else assert.throws(select, /Unsupported template|Template mismatch/, name);
    console.log(name,report.coverage,size ? 'selected '+size : 'declined');
  }
  assert.throws(() => compile(template, dir, join(dir, 'bad')), /Unexpected upstream archive/);
  await verify(archive,fileURLToPath(new URL('../../examples/wechat/',import.meta.url)),dir);
  await verifyScene(archive,fileURLToPath(new URL('../../examples/wechat/',import.meta.url)),dir);
  console.log(JSON.stringify({ first, dynamic }, null, 2));
} finally { rmSync(dir, { recursive: true, force: true }); }
