import { advance, type Surface } from './surface';
import { joinPages, type PageFiles } from './journey';
import { decode, reduce, type Event, type Node } from './wire';

import { armsClock } from './adapter';
import type { Clock, Controls } from '../engine';

const css = `
  body { margin:0; font:14px system-ui; color:#20384a; background:#f6f8fb }
  output[hidden] {display:none}
  output { display:block; padding:12px; background:#143045; color:white; font-variant-numeric:tabular-nums }
  main { padding:12px }
  div { margin:6px 0; padding:8px; border-radius:6px; background:white; border:1px solid #d2dfe7 }
  [data-kind="block"] { display:contents }
  [data-kind="button"] { background:#167970; color:white; text-align:center }
  [data-kind="text"] { display:inline-block; border:0; color:#718597 }
  [data-surface] { box-sizing:border-box; margin:0; padding:0; border:none; overflow:hidden; overflow-anchor:none }
  [data-surface="scroll-view"] { overflow-y:auto; overscroll-behavior:contain }
  [data-surface="component"] { display:grid; place-items:center; font:600 12px system-ui }
  [data-tone="teal"] { background:#08786c; color:white }
  [data-tone="ink"] { background:#163548; color:white }
  [data-tone="mist"] { background:#e4edef }
  [data-tone="paper"] { background:white }
  [data-tone="teal"] > [data-kind="text"], [data-tone="ink"] > [data-kind="text"] { color:inherit;background:transparent }
  [data-placeholder] { min-height:48px; background:#e2ebf1; color:#375367; text-align:center }
`;
const placeholders = new Set(['image', 'canvas', 'camera', 'video', 'web-view', 'map']);

function render(doc: Document, node: Node): ChildNode {
  if (node.type === 'text') return doc.createTextNode('•••');
  // Never instantiate a recorded tag or set recorded attributes.
  const box = doc.createElement('div');
  box.dataset.kind = node.tag;
  if (placeholders.has(node.tag)) {
    box.dataset.placeholder = '';
    box.textContent = node.tag + ' · placeholder';
  } else for (const child of node.children) box.append(render(doc, child));
  return box;
}

function paint(root: HTMLElement, surfaces?: Surface[]) {
  if (!surfaces) return;
  for (let i = 0; i < surfaces.length; i++) {
    const el = root.children[i] as HTMLElement;
    const { kind, box, active, scrollTop } = surfaces[i];
    el.dataset.surface = kind;
    if (box) {
      const { left, top, width, height, radius, tone } = box;
      el.dataset.tone = tone;
      Object.assign(el.style, {
        position: 'absolute',
        left: left + 'px',
        top: top + 'px',
        width: width + 'px',
        height: height + 'px',
        borderRadius: radius + 'px',
      });
    }
    if (kind === 'component') el.textContent = active === undefined ? '•••' : active ? 'ON' : 'OFF';
    if (scrollTop !== undefined) el.scrollTop = scrollTop;
  }
}
export function journey(
  Replayer: Parameters<typeof armsClock>[0],
  container: HTMLElement,
  pages: PageFiles[],
  signal: AbortSignal,
) {
  if (!signal || signal.aborted !== false) return;
  const { events, starts, complete } = joinPages(pages);
  return present(armsClock(Replayer), container, signal, events, true, starts, complete);
}

export function mount(
  Replayer: Parameters<typeof armsClock>[0],
  container: HTMLElement,
  file: string,
  recordingId: string,
  signal: AbortSignal,
) {
  return mountClock(armsClock(Replayer), container, file, recordingId, signal);
}

export function mountClock(
  clock: Clock,
  container: HTMLElement,
  file: string,
  recordingId: string,
  signal: AbortSignal,
) {
  if (!signal || signal.aborted !== false) return;
  const { version, events } = decode(file, recordingId);
  return present(
    clock,
    container,
    signal,
    events,
    version !== 1,
    [events[0].timestamp],
    events[events.length - 1].type === 4,
  );
}

function present(
  clock: Clock,
  container: HTMLElement,
  signal: AbortSignal,
  events: Event[],
  scrollable: boolean,
  starts: number[],
  complete: boolean,
) {
  const frame = container.ownerDocument.createElement('iframe');
  frame.title = 'WeChat · masked structure';
  frame.setAttribute('sandbox', 'allow-same-origin');
  frame.referrerPolicy = 'no-referrer';
  try {
    if (signal.aborted !== false) return;
    container.append(frame);
    const doc = frame.contentDocument;
    if (!doc?.body) throw Error('Frame unavailable');
    const policy = doc.createElement('meta');
    policy.httpEquiv = 'Content-Security-Policy';
    policy.content = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";
    const style = doc.createElement('style');
    style.textContent = css;
    doc.head.append(policy, style);
    const output = doc.createElement('output'),
      root = doc.createElement('main');
    doc.body.append(output, root);
    return attach(clock, events, { output, root, frame, signal }, scrollable, starts, complete);
  } catch (error) {
    try {
      frame.remove();
    } catch {
      frame.parentNode?.removeChild(frame);
    }
    throw error;
  }
}

type Mount = { output: HTMLElement; root: HTMLElement; frame: HTMLIFrameElement; signal: AbortSignal };
function attach(
  clock: Clock,
  events: Event[],
  view: Mount | undefined,
  scrollable: boolean,
  starts: number[],
  complete: boolean,
) {
  let player: Controls | undefined;
  let tree: Node[] | undefined, rendered: Node[] | undefined;
  let surfaces: Surface[] | undefined, painted: Surface[] | undefined;
  let top = 0,
    applied = -1,
    position = 0,
    label = '';
  function destroy() {
    if (!view) return;
    const { signal, frame, root, output } = view;
    view = undefined;
    tree = rendered = undefined;
    surfaces = painted = undefined;
    label = '';
    position = top = 0;
    const p = player;
    player = undefined;
    try {
      signal.removeEventListener('abort', destroy);
    } catch {
      /* detached */
    }
    try {
      p?.destroy();
    } catch {
      /* scheduler is unavailable */
    }
    try {
      root.replaceChildren();
      output.textContent = '';
    } catch {
      /* release document */
    }
    try {
      frame.remove();
    } catch {
      /* fallback below */
    }
    try {
      frame.parentNode?.removeChild(frame);
    } catch {
      /* inert */
    }
  }
  function live() {
    try {
      if (view && view.signal.aborted === false) return view;
    } catch {
      /* closed */
    }
    destroy();
    return undefined;
  }
  function invoke(fn: (mount: Mount) => void) {
    const active = live();
    if (!active) return;
    try {
      fn(active);
    } catch (error) {
      destroy();
      throw error;
    }
  }
  try {
    view!.signal.addEventListener('abort', destroy, { once: true });
    if (!live()) return;
    const opened = clock(events, {
      reset: () =>
        invoke(() => {
          tree = undefined;
          surfaces = painted = undefined;
          top = 0;
          applied = -1;
          label = '';
        }),
      event: (e) =>
        invoke(() => {
          tree = reduce(tree, e);
          surfaces = advance(surfaces, e, tree);
          if (e.type === 4) top = 0;
          if (e.type === 2) top = e.data.scrollTop ?? 0;
          if (e.type === 3 && e.data.source === 1) top = e.data.scrollTop;
          label = e.type === 5 ? 'mark' : e.type === 3 && e.data.source === 3 ? e.data.type : '';
        }),
      progress: (ms, duration) =>
        invoke(({ output, root }) => {
          position = Math.min(ms, duration);
          if (rendered !== tree) {
            root.replaceChildren(...(tree ?? []).map((n) => render(root.ownerDocument, n)));
            rendered = tree;
            painted = undefined;
            applied = -1;
          }
          root.hidden = !tree;
          output.hidden = !!surfaces?.[0].box;
          if (painted !== surfaces) {
            paint(root, surfaces);
            painted = surfaces;
            applied = -1;
          }
          if (scrollable && applied !== top) {
            const doc = root.ownerDocument;
            (doc.scrollingElement ?? doc.documentElement).scrollTop = top;
            applied = top;
          }
          output.textContent = [Math.floor(position) + ' ms', tree ? 'structure' : 'view ended', label]
            .filter(Boolean)
            .join(' · ');
        }),
    });
    // A constructor can synchronously abort before the clock is assigned.
    if (!live()) {
      opened.destroy();
      return;
    }
    player = opened;
    player.seek(0);
    if (!live()) return;
  } catch (error) {
    destroy();
    throw error;
  }
  return {
    play: () => invoke(() => player!.play()),
    pause: () => invoke(() => player!.pause()),
    seek: (ms: number) =>
      invoke(() => {
        if (Number.isFinite(ms)) player!.seek(ms);
      }),
    setSpeed: (n: number) => invoke(() => player!.setSpeed(n)),
    status: () => ({
      disposed: !live(),
      position,
      scrollTop: top,
      visible: !!tree,
      label,
      complete,
      page: view ? starts.filter((t) => t <= position + starts[0]).length - 1 : -1,
    }),
    destroy,
  };
}
