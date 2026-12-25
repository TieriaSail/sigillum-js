import { projectionJSON } from './projectionJSON';
import { frameFailures, TimelinePlayer } from '../replay/TimelinePlayer';
import { projectWebEvent } from '../webAccess';
import type { EventWithTime } from '../types';
import { maxActions } from './actions';
import { readForProjection } from './reader';

type Tree = { type: number; tagName?: string; childNodes?: Tree[] };
type Point = { timestamp: number; label: string; gap: boolean; root?: Tree };
type Segment = { schemaVersion?: number; recordingId?: string; index?: number; firstSeq?: number;
  lastSeq?: number; engineVersion?: string; integrity?: string; policyVersion?: string;
  link?: { scope?: string; identityEpoch?: number; sessionId?: string; runtimeId?: string } };

function parse(text: string) {
  if (typeof text !== 'string' || text.length > 4 * 1024 * 1024) throw Error('File limit');
  const input = JSON.parse(text);
  const chunks = Array.isArray(input) ? (typeof input[0]?.type === 'number' ? [{ events:input }] : input) : [input];
  if (!chunks.length || chunks.length > 256) throw Error('Invalid segment count');
  const points: Point[] = [];
  let identity: string | undefined, previous: Segment | undefined;
  let nodes = 20000, gaps = 0, source, version, baseline = false;
  for (const item of chunks) {
    const h: Segment = item;
    if (chunks.length > 1 && h.schemaVersion !== 2) throw Error('Expected v2 segments');
    const declared = h.schemaVersion === 2 && h.integrity === 'gap';
    // A gap segment may contribute validated action markers, never a continued DOM.
    const decoded = readForProjection(declared ? { ...item, integrity: 'complete' } : item);
    if (!decoded.source) throw Error(decoded.reason);
    source = decoded.source;
    version = decoded.schemaVersion;
    const rec = decoded.recording as { sessionId?: string; events: EventWithTime[] };
    let missing = declared;
    if (version === 2) {
      const key = projectionJSON([source,h.recordingId,h.engineVersion,h.policyVersion,rec.sessionId,
        h.link?.scope,h.link?.identityEpoch,h.link?.runtimeId,h.link?.sessionId]);
      if (identity !== undefined && identity !== key) throw Error('Mixed recordings');
      identity = key;
      if (previous && (h.index! <= previous.index! || h.firstSeq! <= previous.lastSeq!)) throw Error('Overlapping segments');
      const missingSegments = previous ? h.index! - previous.index! - 1 : h.index!;
      const missingEvents = previous ? h.firstSeq! - previous.lastSeq! - 1 : h.firstSeq!;
      // A plausible absolute offset can still contradict the preceding chunk.
      if (missingEvents < missingSegments ||
          (source === 'miniapp' && missingSegments > 0 && missingEvents > missingSegments * maxActions))
        throw Error('Impossible segment range');
      if (missingSegments || missingEvents) missing = true;
      previous = h;
    }
    if (points.length + rec.events.length > 20000) throw Error('Event limit');
    for (const event of rec.events) {
      const { timestamp, type } = event;
      if (points.length && points[points.length - 1].timestamp > timestamp) throw Error('Reversed clock');
      const point: Point = { timestamp, label: String(type), gap: missing };
      missing = false;
      if (source === 'web') {
        point.label = 'event';
        if (type === 2 && !declared) {
          const safe = projectWebEvent(event, nodes);
          if (safe) {
            nodes -= safe.nodes;
            point.root = (safe.event.data as { node: Tree }).node;
            point.label = 'snapshot';
          } else point.gap = true;
        } else if (type === 3) {
          const code = (event.data as { source?: number }).source;
          // Unprojected mutations invalidate the baseline until a new snapshot.
          if (code === 0) point.gap = true;
          point.label = code === 2 ? 'interaction' : code === 3 ? 'scroll' :
            code === 5 ? 'input' : code === 0 ? 'mutation' : 'event';
        }
      }
      if (point.gap) { baseline = false; gaps++; }
      if (point.root) baseline = true;
      points.push(point);
    }
  }
  return { points, summary: { sdk: 'sigillum', version: 1, schema: version, source,
    events: points.length, gaps, state: source === 'web' && !baseline ? 'actions-only' : gaps ? 'gap' : 'ready' } };
}

export function exportRecordingDiagnostics(text: string, allowed: boolean): string | undefined {
  if (allowed !== true) return;
  try { return projectionJSON(parse(text).summary); }
  catch { return projectionJSON({ sdk: 'sigillum', version: 1, state: 'invalid' }); }
}

/** Untrusted JSON goes only to an inert structure view, never to the legacy active player. */
export function createSafeReplay(container: HTMLElement, text: string, signal: AbortSignal) {
  if (!signal || signal.aborted !== false) return;
  const { points, summary } = parse(text);
  const doc = container.ownerDocument;
  const root = doc.createElement('div');
  const shadow = root.attachShadow({ mode: 'closed' });
  const status = doc.createElement('output'), stage = doc.createElement('div');
  shadow.append(status,stage);
  let shown = -1;
  let active: Tree | undefined;
  const start = points[0].timestamp;
  function draw(node: Tree, parent: HTMLElement) {
    if (!view) return;
    if (node.type === 3) { parent.append('•••'); return; }
    if (!node.childNodes) return;
    // No source tags, attributes, URLs, scripts, CSS or form values enter the document.
    const block = parent.ownerDocument.createElement('div');
    block.style.cssText = 'padding:4px;margin:3px;border:1px solid #bac8d6;border-radius:3px';
    if (node.tagName) block.textContent = node.tagName;
    parent.append(block);
    for (const child of node.childNodes) draw(child,block);
  }
  function render(time: number) {
    const currentView = live();
    if (!currentView) return;
    // NaN never reaches the end of a timeline and would queue frames forever.
    if (!Number.isFinite(time)) { destroy(); return; }
    const { stage, status } = currentView;
    if (shown >= 0 && points[shown].timestamp > start + time) {
      shown = -1;
      active = undefined;
      stage.replaceChildren();
    }
    const before = active;
    while (shown + 1 < points.length && points[shown + 1].timestamp <= start + time) {
      const point = points[++shown];
      if (point.gap) active = undefined;
      if (point.root) active = point.root;
    }
    if (active !== before) {
      stage.replaceChildren();
      if (active) draw(active,stage);
    }
    // DOM hooks can synchronously revoke consent and clear the timeline.
    if (!live()) return;
    const current = points[shown];
    status.textContent = [Math.round(time) + ' ms', current.label, current.gap ? 'gap' : '',
      !active && summary.source === 'web' ? 'actions-only' : ''].filter(Boolean).join(' · ');
  }
  const player = new TimelinePlayer({ events: points.map(({ timestamp }) => ({ type:'custom', timestamp, data:{} })),
    onProgress: render });
  const duration = player.getDuration();
  // A retained status handle must not keep the detached document, grant or
  // the timeline's private array of events alive.
  const mounted = { root, stage, status, player, signal };
  let view: typeof mounted | undefined = mounted;
  function live() {
    if (!view) return;
    // Earlier abort listeners may stop event delivery. Check the signal
    // itself on mount, every frame and every public operation.
    try { if (view.signal.aborted === false) return view; }
    catch { /* the grant can no longer be verified */ }
    destroy();
    return undefined;
  }
  function unmount(node: HTMLElement) {
    try { node.remove(); }
    catch { /* the host may have detached or wrapped remove() */ }
    try { node.parentNode?.removeChild(node); } catch { /* disconnected host */ }
  }
  function destroy() {
    if (!view) return;
    const { root, stage, status, signal, player } = view;
    view = undefined;
    frameFailures.delete(player);
    active = undefined;
    points.length = 0;
    // A host hook failing during teardown must not leave the projection visible.
    try { signal.removeEventListener('abort', destroy); } catch { /* already inert */ }
    try { player.destroy(); } catch { /* the scheduler may have gone away */ }
    try { stage.replaceChildren(); status.textContent = ''; } catch { /* detach the whole view below */ }
    unmount(root);
  }
  // Later animation frames run outside the synchronous command guard.
  frameFailures.set(player, destroy);
  try {
    signal.addEventListener('abort', destroy, { once: true });
    if (!live()) return;
  } catch { destroy(); return; }
  try {
    render(0);
    if (live()) container.append(root);
    // A wrapping append may revoke consent before it inserts the node.
    if (!live()) { unmount(root); return; }
  } catch (error) {
    if (!view) unmount(root);
    else destroy();
    throw error;
  }
  function control(apply: (timeline: TimelinePlayer) => void) {
    const current = live();
    if (!current) return;
    try { apply(current.player); }
    catch (error) {
      // A failed scheduler may already have changed the timeline state.
      destroy();
      throw error;
    }
  }
  let seeking = false, requested: number | undefined;
  return {
    play() { control(timeline => timeline.play()); },
    pause() { control(timeline => timeline.pause()); },
    seek(ms: number) {
      if (!live() || !Number.isFinite(ms)) return;
      // TimelinePlayer suppresses nested progress callbacks. Coalesce a
      // synchronous burst into one follow-up, without recursive redraws.
      if (seeking) { requested = ms; return; }
      seeking = true;
      try {
        control(timeline => timeline.seekTo(ms));
        const latest = requested;
        if (latest !== undefined) control(timeline => timeline.seekTo(latest));
      } finally { seeking = false; requested = undefined; }
    },
    speed(rate: number) { control(timeline => timeline.setSpeed(rate)); },
    status: () => {
      const disposed = !live();
      return { ...summary, disposed, position: shown, visual: !!active,
        label: disposed ? undefined : points[shown]?.label, duration };
    },
    destroy,
  };
}
