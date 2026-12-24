import { expect, it, vi } from 'vitest';
import { ActionJournal, createStructureArchive } from '../../src/observation';

const opts = { scope:'demo',identityEpoch:1,sessionId:'s',recordingId:'r',policyVersion:'p',
  actions:true,persist:true,send:true,sha256:()=> 'a'.repeat(64) };
const snapshot = { sigillum:true,schemaVersion:1,source:'web',sdkVersion:'demo',exportedAt:1,
  recording:{captureMode:'structure',sessionId:'s',startTime:1,endTime:2,
    events:[{type:2,timestamp:1,data:{node:{id:1,type:0,childNodes:[]}}}]} };
const events = () => [{type:'tap',timestamp:1}];
function setup() {
  let row:string | null = null;
  const storage = {
    read:() => row,
    replace(_key:string, before:string|null, after:string) {
      if (row !== before) return false;
      row = after;
      return true;
    },
  };
  return { storage, journal:() => new ActionJournal({...opts,storage}) };
}

for (const kind of ['actions','structure']) {
  it.each(['throw','ignored','partial'])('ignores a previous abort listener after '+kind+' handoff (%s)',fault => {
    const { storage } = setup();
    const make = (signal:AbortSignal) => kind==='actions' ?
      new ActionJournal({...opts,storage,signal}) : createStructureArchive({...opts,storage,signal});
    const old = new AbortController(), current = new AbortController();
    const add = old.signal.addEventListener.bind(old.signal);
    const remove = vi.spyOn(old.signal,'removeEventListener').mockImplementation(() => {
      if (fault !== 'ignored') throw Error('detached');
    });
    if (fault==='partial') vi.spyOn(old.signal,'addEventListener').mockImplementation((key,fn,options) => {
      add(key,fn,options);
      throw Error('partial registration');
    });
    const save = (owner:ReturnType<typeof make>) => owner instanceof ActionJournal ?
      owner.seal(events) : owner.save(snapshot);
    const first = make(old.signal);
    expect(save(first)).toBe(fault!=='partial');
    if (fault!=='partial') first.dispose();
    const next = make(current.signal);
    if (fault==='partial') expect(save(next)).toBe(true);
    const saved = storage.read();
    expect(saved).not.toBeNull();
    old.abort();
    expect(storage.read()).toBe(saved);
    expect(remove).toHaveBeenCalled();
    if (next instanceof ActionJournal) expect(next.diagnosticState()).toBe('queued');
    else expect(next.read()?.recording.events).toHaveLength(1);
    current.abort();
    expect(storage.read()).toBe('{"deleted":true}');
  });
}

it('settles an outstanding flush even when the host cannot cancel the timer',async () => {
  vi.useFakeTimers();
  const { storage, journal } = setup();
  const j = journal();
  try {
    expect(j.seal(events)).toBe(true);
    const before = storage.read();
    const send = vi.fn(() => new Promise<unknown>(()=>{}));
    const flushing = j.flush(send);
    await Promise.resolve();
    expect(send).toHaveBeenCalledOnce();
    const cancel = vi.spyOn(globalThis,'clearTimeout').mockImplementationOnce(() => { throw Error('unavailable'); });
    try { expect(() => j.dispose()).not.toThrow(); }
    finally { cancel.mockRestore(); }
    await vi.runAllTimersAsync();
    expect(await flushing).toBe(false);
    expect(storage.read()).toBe(before);
  } finally { vi.useRealTimers(); }
});

it.each(['dispose','expire'])('prevents dispatch if the host interrupts timer setup (%s)',async fault => {
  const { journal, storage } = setup();
  const j = journal();
  expect(j.seal(events)).toBe(true);
  const prior = storage.read();
  const send = vi.fn(async () => ({}));
  vi.useFakeTimers();
  try {
    const schedule = globalThis.setTimeout;
    const interrupt = vi.spyOn(globalThis,'setTimeout').mockImplementationOnce(((fn:()=>void) => {
      const timer = schedule(fn,1);
      if (fault==='dispose') j.dispose(); else fn();
      return timer;
    }) as typeof setTimeout);
    const flushing = j.flush(send);
    await Promise.resolve();
    interrupt.mockRestore();
    await vi.runAllTimersAsync();
    expect(await flushing).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(storage.read()).toBe(prior);
  } finally { vi.restoreAllMocks(); vi.useRealTimers(); }
});

for (const kind of ['actions','structure']) {
  it('detaches once even when the '+kind+' host reenters dispose', () => {
    const { storage } = setup();
    const ac = new AbortController();
    const config = { ...opts,storage,signal:ac.signal };
    const owner = kind === 'actions' ? new ActionJournal(config) : createStructureArchive(config);
    const off = ac.signal.removeEventListener.bind(ac.signal);
    let calls = 0;
    vi.spyOn(ac.signal,'removeEventListener').mockImplementation((name,fn,options) => {
      if (++calls === 1) owner.dispose();
      off(name,fn,options);
    });
    owner.dispose();
    owner.dispose();
    expect(owner.erase()).toBe(true);
    expect(calls).toBe(1);
    expect(storage.read()).toBe('{"deleted":true}');
  });
}

it('a late success from the previous owner cannot drain the new queue', async () => {
  const { storage } = setup();
  const old = new AbortController(), active = new AbortController();
  vi.spyOn(old.signal,'removeEventListener').mockImplementation(() => {});
  const a = new ActionJournal({ ...opts,storage,signal:old.signal });
  expect(a.seal(events)).toBe(true);
  let complete!:()=>void;
  const flushing = a.flush(item => new Promise(resolve => {
    complete = () => resolve({ ...opts,...item,version:1,status:'accepted',durable:true });
  }));
  await Promise.resolve();
  a.dispose();
  const b = new ActionJournal({ ...opts,storage,signal:active.signal });
  expect(b.seal(events)).toBe(true);
  const prior = storage.read();
  old.abort(); complete();
  expect(await flushing).toBe(false);
  expect(storage.read()).toBe(prior);
  const seen:number[] = [];
  expect(await b.flush(async item => {
    seen.push(item.index);
    return { ...opts,...item,version:1,status:'duplicate',durable:true };
  })).toBe(true);
  expect(seen).toEqual([0,1]);
  active.abort();
  expect(storage.read()).toBe('{"deleted":true}');
});

it('a retired timer cannot cancel the next in-flight segment', async () => {
  vi.useFakeTimers();
  try {
    const { journal } = setup();
    const j = journal();
    expect(j.seal(events)).toBe(true);
    expect(j.seal(events)).toBe(true);
    vi.spyOn(globalThis,'clearTimeout').mockImplementationOnce(() => {});
    let release!:()=>void;
    const pending = j.flush(async item => {
      if (!item.index) await new Promise(resolve => setTimeout(resolve,10));
      else await new Promise<void>(resolve => { release=resolve; });
      return { ...opts,...item,version:1,status:'accepted',durable:true };
    });
    await vi.advanceTimersByTimeAsync(30001);
    release();
    expect(await pending).toBe(true);
    expect(j.diagnosticState()).toBe('unindexed');
    j.dispose();
  } finally { vi.restoreAllMocks(); vi.useRealTimers(); }
});
