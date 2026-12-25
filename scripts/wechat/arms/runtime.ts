import { resolveStyles, type Geometry, type Layout, type SurfaceStyle } from './layout';
import { advance, detail, initial, type Box, type Surface, type Detail } from './surface';
import { forwarding, replace } from '../recorder';
import {
  check,
  json,
  project,
  pageScroll,
  offset,
  format,
  type Version,
  reduce,
  snapshot,
  valid,
  type Event,
  type Node,
} from './wire';
export { createSegments } from './segments';

import { armsCapture } from './adapter';
import type { Action, CaptureEngine, Plan, Values } from '../engine';

type Options = {
  version?: Version;
  scrollPermitted?: () => boolean;
  layoutPermitted?: () => boolean;
  componentsPermitted?: () => boolean;
  templateMap: Plan;
  permitted: () => boolean;
  actions?: () => boolean;
  emit: (event: Event) => unknown;
  now?: () => number;
  checkpointMaxMutations?: number;
  checkpointMaxIntervalMs?: number;
  checkpointMaxBytes?: number;
};
type Pending =
  | { time: number; detail: Detail }
  | { time: number; top: number }
  | { time: number; values: Values }
  | { time: number; action: Action };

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
  for (const { field, child, maxItems, maxGroups } of plan.groups ?? []) {
    check(live());
    const groups = Object.getOwnPropertyDescriptor(row, field)?.value;
    check(live() && Array.isArray(groups));
    const count = Object.getOwnPropertyDescriptor(groups, 'length')?.value;
    check(valid(count) && count <= maxGroups);
    values[field] = Array.from({ length: count }, (_, i) => {
      check(live());
      const group = Object.getOwnPropertyDescriptor(groups, String(i))?.value;
      check(live() && group && typeof group === 'object');
      const children = Object.getOwnPropertyDescriptor(group, child)?.value;
      check(live() && Array.isArray(children));
      const size = Object.getOwnPropertyDescriptor(children, 'length')?.value;
      check(valid(size) && size <= maxItems);
      return { [child]: Array.from({ length: size }, () => ({})) };
    });
  }
  check(live());
  return values;
}

function initialLayout(rows: readonly Geometry[], count: number, live: () => boolean, style?: Layout) {
  const take = (o: object, k: string) => {
    check(live());
    return Object.getOwnPropertyDescriptor(o, k)?.value;
  };
  const nodes = Array.from({ length: count }, (_, i) => {
    const row = take(rows, String(i));
    check(row && typeof row === 'object');
    function px(key: string, delta = 0) {
      const value = take(row, key);
      check(Number.isFinite(value));
      return Math.round(value + delta);
    }
    return {
      selector: 's' + i,
      rect: {
        left: px('left'),
        top: px('top', style?.pageTop),
        width: px('width'),
        height: px('height'),
        radius: style ? style.tokens[i].radius : px('radius'),
        tone: style ? style.tokens[i].tone : take(row, 'tone'),
      },
    };
  });
  const result = detail({ source: 5, pageRoute: 'index', nodes });
  check(result.source === 5);
  return result.nodes;
}

// The generated entry passes a build-reviewed map, never a map from a recording.
export function bind(factory: Parameters<typeof armsCapture>[0], templateMap: Plan) {
  return createRecorder(armsCapture(factory), templateMap);
}

export function createRecorder(factory: CaptureEngine, templateMap: Plan) {
  const plan: Plan = JSON.parse(json(templateMap));
  return function record(options: Options) {
    check(options.templateMap === templateMap && typeof options.emit === 'function');
    const { version = 1 } = options;
    check(format(version) && (version === 3) === !!plan.surfaces);
    const count = options.checkpointMaxMutations ?? 1000,
      interval = options.checkpointMaxIntervalMs ?? 300000;
    const bytes = options.checkpointMaxBytes ?? 1048576;
    check([count, interval, bytes].every((n) => valid(n) && n > 0));
    return start(factory, plan, options, count, interval, bytes, version);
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
  factory: CaptureEngine,
  plan: Plan,
  owner: Options | undefined,
  count: number,
  interval: number,
  bytes: number,
  version: Version,
) {
  let state: 'idle' | 'loading' | 'ready' | 'closed' | 'gap' = 'idle';
  let detach: (() => void) | undefined;
  let engine: ReturnType<CaptureEngine> | undefined;
  let current: Values | undefined, tree: Node[] | undefined;
  // Only the first baseline may arrive asynchronously. Later outputs must
  // belong to the active operation so that timestamps and permissions match.
  let operation: 'update' | 'hide' | Action | undefined;
  let busy = false,
    time = 0,
    last = 0,
    base = 0,
    updates = 0,
    weight = 0,
    total = 0;
  let top = version === 1 ? undefined : 0;
  let surfaces: Surface[] | undefined;
  let revision = 0;
  let scrollSlot: number | undefined;
  const pending: Pending[] = [];
  function end(next: 'closed' | 'gap') {
    if (!owner) return;
    owner = undefined;
    state = next;
    surfaces = undefined;
    revision++;
    pending.length = 0;
    detach?.();
    detach = undefined;
    const session = engine;
    engine = current = tree = undefined;
    try {
      session?.close();
    } catch {
      /* local engine already detached */
    }
  }
  function live() {
    if (owner && owner.permitted() === true && owner) {
      if (version === 1) return true;
      if (version === 3) {
        if (
          owner.layoutPermitted?.() !== true ||
          !owner ||
          (plan.surfaces?.includes('component') && owner.componentsPermitted?.() !== true) ||
          !owner
        ) {
          end('closed');
          return false;
        }
      }
      if (owner.scrollPermitted?.() === true && owner && owner.permitted() === true && owner) return true;
    }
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
    if (e.type === 5 || (e.type === 3 && e.data.source === 3)) {
      const allowed = owner.actions?.() === true;
      if (!live() || !allowed) return;
    }
    tree = reduce(tree, e);
    surfaces = advance(surfaces, e, tree);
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
    check(live() && engine && current && tree);
    if ('detail' in job) {
      const d = job.detail;
      check(surfaces);
      if (d.source === 8) {
        const slot = Number(d.scrollId.slice(1));
        if (surfaces[slot].scrollTop === d.scrollTop) return;
        check(engine.scrollView);
        scrollSlot = slot;
        try {
          engine.scrollView(slot, d.scrollTop, time);
          check(scrollSlot === undefined);
        } finally {
          scrollSlot = undefined;
        }
      } else {
        if (d.source === 6 && surfaces[Number(d.componentId.slice(1))].active === d.fields.active) return;
        send({ timestamp: time, type: 3, data: d });
      }
    } else if ('top' in job) {
      if (job.top === top) return;
      top = job.top;
      send(pageScroll(time, top));
    } else if ('values' in job) {
      const delta: Values = Object.create(null);
      for (const key of Object.keys(job.values)) {
        const next = job.values[key],
          prev = current[key];
        const group = plan.groups?.find((g) => g.field === key);
        if (
          Array.isArray(next)
            ? !Array.isArray(prev) ||
              prev.length !== next.length ||
              (group &&
                next.some(
                  (entry, i) =>
                    Reflect.get(entry, group.child).length !== Reflect.get(prev[i], group.child).length,
                ))
            : prev !== next
        )
          delta[key] = next;
      }
      if (!Object.keys(delta).length) return;
      Object.assign(current, delta);
      operation = 'update';
      try {
        engine.update(delta);
      } finally {
        operation = undefined;
      }
      updates++;
    } else {
      if (owner?.actions?.() !== true || !live()) return;
      operation = job.action;
      try {
        engine!.action(job.action, time);
      } finally {
        operation = undefined;
      }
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
      const e = snapshot(tree, time, top, surfaces);
      e.data.checkpoint = { id: 'c' + total, reason, baseEventCount: total };
      send(e);
    }
  }
  function queue(job: Pending) {
    check(state === 'loading' || state === 'ready');
    if ('values' in job || 'top' in job) revision++;
    if (state === 'ready') apply(job);
    else {
      check(pending.length < 128);
      pending.push(job);
    }
  }
  function receive(value: unknown) {
    if (!owner) return;
    const deliver = () => {
      check(engine && live());
      const e = project(value, time, scrollSlot === undefined ? 1 : 3);
      if (scrollSlot !== undefined) {
        check(
          state === 'ready' && e.type === 3 && e.data.source === 8 && e.data.scrollId === 's' + scrollSlot,
        );
        scrollSlot = undefined;
        send(e);
        return;
      }
      if (state === 'loading') {
        if (total === 0) {
          check(e.type === 4 && !e.data.viewEnd);
          send(e);
          return;
        }
        check(total === 1 && e.type === 2 && !e.data.checkpoint);
        send(snapshot(e.data.dom, time, top, plan.surfaces ? initial(plan.surfaces) : undefined));
        if (!owner) return;
        state = 'ready';
        while (pending.length && owner) apply(pending.shift()!);
        return;
      }
      check(state === 'ready' && operation);
      if (e.type === 3 && e.data.source === 9) check(operation === 'update');
      else {
        if (e.type === 5) check(operation === 'mark');
        else if (e.type === 3 && e.data.source === 3) check(operation === e.data.type);
        else check(e.type === 4 && e.data.viewEnd && operation === 'hide');
        operation = undefined;
      }
      send(e);
    };
    // A backend can deliver the baseline inside start() or in a microtask.
    if (!busy) {
      guard(() => {
        check(state === 'loading');
        deliver();
      });
      return;
    }
    try {
      deliver();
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
      current = Object.assign(Object.create(null), data);
      const session = factory(JSON.parse(json(plan.map)), receive);
      if (!owner) {
        session.close();
        return;
      }
      engine = session;
      if (live()) session.start(data);
    });
  }
  function action(type: 'tap' | 'longpress' | 'mark') {
    return guard(() => {
      check(type === 'tap' || type === 'longpress' || type === 'mark');
      if (owner?.actions?.() === true) queue({ time: clock(), action: type });
    });
  }
  // Request after rendering. A newer request, data update, page scroll
  // or disposal invalidates outstanding measurement callbacks.
  function reserve<T extends Geometry>(styled?: () => Layout | undefined) {
    let style: Layout | undefined;
    let token = 0;
    if (
      version !== 3 ||
      (state !== 'ready' && state !== 'loading') ||
      !guard(() => {
        token = ++revision;
        if (styled) {
          style = styled();
          check(style && style.tokens.length === plan.surfaces!.length);
        }
      })
    )
      return;
    return (read: () => readonly T[]) =>
      token === revision &&
      guard(() => {
        const time = clock();
        if (!live() || token !== revision) return;
        revision++;
        const rows = read();
        const count = plan.surfaces!.length;
        check(
          live() && Array.isArray(rows) && Object.getOwnPropertyDescriptor(rows, 'length')?.value === count,
        );
        const nodes = initialLayout(rows, count, live, style);
        if (live()) queue({ time, detail: { source: 5, pageRoute: 'index', nodes } });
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
    update: (read: () => unknown) => guard(() => queue({ time: clock(), values: capture(plan, read, live) })),
    // Page scroll only. Never read the event, component ID, target or dataset.
    scroll: (read: () => number) =>
      version !== 1 &&
      guard(() => {
        const time = clock();
        if (!live()) return;
        const raw = read();
        check(Number.isFinite(raw));
        const top = Math.max(0, Math.round(raw));
        check(offset(top));
        if (live()) queue({ time, top });
      }),
    measure: () => reserve<Box>(),
    measureLayout: (styles: readonly SurfaceStyle[], viewportWidth: number, pageTop = 0) =>
      reserve<Geometry>(() => resolveStyles(styles, viewportWidth, pageTop)),
    scrollView: (slot: number, read: () => number) =>
      version === 3 &&
      guard(() => {
        check(valid(slot) && plan.surfaces?.[slot] === 'scroll-view');
        const time = clock();
        if (!live()) return;
        const value = read();
        check(Number.isFinite(value));
        const scrollTop = Math.max(0, Math.round(value));
        check(offset(scrollTop));
        if (live())
          queue({
            time,
            detail: {
              source: 8,
              pageRoute: 'index',
              scrollId: 's' + slot,
              scrollTop,
              target: { id: '', dataset: {} },
            },
          });
      }),
    component: (slot: number, read: () => boolean) =>
      version === 3 &&
      guard(() => {
        check(valid(slot) && plan.surfaces?.[slot] === 'component');
        const time = clock();
        if (!live()) return;
        const active = read();
        check(typeof active === 'boolean');
        if (live())
          queue({
            time,
            detail: {
              source: 6,
              pageRoute: 'index',
              componentId: 's' + slot,
              componentTag: 'component',
              fields: { active },
            },
          });
      }),
    action: (type: 'tap' | 'longpress') => action(type),
    addCustomEvent: (tag: 'mark') => action(tag),
    hide: () => {
      guard(() => {
        check(state === 'ready');
        time = clock();
        operation = 'hide';
        try {
          engine!.hide();
          check(!operation);
          end('closed');
        } finally {
          operation = undefined;
        }
      });
    },
  });
}
