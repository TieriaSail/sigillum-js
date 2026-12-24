import { TimelinePlayer } from '../../src/replay/TimelinePlayer';

const components = ['view','canvas','map','video','camera','swiper','web-view'] as const;
type TemplateNode = { id: number; parentId?: number; component?: typeof components[number] };
type Plan = { templateHash: string; nodes: readonly TemplateNode[] };
type Reason = 'missing-template' | 'missing-baseline' | 'gap' | 'structure';
type Step = { timestamp: number; seq: number; reason: Reason;
  visible?: boolean[]; action?: 'tap' | 'longpress' };

const valid = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
function topology(template: Plan | undefined, hash: unknown) {
  const nodes = new Map<number,TemplateNode>();
  if (!template || typeof hash !== 'string' || !hash || hash !== template.templateHash ||
      !Array.isArray(template.nodes) || !template.nodes.length || template.nodes.length > 32) return nodes;
  for (const { id, parentId, component = 'view' } of template.nodes) {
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
  if (raw?.version !== 1 || !/^[A-Za-z0-9_.:-]{1,128}$/.test(recordingId) ||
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
    container.append(frame);
    return mountFrame(frame, steps, nodes, signal);
  } catch (error) {
    removeFrame(frame);
    throw error;
  }
}

function removeFrame(frame: HTMLIFrameElement) {
  try { frame.remove(); }
  catch {
    try { frame.parentNode?.removeChild(frame); } catch { /* disconnected host */ }
  }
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
  let disposed = false;
  let selected: Step | undefined;
  let position = 0;
  function show(ms: number) {
    if (disposed) return;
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
    output.textContent = [Math.floor(ms)+' ms',step?.reason ?? 'missing-baseline',step?.action].filter(Boolean).join(' · ');
  }
  const player = new TimelinePlayer({ events:[0,steps[steps.length - 1].timestamp].map(timestamp =>
    ({ type:'custom',timestamp,data:{} })), onProgress:show });
  function destroy() {
    if (disposed) return;
    disposed = true;
    try { signal.removeEventListener('abort',destroy); } catch { /* listener is inert */ }
    try { player.destroy(); } catch { /* a missing frame scheduler must not retain the document */ }
    steps.length = 0;
    selected = undefined;
    position = 0;
    try { stage.replaceChildren(); output.textContent = ''; } catch { /* discard the document below */ }
    removeFrame(frame);
  }
  try {
    signal.addEventListener('abort',destroy,{ once:true });
    if (disposed || signal.aborted !== false) { destroy(); return; }
  } catch { destroy(); return; }
  try { show(0); }
  catch (error) { destroy(); throw error; }
  return {
    play() { if (!disposed) player.play(); },
    pause() { if (!disposed) { player.pause(); show(player.getCurrentTime()); } },
    seek(ms: number) { if (!disposed && Number.isFinite(ms)) player.seekTo(ms); },
    speed(rate: number) { if (!disposed) player.setSpeed(rate); },
    status: () => ({ disposed, position, seq:selected?.seq, reason:selected?.reason, action:selected?.action }),
    destroy,
  };
}
