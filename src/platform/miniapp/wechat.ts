/**
 * 微信小程序平台适配器
 *
 * 最低要求：微信基础库 >= 1.4.0（推荐 >= 2.1.0）
 * - SelectorQuery.fields() 支持 rect, size, dataset, properties
 * - Component 生命周期 pageLifetimes
 * - App.onPageNotFound
 *
 * 采集策略：声明式埋点。用户在 Page 方法中调用 sigillum.track('tap', e) 采集事件。
 */

import type {
  MiniAppPlatformAdapter,
  PageInfo,
  MiniAppEventInterceptor,
  PlatformStorage,
  Unsubscribe,
} from '../types';
import type { TrackEvent, MonitoringConfig } from '../../core/types';
import type { MiniAppEventObject, MiniAppPageInstance } from './types';
import { extractEventTarget, extractTapPosition } from './types';
import { resolveMonitoringConfig, type ResolvedMonitoringConfig } from '../../core/presets';
import { interactionHandler, listenApp, observeMethod, ThrottleManager, ScrollDepthTracker, computeScrollDirection, detectSwipe } from './shared';

declare const wx: any;
declare function getCurrentPages(): any[];
declare let Page: any;

/** 获取当前页面栈的最后一个页面 */
function getCurrentWxPage(): MiniAppPageInstance | null {
  try {
    const pages = getCurrentPages();
    return pages.length > 0 ? pages[pages.length - 1] : null;
  } catch {
    return null;
  }
}

function getPagePath(page: MiniAppPageInstance | null): string {
  if (!page) return '';
  return page.route || page.__route__ || page.is || '';
}

export class WechatAdapter implements MiniAppPlatformAdapter {
  readonly platform = 'wechat' as const;

  private pageShowCallbacks: Array<(page: PageInfo) => void> = [];
  private pageHideCallbacks: Array<(page: PageInfo) => void> = [];
  private routeChangeCallbacks: Array<(from: PageInfo, to: PageInfo) => void> = [];

  private lastPagePath = '';
  private releasePage?: () => void;
  private configs = new WeakSet<object>();

  private monitoringConfig: ResolvedMonitoringConfig;
  private lastScrollTop = 0;
  private lastScrollLeft = 0;
  private scrollDepthTracker = new ScrollDepthTracker();
  private touchStartState: { x: number; y: number; timestamp: number } | null = null;
  private throttle = new ThrottleManager();

  constructor(deps?: { monitoring?: MonitoringConfig }) {
    this.monitoringConfig = resolveMonitoringConfig(deps?.monitoring);
  }


  readonly storage: PlatformStorage = {
    get(key: string): string | null {
      try {
        return wx.getStorageSync(key) ?? null;
      } catch {
        return null;
      }
    },
    set(key: string, value: string): void {
      try {
        wx.setStorageSync(key, value);
      } catch {
        // silent
      }
    },
    remove(key: string): void {
      try {
        wx.removeStorageSync(key);
      } catch {
        // silent
      }
    },
  };

  private hookPageLifecycles(): void {
    if (this.releasePage || typeof Page !== 'function') return;
    const self = this;
    this.releasePage = observeMethod(globalThis, 'Page', (_, config) => {
      if (!config || !Object.isExtensible(config) || this.configs.has(config)) return;
      for (const key of ['onShow', 'onHide']) {
        const prop = Object.getOwnPropertyDescriptor(config, key);
        if (prop && (!prop.writable || (prop.value != null && typeof prop.value !== 'function'))) return;
      }
      this.configs.add(config);
      const origOnShow = config.onShow;
      const origOnHide = config.onHide;

      config.onShow = function (this: any, ...args: any[]) {
        try {
          const page = getCurrentWxPage();
          const path = getPagePath(page);
          const pageInfo: PageInfo = { path, query: page?.options };

          if (self.lastPagePath && self.lastPagePath !== path) {
            const from: PageInfo = { path: self.lastPagePath };
            self.routeChangeCallbacks.forEach(cb => cb(from, pageInfo));
          }
          self.lastPagePath = path;
          self.pageShowCallbacks.forEach(cb => cb(pageInfo));
        } catch {
          // SDK errors must never block the page's original onShow
        }

        return origOnShow?.apply(this, args);
      };

      config.onHide = function (this: any, ...args: any[]) {
        try {
          const page = getCurrentWxPage();
          const path = getPagePath(page);
          const pageInfo: PageInfo = { path, query: page?.options };
          self.pageHideCallbacks.forEach(cb => cb(pageInfo));
          self.lastScrollTop = 0;
          self.lastScrollLeft = 0;
          self.touchStartState = null;
        } catch {
          // SDK errors must never block the page's original onHide
        }

        return origOnHide?.apply(this, args);
      };
    });
  }

  private releaseIfIdle(): void {
    if (this.pageShowCallbacks.length || this.pageHideCallbacks.length || this.routeChangeCallbacks.length) return;
    this.releasePage?.();
    this.releasePage = undefined;
  }

  onPageShow(callback: (page: PageInfo) => void): Unsubscribe {
    this.hookPageLifecycles();
    this.pageShowCallbacks.push(callback);
    return () => {
      this.pageShowCallbacks = this.pageShowCallbacks.filter(cb => cb !== callback);
      this.releaseIfIdle();
    };
  }

  onPageHide(callback: (page: PageInfo) => void): Unsubscribe {
    this.hookPageLifecycles();
    this.pageHideCallbacks.push(callback);
    return () => {
      this.pageHideCallbacks = this.pageHideCallbacks.filter(cb => cb !== callback);
      this.releaseIfIdle();
    };
  }

  onRouteChange(callback: (from: PageInfo, to: PageInfo) => void): Unsubscribe {
    this.hookPageLifecycles();
    this.routeChangeCallbacks.push(callback);
    return () => {
      this.routeChangeCallbacks = this.routeChangeCallbacks.filter(cb => cb !== callback);
      this.releaseIfIdle();
    };
  }

  onAppHide(callback: () => void): Unsubscribe {
    return listenApp(typeof wx === 'undefined' ? undefined : wx, 'Hide', callback);
  }

  onAppShow(callback: () => void): Unsubscribe {
    return listenApp(typeof wx === 'undefined' ? undefined : wx, 'Show', callback);
  }

  getCurrentPage(): PageInfo {
    const page = getCurrentWxPage();
    return {
      path: getPagePath(page),
      query: page?.options,
    };
  }

  getSystemInfo(): Record<string, unknown> {
    try {
      if (wx.getDeviceInfo && wx.getWindowInfo && wx.getAppBaseInfo) {
        return {
          ...wx.getDeviceInfo(),
          ...wx.getWindowInfo(),
          ...wx.getAppBaseInfo(),
        };
      }
      return wx.getSystemInfoSync?.() || {};
    } catch {
      return {};
    }
  }

  getViewportSize(): { width: number; height: number } {
    try {
      if (wx.getWindowInfo) {
        const info = wx.getWindowInfo();
        return {
          width: info?.windowWidth || 375,
          height: info?.windowHeight || 667,
        };
      }
      const info = wx.getSystemInfoSync?.();
      return {
        width: info?.windowWidth || 375,
        height: info?.windowHeight || 667,
      };
    } catch {
      return { width: 375, height: 667 };
    }
  }

  emitScrollDepth(handler: (event: TrackEvent) => void, page: string): void {
    this.scrollDepthTracker.emit(handler, page, this.monitoringConfig);
  }

  createEventInterceptor(handler: (event: TrackEvent) => void): MiniAppEventInterceptor {
    let active = false;
    const self = this;

    let generation = 0;

    const interceptor: MiniAppEventInterceptor = {
      start() { active = true; },
      stop() {
        active = false;
        generation++;
        self.lastPagePath = '';
        self.lastScrollTop = self.lastScrollLeft = 0;
        self.touchStartState = null;
        self.scrollDepthTracker = new ScrollDepthTracker();
        self.throttle = new ThrottleManager();
      },
      track(type: string, e: MiniAppEventObject) {
        if (!active) return;
        const id = generation;
        const filteredHandler = interactionHandler(self.monitoringConfig, () => id === generation, handler);

        const cfg = self.monitoringConfig.capture;
        const page = getPagePath(getCurrentWxPage());
        const target = extractEventTarget(e);
        const timestamp = Date.now();

        switch (type) {
          case 'tap':
          case 'longpress': {
            if (type === 'tap' && !cfg.tap) return;
            if (type === 'longpress' && !cfg.longpress) return;
            const pos = extractTapPosition(e);
            filteredHandler({
              type: type as 'tap' | 'longpress',
              timestamp,
              data: { x: pos.x, y: pos.y, target, page },
            });
            break;
          }
          case 'input': {
            if (!cfg.input) return;
            filteredHandler({
              type: 'input',
              timestamp,
              data: { value: e.detail?.value ?? '', target, page },
            });
            break;
          }
          case 'focus': {
            if (!cfg.input) return;
            filteredHandler({ type: 'input_focus', timestamp, data: { target, page } });
            break;
          }
          case 'blur': {
            if (!cfg.input) return;
            filteredHandler({ type: 'input_blur', timestamp, data: { target, page } });
            break;
          }
          case 'scroll': {
            if (!cfg.scroll) return;
            if (self.throttle.isThrottled('scroll', self.monitoringConfig.throttle.scroll, false)) return;
            const scrollTop = e.detail?.scrollTop ?? 0;
            const scrollLeft = e.detail?.scrollLeft ?? 0;

            const direction = computeScrollDirection(scrollTop, scrollLeft, self.lastScrollTop, self.lastScrollLeft);

            const scrollHeight: number | undefined = typeof e.detail?.scrollHeight === 'number' ? e.detail.scrollHeight : undefined;
            const viewportHeight = self.getViewportSize().height;

            filteredHandler({
              type: 'scroll',
              timestamp,
              data: {
                scrollTop,
                scrollLeft,
                direction,
                page,
                ...(scrollHeight != null ? { scrollHeight } : {}),
                ...(viewportHeight ? { viewportHeight } : {}),
              },
            }, data => {
              const { scrollTop, scrollLeft, scrollHeight, viewportHeight } = data;
              self.throttle.isThrottled('scroll', self.monitoringConfig.throttle.scroll);
              if (typeof scrollTop === 'number') self.lastScrollTop = scrollTop;
              if (typeof scrollLeft === 'number') self.lastScrollLeft = scrollLeft;
              if (self.monitoringConfig.capture.pageLifecycle && self.monitoringConfig.scrollDepth &&
                  typeof scrollTop === 'number' && typeof scrollHeight === 'number' && data.page === page) {
                self.scrollDepthTracker.update(page, scrollTop, scrollHeight,
                  typeof viewportHeight === 'number' ? viewportHeight : 0);
              }
            });
            break;
          }
          case 'touchstart': {
            const pos = extractTapPosition(e);
            self.touchStartState = cfg.swipe && !cfg.touch ? { x: pos.x, y: pos.y, timestamp } : null;

            if (cfg.touch) {
              const touches = (e as any).touches;
              filteredHandler({
                type: 'touch_start',
                timestamp,
                data: { x: pos.x, y: pos.y, target, page, touchCount: touches?.length ?? 1 },
              }, ({ x, y }) => {
                if (cfg.swipe && typeof x === 'number' && typeof y === 'number') {
                  self.touchStartState = { x, y, timestamp };
                }
              });
            }
            break;
          }
          case 'touchmove': {
            if (cfg.touch) {
              const throttleMs = self.monitoringConfig.throttle.touchMove;
              if (throttleMs <= 0 || !self.throttle.isThrottled('touchMove', throttleMs)) {
                const pos = extractTapPosition(e);
                const touches = (e as any).touches;
                filteredHandler({
                  type: 'touch_move',
                  timestamp,
                  data: { x: pos.x, y: pos.y, target, page, touchCount: touches?.length ?? 1 },
                });
              }
            }
            break;
          }
          case 'touchend': {
            const start = self.touchStartState;
            self.touchStartState = null;
            const endPos = extractTapPosition(e);

            if (cfg.touch) {
              if (!filteredHandler({
                type: 'touch_end',
                timestamp,
                data: { x: endPos.x, y: endPos.y, target, page, touchCount: 0 },
              }, ({ x, y }) => {
                endPos.x = typeof x === 'number' ? x : NaN;
                endPos.y = typeof y === 'number' ? y : NaN;
              })) return;
            }

            if (cfg.swipe && start && Number.isFinite(endPos.x) && Number.isFinite(endPos.y)) {
              const swipe = detectSwipe(start.x, start.y, start.timestamp, endPos.x, endPos.y, timestamp);
              if (swipe) {
                filteredHandler({
                  type: 'swipe',
                  timestamp,
                  data: {
                    startX: start.x, startY: start.y,
                    endX: endPos.x, endY: endPos.y,
                    direction: swipe.direction, page,
                    velocity: swipe.velocity,
                    distance: swipe.distance,
                    duration: swipe.duration,
                  },
                });
              }
            }

            break;
          }
          case 'touchcancel': {
            self.touchStartState = null;
            if (cfg.touch) {
              filteredHandler({
                type: 'touch_end',
                timestamp,
                data: { x: 0, y: 0, target, page, touchCount: 0 },
              });
            }
            break;
          }
          default: {
            if (!cfg.custom) return;
            filteredHandler({
              type: 'custom',
              timestamp,
              data: { name: type, payload: e.detail || {} },
            });
          }
        }
      },
    };

    return interceptor;
  }

  destroy(): void {
    this.releasePage?.();
    this.releasePage = undefined;
    this.pageShowCallbacks = [];
    this.pageHideCallbacks = [];
    this.routeChangeCallbacks = [];
  }

}
