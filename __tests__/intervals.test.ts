import { expect, it, vi } from 'vitest';
import { createRecordingIndex, locateFeedback, type RecordingLink } from '../src/observation';

const yes = () => true;
const boundary = { scope:'demo', policyVersion:'p', identityEpoch:2 };
const access = { ...boundary, feedbackAllowed:yes, recordingAllowed:yes };
const grant = { allowed:yes, allowExport:yes };
const point = (elapsedMs: number, extra = {}): RecordingLink => ({ ...boundary,
  version:1, runtimeId:'rt', sessionId:'s', viewId:'first', occurredAtMs:30000 + elapsedMs, elapsedMs,
  clockEpoch:1, clockQuality:'monotonic', sampleRate:1, ...extra });
const feedback = (link = point(7200), recordingId?: string) =>
  JSON.stringify({ version:1,kind:'feedback',points:[{ id:'ticket',link,recordingId }] });
const row = { start:point(1000), end:point(9000), startMs:200, endMs:8200, recordingId:'rec' };
const file = (intervals = [row], gaps = 0) => JSON.stringify({ version:1, kind:'recordings', intervals, gaps });
const find = (f = feedback(), r = file()) => locateFeedback('ticket',f,r,access);

it('uses original view and a half-open interval, clamping pre-roll to the start', () => {
  expect(find(feedback(point(7200,{ observedViewId:'second',resourceId:'r' })))).toMatchObject({
    state:'unique', seekMs:1400,hitMs:6400,endMs:8200 });
  expect(find(feedback(point(1000)))).toMatchObject({ state:'unique',seekMs:200,hitMs:200 });
  expect(find(feedback(point(9000))).state).toBe('gap');
  for (const extra of [{ viewId:'second' },{ runtimeId:'x' },{ sessionId:'other' },{ clockEpoch:3 }])
    expect(find(feedback(point(2000,extra))).state).toBe('gap');
});
it('requires unique evidence, never substitutes for a missing explicit recording', () => {
  const overlap = file([row,{ ...row,recordingId:'other' }]);
  expect(find(feedback(),overlap).state).toBe('ambiguous');
  expect(find(feedback(point(7200),'other'),overlap)).toMatchObject({state:'explicit',recordingId:'other'});
  expect(find(feedback(point(7200),'absent'),overlap).state).toBe('gap');
  expect(find(feedback(),file([{ ...row,endMs:9001 }])).state).toBe('approximate');
  expect(find(feedback(point(7200,{ clockQuality:'estimated' }))).state).toBe('approximate');
  expect(find(feedback(),file([row],1))).not.toHaveProperty('seekMs');
});
it('requires independent current permission, handles a single source and rejects bad files', () => {
  expect(find(feedback(point(7200,{ identityEpoch:9 }))).state).toBe('forbidden');
  expect(locateFeedback('ticket',feedback(),file(),{ ...access,recordingAllowed:() => false })).toEqual({ state:'forbidden' });
  expect(locateFeedback('ticket',feedback(),undefined,access).state).toBe('feedback-only');
  expect(locateFeedback('ticket',undefined,file(),access).state).toBe('no-feedback');
  expect(find('{').state).toBe('invalid');
  expect(find(feedback(),file([{ ...row,end:point(9000,{runtimeId:'other'}) }])).state).toBe('invalid');
  expect(find(feedback(),' '.repeat(524289)).state).toBe('invalid');
});
it('uses independent leases, drops partial intervals and clears on revocation', () => {
  const allowed = vi.fn(yes);
  const index = createRecordingIndex({ ...grant,allowed });
  let clock = point(1000);
  const stale = index.connect(() => clock);
  const old = index.begin('first',0)!;
  const disconnect = index.connect(() => clock);
  stale();
  const span = index.begin('second',100)!;
  clock = point(9000);
  expect(old.end(700)).toBe(false);
  expect(span.end(8100)).toBe(true);
  expect(span.end(8100)).toBe(false);
  expect(find(feedback(),index.exportJSON()).state).toBe('unique');
  const broken = index.begin('second',8100)!;
  clock = point(9500,{ viewId:'second' });
  expect(broken.end(8600)).toBe(false);
  expect(JSON.parse(index.exportJSON()!).gaps).toBe(1);
  allowed.mockReturnValue(false);
  expect(index.exportJSON()).toBeUndefined();
  allowed.mockReturnValue(true);
  expect(index.exportJSON()).toBeUndefined();
  disconnect();
  index.connect(() => { throw Error('other SDK'); });
  expect(index.begin('broken',1)).toBeUndefined();
  index.dispose();
});

it.each(['link', 'export'])('rechecks %s permission after a peer read', revoked => {
  let allowed = true, exporting = true, revoke = false, time = 1;
  const index = createRecordingIndex({ allowed:() => allowed, allowExport:() => exporting });
  index.connect(() => {
    if (revoke) {
      if (revoked === 'link') allowed = false;
      else exporting = false;
    }
    return point(time++);
  });
  expect(index.begin('rec',0)!.end(1)).toBe(true);
  revoke = true;
  expect(index.exportJSON()).toBeUndefined();
  revoke = false;
  allowed = exporting = true;
  expect(!!index.exportJSON()).toBe(revoked === 'export');
});

it('cannot claim a unique match after running out of range slots', () => {
  const index = createRecordingIndex(grant);
  let time = 0;
  index.connect(() => point(time++));
  for (let i = 0; i < 128; i++) expect(index.begin('take-' + i,0)!.end(1)).toBe(true);
  expect(index.begin('overflow',0)).toBeUndefined();
  expect(find(feedback(point(0)),index.exportJSON())).not.toHaveProperty('seekMs');
});

it('never uses a permission decision from a different identity epoch', () => {
  const rights = { ...access, recordingAllowed: () => { rights.identityEpoch++; return true; } };
  expect(locateFeedback('ticket',feedback(),file(),rights)).toEqual({state:'forbidden'});
});

it('does not jump to an offset when both anchors disagree with the feedback wall clock', () => {
  expect(find(feedback(point(7200, { occurredAtMs:900000 }))).state).toBe('approximate');
});

it('withholds the entire result if a later permission check revoked an earlier match', () => {
  const ranges = file([row, { ...row, recordingId: 'second' }]);
  const seen: string[] = [];
  let firstAllowed = true;
  const rights = { ...access, recordingAllowed(id: string) {
    seen.push(id);
    if (id === 'second') firstAllowed = false;
    return id !== 'rec' || firstAllowed;
  } };
  const result = locateFeedback('ticket', feedback(), ranges, rights);
  expect(seen.slice(0, 2)).toEqual(['rec', 'second']);
  expect(result).toEqual({ state: 'forbidden' });
});

it.each(['unique', 'explicit', 'approximate'])('rechecks %s permission after the feedback callback', kind => {
  let allowed = true;
  let recordingChecked = false;
  const rights = { ...access,
    feedbackAllowed() { if (recordingChecked) allowed = false; return true; },
    recordingAllowed() { recordingChecked = true; return allowed; },
  };
  const points = feedback(point(7200), kind === 'explicit' ? 'rec' : undefined);
  const ranges = file([row], kind === 'approximate' ? 1 : 0);
  const result = locateFeedback('ticket', points, ranges, rights);
  expect(recordingChecked).toBe(true);
  expect(result).toEqual({ state: 'forbidden' });
});

it.each([true,false])('drops previous ranges if the final export check interrupts the link (export %s)', permit => {
  let active = true, calls = 0, elapsed = 0;
  const index = createRecordingIndex({ allowed:() => active, allowExport() {
    if (++calls === 2) { active = false; return permit; }
    return true;
  } });
  index.connect(() => point(elapsed++));
  expect(index.begin('r',0)!.end(1)).toBe(true);
  expect(index.exportJSON()).toBeUndefined();
  active = true;
  expect(index.exportJSON()).toBeUndefined();
  index.connect(() => point(elapsed++));
  expect(JSON.parse(index.exportJSON()!).intervals).toEqual([]);
});

it('does not call the connected provider after the export callback withdraws link access', () => {
  let active = true;
  const read = vi.fn(() => point(100));
  const index = createRecordingIndex({ allowed:() => active, allowExport() { active = false; return true; } });
  index.connect(read);
  expect(index.exportJSON()).toBeUndefined();
  expect(read).not.toHaveBeenCalled();
});

it('stops checking later candidate IDs as soon as the feedback is withdrawn', () => {
  const seen: string[] = [];
  const result = locateFeedback('ticket', feedback(), file([row,{ ...row, recordingId:'later' }]), {
    ...access, feedbackAllowed:() => !seen.length, recordingAllowed(id) { seen.push(id); return true; },
  });
  expect(result).toEqual({ state:'forbidden' });
  expect(seen).toEqual(['rec']);
});

it.each([undefined,'rec'])('withholds a seek when two visits reuse offsets in the same recording (%s)', target => {
  const next = { ...row, start:point(9000,{ viewId:'next' }), end:point(17000,{ viewId:'next' }) };
  const f = feedback(point(7200),target);
  for (const rows of [[row,next],[next,row]]) {
    const result = find(f,file(rows));
    expect(result.state).toBe('approximate');
    expect(result).not.toHaveProperty('seekMs');
  }
  expect(find(f,file([row,{ ...next,startMs:8200,endMs:16200 }]))).toMatchObject({hitMs:6400});
  expect(find(f,file([row,{ ...next,recordingId:'other' }]))).toMatchObject({hitMs:6400});
});

it('does not carry an old export decision across a replacement connection', () => {
  let time = 0, swap = true;
  const index = createRecordingIndex({ allowed:yes, allowExport() {
    if (swap) {
      swap = false;
      index.connect(() => point(time++,{ sessionId:'new' }));
      return false;
    }
    return true;
  } });
  index.connect(() => point(time++));
  expect(index.begin('before',0)!.end(1)).toBe(true);
  expect(index.exportJSON()).toBeUndefined();
  expect(index.begin('after',0)!.end(1)).toBe(true);
  const file = JSON.parse(index.exportJSON()!);
  expect(file.intervals).toHaveLength(1);
  expect(file.intervals[0].recordingId).toBe('after');
});

it('does not confuse recordings from different scopes sharing the same short ID', () => {
  const foreign = { ...row,start:point(1000,{ scope:'other' }),end:point(9000,{ scope:'other' }) };
  expect(find(feedback(),file([row,foreign]))).toMatchObject({state:'unique',hitMs:6400});
});
