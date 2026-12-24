import type { EventWithTime } from './types';

/** DOM access grants rrweb permission to read this document. Only a restricted
 * projection is retained, in memory. Export requires its own explicit grant. */
export type WebAccess = { mode: 'off' } | {
  mode: 'local';
  dom: boolean;
  signal: AbortSignal;
  export?: boolean;
};

export interface LocalGrant {
  readonly signal: AbortSignal;
  readonly canExport: boolean;
}

export function readWebAccess(input: unknown): LocalGrant | undefined {
  try {
    if (!input || typeof input !== 'object') return;
    const field = (key: string) => Object.getOwnPropertyDescriptor(input, key)?.value;
    if (field('mode') !== 'local' || field('dom') !== true) return;
    const signal = field('signal');
    if (typeof AbortSignal === 'undefined' || !(signal instanceof AbortSignal) || signal.aborted) return;
    return Object.freeze({ signal, canExport: field('export') === true });
  } catch { return; }
}

// A deliberately small rrweb subset. Never copy the source object or attempt
// to scrub arbitrary strings after serialization.
const tags = new Set(['html', 'head', 'body', 'main', 'nav', 'article', 'section', 'header',
  'footer', 'div', 'span', 'p', 'ul', 'ol', 'li', 'button', 'label', 'form', 'table',
  'tbody', 'thead', 'tr', 'th', 'td', 'h1', 'h2', 'h3', 'strong', 'br', 'a']);
const safeNumber = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
function field(value: unknown, name: string): unknown {
  if (!value || typeof value !== 'object') return;
  return Object.getOwnPropertyDescriptor(value, name)?.value;
}

// Called only on projected events. Never reorder tied snapshots or invent a clock.
export function hasStructureTimeline(events: readonly EventWithTime[], start: number, end: number) {
  return safeNumber(start) && safeNumber(end) && end >= start &&
    events.some(event => event.type === 2) &&
    events.every((event, i) => !i || event.timestamp >= events[i - 1].timestamp);
}

export function projectWebEvent(event: EventWithTime, remainingNodes: number):
  { event: EventWithTime; nodes: number } | undefined {
  try {
    const type = field(event, 'type');
    const timestamp = field(event, 'timestamp');
    if (!safeNumber(timestamp)) return;
    const data = field(event, 'data');
    if (type === 4) {
      const dimension = (v: unknown) => safeNumber(v) && v <= 16384 ? v : 0;
      return { nodes: 0, event: { type, timestamp, data: {
        href: 'about:blank', width: dimension(field(data, 'width')), height: dimension(field(data, 'height')),
      } } };
    }
    if (type !== 2) return;
    const ids = new Set<number>();
    const visit = (node: unknown, depth: number): object => {
      const id = field(node, 'id'), kind = field(node, 'type');
      if (!safeNumber(id) || ids.has(id) || ids.size >= remainingNodes || depth > 64) throw Error();
      ids.add(id);
      if (depth === 0 && kind !== 0) throw Error();
      if (kind === 1) return { id, type: kind, name: 'html', publicId: '', systemId: '' };
      if (kind === 3) return { id, type: kind, textContent: '***' };
      if (kind === 5) return { id, type: kind, textContent: '' };
      if (kind !== 2 && !(kind === 0 && depth === 0)) throw Error();
      const name = field(node, 'tagName');
      if (kind === 2 && (typeof name !== 'string' || !tags.has(name))) {
        return { id, type: 2, tagName: 'div', attributes: {}, childNodes: [] };
      }
      const children = field(node, 'childNodes');
      if (!Array.isArray(children) || children.length > remainingNodes - ids.size) throw Error();
      const childNodes = [];
      const length = children.length;
      for (let i = 0; i < length; i++) childNodes.push(visit(field(children, String(i)), depth + 1));
      return kind === 0 ? { id, type: kind, childNodes } :
        { id, type: kind, tagName: name, attributes: {}, childNodes };
    };
    const node = visit(field(data, 'node'), 0);
    return { nodes: ids.size, event: { type, timestamp, data: { node, initialOffset: { top: 0, left: 0 } } } };
  } catch { return; }
}
