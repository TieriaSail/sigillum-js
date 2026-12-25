import { expect, it, vi } from 'vitest';
import { installVisualRecorder } from '../scripts/wechat/recorder';
import { createVisualPlayer } from '../scripts/wechat/player';

const plan = { templateHash:'t', coverage:'static-only', nodes:[{ id:0, flag:'visible' }] };
function setup() {
  const host = { Page: (d: any) => d, Component: (d: any) => d };
  const frames: any[] = [];
  const config = { expected:{ ...host }, templateHash:'t', template: () => plan,
    permitted:():boolean => true, emit:(frame:unknown) => { frames.push(frame); } };
  const original = vi.fn(() => 4);
  const page = { data:{visible:true}, setData:original };
  return { host, frames, config, original, page };
}

it('checks the live owner after a permission callback unloads a page', () => {
  const { host, frames, config, page } = setup();
  const r = installVisualRecorder(host, config)!;
  try {
    const def = host.Page({});
    def.onLoad.call(page);
    let remaining = 2;
    config.permitted = () => {
      if (--remaining === 0) def.onUnload.call(page);
      return true;
    };
    r.action(page, {}, 'tap');
    expect(frames.map(f => f.kind)).toEqual(['initial']);
  } finally { r.stop(); }
});

it('does not read page data after a template lookup unloads the instance', () => {
  const { host, config, page, original } = setup();
  const r = installVisualRecorder(host, config)!;
  const def = host.Page({});
  let reads = 0;
  const target = new Proxy(page, { getOwnPropertyDescriptor(t, key) {
    if (key === 'data') reads++;
    return Reflect.getOwnPropertyDescriptor(t,key);
  } });
  config.template = () => { def.onUnload.call(target); return plan; };
  try {
    def.onLoad.call(target);
    expect(reads).toBe(0);
    expect(target.setData).toBe(original);
  } finally { r.stop(); }
});

it('cannot read another flag after a patch read unloads the instance', () => {
  const { host, config, page, original } = setup();
  const r = installVisualRecorder(host, config)!;
  const def = host.Page({});
  config.template = () => ({ ...plan, nodes:[...plan.nodes, {id:1,flag:'second'}] });
  Object.assign(page.data, {second:false});
  let reads = 0;
  const patch = new Proxy({visible:false,second:true}, { getOwnPropertyDescriptor(t,key) {
    if (key === 'visible') def.onUnload.call(page);
    else reads++;
    return Reflect.getOwnPropertyDescriptor(t,key);
  } });
  try {
    def.onLoad.call(page);
    expect(page.setData).not.toBe(original);
    expect(Reflect.apply(page.setData,page,[patch])).toBe(4);
    expect(original).toHaveBeenCalledOnce();
    expect(reads).toBe(0);
  } finally { r.stop(); }
});

it('rolls back when registration revokes the lease before installation returns', () => {
  const { host, config } = setup();
  let installing = true;
  const target = new Proxy(host, { defineProperty(t,key,desc) {
    const ok = Reflect.defineProperty(t,key,desc);
    if (installing && key === 'Page') {
      installing = false;
      config.permitted = () => false;
      t.Page({});
    }
    return ok;
  } });
  const r = installVisualRecorder(target, config);
  try {
    expect(host.Page).toBe(config.expected.Page);
    expect(host.Component).toBe(config.expected.Component);
    expect(r).toBeUndefined();
  } finally { r?.stop(); }
});

it('does not trust a host map method to choose extra flags', () => {
  const { host, config, page, frames } = setup();
  const nodes = [...plan.nodes];
  const spy = vi.fn(() => [{id:0,flag:'other'}]);
  Object.defineProperty(nodes,'map',{ value:spy });
  config.template = () => ({...plan,nodes});
  Object.assign(page.data,{other:false});
  const r = installVisualRecorder(host, config)!;
  try {
    host.Page({}).onLoad.call(page);
    expect(spy).not.toHaveBeenCalled();
    expect(frames[0].tree).toEqual([{id:0,visible:true}]);
  } finally { r.stop(); }
});

const input = (id:unknown='rec') => JSON.stringify({version:1, templateHash:'t', recordingId:id,
  frames:[{kind:'initial',stream:1,seq:0,atMs:0,tree:[{id:0,visible:true}]},
    {kind:'action',stream:1,seq:1,atMs:10000,action:'tap'}]});

it('does not reuse an unverified template after the first read', () => {
  const c = new AbortController();
  let reads = 0;
  const template = { templateHash:'t', get nodes() { return ++reads === 1 ? plan.nodes : [{ id:9 }]; } };
  try {
    const p = createVisualPlayer(document.body,input(),'rec',template,c.signal)!;
    expect(reads).toBe(1);
    expect(p.status().reason).toBe('structure');
  } finally { c.abort(); }
});

it('does not coerce a numeric recording identity', () => {
  const c = new AbortController();
  try {
    expect(() => createVisualPlayer(document.body,input(1),1 as any,plan,c.signal)).toThrow();
  } finally { c.abort(); }
});

it.each(['seek','status','pause','speed','play'] as const)('checks interrupted revocation on %s', operation => {
  const c = new AbortController();
  c.signal.addEventListener('abort', e => e.stopImmediatePropagation());
  const p = createVisualPlayer(document.body,input(),'rec',plan,c.signal)!;
  const frame = document.querySelector('iframe')!;
  try {
    expect(frame.isConnected).toBe(true);
    c.abort();
    p[operation](1);
    expect(frame.isConnected).toBe(false);
    expect(p.status()).toMatchObject({disposed:true,position:0,seq:undefined});
  } finally { p.destroy(); }
});

it('retires playback when the host scheduler rejects a frame', () => {
  const c = new AbortController();
  const p = createVisualPlayer(document.body,input(),'rec',plan,c.signal)!;
  const failure = Error('scheduler unavailable');
  vi.stubGlobal('requestAnimationFrame', () => { throw failure; });
  try {
    expect(() => p.play()).toThrow(failure);
    expect(p.status().disposed).toBe(true);
    expect(document.querySelector('iframe')).toBeNull();
  } finally { p.destroy(); vi.unstubAllGlobals(); }
});

it('retires an active player after an asynchronous frame failure', () => {
  const c = new AbortController();
  const p = createVisualPlayer(document.body,input(),'rec',plan,c.signal)!;
  let tick!: () => void;
  const failure = Error('later frame unavailable');
  vi.stubGlobal('requestAnimationFrame', (fn:() => void) => { tick = fn; return 1; });
  try {
    p.play();
    vi.stubGlobal('requestAnimationFrame', () => { throw failure; });
    expect(() => tick()).toThrow(failure);
    expect(p.status().disposed).toBe(true);
  } finally { p.destroy(); vi.unstubAllGlobals(); }
});

it('cannot deliver a frame when resolving the sink revokes capture', () => {
  const { host, config, page, frames, original } = setup();
  const r = installVisualRecorder(host, config)!;
  const emit = config.emit;
  Object.defineProperty(config,'emit',{get(){ r.stop(); return emit; }});
  try {
    host.Page({}).onLoad.call(page);
    expect(frames).toHaveLength(0);
    expect(page.setData).toBe(original);
  } finally { r.stop(); }
});

it('does not append a player after consent was withdrawn while reading the plan', () => {
  const c = new AbortController();
  const root = document.createElement('div');
  document.body.append(root);
  const append = vi.spyOn(root,'append');
  const template = {templateHash:'t', get nodes() { c.abort(); return plan.nodes; }};
  try {
    expect(createVisualPlayer(root,input(),'rec',template,c.signal)).toBeUndefined();
    expect(append).not.toHaveBeenCalled();
  } finally { append.mockRestore(); root.remove(); }
});
