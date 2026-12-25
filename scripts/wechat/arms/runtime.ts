import { forwarding, replace } from '../recorder';
import { check, json, project, reduce, snapshot, valid, type Event, type Node } from './wire';
export { createSegments } from './segments';

type Plan = { flags: string[]; listLengths: string[]; map: object };
type Engine = {
  record(options: object): () => void;
  page(definition: object): Record<string, Function>;
  addCustomEvent(tag: string): void;
};
type Options = {
  templateMap: Plan;
  permitted: () => boolean;
  actions?: () => boolean;
  emit: (event: Event) => unknown;
  now?: () => number;
  checkpointMaxMutations?: number;
  checkpointMaxIntervalMs?: number;
  checkpointMaxBytes?: number;
};
type Values = Record<string, boolean | object[]>;
type Pending = { time: number; values: Values } | { time: number; action: 'tap' | 'longpress' | 'mark' };

function capture(plan: Plan, read: () => unknown, live: () => boolean) {
  check(live());
  const row = read();
  check(row && typeof row === 'object' && live() && !Array.isArray(row));
  const values: Values = Object.create(null);
  for (const key of [...plan.flags, ...plan.listLengths]) {
    check(live());
    const value = Object.getOwnPropertyDescriptor(row, key)?.value;
    if (plan.flags.includes(key)) {
      check(typeof value === 'boolean');
      values[key] = value;
    } else {
      check(live() && Array.isArray(value));
      const size = Object.getOwnPropertyDescriptor(value, 'length')?.value;
      check(valid(size) && size <= 64);
      values[key] = Array.from({ length: size }, () => ({}));
    }
  }
  check(live());
  return values;
}

// The generated entry passes a build-reviewed map, never a map from a recording.
export function bind(factory: () => Engine, templateMap: Plan) {
  const plan: Plan = JSON.parse(json(templateMap));
  return function record(options: Options) {
    check(options.templateMap === templateMap && typeof options.emit === 'function');
    const count = options.checkpointMaxMutations ?? 1000,
      interval = options.checkpointMaxIntervalMs ?? 300000;
    const bytes = options.checkpointMaxBytes ?? 1048576;
    check([count, interval, bytes].every((n) => valid(n) && n > 0));
    return start(factory, plan, options, count, interval, bytes);
  };
}

const observed = new WeakSet<object>();
function listen(page: object, expected: Function, after: () => void, fail: () => void) {
  check(!observed.has(page));
  observed.add(page);
  let bridge: ReturnType<typeof forwarding> | undefined;
  let restore: (() => void) | undefined;
  function detach() {
    bridge?.detach();
    restore?.();
    observed.delete(page);
  }
  try {
    restore = replace(page, 'setData', expected, (original) => {
      bridge = forwarding(original, function (...args) {
        if (this !== page) return Reflect.apply(original, this, args);
        let result;
        try {
          result = Reflect.apply(original, this, args);
        } catch (error) {
          fail();
          throw error;
        }
        after();
        return result;
      });
      return bridge.invoke;
    });
    return detach;
  } catch (error) {
    detach();
    throw error;
  }
}

function start(
  factory: () => Engine,
  plan: Plan,
  owner: Options | undefined,
  count: number,
  interval: number,
  bytes: number,
) {
  let state: 'idle' | 'loading' | 'ready' | 'closed' | 'gap' = 'idle';
  let detach: (() => void) | undefined;
  let engine: Engine | undefined, release: (() => void) | undefined;
  let page: { route: string; data: Values; setData: (p: Values, cb?: () => void) => void } | undefined;
  let def: Record<string, Function> | undefined, tree: Node[] | undefined;
  let busy = false,
    time = 0,
    last = 0,
    base = 0,
    updates = 0,
    weight = 0,
    total = 0;
  const pending: Pending[] = [];
  function end(next: 'closed' | 'gap') {
    if (!owner) return;
    owner = undefined;
    state = next;
    pending.length = 0;
    detach?.();
    detach = undefined;
    const close = release;
    release = engine = page = def = tree = undefined;
    try {
      close?.();
    } catch {
      /* local engine already detached */
    }
  }
  function live() {
    if (owner && owner.permitted() === true && owner) return true;
    end('closed');
    return false;
  }
  function guard(run: () => void) {
    if (!owner) return false;
    if (busy) {
      end('gap');
      return false;
    }
    busy = true;
    try {
      if (live()) run();
      return !!owner;
    } catch {
      end('gap');
      return false;
    } finally {
      busy = false;
    }
  }
  function clock() {
    const tick = owner?.now?.() ?? Date.now();
    check(valid(tick) && tick >= last);
    last = tick;
    return tick;
  }
  function send(e: Event) {
    check(live() && owner);
    const output = json(e);
    const copy = JSON.parse(output);
    const sink = owner.emit;
    check(live() && owner);
    if ((e.type === 5 || (e.type === 3 && e.data.source === 3)) && owner.actions?.() !== true) return;
    check(owner);
    tree = reduce(tree, e);
    weight += output.length;
    total++;
    if (e.type === 2) {
      base = time;
      updates = weight = 0;
    }
    // The consumer may mutate or retain its copy.
    check(Reflect.apply(sink, owner, [copy]) !== false);
  }
  function apply(job: Pending) {
    time = job.time;
    check(live() && page && def && tree);
    if ('values' in job) {
      const delta: Values = Object.create(null);
      for (const key of Object.keys(job.values)) {
        const next = job.values[key],
          prev = page.data[key];
        if (Array.isArray(next) ? !Array.isArray(prev) || prev.length !== next.length : prev !== next)
          delta[key] = next;
      }
      if (!Object.keys(delta).length) return;
      page.setData(delta);
      updates++;
    } else {
      if (owner?.actions?.() !== true || !live()) return;
      if (job.action === 'mark') engine!.addCustomEvent('mark');
      else def.interact.call(page, { type: job.action, timeStamp: time, target: {}, currentTarget: {} });
    }
    const reason =
      updates >= count
        ? 'count'
        : weight >= bytes
          ? 'bytes'
          : time - base >= interval
            ? 'interval'
            : undefined;
    if (reason && tree && live()) {
      const e = snapshot(tree, time);
      if (e.type === 2) e.data.checkpoint = { id: 'c' + total, reason, baseEventCount: total };
      send(e);
    }
  }
  function queue(job: Pending) {
    check(state === 'loading' || state === 'ready');
    if (state === 'ready') apply(job);
    else {
      check(pending.length < 128);
      pending.push(job);
    }
  }
  function receive(e: any) {
    if (!owner) return;
    // The pinned engine resolves the baseline in a microtask. Synchronous
    // updates can otherwise arrive before the DOM that their paths refer to.
    if (e.type === 2) {
      guard(() => {
        check(state === 'loading');
        send(project(e, time));
        if (!owner) return;
        state = 'ready';
        while (pending.length && owner) apply(pending.shift()!);
      });
      return;
    }
    try {
      // Raw mutations carry field names. Only the DOM channel leaves the engine.
      if (e.type === 3 && e.data.source === 0) return;
      send(project(e, time));
    } catch {
      end('gap');
    }
  }
  function ready(read: () => unknown, hook?: () => () => void) {
    return guard(() => {
      check(state === 'idle');
      if (hook) {
        const off = hook();
        if (!owner) {
          off();
          return;
        }
        detach = off;
      }
      time = clock();
      const data = capture(plan, read, live);
      state = 'loading';
      engine = factory();
      // Emit checkpoints after whole updates, never halfway through a patch.
      const max = Number.MAX_SAFE_INTEGER;
      release = engine.record({
        templateMap: JSON.parse(json(plan.map)),
        emit: receive,
        maskInput: true,
        styleEnabled: false,
        checkpointMaxMutations: max,
        checkpointMaxIntervalMs: max,
        checkpointMaxBytes: max,
      });
      def = engine.page({ interact() {} });
      page = {
        route: 'index',
        data,
        setData(p: Values, done?: () => void) {
          Object.assign(this.data, p);
          done?.();
        },
      };
      def.onLoad.call(page);
      def.onShow.call(page);
      if (owner) def!.onReady.call(page);
    });
  }
  function action(type: 'tap' | 'longpress' | 'mark') {
    return guard(() => {
      check(type === 'tap' || type === 'longpress' || type === 'mark');
      if (owner?.actions?.() === true) queue({ time: clock(), action: type });
    });
  }
  return Object.assign(() => end('closed'), {
    ready: (read: () => unknown) => ready(read),
    status: () => state,
    observe: (page: object, expected: Function) => {
      const source = () => Object.getOwnPropertyDescriptor(page, 'data')?.value;
      return ready(source, () =>
        listen(
          page,
          expected,
          () => guard(() => queue({ time: clock(), values: capture(plan, source, live) })),
          () => end('gap'),
        ),
      );
    },
    update: (read: () => unknown) =>
      guard(() => queue({ time: clock(), values: capture(plan, read, live) })),
    action: (type: 'tap' | 'longpress') => action(type),
    addCustomEvent: (tag: 'mark') => action(tag),
    hide: () => {
      guard(() => {
        check(state === 'ready');
        time = clock();
        def!.onHide.call(page);
        end('closed');
      });
    },
  });
}
