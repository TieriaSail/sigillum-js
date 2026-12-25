import { TimelinePlayer, frameFailures } from '../../src/replay/TimelinePlayer';

const components = ['view','canvas','map','video','camera','swiper','web-view'] as const;
type TemplateNode = { id: number; parentId?: number; component?: typeof components[number] };
type Plan = { templateHash: string; nodes: readonly TemplateNode[] };
type Reason = 'missing-template' | 'missing-baseline' | 'gap' | 'structure';
type Step = { timestamp: number; seq: number; reason: Reason;
  visible?: boolean[]; action?: 'tap' | 'longpress' };

const valid = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
function topology(template: Plan | undefined, hash: unknown) {
  const nodes = new Map<number,TemplateNode>();
  if (!template || typeof hash !== 'string' || !hash || hash !== template.templateHash) return nodes;
  const list = template.nodes;
  if (!Array.isArray(list)) return nodes;
  const count = Object.getOwnPropertyDescriptor(list, 'length')?.value;
  if (!valid(count) || !count || count > 32) return nodes;
  for (let i = 0; i < count; i++) {
    const { id, parentId, component = 'view' } = Object.getOwnPropertyDescriptor(list, String(i))?.value;
    if (!valid(id) || nodes.has(id) || !components.includes(component) ||
        (parentId !== undefined && !nodes.has(parentId))) throw Error('Invalid reviewed template');
    nodes.set(id, { id, parentId, component });
  }
  return nodes;
}

// Decode data only. No recorded selectors, text, markup or resources reach the renderer.
function decode(file: string, recordingId: string, template?: Plan) {
  if (typeof file !== 'string' || file.length > 2097152) throw Error('File limit');
  const raw = JSON.parse(file);
  if (raw?.version !== 1 || typeof recordingId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(recordingId) ||
      raw.recordingId !== recordingId || !Array.isArray(raw.frames) ||
      !raw.frames.length || raw.frames.length > 4096) throw Error('Invalid visual file');
  const nodes = topology(template,raw.templateHash);
  const sessions = new Map<number,Map<number,boolean>>();
  const steps: Step[] = [];
  let last = -1, at = 0;
  for (const frame of raw.frames) {
    const { stream, seq, atMs, kind } = frame;
    if (!valid(stream) || !valid(seq) || seq <= last || !valid(atMs) || atMs < at ||
        !['initial','patch','action','gap'].includes(kind)) throw Error('Invalid visual sequence');
    const hole = seq !== last + 1;
    if (hole) sessions.clear();
    last = seq;
    at = atMs;
    let state = sessions.get(stream);
    const step: Step = { timestamp:atMs, seq, reason:hole ? 'gap' : 'missing-baseline' };
    if (kind === 'action') {
      if (frame.action !== 'tap' && frame.action !== 'longpress') throw Error('Invalid action');
      step.action = frame.action;
    }
    if (!nodes.size) step.reason = 'missing-template';
    else if (kind === 'gap') {
      sessions.delete(stream);
      state = undefined;
      step.reason = 'gap';
    } else if (kind === 'initial' || (kind === 'patch' && state)) {
      const values = kind === 'initial' ? new Map<number,boolean>() : new Map(state);
      const ids = new Set<number>();
      if (!Array.isArray(frame.tree) || !frame.tree.length || frame.tree.length > nodes.size)
        throw Error('Invalid visual tree');
      for (const { id, parentId, visible } of frame.tree) {
        if (!nodes.has(id) || ids.has(id) || nodes.get(id)!.parentId !== parentId || typeof visible !== 'boolean')
          throw Error('Unexpected node');
        values.set(id,visible);
        ids.add(id);
      }
      if (values.size !== nodes.size) throw Error('Incomplete initial tree');
      state = values;
      sessions.set(stream,state);
    }
    if (state) {
      step.visible = [...nodes.keys()].map(id => state!.get(id)!);
      step.reason = 'structure';
    }
    steps.push(step);
  }
  return { steps, nodes:[...nodes.values()] };
}

/** Each mount owns a scriptless about:blank document. No untrusted HTML is parsed. */
export function createVisualPlayer(container: HTMLElement, file: string, recordingId: string,
  template: Plan | undefined, signal: AbortSignal) {
  if (!signal || signal.aborted !== false) return;
  const { steps, nodes } = decode(file,recordingId,template);
  const frame = container.ownerDocument.createElement('iframe');
  frame.setAttribute('sandbox','allow-same-origin');
  frame.title = 'WeChat · offline structure';
  frame.referrerPolicy = 'no-referrer';
  try {
    if (signal.aborted !== false) return;
    container.append(frame);
    return mountFrame(frame, steps, nodes, signal);
  } catch (error) {
    removeFrame(frame);
    throw error;
  }
}

function removeFrame(frame: HTMLIFrameElement) {
  try { frame.remove(); } catch { /* fall back below */ }
  try { frame.parentNode?.removeChild(frame); } catch { /* disconnected host */ }
}

function mountFrame(frame: HTMLIFrameElement, steps: Step[], nodes: TemplateNode[], signal: AbortSignal) {
  const doc = frame.contentDocument;
  if (!doc?.body) throw Error('Isolated document unavailable');
  const policy = doc.createElement('meta');
  policy.httpEquiv = 'Content-Security-Policy';
  policy.content = "default-src 'none'; base-uri 'none'; form-action 'none'";
  doc.head.append(policy);
  const output = doc.createElement('output');
  const stage = doc.createElement('main');
  doc.body.append(output,stage);
  const byId = new Map<number,HTMLElement>();
  const blocks = nodes.map(node => {
    const el = doc.createElement('fieldset');
    const legend = doc.createElement('legend');
    legend.textContent = node.component === 'view' ? 'view ' + node.id : node.component + ' · placeholder';
    el.append(legend);
    const parent = node.parentId === undefined ? stage : byId.get(node.parentId)!;
    parent.append(el);
    byId.set(node.id,el);
    return el;
  });

  let selected: Step | undefined;
  let position = 0;
  function show(ms: number) {
    const current = live();
    if (!current) return;
    if (!Number.isFinite(ms)) { destroy(); return; }
    const { stage, blocks, output } = current;
    position = ms;
    let low = 0, high = steps.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (steps[mid].timestamp <= ms) low = mid + 1;
      else high = mid;
    }
    const step = steps[low - 1];
    selected = step;
    stage.hidden = !step?.visible;
    blocks.forEach((node,index) => { node.hidden = step?.visible?.[index] !== true; });
    if (!live()) return;
    output.textContent = [Math.floor(ms)+' ms',step?.reason ?? 'missing-baseline',step?.action].filter(Boolean).join(' · ');
  }
  const player = new TimelinePlayer({ events:[0,steps[steps.length - 1].timestamp].map(timestamp =>
    ({ type:'custom',timestamp,data:{} })), onProgress:show });
  // Keep the document, timeline and permission in a detachable binding.
  // An earlier listener can stop propagation of the abort event.
  const mounted = { signal, player, frame, stage, blocks, output };
  let view: typeof mounted | undefined = mounted;
  function live() {
    if (!view) return;
    try { if (view.signal.aborted === false) return view; }
    catch { /* permission can no longer be checked */ }
    destroy();
    return undefined;
  }
  function destroy() {
    if (!view) return;
    const { signal, player, frame, stage, output } = view;
    view = undefined;
    frameFailures.delete(player);
    steps.length = 0;
    selected = undefined;
    position = 0;
    try { signal.removeEventListener('abort',destroy); } catch { /* listener is inert */ }
    try { player.destroy(); } catch { /* the scheduler may have gone away */ }
    try { stage.replaceChildren(); output.textContent = ''; } catch { /* discard the document below */ }
    removeFrame(frame);
  }
  frameFailures.set(player, destroy);
  try {
    signal.addEventListener('abort',destroy,{ once:true });
    if (!live()) return;
  } catch { destroy(); return; }
  try { show(0); if (!live()) return; }
  catch (error) { destroy(); throw error; }

  function control(apply: (timeline: TimelinePlayer) => void) {
    const current = live();
    if (!current) return;
    try { apply(current.player); }
    catch (error) { destroy(); throw error; }
  }
  return {
    play() { control(t => t.play()); },
    pause() { control(t => { t.pause(); show(t.getCurrentTime()); }); },
    seek(ms: number) { control(t => { if (Number.isFinite(ms)) t.seekTo(ms); }); },
    speed(rate: number) { control(t => t.setSpeed(rate)); },
    status: () => ({ disposed:!live(), position, seq:selected?.seq, reason:selected?.reason, action:selected?.action }),
    destroy,
  };
}
