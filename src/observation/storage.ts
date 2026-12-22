import type { SegmentStorage } from './journal';

export interface MiniAppStorage {
  getStorageSync(key: string): unknown;
  setStorageSync(key: string, value: string): void;
  getStorageInfoSync(): { keys: string[] };
}

/** Synchronous, single JS context only. The host must serialize writers across
 * workers/processes or supply a transactional SegmentStorage of its own. */
export function createMiniAppStorage(api: MiniAppStorage): SegmentStorage {
  const read = (key: string): string | null => {
    const value = api.getStorageSync(key);
    if (typeof value === 'string' && value.length) return value;
    if (value === '' && !api.getStorageInfoSync().keys.includes(key)) return null;
    throw new Error('Unreadable recording storage');
  };
  return {
    read,
    replace(key, expected, next) {
      if (read(key) !== expected) return false;
      api.setStorageSync(key, next);
      return read(key) === next;
    },
  };
}
