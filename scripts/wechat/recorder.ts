import { createFlagProjection } from './projection';

type Method = (this: unknown, ...args: unknown[]) => unknown;
type Template = { templateHash: string; coverage: string; nodes: readonly { id: number; parentId?: number; flag: string }[] };
type Frame = { kind: 'initial' | 'patch' | 'gap' | 'action'; stream: number; seq: number;
  tree?: { id: number; parentId?: number; visible: boolean }[]; action?: 'tap' | 'longpress' };
type Options = {
  expected: { Page: Function; Component: Function };
  permitted: () => boolean;
  templateHash: string;
  template: () => Template;
  emit: (frame: Frame) => void;
};
const leases = new WeakSet<object>();
const object = (v: unknown): v is object => !!v && typeof v === 'object';
const own = (o: object, k: string) => Object.getOwnPropertyDescriptor(o, k);

// Only wrap writable own methods. A later installer owns its replacement.
export function replace(target: object, key: string, expected: Function, wrap: (original: Method) => Method) {
  const slot = own(target, key);
  if (!slot?.writable || slot.value !== expected || typeof expected !== 'function') throw Error('occupied');
  const fn = wrap(slot.value);
  const restore = () => {
    try {
      const current = own(target, key);
      if (current?.value === fn) Object.defineProperty(target, key, { ...current, value: expected });
    } catch { /* inert after revocation */ }
  };
  try {
    Object.defineProperty(target, key, { ...slot, value: fn });
    // A proxy may report success while ignoring or replacing the write.
    // Verify only the data descriptor, without invoking a host accessor.
    if (own(target, key)?.value !== fn) throw Error('not installed');
  } catch (error) {
    // Hosts may accept a write before signalling failure.
    restore();
    throw error;
  }
  return restore;
}

// A third party may keep an extracted setData or wrap it after us. After
// detach it must still call the native method without keeping the page alive.
export function forwarding(original: Method, handler: Method | undefined) {
  return {
    invoke(this: unknown, ...args: unknown[]) { return Reflect.apply(handler ?? original, this, args); },
    detach() { handler = undefined; },
  };
}

function readNodes(nodes: Template['nodes'], current: () => boolean) {
  if (!current() || !Array.isArray(nodes)) return;
  const count = own(nodes, 'length')?.value;
  if (!Number.isSafeInteger(count) || count < 1 || count > 32) return;
  const fields: Template['nodes'][number][] = [];
  const ids = new Set<number>();
  for (let i = 0; i < count; i++) {
    if (!current()) return;
    const node = own(nodes, String(i))?.value;
    if (!object(node) || !current()) return;
    const id = own(node, 'id')?.value;
    if (!Number.isSafeInteger(id) || id < 0 || ids.has(id) || !current()) return;
    const flag = own(node, 'flag')?.value;
    if (typeof flag !== 'string' || !current()) return;
    const parent = own(node, 'parentId');
    if (parent && !('value' in parent)) return;
    const parentId = parent?.value;
    if (parentId !== undefined && !ids.has(parentId)) return;
    fields.push({ id, flag, parentId });
    ids.add(id);
  }
  return fields;
}

/** Isolated harness for known flat templates. Never installed on SDK import. */
export function installVisualRecorder(host: object, options: Options) {
  if (leases.has(host)) return;
  const releases: (() => void)[] = [];
  const instances = new Map<object, { close(): void; stream: number }>();
  const actions = new WeakSet<object>();
  let owner: { host: object; options: Options } | undefined = { host, options };
  let leased = false, checking = false;
  let active = true, seq = 0, next = 0;
  function stop() {
    if (!active) return;
    active = false;
    const previous = owner;
    owner = undefined;
    for (const stream of instances.values()) stream.close();
    for (const release of releases.splice(0).reverse()) release();
    if (leased && previous) leases.delete(previous.host);
  }
  function live() {
    if (!active) return false;
    if (checking) { stop(); return false; }
    checking = true;
    try { if (owner?.options.permitted() === true) return active; }
    catch { /* revoke */ }
    finally { checking = false; }
    stop();
    return false;
  }
  function emit(frame: Omit<Frame,'seq'>, current?: () => boolean) {
    if (!live() || !owner || (current && !current())) return;
    try {
      const options = owner.options;
      const sink = options.emit;
      if (!live() || (current && !current())) return;
      Reflect.apply(sink, options, [{ ...frame, seq: seq++ }]);
    } catch { stop(); }
  }
  if (!live() || leases.has(host)) return;
  leases.add(host);
  leased = true;
  function attach(page: unknown) {
    if (!object(page) || !live() || instances.has(page)) return;
    const stream = ++next;
    let restore: (() => void) | undefined;
    let ended = false;
    let forward: ReturnType<typeof forwarding> | undefined;
    const current = () => !ended && live() && !ended;
    let projection: ReturnType<typeof createFlagProjection> | undefined;
    function close() {
      if (ended) return;
      ended = true;
      projection?.close();
      forward?.detach();
      restore?.();
      instances.delete(page as object);
    }
    function gap() {
      if (ended) return;
      close();
      emit({ kind: 'gap', stream });
    }
    try {
      if (instances.size >= 64) return gap();
      instances.set(page, { close, stream });
      const template = owner?.options.template();
      if (!template || !current() || template.coverage !== 'static-only' || !current()) return gap();
      const hash = owner?.options.templateHash;
      if (!hash || !current() || template.templateHash !== hash || !current()) return gap();
      const fields = readNodes(template.nodes, current);
      if (!fields || !current()) return gap();
      const project = projection = createFlagProjection(current, ...new Set(fields.map(n => n.flag)));
      const read = (kind: 'initial' | 'patch', source: () => unknown) => {
        const frame = project.capture(kind, source);
        if (!('flags' in frame)) return;
        return fields.filter(n => typeof frame.flags[n.flag] === 'boolean')
          .map(n => ({ id: n.id, ...(n.parentId === undefined ? {} : { parentId:n.parentId }), visible: frame.flags[n.flag] }));
      };
      const tree = read('initial', () => own(page,'data')?.value);
      if (!tree || !live() || ended) return gap();
      let busy = false;
      restore = replace(page,'setData',own(page,'setData')?.value, original => {
        forward = forwarding(original, function (...args) {
          if (this !== page || !current()) return Reflect.apply(original,this,args);
          if (busy) {
            gap();
            return Reflect.apply(original,this,args);
          }
          busy = true;
          let patch;
          try { patch = read('patch', () => args[0]); } catch { gap(); }
          let result;
          try { result = Reflect.apply(original,this,args); }
          catch (error) { gap(); throw error; }
          finally { busy = false; }
          if (!patch) gap();
          else if (!ended && patch.length) emit({ kind:'patch', stream, tree:patch }, () => !ended);
          return result;
        });
        return forward.invoke;
      });
      if (ended) { forward?.detach(); return restore(); }
      emit({ kind:'initial', stream, tree }, () => !ended);
      return gap;
    } catch { gap(); }
  }
  function definition(value: object, component: boolean) {
    const descriptors = Object.getOwnPropertyDescriptors(value);
    // Adding own lifecycle hooks would shadow inherited business methods.
    const hooks = component ? ['attached','detached','lifetimes'] : ['onLoad','onUnload'];
    if (hooks.some(key => !descriptors[key] && key in value)) throw Error('Inherited lifecycle');
    const life = component && descriptors.lifetimes;
    if (life) {
      if (!object(life.value)) throw Error();
      const inner = Object.getOwnPropertyDescriptors(life.value);
      // Mini programs also accept lifecycle functions at the top level.
      for (const key of ['attached','detached']) {
        if (!inner[key] && key in life.value) throw Error('Inherited lifetime');
        if (!inner[key] && descriptors[key]) inner[key] = descriptors[key];
      }
      bind(inner, true);
      life.value = Object.create(Object.getPrototypeOf(life.value), inner);
    } else bind(descriptors, component);
    return Object.create(Object.getPrototypeOf(value), descriptors);
  }
  function bind(descriptors: PropertyDescriptorMap, component: boolean) {
    for (const key of component ? ['attached','detached'] : ['onLoad','onUnload']) {
      const desc = descriptors[key];
      if (desc && typeof desc.value !== 'function') throw Error();
      descriptors[key] = { enumerable:true, writable:true, configurable:true, ...desc, value: function (this: unknown, ...args: unknown[]) {
        let rollback: (() => void) | void = undefined;
        if (active && object(this)) {
          try {
            if (key === 'attached' || key === 'onLoad') rollback = attach(this);
            else instances.get(this)?.close();
          } catch { stop(); }
        }
        if (!desc) return;
        try { return Reflect.apply(desc.value,this,args); }
        catch (error) {
          // The host may never unload an instance whose initialization failed.
          rollback?.();
          throw error;
        }
      } };
    }
  }
  try {
    for (const name of ['Page','Component'] as const) {
      const release = replace(host,name,options.expected[name],original => function (...args) {
        if (object(args[0]) && live()) {
          try { args[0] = definition(args[0],name === 'Component'); }
          catch { emit({ stream: ++next, kind:'gap' }); }
        }
        return Reflect.apply(original,this,args);
      });
      // A host can run the new hook inside defineProperty, before release
      // has been registered with stop().
      if (!active) { release(); return; }
      releases.push(release);
    }
  } catch { stop(); return; }
  return {
    stop,
    late() { emit({ kind:'gap', stream: ++next }); },
    action(page: object, source: object, action: 'tap' | 'longpress') {
      const instance = instances.get(page);
      if (!instance || !object(source) || actions.has(source) || !live() ||
          (action !== 'tap' && action !== 'longpress')) return;
      actions.add(source);
      emit({ kind:'action', stream: instance.stream, action }, () => instances.get(page) === instance);
    },
  };
}
