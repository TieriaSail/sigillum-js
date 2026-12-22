import { counter, identifier } from './link';

export const maxActions = 200;
export const actionTypes = new Set(['tap', 'longpress', 'page_enter', 'page_leave',
  'app_hide', 'app_show', 'scroll', 'swipe']);

// The player may read metadata and properties inherited from the event data.
// Rebuild the wire projection instead of passing a mutable input to the UI.
export function readActions(payload: object, events: unknown[]) {
  const sessionId = Object.getOwnPropertyDescriptor(payload, 'sessionId')?.value;
  if (!identifier(sessionId) || !events.length || events.length > maxActions) return;
  const projected: { type: string; timestamp: number; data: Record<string, never> }[] = [];
  for (let index = 0; index < events.length; index++) {
    const item = Object.getOwnPropertyDescriptor(events, String(index))?.value;
    if (!item || typeof item !== 'object' || Array.isArray(item) ||
        Object.keys(item).some(key => !['type', 'timestamp', 'data'].includes(key))) return;
    const field = (key: string) => Object.getOwnPropertyDescriptor(item, key)?.value;
    const type = field('type'), timestamp = field('timestamp'), data = field('data');
    if (!actionTypes.has(type) || !counter(timestamp) || (index && timestamp < projected[index - 1].timestamp) ||
        !data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length) return;
    projected.push({ type, timestamp, data: {} });
  }
  const startTime = projected[0].timestamp;
  const endTime = projected[projected.length - 1].timestamp;
  return { sessionId, events: projected, startTime, endTime, duration: endTime - startTime };
}
