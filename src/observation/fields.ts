// Readers expect decoded data. Refuse inherited fields and accessors instead
// of evaluating application code while deciding where to route an event.
export function field(row: unknown, key: string) {
  if (!row || typeof row !== 'object') return undefined;
  const prop = Object.getOwnPropertyDescriptor(row, key);
  if (!prop && !(key in row)) return undefined;
  if (!prop || !('value' in prop)) throw new Error('Unreadable data field');
  return prop.value;
}
