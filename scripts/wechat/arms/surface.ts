// Only generated slots may cross the wire. Selectors, class names and arbitrary
// CSS stay in the application. Rectangles are in document CSS pixels.
import { check, offset, valid } from './guards';
import type { Event, Node } from './wire';

export type Kind = 'view' | 'scroll-view' | 'component';
export type Box = {
  left: number;
  top: number;
  width: number;
  height: number;
  radius: number;
  tone: 'paper' | 'teal' | 'ink' | 'mist';
};
export type Surface = { kind: Kind; box?: Box; scrollTop?: number; active?: boolean };
export type Detail =
  | { source: 5; pageRoute: 'index'; nodes: { selector: string; rect: Box }[] }
  | {
      source: 6;
      pageRoute: 'index';
      componentId: string;
      componentTag: 'component';
      fields: { active: boolean };
    }
  | {
      source: 8;
      pageRoute: 'index';
      scrollId: string;
      scrollTop: number;
      target: { id: ''; dataset: object };
    };

function slot(value: unknown): string {
  check(typeof value === 'string' && /^s(?:[0-9]|1[0-5])$/.test(value));
  return value;
}
function box(raw: Box): Box {
  const { left, top, width, height, radius, tone } = raw;
  check(offset(left) && offset(top) && left <= 8192);
  check(valid(width) && width <= 4096 && width > 0 && valid(height) && height <= 8192 && height > 0);
  check(valid(radius) && radius <= 128 && ['paper', 'teal', 'ink', 'mist'].includes(tone));
  return { left, top, width, height, radius, tone };
}

export function initial(kinds: Kind[]): Surface[] {
  return kinds.map((kind) => ({ kind, ...(kind === 'scroll-view' ? { scrollTop: 0 } : {}) }));
}
export function readSurfaces(input: Surface[]): Surface[] {
  check(Array.isArray(input) && input.length > 0 && input.length <= 16);
  return input.map((value) => {
    const { kind, scrollTop, active } = value;
    check(['view', 'scroll-view', 'component'].includes(kind));
    const result: Surface = { kind };
    if (kind === 'scroll-view') {
      check(offset(scrollTop));
      result.scrollTop = scrollTop;
    }
    if (kind === 'component' && active !== undefined) {
      check(typeof active === 'boolean');
      result.active = active;
    }
    if (value.box !== undefined) result.box = box(value.box);
    return result;
  });
}
export function detail(d: Detail): Detail {
  const pageRoute = 'index';
  switch (d.source) {
    case 5:
      check(Array.isArray(d.nodes) && d.nodes.length > 0 && d.nodes.length <= 16);
      return {
        source: 5,
        pageRoute,
        nodes: d.nodes.map((n, i) => {
          const selector = slot(n.selector);
          check(selector === 's' + i);
          return { selector, rect: box(n.rect) };
        }),
      };
    case 6: {
      const active = d.fields.active;
      check(typeof active === 'boolean');
      return {
        source: 6,
        pageRoute,
        componentId: slot(d.componentId),
        componentTag: 'component',
        fields: { active },
      };
    }
    case 8: {
      const scrollTop = d.scrollTop;
      check(offset(scrollTop));
      return { source: 8, pageRoute, scrollId: slot(d.scrollId), scrollTop, target: { id: '', dataset: {} } };
    }
    default:
      throw Error('Unknown surface event');
  }
}

// Used at capture, storage, import and playback. Never mutate an earlier snapshot.
export function advance(
  previous: Surface[] | undefined,
  e: Event,
  tree: Node[] | undefined,
): Surface[] | undefined {
  if (e.type === 4) return;
  const state = e.type === 2 ? e.data.surfaces : previous;
  if (!state) return;
  if (e.type === 2 || (e.type === 3 && e.data.source === 9)) {
    check(tree && tree.length === state.length);
    for (let i = 0; i < state.length; i++) {
      const node = tree[i],
        { kind } = state[i];
      check(
        node.type === 'element' &&
          (kind === 'component' ? node.tag === 'view' && !node.children.length : node.tag === kind),
      );
      check(!!state[i].box === !!state[0].box);
      if (previous) check(previous.length === state.length && previous[i].kind === kind);
    }
  }
  if (e.type !== 3) return state;
  const d = e.data;
  if (d.source === 5) {
    check(d.nodes.length === state.length);
    return state.map((s, i) => ({ ...s, box: d.nodes[i].rect }));
  }
  if (d.source !== 6 && d.source !== 8) return state;
  const i = Number((d.source === 8 ? d.scrollId : d.componentId).slice(1));
  const copy = state.slice();
  if (d.source === 8) {
    check(state[i]?.kind === 'scroll-view');
    copy[i] = { ...state[i], scrollTop: d.scrollTop };
  } else {
    check(state[i]?.kind === 'component');
    copy[i] = { ...state[i], active: d.fields.active };
  }
  return copy;
}
