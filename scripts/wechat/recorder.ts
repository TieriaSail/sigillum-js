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
function replace(target: object, key: string, expected: Function, wrap: (original: Method) => Method) {
  const slot = own(target, key);
  if (!slot?.writable || slot.value !== expected || typeof expected !== 'function') throw Error('occupied');
  const fn = wrap(slot.value);
  const restore = () => {
    try {
      const current = own(target, key);
      if (current?.value === fn) Object.defineProperty(target, key, { ...current, value: expected });
    } catch { /* inert after revocation */ }
  };
  try { Object.defineProperty(target, key, { ...slot, value: fn }); }
  catch (error) {
    // Hosts may accept a write before signalling failure.
    restore();
    throw error;
  }
  return restore;
}

/** Isolated harness for known flat templates. Never installed on SDK import. */
export function installVisualRecorder(host: object, options: Options) {
  if (leases.has(host)) return;
  const releases: (() => void)[] = [];
  const instances = new Map<object, { close(): void; stream: number }>();
  const actions = new WeakSet<object>();
  let leased = false;
  let active = true, seq = 0, next = 0;
  function stop() {
    if (!active) return;
    active = false;
    for (const stream of instances.values()) stream.close();
    for (const release of releases.reverse()) release();
    if (leased) leases.delete(host);
  }
  function live() {
    if (!active) return false;
    try { if (options.permitted() === true) return active; } catch { /* revoke */ }
    stop();
    return false;
  }
  function emit(frame: Omit<Frame,'seq'>) {
    if (!live()) return;
    try { options.emit({ ...frame, seq: seq++ }); } catch { stop(); }
  }
  if (!live() || leases.has(host)) return;
  leases.add(host);
  leased = true;
  function attach(page: unknown) {
    if (!object(page) || !live() || instances.has(page)) return;
    const stream = ++next;
    let restore: (() => void) | undefined;
    let ended = false;
    let projection: ReturnType<typeof createFlagProjection> | undefined;
    function close() {
      if (ended) return;
      ended = true;
      projection?.close();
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
      const template = options.template();
      if (!live() || template.coverage !== 'static-only' || !options.templateHash ||
          template.templateHash !== options.templateHash || !live()) return gap();
      const nodes = template.nodes;
      if (!Array.isArray(nodes) || !nodes.length || nodes.length > 32) return gap();
      const fields = nodes.map(({ id, flag, parentId }) => ({ id, flag, parentId }));
      if (fields.some((node,i) => !Number.isSafeInteger(node.id) || node.id < 0 ||
          (node.parentId !== undefined && !fields.slice(0,i).some(n => n.id === node.parentId))) ||
          new Set(fields.map(n => n.id)).size !== fields.length) return gap();
      const project = projection = createFlagProjection(live, ...new Set(fields.map(n => n.flag)));
      const read = (kind: 'initial' | 'patch', source: () => unknown) => {
        const frame = project.capture(kind, source);
        if (!('flags' in frame)) return;
        return fields.filter(n => typeof frame.flags[n.flag] === 'boolean')
          .map(n => ({ id: n.id, ...(n.parentId === undefined ? {} : { parentId:n.parentId }), visible: frame.flags[n.flag] }));
      };
      const tree = read('initial', () => own(page,'data')?.value);
      if (!tree || !live() || ended) return gap();
      let busy = false;
      restore = replace(page,'setData',own(page,'setData')?.value, original => function (...args) {
        if (ended || this !== page || !live()) return Reflect.apply(original,this,args);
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
        else if (!ended && patch.length) emit({ kind:'patch', stream, tree:patch });
        return result;
      });
      if (ended) return restore();
      emit({ kind:'initial', stream, tree });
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
      releases.push(replace(host,name,options.expected[name],original => function (...args) {
        if (object(args[0]) && live()) {
          try { args[0] = definition(args[0],name === 'Component'); }
          catch { emit({ stream: ++next, kind:'gap' }); }
        }
        return Reflect.apply(original,this,args);
      }));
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
      emit({ kind:'action', stream: instance.stream, action });
    },
  };
}
