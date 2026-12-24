import { expect, it, vi } from 'vitest';
import { createVisualPlayer } from '../scripts/wechat/player';
import { installVisualRecorder } from '../scripts/wechat/recorder';

const plan = { templateHash:'t', nodes:[{ id:1, component:'view' },{ id:2,parentId:1,component:'map' }] } as const;
const frames = [
  { atMs:0, seq:0, stream:1, kind:'initial', tree:[{ id:1,visible:true },{ id:2,parentId:1,visible:false }] },
  { atMs:5, seq:1, stream:1, kind:'patch', tree:[{ id:2,parentId:1,visible:true }] },
  { atMs:8, seq:2, stream:1, kind:'action', action:'tap' },
  { atMs:12, seq:4, stream:1, kind:'action', action:'longpress' },
  { atMs:20, seq:5, stream:1, kind:'gap' },
];
const data = (events:unknown[] = frames) => JSON.stringify({ version:1, recordingId:'rec', templateHash:'t',frames:events });

it('mounts two independent documents, rewinds from anchors and drops stale frames across missing sequences', () => {
  const a = new AbortController(), b = new AbortController();
  const first = createVisualPlayer(document.body,data(),'rec',plan,a.signal)!;
  const second = createVisualPlayer(document.body,data(),'rec',plan,b.signal)!;
  try {
    const [one,two] = [...document.querySelectorAll('iframe')];
    expect(one.contentDocument).not.toBe(two.contentDocument);
    expect(one.getAttribute('sandbox')).toBe('allow-same-origin');
    const child = (f:HTMLIFrameElement) => f.contentDocument!.querySelector('fieldset fieldset') as HTMLElement;
    expect(child(one).hidden).toBe(true);
    first.seek(8);
    expect(child(one).hidden).toBe(false);
    expect(child(two).hidden).toBe(true);
    expect(child(one).textContent).toContain('placeholder');
    expect(first.status()).toMatchObject({ seq:2, action:'tap' });
    first.seek(12);
    expect(first.status()).toMatchObject({ reason:'gap', action:'longpress' });
    expect(one.contentDocument!.querySelector('main')!.hidden).toBe(true);
    first.seek(0);
    expect(first.status().reason).toBe('structure');
    expect(child(one).hidden).toBe(true);
    a.abort();
    first.play();
    expect(one.isConnected).toBe(false);
    expect(two.isConnected).toBe(true);
    expect(createVisualPlayer(document.body,'invalid','rec',plan,a.signal)).toBeUndefined();
  } finally { first.destroy(); second.destroy(); }
});
it('fails closed for template mismatch, resource injection, malformed ownership and unrelated files', () => {
  const signal = new AbortController().signal;
  const player = createVisualPlayer(document.body,data([{...frames[0],html:'<img src="https://invalid/PRIVATE">'},...frames.slice(1)]),
    'rec',undefined,signal)!;
  try {
    player.seek(8);
    expect(player.status()).toMatchObject({ reason:'missing-template', action:'tap' });
    const doc = document.querySelector('iframe')!.contentDocument!;
    expect(doc.body.textContent).not.toContain('PRIVATE');
    expect(doc.querySelector('script,img,a,form,video,iframe,link')).toBeNull();
  } finally { player.destroy(); }
  for (const events of [[frames[0],frames[0]], [{...frames[0],tree:[{ id:9,visible:true }]}],
      [frames[0],{...frames[1],tree:[{id:2,parentId:99,visible:true}]}]]) {
    expect(() => createVisualPlayer(document.body,data(events),'rec',plan,signal)).toThrow();
  }
  expect(() => createVisualPlayer(document.body,data(),'other',plan,signal)).toThrow();
  expect(document.querySelector('iframe')).toBeNull();
});
it('plays frames from installed host wrappers with no source reads outside the reviewed fields', () => {
  const host = { Page:(d:any) => d, Component:(d:any) => d };
  const reads:string[] = [], emitted:object[] = [];
  const dataSource = (flag:boolean) => new Proxy({ active:flag, hidden:'PRIVATE' }, {
    getOwnPropertyDescriptor(target,key) { reads.push(String(key)); return Reflect.getOwnPropertyDescriptor(target,key); },
    ownKeys() { throw Error('enumeration forbidden'); },
  });
  const recorder = installVisualRecorder(host,{ expected:{ ...host }, permitted:() => true,
    templateHash:'t',template:() => ({templateHash:'t',coverage:'static-only',nodes:[{id:1,flag:'active'}]}),
    emit:frame => emitted.push({ ...frame,atMs:frame.seq * 10 }) })!;
  const page = { setData:vi.fn(), data:dataSource(true) };
  try {
    host.Page({}).onLoad.call(page);
    page.setData(dataSource(false));
    recorder.action(page,{},'tap');
  } finally { recorder.stop(); }
  expect(reads).toEqual(['active','active']);
  expect(data(emitted)).not.toContain('PRIVATE');
  const player = createVisualPlayer(document.body,data(emitted),'rec',{ templateHash:'t',nodes:[{id:1}] },new AbortController().signal)!;
  try {
    player.seek(20);
    expect(player.status()).toMatchObject({ action:'tap', reason:'structure', seq:2 });
    expect(document.querySelector('iframe')!.contentDocument!.querySelector('fieldset')!.hidden).toBe(true);
  } finally { player.destroy(); }
});

it('leaves no iframe if installing or removing the revocation listener fails', () => {
  const controller = new AbortController();
  vi.spyOn(controller.signal,'addEventListener').mockImplementation(() => { throw Error('cannot watch'); });
  const box = document.createElement('div');
  document.body.append(box);
  try {
    expect(createVisualPlayer(box,data(),'rec',plan,controller.signal)).toBeUndefined();
    expect(box.childElementCount).toBe(0);
    const other = new AbortController();
    const p = createVisualPlayer(box,data(),'rec',plan,other.signal)!;
    vi.spyOn(other.signal,'removeEventListener').mockImplementation(() => { throw Error('already detached'); });
    p.destroy();
    expect(box.childElementCount).toBe(0);
  } finally { box.remove(); vi.restoreAllMocks(); }
});

it('removes the partial iframe when a host throws after inserting it', () => {
  const box = document.createElement('div');
  document.body.append(box);
  const cause = Error('interrupted insertion');
  const append = box.append.bind(box);
  vi.spyOn(box,'append').mockImplementation((...nodes) => { append(...nodes); throw cause; });
  try {
    expect(() => createVisualPlayer(box,data(),'rec',plan,new AbortController().signal)).toThrow(cause);
    expect(box.childElementCount).toBe(0);
  } finally { vi.restoreAllMocks(); box.remove(); }
});
