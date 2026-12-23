import { expect, it } from 'vitest';
import { createFlagProjection } from '../scripts/wechat/projection';

it('looks up only approved keys for the initial frame and sparse patches', () => {
  const projection = createFlagProjection(() => true, 'active', 'visible');
  const touched: PropertyKey[] = [];
  const protectedData = (data: object) => new Proxy(data, {
    getOwnPropertyDescriptor(target, key) {
      touched.push(key);
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
    get() { throw Error('raw read'); },
    ownKeys() { throw Error('enumeration'); },
  });
  const initial = protectedData({ active: true, visible: false, text: 'SYNTHETIC', input: {} });
  expect(projection.capture('initial', () => initial)).toEqual({
    state: 'initial', flags: { active: true, visible: false },
  });
  const patch = protectedData({ visible: true, 'private.path': 'SYNTHETIC' });
  expect(projection.capture('patch', () => patch)).toEqual({ state: 'patch', flags: { visible: true } });
  expect(touched).toEqual(['active', 'visible', 'active', 'visible']);
});

it('does not request a source without a grant or a valid build allowlist', () => {
  let reads = 0;
  const source = () => { reads++; return { active: true }; };
  for (const fields of [[], ['__proto__'], ['data.active'], ['x', 'x'], ['constructor'],
    Array.from({ length: 33 }, (_, i) => 'a' + i)]) {
    expect(createFlagProjection(() => true, ...fields).capture('initial', source)).toEqual({ state: 'closed' });
  }
  expect(createFlagProjection(() => false, 'active').capture('initial', source)).toEqual({ state: 'closed' });
  expect(createFlagProjection(() => { throw Error(); }, 'active').capture('initial', source)).toEqual({ state: 'closed' });
  expect(reads).toBe(0);
});

it('treats late installation, inherited initial fields, unsafe values and getters as gaps', () => {
  let reads = 0;
  const late = createFlagProjection(() => true, 'active');
  const source = () => { reads++; return { active: true }; };
  expect(late.capture('patch', source)).toEqual({ state: 'gap' });
  expect(late.capture('initial', source)).toEqual({ state: 'gap' });
  for (const raw of [Object.create({ active: true }), {}, { active: 'SYNTHETIC' },
    { active: {} }, { get active() { reads++; return true; } }]) {
    const projection = createFlagProjection(() => true, 'active');
    expect(projection.capture('initial', () => raw)).toEqual({ state: 'gap' });
    expect(projection.capture('patch', source)).toEqual({ state: 'gap' });
  }
  expect(reads).toBe(0);
});

it('abandons a partial frame immediately on withdrawal and cannot be restarted', () => {
  let allowed = true;
  const reads: PropertyKey[] = [];
  const projection = createFlagProjection(() => allowed, 'active', 'visible');
  const payload = new Proxy({ active: true, visible: false }, {
    getOwnPropertyDescriptor(data, key) {
      allowed = false;
      reads.push(key);
      return Reflect.getOwnPropertyDescriptor(data, key);
    },
  });
  expect(projection.capture('initial', () => payload)).toEqual({ state: 'closed' });
  allowed = true;
  expect(projection.capture('initial', () => payload)).toEqual({ state: 'closed' });
  expect(reads).toEqual(['active']);
});

it('does not publish a frame after a reentrant capture, close or host exception', () => {
  const projection = createFlagProjection(() => true, 'active');
  const capture = () => projection.capture('initial', () => ({ active: true }));
  expect(projection.capture('initial', () => { capture(); return { active: true }; })).toEqual({ state: 'gap' });
  const stop = createFlagProjection(() => true, 'active');
  expect(stop.capture('initial', () => { stop.close(); return { active: true }; })).toEqual({ state: 'closed' });
  const fault = createFlagProjection(() => true, 'active');
  expect(fault.capture('initial', () => { throw Error(); })).toEqual({ state: 'closed' });
});

it('rejects a patch containing an invalid approved flag without returning the other flags', () => {
  const projection = createFlagProjection(() => true, 'active', 'visible');
  const sample = () => ({ active: true, visible: true });
  expect(projection.capture('initial', sample).state).toBe('initial');
  expect(projection.capture('patch', () => ({ active: false, visible: 'SYNTHETIC' }))).toEqual({ state: 'gap' });
  expect(projection.capture('patch', sample)).toEqual({ state: 'gap' });
});
