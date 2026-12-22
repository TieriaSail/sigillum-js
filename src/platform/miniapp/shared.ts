/**
 * 平台适配器共享工具
 *
 * Taro 和 WeChat 适配器中重复的通用逻辑提取到此处。
 */

import { copyChunk } from '../../copyChunk';
import type { TrackEvent } from '../../core/types';
import type { ResolvedMonitoringConfig } from '../../core/presets';

// Filter a detached event. A user filter may transform a form payload,
// throw, or synchronously end the session that produced this interaction.
export function interactionHandler(
  config: ResolvedMonitoringConfig,
  current: () => boolean,
  capture: (event: TrackEvent) => void,
) {
  return (event: TrackEvent, accepted?: (data: TrackEvent['data']) => void): boolean => {
    if (!current()) return false;
    try {
      if (config.eventFilter) {
        event = copyChunk(event);
        if (!current() || !config.eventFilter(event) || !current()) return false;
      }
      accepted?.(event.data);
      if (!current()) return false;
      capture(event);
      return current();
    } catch { return false; }
  };
}

export class ThrottleManager {
  private timers = new Map<string, number>();

  isThrottled(key: string, interval: number, remember = true): boolean {
    if (interval <= 0) return false;
    const now = Date.now();
    const last = this.timers.get(key) ?? 0;
    if (now - last < interval) return true;
    if (remember) this.timers.set(key, now);
    return false;
  }
}

export interface ScrollDepthEntry {
  maxScrollTop: number;
  scrollHeight: number;
  viewportHeight: number;
}

export class ScrollDepthTracker {
  private depthMap = new Map<string, ScrollDepthEntry>();

  update(page: string, scrollTop: number, scrollHeight: number, viewportHeight: number): void {
    const existing = this.depthMap.get(page);
    if (!existing || scrollTop > existing.maxScrollTop) {
      this.depthMap.set(page, { maxScrollTop: scrollTop, scrollHeight, viewportHeight });
    }
  }

  emit(
    handler: (event: TrackEvent) => void,
    page: string,
    config: ResolvedMonitoringConfig,
  ): void {
    if (!config.scrollDepth) return;
    const depth = this.depthMap.get(page);
    if (!depth || depth.scrollHeight <= 0) return;

    const maxPercent = Math.min(
      100,
      Math.round(((depth.maxScrollTop + depth.viewportHeight) / depth.scrollHeight) * 100),
    );
    this.depthMap.delete(page);
    interactionHandler(config, () => true, handler)({
      type: 'scroll_depth',
      timestamp: Date.now(),
      data: {
        page,
        maxScrollTop: depth.maxScrollTop,
        maxDepthPercent: maxPercent,
        scrollHeight: depth.scrollHeight,
        viewportHeight: depth.viewportHeight,
      },
    });
  }
}

export function computeScrollDirection(
  scrollTop: number,
  scrollLeft: number,
  lastScrollTop: number,
  lastScrollLeft: number,
): 'up' | 'down' | 'left' | 'right' {
  const dY = scrollTop - lastScrollTop;
  const dX = scrollLeft - lastScrollLeft;
  if (Math.abs(dY) >= Math.abs(dX)) {
    return dY >= 0 ? 'down' : 'up';
  }
  return dX >= 0 ? 'right' : 'left';
}

const SWIPE_MIN_DISTANCE = 30;
const SWIPE_MIN_VELOCITY = 0.3;

export interface SwipeResult {
  direction: 'up' | 'down' | 'left' | 'right';
  distance: number;
  velocity: number;
  duration: number;
}

export function detectSwipe(
  startX: number, startY: number, startTimestamp: number,
  endX: number, endY: number, endTimestamp: number,
): SwipeResult | null {
  const dx = endX - startX;
  const dy = endY - startY;
  const distance = Math.sqrt(dx * dx + dy * dy);
  const duration = endTimestamp - startTimestamp;
  const velocity = duration > 0 ? distance / duration : 0;

  if (distance <= SWIPE_MIN_DISTANCE || velocity <= SWIPE_MIN_VELOCITY) return null;

  let direction: 'up' | 'down' | 'left' | 'right';
  if (Math.abs(dx) >= Math.abs(dy)) {
    direction = dx > 0 ? 'right' : 'left';
  } else {
    direction = dy > 0 ? 'down' : 'up';
  }

  return {
    direction,
    distance: Math.round(distance),
    velocity: Math.round(velocity * 1000) / 1000,
    duration,
  };
}

// One installation per host method. A delegated wrapper may outlive its
// subscribers, so the original call must remain valid even during teardown.
type MethodObserver = (receiver: unknown, first: any) => void;
const hooks = new WeakMap<Function, { listeners: Set<MethodObserver>; restore: () => void }>();

export function observeMethod(
  host: any, key: string, listener: MethodObserver,
): () => void {
  let original: unknown;
  try { original = host[key]; }
  catch { return () => {}; }
  if (typeof original !== 'function') return () => {};
  let hook = hooks.get(original);
  if (!hook) {
    const group = new Set<MethodObserver>();
    let own: boolean;
    const wrapper = function (this: unknown, first: unknown) {
      for (const observe of [...group]) {
        if (!group.has(observe)) continue;
        try { observe(this, first); } catch { /* keep dispatch independent */ }
      }
      return Reflect.apply(original, this, arguments);
    };
    try {
      own = Object.prototype.hasOwnProperty.call(host, key);
      if (!Reflect.set(host, key, wrapper)) return () => {};
    } catch { return () => {}; }
    const restore = () => {
      if (host[key] !== wrapper) return;
      if (own) Reflect.set(host, key, original);
      else Reflect.deleteProperty(host, key);
    };
    hook = { listeners: group, restore };
    hooks.set(wrapper, hook);
  }
  const { listeners, restore } = hook;
  listeners.add(listener);
  return () => {
    if (listeners.delete(listener) && !listeners.size) {
      try { restore(); } catch { /* a locked wrapper now delegates without observing */ }
    }
  };
}

// Without offAppShow/offAppHide the host keeps each registered handler
// for its lifetime. Retain one dispatcher per platform and phase, and only
// the callbacks for currently subscribed sessions inside it.
type AppPhase = 'Show' | 'Hide';
type AppListeners = Set<() => void>;
const permanent = new WeakMap<object, Partial<Record<AppPhase, AppListeners>>>();

// Keep native closures separate from per-subscription callback scopes.
function appDispatcher(listeners: AppListeners): () => void {
  return () => {
    for (const notify of [...listeners]) {
      if (!listeners.has(notify)) continue;
      try { notify(); } catch { /* isolate independent recorders */ }
    }
  };
}

function subscribePermanent(api: any, phase: AppPhase, callback: () => void): () => void {
  const phases = permanent.get(api) ?? {};
  permanent.set(api, phases);
  const listeners = phases[phase] ?? new Set<() => void>();
  const subscription = () => callback();
  listeners.add(subscription);
  if (!phases[phase]) {
    phases[phase] = listeners;
    try {
      api[`onApp${phase}`](appDispatcher(listeners));
    } catch (error) {
      delete phases[phase];
      listeners.clear();
      throw error;
    }
  }
  return () => { listeners.delete(subscription); };
}

// A host can support only part of the lifecycle API, or register before
// throwing. Invalidate the callback even if native unsubscription is absent.
export function listenApp(api: any, phase: 'Show' | 'Hide', callback: () => void): () => void {
  const add = `onApp${phase}`;
  const remove = `offApp${phase}`;
  if (typeof api?.[add] !== 'function' || typeof api.onAppShow !== 'function') return () => {};
  if (typeof api[remove] !== 'function') return subscribePermanent(api, phase, callback);
  let listener: (() => void) | undefined = callback;
  const handler = () => listener?.();
  const off = () => {
    if (!listener) return;
    listener = undefined;
    api[remove]?.(handler);
  };
  try { api[add](handler); }
  catch (error) {
    try { off(); } catch { /* preserve the registration failure */ }
    throw error;
  }
  return off;
}
