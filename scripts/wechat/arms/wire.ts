import { advance, detail, readSurfaces, type Detail, type Surface } from './surface';
import { projectionJSON } from '../../../src/observation/projectionJSON';

export const json = projectionJSON;
import { check, valid, id, format, offset, type Version } from './guards';
export { check, valid, id, format, offset, type Version };

export type Node =
  { type: 'text'; text: '***' } | { type: 'element'; tag: string; attrs: object; children: Node[] };
type Patch =
  | { op: 'remove'; path: number[]; index: number }
  | { op: 'insert'; path: number[]; index: number; node: Node }
  | { op: 'replace'; path: number[]; node: Node };
type Checkpoint = { id: string; reason: 'count' | 'interval' | 'bytes'; baseEventCount: number };
export type Event = { timestamp: number } & (
  | { type: 4; data: { route: 'index'; viewEnd?: true } }
  | {
      type: 2;
      data: {
        route: 'index';
        initialData: object;
        dom: Node[];
        scrollTop?: number;
        surfaces?: Surface[];
        checkpoint?: Checkpoint;
      };
    }
  | {
      type: 3;
      data:
        | Detail
        | { source: 1; pageRoute: 'index'; scrollTop: number }
        | { source: 9; pageRoute: 'index'; patches: Patch[] }
        | {
            source: 3;
            pageRoute: 'index';
            type: 'tap' | 'longpress';
            timestamp: number;
            target: { id: ''; dataset: object };
          };
    }
  | { type: 5; data: { tag: 'mark' } }
);

const tags = new Set([
  'view',
  'button',
  'block',
  'text',
  'image',
  'map',
  'camera',
  'video',
  'canvas',
  'scroll-view',
  'web-view',
]);

// Reconstruct every field, including on import. No free-form tag, attribute,
// URL, business data, selector or label is part of this profile.
function node(value: any, budget: { left: number }, depth: number): Node {
  check(depth <= 24 && --budget.left >= 0);
  if (value.type === 'text') return { type: 'text', text: '***' };
  check(
    value.type === 'element' &&
      (value.tag === 'img' || value.tag === 'div' || tags.has(value.tag)) &&
      Array.isArray(value.children),
  );
  return {
    type: 'element',
    tag: value.tag === 'img' ? 'image' : value.tag === 'div' ? 'scroll-view' : value.tag,
    attrs: {},
    children: value.children.map((n: unknown) => node(n, budget, depth + 1)),
  };
}
export function pageScroll(timestamp: number, top: number): Event {
  check(valid(timestamp) && offset(top));
  return { timestamp, type: 3, data: { source: 1, pageRoute: 'index', scrollTop: top } };
}

export function project(input: any, timestamp: number, version: Version = 1): Event {
  check(valid(timestamp) && format(version));
  const d = input.data,
    budget = { left: 512 };
  switch (input.type) {
    case 4:
      return {
        timestamp,
        type: 4,
        data: { route: 'index', ...(d.viewEnd === true ? { viewEnd: true } : {}) },
      };
    case 2: {
      check(Array.isArray(d.dom) && !d.domUnknowns?.length);
      const data: Extract<Event, { type: 2 }>['data'] = {
        route: 'index',
        initialData: {},
        dom: d.dom.map((n: unknown) => node(n, budget, 1)),
      };
      if (version !== 1) {
        const top = d.scrollTop;
        check(offset(top));
        data.scrollTop = top;
      } else check(d.scrollTop === undefined);
      if (version === 3) data.surfaces = readSurfaces(d.surfaces);
      else check(d.surfaces === undefined);
      if (d.checkpoint !== undefined) {
        const { id, reason, baseEventCount } = d.checkpoint;
        check(
          valid(baseEventCount) &&
            id === 'c' + baseEventCount &&
            ['count', 'interval', 'bytes'].includes(reason),
        );
        data.checkpoint = { id, reason, baseEventCount };
      }
      return { timestamp, type: 2, data };
    }
    case 3: {
      if (version === 3 && (d.source === 5 || d.source === 6 || d.source === 8)) {
        return { timestamp, type: 3, data: detail(d) };
      }
      if (d.source === 1) {
        check(version !== 1);
        return pageScroll(timestamp, d.scrollTop);
      }
      if (d.source === 3) {
        check(d.type === 'tap' || d.type === 'longpress');
        return {
          timestamp,
          type: 3,
          data: { source: 3, pageRoute: 'index', type: d.type, timestamp, target: { id: '', dataset: {} } },
        };
      }
      check(
        d.source === 9 &&
          !d.unknowns?.length &&
          Array.isArray(d.patches) &&
          d.patches.length &&
          d.patches.length <= 1024,
      );
      const patches = d.patches.map((p: any): Patch => {
        check(Array.isArray(p.path) && p.path.length <= 24 && p.path.every(valid));
        const path = p.path.slice(),
          op = p.op;
        if (op === 'replace') return { op, path, node: node(p.node, budget, path.length) };
        check(valid(p.index));
        if (op === 'remove') return { op, path, index: p.index };
        check(op === 'insert');
        return { op, path, index: p.index, node: node(p.node, budget, path.length + 1) };
      });
      return { timestamp, type: 3, data: { source: 9, pageRoute: 'index', patches } };
    }
    case 5:
      check(d.tag === 'mark');
      return { timestamp, type: 5, data: { tag: 'mark' } };
    default:
      throw Error('Unsupported replay channel');
  }
}

// Copy-on-write. Rewinds must never mutate a stored snapshot or patch.
function patch(list: Node[], change: Patch, depth = 0): Node[] {
  const next = list.slice(),
    { path, op } = change;
  if (depth === path.length) {
    check(op !== 'replace');
    const i = change.index;
    if (op === 'insert') {
      check(i <= list.length);
      next.splice(i, 0, change.node);
    } else {
      check(i < list.length);
      next.splice(i, 1);
    }
  } else {
    const i = path[depth];
    check(i < list.length);
    if (op === 'replace' && depth === path.length - 1) next[i] = change.node;
    else {
      const parent = list[i];
      check(parent.type === 'element');
      next[i] = { ...parent, children: patch(parent.children, change, depth + 1) };
    }
  }
  return next;
}

export function reduce(tree: Node[] | undefined, e: Event) {
  if (e.type === 4) return undefined;
  if (e.type === 2) return e.data.dom;
  check(tree);
  if (e.type === 3 && e.data.source === 9) {
    for (const p of e.data.patches) tree = patch(tree, p);
    let left = 512;
    function visit(nodes: Node[], depth: number) {
      for (const n of nodes) {
        check(depth <= 24 && --left >= 0);
        if (n.type === 'element') visit(n.children, depth + 1);
      }
    }
    visit(tree, 1);
  }
  return tree;
}
export function snapshot(
  tree: Node[],
  timestamp: number,
  scrollTop?: number,
  surfaces?: Surface[],
): Extract<Event, { type: 2 }> {
  check(scrollTop === undefined || offset(scrollTop));
  return {
    timestamp,
    type: 2,
    data: {
      route: 'index',
      initialData: {},
      dom: tree,
      ...(scrollTop === undefined ? {} : { scrollTop }),
      ...(surfaces ? { surfaces: readSurfaces(surfaces) } : {}),
    },
  };
}
export type File = { version: Version; recordingId: string; index: number; events: Event[] };
export function decode(file: string, recordingId: string): File {
  check(typeof file === 'string' && file.length <= 2097152 && id(recordingId));
  const raw = JSON.parse(file);
  check(
    format(raw.version) &&
      raw.recordingId === recordingId &&
      valid(raw.index) &&
      Array.isArray(raw.events) &&
      raw.events.length >= 2 &&
      raw.events.length <= 4096,
  );
  const events: Event[] = [];
  let surfaces: Surface[] | undefined;
  let tree: Node[] | undefined,
    last = 0;
  for (const value of raw.events) {
    const e = project(value, value.timestamp, raw.version);
    check(e.timestamp >= last);
    last = e.timestamp;
    if (!events.length) check(e.type === 4 && !e.data.viewEnd);
    else if (events.length === 1) check(e.type === 2 && e.timestamp === events[0].timestamp);
    else if (e.type === 4) check(e.data.viewEnd && events.length === raw.events.length - 1);
    tree = reduce(tree, e);
    surfaces = advance(surfaces, e, tree);
    events.push(e);
  }
  const clean: File = { version: raw.version, recordingId, index: raw.index, events };
  // Accept only the exact canonical profile. The player never gets the source object.
  check(json(clean) === file);
  return clean;
}
