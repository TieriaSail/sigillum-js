import { expect, it } from 'vitest';
import { installVisualRecorder } from '../scripts/wechat/recorder';
import { createVisualPlayer } from '../scripts/wechat/player';

const hostMethods = { Page:(d:any) => d, Component:(d:any) => d };

it('replays every recorded page and component state in both directions', () => {
  const host = { ...hostMethods };
  const nodes = Array.from({ length:32 }, (_,id) => ({
    id, flag:'f'+id, ...(id ? {parentId:Math.floor((id-1)/2)} : {}),
  }));
  const plan = { templateHash:'flags', coverage:'static-only', nodes };
  const frames:object[] = [];
  const expected:{ flags:boolean[]; action?:string }[] = [];
  let reads = 0;
  const data = (row:object) => new Proxy(row, {
    getOwnPropertyDescriptor(target,key) {
      if (!nodes.some(n => n.flag === key)) reads++;
      return Reflect.getOwnPropertyDescriptor(target,key);
    },
    ownKeys() { reads++; throw Error('unexpected enumeration'); },
  });
  const pages = [0,1].map(i => {
    const flags = nodes.map(n => (n.id+i)%2 === 0);
    return { flags, data:data({ ...Object.fromEntries(nodes.map(n => [n.flag,flags[n.id]])), text:'PRIVATE' }),
      setData(_patch:object, done:() => number) { return done(); } };
  });
  const r = installVisualRecorder(host,{ expected:hostMethods,permitted:() => true, templateHash:plan.templateHash,
    template:() => plan,emit:frame => frames.push({...frame,atMs:frame.seq}) })!;
  const c = new AbortController();
  try {
    const page = host.Page({}), component = host.Component({lifetimes:{}}).lifetimes;
    page.onLoad.call(pages[0]);
    component.attached.call(pages[1]);
    for (const p of pages) expected.push({flags:p.flags.slice()});
    // The reference follows the business callbacks, never the captured tree.
    for (let i=2; i<512; i++) {
      const p = pages[i%2];
      if (i%11===0) {
        const action = i%2 ? 'tap' : 'longpress';
        const event = {dataset:'PRIVATE'};
        r.action(p,event,action);
        r.action(p,event,action);
        expected.push({ flags:p.flags.slice(), action });
      } else {
        const id = Math.floor(i/2)%32;
        const next = !p.flags[id];
        const patch = data({['f'+id]:next, form:'PRIVATE'});
        expect(p.setData(patch,() => { p.flags[id]=next; return i; })).toBe(i);
        expected.push({flags:p.flags.slice()});
      }
    }
    page.onUnload.call(pages[0]);
    component.detached.call(pages[1]);
    expect(reads).toBe(0);
    expect(frames).toHaveLength(expected.length);
    const file = JSON.stringify({version:1,recordingId:'r',templateHash:plan.templateHash,frames});
    expect(file).not.toContain('PRIVATE');
    const player = createVisualPlayer(document.body,file,'r',plan,c.signal)!;
    const doc = document.querySelector('iframe')!.contentDocument!;
    // DOM traversal is depth-first, while the fixture assigns ids breadth-first.
    const byName = new Map([...doc.querySelectorAll('fieldset')].map(b => [b.firstElementChild!.textContent,b]));
    expect(byName.size).toBe(nodes.length);
    const blocks = nodes.map(n => byName.get('view '+n.id)!);
    expect(blocks).toHaveLength(nodes.length);
    for (const n of nodes) {
      expect(blocks[n.id].parentElement).toBe(n.parentId === undefined ? doc.querySelector('main') : blocks[n.parentId]);
    }
    for (const direction of [1,-1]) for (let j=0;j<expected.length;j++) {
      const i = direction===1 ? j : expected.length-1-j;
      player.seek(i);
      const state = player.status();
      expect([state.seq,state.action,state.reason]).toEqual([i,expected[i].action,'structure']);
      expect(blocks.map(b => !b.hidden)).toEqual(expected[i].flags);
    }
    c.abort();
    expect(document.querySelector('iframe')).toBeNull();
  } finally { c.abort(); r.stop(); }
});

it('isolates the 65th instance and recovers capacity after unload', () => {
  const host = {...hostMethods};
  const frames: { stream:number;kind:string }[] = [];
  const plan = {templateHash:'page',coverage:'static-only',nodes:[{id:1,flag:'active'}]};
  const r = installVisualRecorder(host,{ expected:hostMethods, permitted:() => true, templateHash:plan.templateHash,
    template:() => plan, emit:f => frames.push(f) })!;
  const native = () => 1;
  const pages = Array.from({length:65}, () => ({ data:{active:true},setData:native }));
  try {
    const def = host.Page({});
    for (const p of pages) def.onLoad.call(p);
    expect(frames.filter(f=>f.kind==='initial')).toHaveLength(64);
    expect(frames[64]).toMatchObject({stream:65,kind:'gap'});
    expect(pages[64].setData).toBe(native);
    def.onUnload.call(pages[0]);
    def.onLoad.call(pages[64]);
    expect(frames[65]).toMatchObject({stream:66,kind:'initial'});
    expect(pages[64].setData).not.toBe(native);
  } finally { r.stop(); }
  expect(pages.every(p=>p.setData===native)).toBe(true);
});
