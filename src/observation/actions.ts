import { counter, identifier } from './link';

export const maxActions = 200;
const actionTypes = new Set(['tap', 'longpress', 'page_enter', 'page_leave',
  'app_hide', 'app_show', 'scroll', 'swipe']);
export type Projected = { type: string; timestamp: number; data: Record<string, never> };
export type EventStream = { events: unknown[]; count: number; sessionId: unknown };

// Check keys and values in the same descriptor snapshot. Object.keys(item)
// followed by a fresh field lookup can observe two different events.
function wireAction(item: object) {
  if (Array.isArray(item)) return;
  const props: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(item);
  if (Object.keys(props).some(key => props[key].enumerable && !['type', 'timestamp', 'data'].includes(key))) return;
  const own = (key: string) => Object.prototype.hasOwnProperty.call(props, key) ? props[key].value : undefined;
  const data = own('data');
  if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length) return;
  return { type: own('type'), timestamp: own('timestamp') };
}

// Never enumerate a live host event or request its target, text or data.
function capturedAction(item: object, live: () => boolean) {
  if (!live()) return;
  const type = Object.getOwnPropertyDescriptor(item, 'type')?.value;
  if (!live() || !actionTypes.has(type)) return;
  const timestamp = Object.getOwnPropertyDescriptor(item, 'timestamp')?.value;
  return live() ? { type, timestamp } : undefined;
}

function project(events: unknown[], count: number, mode: 'wire' | (() => boolean)): Projected[] | undefined {
  if (!counter(count) || !count || count > maxActions) return;
  const projected: Projected[] = [];
  for (let i = 0; i < count; i++) {
    if (mode !== 'wire' && !mode()) return;
    const item = Object.getOwnPropertyDescriptor(events, String(i))?.value;
    if (!item || typeof item !== 'object') return;
    const action = mode === 'wire' ? wireAction(item) : capturedAction(item, mode);
    if (!action) return;
    const { type, timestamp } = action;
    if (!actionTypes.has(type) || !counter(timestamp) || (i && timestamp < projected[i - 1].timestamp)) return;
    projected.push({ type, timestamp, data: {} });
  }
  return projected;
}

export function captureActions(events: unknown, live: () => boolean) {
  if (!Array.isArray(events) || !live()) return;
  return project(events, Object.getOwnPropertyDescriptor(events, 'length')?.value, live);
}

export function readActions({ events, count, sessionId }: EventStream) {
  if (!identifier(sessionId)) return;
  const projected = project(events, count, 'wire');
  if (!projected) return;
  const startTime = projected[0].timestamp;
  const endTime = projected[projected.length - 1].timestamp;
  return { sessionId, events: projected, startTime, endTime, duration: endTime - startTime };
}
