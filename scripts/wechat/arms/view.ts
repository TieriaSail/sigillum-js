import { decode, reduce, type Event, type Node } from './wire';

type Controls = {
  seek(ms: number): void;
  play(): void;
  pause(): void;
  setSpeed(n: number): void;
  destroy(): void;
};
type Backend = new (
  events: Event[],
  options: {
    onEvent(e: Event | { type: '__RESET__' }): void;
    onTimeUpdate(ms: number, duration: number): void;
  },
) => Controls;

const css = `
  body { margin:0; font:14px system-ui; color:#20384a; background:#f6f8fb }
  output { display:block; padding:12px; background:#143045; color:white; font-variant-numeric:tabular-nums }
  main { padding:12px }
  div { margin:6px 0; padding:8px; border-radius:6px; background:white; border:1px solid #d2dfe7 }
  [data-kind="block"] { display:contents }
  [data-kind="button"] { background:#167970; color:white; text-align:center }
  [data-kind="text"] { display:inline-block; border:0; color:#718597 }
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

export function mount(
  Replayer: Backend,
  container: HTMLElement,
  file: string,
  recordingId: string,
  signal: AbortSignal,
) {
  if (!signal || signal.aborted !== false) return;
  const { events } = decode(file, recordingId);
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
    return attach(Replayer, events, { output, root, frame, signal });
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
function attach(Replayer: Backend, events: Event[], view: Mount | undefined) {
  let player: Controls | undefined;
  let tree: Node[] | undefined, rendered: Node[] | undefined;
  let position = 0,
    label = '';
  function destroy() {
    if (!view) return;
    const { signal, frame, root, output } = view;
    view = undefined;
    tree = rendered = undefined;
    label = '';
    position = 0;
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
    player = new Replayer(events, {
      onEvent: (e) =>
        invoke(() => {
          if (e.type === '__RESET__') {
            tree = undefined;
            label = '';
            return;
          }
          tree = reduce(tree, e);
          label = e.type === 5 ? 'mark' : e.type === 3 && e.data.source === 3 ? e.data.type : '';
        }),
      onTimeUpdate: (ms, duration) =>
        invoke(({ output, root }) => {
          position = Math.min(ms, duration);
          if (rendered !== tree) {
            root.replaceChildren(...(tree ?? []).map((n) => render(root.ownerDocument, n)));
            rendered = tree;
          }
          root.hidden = !tree;
          output.textContent = [Math.floor(position) + ' ms', tree ? 'structure' : 'view ended', label]
            .filter(Boolean)
            .join(' · ');
        }),
    });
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
    status: () => ({ disposed: !live(), position, visible: !!tree, label }),
    destroy,
  };
}
