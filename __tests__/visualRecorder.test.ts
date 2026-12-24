import { expect, it, vi } from 'vitest';
import { installVisualRecorder } from '../scripts/wechat/recorder';

function setup() {
  const host = { Page: (d: any) => d, Component: (d: any) => d };
  const expected = { ...host };
  const emit = vi.fn();
  const permitted = vi.fn(() => true);
  const template = vi.fn(() => ({ templateHash:'approved', coverage:'static-only', nodes:[{ id:8, flag:'active' }] }));
  const config = { expected, emit, permitted, template, templateHash:'approved' };
  return { host, config, emit, permitted, template, expected };
}
it('checks authorization before template, data and patch reads', () => {
  const { host, config, permitted, template, expected, emit } = setup();
  permitted.mockReturnValue(false);
  expect(installVisualRecorder(host, config)).toBeUndefined();
  expect(template).not.toHaveBeenCalled();
  expect(host.Page).toBe(expected.Page);
  permitted.mockReturnValue(true);
  const recorder = installVisualRecorder(host,config)!;
  const get = vi.fn();
  const page = { data:{ active:true, get secret(){ return get(); } }, setData:vi.fn() };
  host.Page({}).onLoad.call(page);
  expect(emit.mock.calls[0][0].tree).toEqual([{ id:8, visible:true }]);
  const source = {};
  recorder.action(page,source,'tap');
  recorder.action(page,source,'tap');
  expect(emit).toHaveBeenCalledTimes(2);
  permitted.mockReturnValue(false);
  page.setData(new Proxy({}, { getOwnPropertyDescriptor:get }));
  expect(get).not.toHaveBeenCalled();
  expect(host.Component).toBe(expected.Component);
  expect(emit).toHaveBeenCalledTimes(2);
});
it('preserves component precedence, native receiver, callback identity, result and thrown value', () => {
  const { host, config, emit } = setup();
  const recorder = installVisualRecorder(host,config)!;
  expect(installVisualRecorder(host,config)).toBeUndefined();
  const callback = vi.fn();
  const patch = { active:false };
  const thrown = Error('business');
  const original = vi.fn(function(this: unknown, data: unknown, done: unknown) {
    if (this !== page || done !== callback || data !== patch) throw thrown;
    return 7;
  });
  const page = { data:{ active:true }, setData:original };
  const load = vi.fn(() => 5);
  const d = host.Component({ attached:vi.fn(), lifetimes:{ attached:load } });
  expect(d.lifetimes.attached.call(page)).toBe(5);
  expect(d.attached).not.toHaveBeenCalled();
  expect(page.setData(patch,callback)).toBe(7);
  expect(emit.mock.calls.map(([f])=>f.kind)).toEqual(['initial','patch']);
  expect(() => Reflect.apply(page.setData,null,[patch,callback])).toThrow(thrown);
  expect(() => page.setData({},callback)).toThrow(thrown);
  expect(page.setData).toBe(original);
  recorder.stop();
});
it('leaves later wrappers intact, rolls back partial acquisition and emits late gaps', () => {
  const { host, config, emit, expected } = setup();
  host.Component = vi.fn();
  expect(installVisualRecorder(host,config)).toBeUndefined();
  expect(host.Page).toBe(expected.Page);
  host.Component = expected.Component;
  const recorder = installVisualRecorder(host,config)!;
  const page = { data:{ active:true }, setData:vi.fn() };
  host.Page({}).onLoad.call(page);
  const wrapper = page.setData;
  const later = vi.fn((...args:unknown[]) => Reflect.apply(wrapper,page,args));
  page.setData = later;
  const next = host.Page = vi.fn();
  recorder.late();
  recorder.stop();
  page.setData({ active:false });
  expect(emit.mock.calls.map(([f])=>f.kind)).toEqual(['initial','gap']);
  expect(host.Page).toBe(next);
  expect(page.setData).toBe(later);
  host.Page = expected.Page;
  const again = installVisualRecorder(host,config)!;
  const def = host.Page({});
  def.onLoad.call(page);
  page.setData({ active:false });
  expect(emit.mock.calls.map(([f])=>f.kind)).toEqual(['initial','gap','initial','patch']);
  def.onUnload.call(page);
  expect(page.setData).toBe(later);
  again.stop();
});

it('does not claim a host if an existing lease is checked reentrantly', () => {
  const { host, config, expected } = setup();
  const recorder = installVisualRecorder(host,config)!;
  const def = host.Page({});
  const page = { data:{ active:true }, setData:vi.fn() };
  def.onLoad.call(page);
  const during = installVisualRecorder(host,{...config,expected:{ ...host }});
  expect(during).toBeUndefined();
  recorder.stop();
  expect(host.Component).toBe(expected.Component);
});
it('stops before reading template nodes on withdrawal during a template callback', () => {
  const { host, config, permitted } = setup();
  const read = vi.fn();
  config.template.mockImplementation(() => {
    permitted.mockReturnValue(false);
    return { templateHash:'approved', coverage:'static-only', get nodes(){ read(); return []; } };
  });
  const recorder = installVisualRecorder(host,config)!;
  host.Page({}).onLoad.call({ setData:vi.fn(), data:{} });
  expect(read).not.toHaveBeenCalled();
  recorder.stop();
});

it.each(['Page','Component'] as const)('preserves inherited %s lifecycle behavior', kind => {
  const { host, config, emit } = setup();
  const recorder = installVisualRecorder(host,config)!;
  const page = {data:{active:true},setData:vi.fn()};
  const token = {};
  const marker = {};
  const inherited = vi.fn(function(this:unknown, arg: unknown) {
    expect(this).toBe(page);
    expect(arg).toBe(token);
    return marker;
  });
  const key = kind === 'Page' ? 'onLoad' : 'attached';
  const source = Object.create({[key]:inherited});
  try {
    const actual = host[kind](source);
    expect(actual[key].call(page,token)).toBe(marker);
    expect(inherited).toHaveBeenCalledOnce();
    expect(emit.mock.calls.map(([f])=>f.kind)).toEqual(['gap']);
  } finally { recorder.stop(); }
});

it('cannot release a different recorder acquired inside a permission check', () => {
  const {host,config,expected}=setup();
  let nested:ReturnType<typeof installVisualRecorder>;
  const rejected = installVisualRecorder(host,{...config,permitted(){
    nested = installVisualRecorder(host,config);
    return false;
  }});
  expect(rejected).toBeUndefined();
  expect(nested!).toBeDefined();
  const contender=installVisualRecorder(host,{...config,expected:{...host}});
  try { expect(contender).toBeUndefined(); }
  finally { contender?.stop(); nested?.stop(); }
  expect(host.Page).toBe(expected.Page);
});

it('respects the original setData callback if the business onLoad throws after capture starts', () => {
  const {host,config,emit}=setup();
  const recorder=installVisualRecorder(host,config)!;
  const original=vi.fn();
  const page={data:{active:true},setData:original};
  const cause=Error('business load');
  const def=host.Page({onLoad(){ throw cause; }});
  try {
    let thrown;
    try { def.onLoad.call(page); } catch(error) { thrown=error; }
    expect(thrown).toBe(cause);
    expect(page.setData).toBe(original);
    expect(emit.mock.calls.map(([f])=>f.kind)).toEqual(['initial','gap']);
  } finally { recorder.stop(); }
});

it('restores an installer slot when a host accepts the wrapper then throws', () => {
  const {host,config,expected}=setup();
  const throwing=new Proxy(host,{defineProperty(target,key,desc) {
    const done=Reflect.defineProperty(target,key,desc);
    if (key==='Component') throw Error('partial install');
    return done;
  }});
  const handle=installVisualRecorder(throwing,config);
  expect(handle).toBeUndefined();
  expect(host.Page).toBe(expected.Page);
  expect(host.Component).toBe(expected.Component);
});

it('retains inherited component lifetimes without shadowing them with hooks', () => {
  const {host,config,emit}=setup();
  const recorder=installVisualRecorder(host,config)!;
  const callback=vi.fn(()=>23);
  const component={data:{active:true},setData:vi.fn()};
  try {
    const def=host.Component({lifetimes:Object.create({attached:callback})});
    expect(def.lifetimes.attached.call(component)).toBe(23);
    expect(callback).toHaveBeenCalledOnce();
    expect(emit.mock.calls.map(([f])=>f.kind)).toEqual(['gap']);
  } finally { recorder.stop(); }
});
