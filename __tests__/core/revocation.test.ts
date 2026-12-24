import { expect, it, vi } from 'vitest';
import { ActionJournal, createMiniAppStorage, createStructureArchive } from '../../src/observation';

const opts = { scope:'demo', identityEpoch:1, sessionId:'s', recordingId:'r', policyVersion:'p',
  actions:true, persist:true, send:true, sha256:()=> 'a'.repeat(64) };
const snapshot = { sigillum:true, schemaVersion:1, source:'web', sdkVersion:'demo', exportedAt:1,
  recording:{ captureMode:'structure', sessionId:'s', startTime:1, endTime:2,
    events:[{ type:2, timestamp:1, data:{ node:{id:1,type:0,childNodes:[]} } }] } };
const tombstone = '{"deleted":true}';

for (const kind of ['actions','structure']) {
  it.each(['abort','throw-after','explicit','quota','dispose'])('handles synchronous %s during storage of '+kind+'', async fault => {
    const values = new Map<string,string>();
    const consent = new AbortController();
    let writes = 0, quota = fault === 'quota';
    let inner: boolean | undefined;
    const storage = createMiniAppStorage({
      getStorageSync:key=>values.get(key) ?? '',
      getStorageInfoSync:()=>({keys:[...values.keys()]}),
      setStorageSync(key,value) {
        const first = ++writes === 1;
        if (first) {
          if (fault === 'dispose') owner.dispose();
          else if (fault === 'explicit') inner = owner.erase();
          else consent.abort();
        } else if (quota) throw Error('quota');
        values.set(key,value);
        if (first && fault === 'throw-after') throw Error('interrupted after write');
      },
    });
    const options = { ...opts, storage, signal:consent.signal };
    const owner = kind === 'actions' ? new ActionJournal(options) : createStructureArchive(options);
    const saved = owner instanceof ActionJournal ?
      owner.seal(()=>[{type:'tap',timestamp:1}]) : owner.save(snapshot);
    expect(saved).toBe(false);
    if (fault === 'explicit') expect(inner).toBe(false);
    if (fault === 'dispose') {
      expect(writes).toBe(1);
      expect([...values.values()][0]).not.toBe(tombstone);
      return;
    }
    if (quota) {
      expect(owner.erase()).toBe(false);
      quota = false;
      expect(owner.erase()).toBe(true);
    }
    expect([...values.values()]).toEqual([tombstone]);
    const fresh = { ...options, signal:new AbortController().signal };
    if (kind === 'actions') {
      const restored = new ActionJournal(fresh);
      const send = vi.fn();
      expect(await restored.flush(send)).toBe(false);
      expect(send).not.toHaveBeenCalled();
      restored.dispose();
    } else {
      const restored = createStructureArchive(fresh);
      expect(restored.read()).toBeUndefined();
      restored.dispose();
    }
    expect(owner.erase()).toBe(true);
  });
}
