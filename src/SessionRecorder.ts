/**
 * 会话录制器
 * 基于 rrweb 实现用户行为录制，用于线上问题复现
 *
 * 特性：
 * - 手动控制录制（start/stop/pause/resume）
 * - 自定义上传处理（适配后端数据结构）
 * - IndexedDB 缓存（防止页面崩溃丢失数据）
 * - 兼容性检查（不兼容时静默处理）
 * - 完整的 rrweb 隐私保护配置透传
 * - DOM 精简、数据压缩、插件系统
 * - 事件回调（onEventEmit / onError / onStatusChange）
 * - 手动全量快照（takeFullSnapshot）
 * - 会话元数据自动采集
 * - SPA 路由变化追踪
 * - 录制行为摘要（不看回放就能了解用户行为）
 * - 分段上传（长录制场景）
 * - 单例模式支持
 */

import { record } from 'rrweb';
import { forgetAutoStop, initializeOwners, refreshViews } from './recording/owners';
import { hasStructureTimeline, projectWebEvent, readWebAccess, type LocalGrant, type WebAccess } from './webAccess';
import { observeHistory } from './observeHistory';
import { diagnosticError } from './uploadResult';
import { copyChunk } from './copyChunk';
import type {
  SessionRecorderOptions,
  RecordingStatus,
  EventWithTime,
  TagInfo,
  RawRecordingData,
  SessionMetadata,
  RecordingSummary,
  RouteChange,
  RecordingChunk,
  UploadResult,
  UserIdentity,
  SigillumRecording,
} from './types';
import { SIGILLUM_SCHEMA_VERSION, SDK_VERSION } from './types';
import type { CacheManager } from './CacheManager';
import { activeRecorders, claimCache, inUse } from './cacheOwnership';
import { RecordingLifecycle } from './recording/Lifecycle';
import { RecordingIdentity } from './recording/Identity';
import { CacheJournal, RecordingCache } from './recording/CacheJournal';
import { UploadQueue, prepared } from './recording/UploadQueue';
import { recoverRecordings } from './recording/Recovery';
import { checkCompatibility, isBrowser } from './compatibility';

/**
 * 默认配置
 */
const DEFAULT_OPTIONS: Partial<SessionRecorderOptions> = {
  enabled: true,
  maxDuration: 30 * 60 * 1000, // 30 分钟
  maxEvents: 50000,
  maxRetries: 3,
  uploadOnUnload: true,
  debug: false,
  cache: {
    enabled: true,
    saveInterval: 5000,
    maxItems: 10,
  },
  rrwebConfig: {
    recordMouseMove: true,
    mouseMoveInterval: 50,
    recordScroll: true,
    scrollInterval: 150,
    recordInput: true,
    recordMedia: true,
    recordCanvas: false,
    canvasFPS: 0,
    checkoutEveryNms: 5 * 60 * 1000, // 5 分钟
    inlineStylesheet: true,
    inlineImages: false,
    collectFonts: false,
    recordCrossOriginIframes: false,
    userTriggeredOnInput: false,
    privacy: {
      maskAllInputs: false,
      maskInputOptions: { password: true },
      ignoreClass: 'rr-ignore',
    },
  },
};

// ==================== rrweb 事件类型常量 ====================
// https://github.com/rrweb-io/rrweb/blob/master/packages/types/src/index.ts
const RRWEB_EVENT_TYPE = {
  DomContentLoaded: 0,
  Load: 1,
  FullSnapshot: 2,
  IncrementalSnapshot: 3,
  Meta: 4,
  Custom: 5,
  Plugin: 6,
} as const;

// IncrementalSource 子类型
const INCREMENTAL_SOURCE = {
  Mutation: 0,
  MouseMove: 1,
  MouseInteraction: 2,
  Scroll: 3,
  ViewportResize: 4,
  Input: 5,
  TouchMove: 6,
  MediaInteraction: 7,
  StyleSheetRule: 8,
  CanvasMutation: 9,
  Font: 10,
  Log: 11,
  Drag: 12,
  StyleDeclaration: 13,
  Selection: 14,
  AdoptedStyleSheet: 15,
} as const;

// MouseInteraction 子类型
const MOUSE_INTERACTION = {
  MouseUp: 0,
  MouseDown: 1,
  Click: 2,
  ContextMenu: 3,
  DblClick: 4,
  Focus: 5,
  Blur: 6,
  TouchStart: 7,
  TouchMove_Departed: 8,
  TouchEnd: 9,
  TouchCancel: 10,
} as const;

// PointerType（rrweb 以数字枚举发出，非字符串）
const POINTER_TYPE = {
  Mouse: 0,
  Pen: 1,
  Touch: 2,
} as const;

// rrweb can serialize a default value instead of the empty live value.
// Redact that fallback on serialized nodes before user processors and packFn.
// Leave the host controls and nonempty values from maskInputFn untouched.
function guardFormDefaults(
  all: boolean,
  masks: Record<string, boolean | undefined>,
  passwords: WeakSet<object>,
) {
  // rrweb's built-in "all" list omits these input types. In particular
  // the checkbox/radio observer copies values even when only checked changes.
  const extraTypes = new Set(['hidden', 'checkbox', 'radio', 'file', 'button', 'submit', 'reset', 'image']);

  function lookup(id: number): HTMLInputElement | null {
    try { return record.mirror?.getNode(id) as HTMLInputElement | null; }
    catch { return null; }
  }

  function needsFallback(field: HTMLInputElement | null, type: string): boolean {
    if (all && extraTypes.has(type)) return true;
    if (!field || !masks.password || !passwords.has(field)) return false;
    // A synchronous change event can beat rrweb's MutationObserver when a
    // password is revealed. Keep the original protection across that gap.
    return type !== 'password' && !field.hasAttribute('data-rr-is-password') &&
      (!all && !masks[type]);
  }

  function redact(recorded: Record<string, unknown>, key: string): void {
    const value = recorded[key];
    if (typeof value === 'string') recorded[key] = '*'.repeat(value.length);
  }

  function protectChange(id: number, data: Record<string, any>, key: string): void {
    if (typeof data[key] !== 'string') return;
    try {
      const field = lookup(id);
      if (!field) {
        if (all || masks.password) redact(data, key);
        return;
      }
      const type = field.type;
      if (type === 'password') passwords.add(field);
      if (needsFallback(field, type)) redact(data, key);
    } catch { redact(data, key); }
  }

  function process(root: any): void {
    const pending = [root];
    while (pending.length) {
      const node = pending.pop();
      if (!node) continue;
      const attrs = node.attributes;
      const tag = node.tagName;
      if (attrs && (tag === 'input' || tag === 'textarea')) {
        const type = 'data-rr-is-password' in attrs ? 'password' : String(attrs.type || 'text').toLowerCase();
        const field = lookup(node.id);
        if (field && type === 'password') passwords.add(field);
        try {
          if (tag === 'input' && needsFallback(field, type)) redact(attrs, 'value');
        } catch { redact(attrs, 'value'); }
        if (all || masks[tag] || (tag === 'input' && masks[type])) {
          if (attrs.value) {
            try { if (!field?.value) attrs.value = ''; }
            catch { attrs.value = ''; }
          }
          if (tag === 'textarea') {
            for (const child of node.childNodes ?? []) {
              if (typeof child.textContent === 'string') child.textContent = '';
            }
          }
        }
      }
      for (const child of node.childNodes ?? []) pending.push(child);
    }
  }

  return {
    name: 'sigillum/form-defaults',
    options: {},
    eventProcessor(event: EventWithTime) {
      if (event.type === RRWEB_EVENT_TYPE.FullSnapshot) process(event.data?.node);
      if (event.type !== RRWEB_EVENT_TYPE.IncrementalSnapshot) return event;
      if (event.data?.source === INCREMENTAL_SOURCE.Input) {
        protectChange(event.data.id, event.data, 'text');
      } else if (event.data?.source === INCREMENTAL_SOURCE.Mutation) {
        for (const addition of event.data.adds ?? []) process(addition.node);
        for (const change of event.data.attributes ?? []) {
          if (change.attributes) protectChange(change.id, change.attributes, 'value');
        }
      }
      return event;
    },
  };
}

// Optional host properties may be unavailable or throw in embedded browsers.
// Read them independently so a metadata failure cannot block a cache owner write.
function readOptional<T>(read: () => T, fallback: T): T {
  try { return read() ?? fallback; }
  catch { return fallback; }
}

function recordingEnvironment() {
  return {
    url: readOptional(() => window.location.href, ''),
    userAgent: readOptional(() => navigator.userAgent, ''),
    screenResolution: readOptional(() => `${window.screen.width}x${window.screen.height}`, ''),
    viewport: {
      width: readOptional(() => window.innerWidth, 0),
      height: readOptional(() => window.innerHeight, 0),
    },
  };
}

/**
 * SessionRecorder 类
 */
export class SessionRecorder {
  private options: SessionRecorderOptions;
  private readonly restricted: boolean;
  private access?: LocalGrant;
  private remainingNodes = 20000;
  private readonly revokeLocal = () => { this.destroy(); };
  private cacheManager: CacheManager | null = null;
  // Keep only node identities across pause/resume and new rrweb handles.
  // A form can toggle visibility while the observer is detached.
  private readonly passwordFields = new WeakSet<object>();
  private cacheAllowed?: boolean;
  private checkingEnabled = false;

  private readonly lifecycle = new RecordingLifecycle();
  private stopRecordingFn: (() => void) | null = null;
  private events: EventWithTime[] = [];
  private tags: TagInfo[] = [];
  private sessionId: string = '';
  private get status(): RecordingStatus { return this.lifecycle.status; }
  private get startTime(): number { return this.lifecycle.startTime; }
  private get endTime(): number { return this.lifecycle.endTime; }

  private cacheTimer: number | null = null;
  private maxDurationTimer: number | null = null;
  private unloadHandler: ((e: PageTransitionEvent) => void) | null = null;
  private visibilityHandler: (() => void) | null = null;

  /** 是否因不兼容而禁用 */
  private get disabled(): boolean { return this.lifecycle.disabled; }

  // ========== 元数据 ==========
  private readonly identity = new RecordingIdentity();
  private get metadata(): SessionMetadata | null { return this.identity.metadata; }
  private deferredRecovery = false;
  private readonly switchingWrites = new Set<Promise<void>>();


  // ========== 路由追踪 ==========
  private routeChanges: RouteChange[] = [];
  private currentUrl: string = '';
  private popstateHandler: (() => void) | null = null;
  private routeUnsubscribers: Array<() => void> = [];

  // ========== 行为统计 ==========
  private clickCount: number = 0;
  private touchClickCount: number = 0;
  private inputCount: number = 0;
  private scrollCount: number = 0;
  private selectionCount: number = 0;

  // ========== 分段上传 ==========
  private chunkTimer: number | null = null;
  private chunkRetry: ReturnType<typeof setTimeout> | null = null;
  private uploads = new UploadQueue();
  private journal = new CacheJournal();
  private reportingConflict = false;
  private get cacheWrite(): Promise<void> | null { return this.journal.writing; }
  // 上传和缓存均以会话开始时的绝对下标计数，不受内存裁剪影响。
  // 内存中的 this.events 是一个从 eventBaseOffset 开始的滑动窗口：
  //   RAM 下标 = 绝对下标 - eventBaseOffset
  private get lastCachedEventIndex(): number { return this.journal.reserved; }
  /** 已确认写入 IndexedDB 的绝对事件数（saveChunk 成功后推进，用于安全裁剪） */
  private get lastCachedConfirmedIndex(): number { return this.journal.cached; }
  /** 已从内存 events 头部裁剪掉的事件数（累积绝对偏移） */
  private eventBaseOffset: number = 0;

  /** 统一上传回调（从 onUpload / onChunkUpload 解析而来） */
  private uploadFn: ((chunk: RecordingChunk) => Promise<UploadResult>) | null = null;

  constructor(options: SessionRecorderOptions & { webAccess?: WebAccess }) {
    initializeOwners(this);
    // Only direct instances can opt in. Never let a failed permission read
    // fall back to the legacy recorder, its cache recovery or custom plugins.
    this.restricted = 'webAccess' in options;
    if (this.restricted) {
      this.options = { enabled: false, cache: { enabled: false } };
      try {
        const access = readWebAccess(Object.getOwnPropertyDescriptor(options, 'webAccess')?.value);
        if (!access || !isBrowser() || !checkCompatibility().supported) return;
        const enabled = options.enabled;
        if (enabled !== undefined && enabled !== true && typeof enabled !== 'function') return;
        const maxEvents = options.maxEvents ?? 60, maxDuration = options.maxDuration ?? 1800000;
        if (!Number.isSafeInteger(maxEvents) || maxEvents <= 0 ||
            !Number.isSafeInteger(maxDuration) || maxDuration <= 0) return;
        this.access = access;
        access.signal.addEventListener('abort', this.revokeLocal, { once: true });
        if (access.signal.aborted || this.disabled) { this.destroy(); return; }
        this.options = {
          enabled: typeof enabled === 'function'
            ? () => enabled() === true && !this.disabled && !access.signal.aborted : true,
          cache: { enabled: false }, uploadOnUnload: false,
          maxEvents: Math.min(maxEvents, 60), maxDuration: Math.min(maxDuration, 1800000),
          rrwebConfig: {
            inlineStylesheet: false, recordMouseMove: false, recordCanvas: false,
            privacy: { maskTextSelector: '*', maskAllInputs: true,
              blockSelector: 'script,style,iframe,object,embed,canvas,input,textarea,select,[contenteditable]' },
          },
        };
      } catch { this.destroy(); }
      return;
    }
    this.options = { ...DEFAULT_OPTIONS, ...options };

    // 解析统一上传回调
    if (options.onUpload) {
      this.uploadFn = options.onUpload;
      if (options.onChunkUpload) {
        console.warn(
          '[sigillum-js] Both onUpload and onChunkUpload are provided. ' +
          'onChunkUpload is deprecated — onUpload will be used. ' +
          'Please remove onChunkUpload.'
        );
      }
    } else if (options.onChunkUpload) {
      console.warn(
        '[sigillum-js] onChunkUpload is deprecated. ' +
        'Please migrate to the unified onUpload callback, which uses the same signature. ' +
        'onChunkUpload will be removed in the next major version.'
      );
      this.uploadFn = options.onChunkUpload;
    }

    // 检查浏览器环境
    if (!isBrowser()) {
      this.lifecycle.disabled = true;
      return;
    }

    // 检查兼容性
    const compatibility = checkCompatibility();
    if (!compatibility.supported) {
      this.lifecycle.disabled = true;
      try {
        this.options.onUnsupported?.(compatibility.reason || 'Browser not supported');
      } catch {
        // 静默处理
      }
      this.log('Browser not supported:', compatibility.reason);
      return;
    }

    if (this.options.cache?.enabled === false) return;
    if (typeof this.options.enabled !== 'function') {
      this.configureCache(this.options.enabled !== false);
    } else if (this.uploadFn) {
      // Preserve automatic recovery without calling application code inside
      // the constructor or sampling twice when start/identify runs immediately.
      void Promise.resolve().then(() => {
        if (this.cacheAllowed === undefined && !this.disabled) this.isEnabled();
      }).catch(error => this.emitError(error));
    }
  }

  private configureCache(allowed: boolean): void {
    const previous = this.cacheAllowed;
    this.cacheAllowed = allowed;
    if (!allowed || this.disabled || this.options.cache?.enabled === false) return;
    if (this.cacheManager && previous !== false) return;
    this.cacheManager ??= new RecordingCache(this.options.cache?.maxItems, this.options.cache?.maxAge);
    void this.recoverCachedRecordings().catch(() => {});
  }

  private canRecover(): boolean {
    return !this.disabled && this.cacheAllowed !== false;
  }

  /**
   * 日志输出
   */
  private log(...args: any[]): void {
    if (this.options.debug) {
      console.log('[SessionRecorder]', ...args);
    }
  }

  /**
   * 更新录制状态并触发回调
   */
  private setStatus(newStatus: RecordingStatus, beforeNotify?: () => boolean): void {
    const prevStatus = this.status;
    if (!this.lifecycle.transition(newStatus)) return;
    if ((newStatus === 'recording' || newStatus === 'paused') && this.cacheManager) {
      this.uploads.lease ??= claimCache(this.sessionId);
    }
    if (newStatus === 'idle' || newStatus === 'stopped') {
      this.releaseCache();
    }
    if (beforeNotify && !beforeNotify()) return;
    try {
      this.options.onStatusChange?.(newStatus, prevStatus);
    } catch (err) {
      this.log('Error in onStatusChange callback:', err);
    }
  }

  /**
   * 安全触发错误回调
   */
  private emitError(error: unknown): void {
    const err = diagnosticError(error);
    try {
      this.options.onError?.(err);
    } catch (callbackErr) {
      this.log('Error in onError callback:', callbackErr);
    }
  }

  /**
   * 检查是否启用
   */
  private isEnabled(): boolean {
    if (this.disabled || (this.restricted && (!this.access || this.access.signal.aborted))) return false;

    const enabled = this.options.enabled;
    if (typeof enabled !== 'function') return enabled !== false;
    if (this.checkingEnabled) return false;
    this.checkingEnabled = true;
    let allowed = false;
    try {
      const result: unknown = enabled();
      if (result && typeof (result as { then?: unknown }).then === 'function') {
        void Promise.resolve(result).catch(() => {});
      }
      allowed = result === true && !this.disabled;
    } catch (error) {
      this.log('Error in enabled function:', error);
    } finally {
      this.checkingEnabled = false;
    }
    this.configureCache(allowed);
    return allowed;
  }

  /**
   * 生成会话 ID
   */
  private generateSessionId(): string {
    return `${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
  }

  // ==================== 元数据采集 ====================

  /**
   * 自动采集会话元数据
   */
  private collectMetadata(): SessionMetadata {
    const nav = readOptional(() => navigator as any, undefined);
    const conn = readOptional(() => nav.connection || nav.mozConnection || nav.webkitConnection, undefined);

    return {
      title: readOptional(() => document.title, ''),
      referrer: readOptional(() => document.referrer, ''),
      language: readOptional(() => navigator.language, ''),
      timezone: readOptional(() => Intl.DateTimeFormat().resolvedOptions().timeZone, ''),
      connectionType: readOptional(() => conn?.type || 'unknown', 'unknown'),
      connectionEffectiveType: readOptional(() => conn?.effectiveType || 'unknown', 'unknown'),
      deviceMemory: readOptional(() => nav.deviceMemory || 0, 0),
      hardwareConcurrency: readOptional(() => navigator.hardwareConcurrency || 0, 0),
      touchSupport: readOptional(() => 'ontouchstart' in window || navigator.maxTouchPoints > 0, false),
      devicePixelRatio: readOptional(() => window.devicePixelRatio || 1, 1),
    };
  }

  // ==================== SPA 路由追踪 ====================

  /**
   * 开始监听路由变化
   */
  private startRouteTracking(): void {
    this.currentUrl = readOptional(() => window.location.href, '');

    const observe = () => {
      try { this.onRouteChange(window.location.href); } catch { /* isolate diagnostics */ }
    };
    this.popstateHandler = observe;
    window.addEventListener('popstate', observe);
    this.routeUnsubscribers = [
      observeHistory('pushState', observe),
      observeHistory('replaceState', observe),
    ];
  }

  /**
   * 路由变化处理
   */
  private onRouteChange(newUrl: string): void {
    if (newUrl === this.currentUrl) return;

    const change: RouteChange = {
      from: this.currentUrl,
      to: newUrl,
      timestamp: Date.now(),
    };

    this.routeChanges.push(change);
    this.currentUrl = newUrl;

    // 同时作为 tag 记录，方便回放时定位
    try {
      record.addCustomEvent('sigillum-route-change', { ...change });
    } catch {
      // 静默处理
    }

    this.log('Route changed:', change.from, '->', change.to);
  }

  /**
   * 停止路由追踪
   */
  private stopRouteTracking(): void {
    if (this.popstateHandler) {
      window.removeEventListener('popstate', this.popstateHandler);
      this.popstateHandler = null;
    }

    for (const unsubscribe of this.routeUnsubscribers) unsubscribe();
    this.routeUnsubscribers = [];
  }

  // ==================== 行为统计 ====================

  /**
   * 分析事件并更新行为统计
   */
  private analyzeEvent(event: EventWithTime): void {
    if (event.type !== RRWEB_EVENT_TYPE.IncrementalSnapshot) return;

    const source = event.data?.source;

    switch (source) {
      case INCREMENTAL_SOURCE.MouseInteraction:
        if (
          event.data?.type === MOUSE_INTERACTION.Click ||
          event.data?.type === MOUSE_INTERACTION.DblClick
        ) {
          this.clickCount++;
          // rrweb 2.0+ 在交互事件上附带 pointerType（数字枚举：Mouse=0/Pen=1/Touch=2）
          if (event.data?.pointerType === POINTER_TYPE.Touch) {
            this.touchClickCount++;
          }
        }
        break;
      case INCREMENTAL_SOURCE.Input:
        this.inputCount++;
        break;
      case INCREMENTAL_SOURCE.Scroll:
        this.scrollCount++;
        break;
      case INCREMENTAL_SOURCE.Selection:
        this.selectionCount++;
        break;
    }
  }

  /**
   * 生成录制行为摘要
   */
  private buildSummary(): RecordingSummary {
    const visitedUrls = new Set<string>();
    visitedUrls.add(this.currentUrl);
    for (const rc of this.routeChanges) {
      visitedUrls.add(rc.from);
      visitedUrls.add(rc.to);
    }

    return {
      // 累积总数（含已裁剪出内存的已上传事件），与 clickCount 等累积计数语义一致
      totalEvents: this.eventBaseOffset + this.events.length,
      clickCount: this.clickCount,
      touchClickCount: this.touchClickCount,
      selectionCount: this.selectionCount,
      inputCount: this.inputCount,
      scrollCount: this.scrollCount,
      routeChangeCount: this.routeChanges.length,
      routeChanges: this.getRouteChanges(),
      tagCount: this.tags.length,
      duration: this.lifecycle.duration(),
      visitedUrls: Array.from(visitedUrls),
    };
  }

  // ==================== 分段上传 ====================

  /**
   * 启动分段上传定时器
   */
  private startChunkTimer(): void {
    const config = this.options.chunkedUpload;
    if (!config?.enabled || !this.uploadFn) return;

    const interval = config.interval ?? 60000;

    const emitter = this.lifecycle.emitter;
    this.chunkTimer = setInterval(() => {
      if (emitter !== this.lifecycle.emitter || this.uploads.active) return;
      this.uploadChunk(false).then(success => {
        if (emitter !== this.lifecycle.emitter || this.status !== 'recording') return;
        if (success) {
          this.clearChunkRetry();
        } else if (this.chunkRetry === null) {
          this.chunkRetry = setTimeout(() => {
            this.chunkRetry = null;
            if (emitter === this.lifecycle.emitter && this.status === 'recording') {
              this.uploadChunk(false).catch(err => this.log('Chunk retry error:', err));
            }
          }, 5000);
        }
      }).catch((err) => this.log('Chunk timer error:', err));
    }, interval) as unknown as number;

    this.log('Chunked upload enabled, interval:', interval);
  }

  // A stop can finish after the next start. Capture the old session before
  // awaiting its outstanding upload or notifying the host of a status change.
  private async uploadChunk(isFinal: boolean): Promise<boolean> {
    if (!this.uploadFn) return false;
    const queue = this.uploads;
    return queue.enqueue({
      sessionId: this.sessionId, startTime: this.startTime, endTime: Date.now(), isFinal,
      tags: [...this.tags], summary: this.buildSummary(), metadata: this.metadata || undefined,
      offset: this.eventBaseOffset, events: this.events,
    }, {
      ...this.transport(),
      disabled: () => this.disabled,
      revision: () => this.identity.revision,
      checkpoint: () => {
        if (queue !== this.uploads || this.status === 'stopped') return;
        this.trimUploadedEvents();
        if (this.journal.cached || this.cacheWrite) this.saveToCache();
      },
    });
  }

  private transport() {
    return {
      options: this.options,
      send: (chunk: RecordingChunk) => this.uploadFn!(chunk),
      error: (error: unknown) => this.emitError(error),
    };
  }

  /**
   * 分段上传成功后，从内存 events 头部裁剪掉「已上传且已确认落盘」的前缀。
   *
   * 只裁剪 min(已上传绝对数, 已确认缓存绝对数) 之前的事件，保证：
   *  - 被裁剪的事件都已在 IndexedDB 中 → 崩溃恢复重建的事件流无断层；
   *  - 尚未确认落盘的已上传事件继续留在内存，等下次 saveToCache 落盘后再裁剪。
   *
   * lastChunkEventIndex / lastCachedEventIndex 保持为累积绝对下标不变，
   * 只推进 eventBaseOffset 并 splice 内存数组，因此崩溃恢复逻辑无需改动。
   */
  private trimUploadedEvents(): void {
    if (this.options.chunkedUpload?.trimEventsAfterUpload === false) return;

    // 未启用缓存时，已上传即可安全裁剪（无需为恢复保留）；
    // 启用缓存时，必须等事件确认写入 IndexedDB 后才能裁剪。
    const cacheActive = !!this.cacheManager && !this.journal.stopped;
    const trimAbs = cacheActive
      ? Math.min(this.uploads.confirmed, this.lastCachedConfirmedIndex)
      : this.uploads.confirmed;

    const trimCount = trimAbs - this.eventBaseOffset;
    if (trimCount <= 0) return;

    this.events.splice(0, trimCount);
    this.eventBaseOffset = trimAbs;
  }

  // ==================== rrweb 配置构建 ====================

  /**
   * 构建 rrweb record() 的完整配置
   */
  private buildRrwebOptions(emitter: symbol): Record<string, any> {
    const rrwebConfig = this.options.rrwebConfig || {};
    const privacy = rrwebConfig.privacy || {};
    const maskInputOptions = { ...privacy.maskInputOptions };
    maskInputOptions.password ??= true;

    const options: Record<string, any> = {
      emit: (event: EventWithTime) => {
        if (emitter !== this.lifecycle.emitter) return;
        try {
          this.events.push(event);
          this.analyzeEvent(event);

          // 事件数量上限保护
          const maxEvents = this.options.maxEvents ?? 50000;
          if (this.events.length >= maxEvents) {
            this.log(`Max events (${maxEvents}) reached, stopping recording`);
            this.stop().catch((err) => this.log('Error stopping after maxEvents:', err));
            return;
          }

          this.options.onEventEmit?.(copyChunk(event), this.events.length);
        } catch (err) {
          this.log('Error in emit callback:', err);
        }
      },

      // 快照配置
      checkoutEveryNms: rrwebConfig.checkoutEveryNms ?? 5 * 60 * 1000,
      checkoutEveryNth: rrwebConfig.checkoutEveryNth,

      // Canvas
      recordCanvas: rrwebConfig.recordCanvas || false,

      // 采样策略
      sampling: {
        mousemove: rrwebConfig.recordMouseMove !== false
          ? rrwebConfig.mouseMoveInterval ?? 50
          : false,
        scroll: rrwebConfig.recordScroll !== false
          ? rrwebConfig.scrollInterval ?? 150
          : 150,
        input: rrwebConfig.recordInput !== false ? 'last' : undefined,
        media: rrwebConfig.recordMedia !== false ? 800 : undefined,
        canvas: rrwebConfig.canvasFPS || 0,
      },

      // ========== 隐私保护（完整透传）==========
      blockClass: privacy.blockClass,
      blockSelector: privacy.blockSelector,
      maskTextClass: privacy.maskTextClass,
      maskTextSelector: privacy.maskTextSelector,
      maskTextFn: privacy.maskTextFn,
      maskAllInputs: privacy.maskAllInputs,
      maskInputOptions,
      maskInputFn: privacy.maskInputFn,
      ignoreClass: privacy.ignoreClass || 'rr-ignore',
      ignoreSelector: privacy.ignoreSelector,

      // ========== DOM 精简 ==========
      slimDOMOptions: rrwebConfig.slimDOMOptions,

      // ========== 资源内联 ==========
      inlineStylesheet: rrwebConfig.inlineStylesheet !== false,
      inlineImages: rrwebConfig.inlineImages || false,
      collectFonts: rrwebConfig.collectFonts || false,

      // ========== iframe ==========
      recordCrossOriginIframes: rrwebConfig.recordCrossOriginIframes || false,
      keepIframeSrcFn: rrwebConfig.keepIframeSrcFn,

      // ========== 数据压缩 ==========
      packFn: rrwebConfig.packFn,

      // ========== 插件 ==========
      plugins: [
        guardFormDefaults(privacy.maskAllInputs === true, maskInputOptions, this.passwordFields),
        ...(rrwebConfig.plugins ?? []),
      ],

      // ========== canvas 快照导出 ==========
      dataURLOptions: rrwebConfig.dataURLOptions,

      // ========== 录制时机 ==========
      recordAfter: rrwebConfig.recordAfter,

      // ========== 错误处理（默认转发到 onError，避免静默崩溃）==========
      errorHandler: rrwebConfig.errorHandler ?? ((error: unknown) => {
        this.emitError(error);
        return true;
      }),

      // ========== 其他 ==========
      userTriggeredOnInput: rrwebConfig.userTriggeredOnInput || false,
      ignoreCSSAttributes: rrwebConfig.ignoreCSSAttributes,
    };

    // 清理 undefined 值，避免覆盖 rrweb 的默认值
    Object.keys(options).forEach(key => {
      if (options[key] === undefined) {
        delete options[key];
      }
    });

    return options;
  }

  // ==================== 录制生命周期 ====================

  private beginSession(): void {
    forgetAutoStop(this);
    const requested = this.status === 'idle' ? this.sessionId : '';
    this.resetState();
    const custom = requested && !inUse(requested);
    this.sessionId = custom ? requested : this.generateSessionId();
    if (custom && this.cacheManager instanceof RecordingCache) {
      this.uploads.lease = this.cacheManager.claim(this.sessionId);
    }
    this.lifecycle.startClock();
    this.identity.begin(this.restricted ? null : this.collectMetadata());
  }

  /**
   * 开始录制
   */
  start(): void {
    if (!this.isEnabled()) {
      this.log('Recording disabled');
      return;
    }

    if (this.lifecycle.emitter || this.status === 'recording') {
      this.log('Already recording');
      return;
    }

    const active = activeRecorders();
    if (active.has(record)) {
      if (this.reportingConflict) return;
      this.reportingConflict = true;
      try {
        this.emitError(new Error('Another recorder is using this rrweb instance'));
      } finally {
        this.reportingConflict = false;
      }
      return;
    }
    const resuming = this.status === 'paused';

    // 如果是暂停状态，不重新初始化；否则清空上一次的数据
    if (!resuming) {
      this.beginSession();
    } else {
      this.lifecycle.resumeClock();
    }

    // An object token can acquire a new identity in a reactive wrapper.
    const emitter = Symbol();
    active.add(record);
    let released = false;
    const release = () => {
      if (!released) active.delete(record);
      released = true;
    };
    // rrweb processors run inside record(), before the stop handle exists.
    // Apply their controls before assigning any pending events to an owner.
    const applyControls = this.lifecycle.beginSetup();
    try {
      this.lifecycle.emitter = emitter;
      const rrwebOptions = this.buildRrwebOptions(emitter);

      // rrweb can emit synchronously before it returns its cleanup handle.
      // Deliver those events with a usable handle and an active cache lease.
      const emit = rrwebOptions.emit as (event: EventWithTime) => void;
      // rrweb sampling controls frequency, but an omitted sampling option
      // still emits events. Filter before any user packer makes them opaque.
      const config = this.options.rrwebConfig;
      const excluded = new Set<number>();
      if (config?.recordInput === false) excluded.add(INCREMENTAL_SOURCE.Input);
      if (config?.recordScroll === false) excluded.add(INCREMENTAL_SOURCE.Scroll);
      if (config?.recordMedia === false) excluded.add(INCREMENTAL_SOURCE.MediaInteraction);
      const skip = (event: EventWithTime) =>
        event?.type === RRWEB_EVENT_TYPE.IncrementalSnapshot && excluded.has(event.data?.source);
      const skipped = {};
      const externalEvents = !!config?.plugins?.length || !!config?.packFn;
      const pack = rrwebOptions.packFn;
      if (excluded.size && pack) {
        rrwebOptions.packFn = (event: EventWithTime) => skip(event) ? skipped : pack(event);
      }
      let initial: EventWithTime[] | null = [];
      rrwebOptions.emit = (event: EventWithTime) => {
        if (this.lifecycle.emitter !== emitter) return;
        if (excluded.size && (pack ? event === skipped : skip(event))) return;
        if (this.restricted) {
          if (!this.access || this.access.signal.aborted || (initial?.length ?? 0) >= 60) return;
          const projected = projectWebEvent(event, this.remainingNodes);
          if (!projected || this.lifecycle.emitter !== emitter || this.access.signal.aborted) return;
          this.remainingNodes -= projected.nodes;
          event = projected.event;
        }
        // rrweb may be passing through an object owned by an application,
        // a plugin, or a packer. Snapshot at emission, including startup.
        if (externalEvents || event?.type === RRWEB_EVENT_TYPE.Custom || event?.type === RRWEB_EVENT_TYPE.Plugin) {
          try { event = copyChunk(event); }
          catch (error) { this.emitError(error); return; }
          if (this.lifecycle.emitter !== emitter) return;
        }
        if (initial) initial.push(event);
        else emit(event);
      };
      const stop = record(rrwebOptions) as (() => void) | undefined;
      if (typeof stop !== 'function') throw new Error('rrweb did not return a recording handle');
      const finish = () => {
        try { stop(); } finally { release(); }
      };
      if (this.lifecycle.emitter !== emitter) {
        finish();
        return;
      }
      this.stopRecordingFn = finish;
      const buffered = initial;
      this.setStatus('recording', () => {
        // A callback can identify the user, add a tag or cause DOM events.
        // Append those behind the snapshot rrweb already delivered.
        try {
          applyControls();
          for (const event of buffered) {
            if (this.lifecycle.emitter !== emitter) return false;
            emit(event);
          }
          return this.lifecycle.emitter === emitter;
        } finally {
          initial = null;
        }
      });
      if (this.lifecycle.emitter !== emitter) return;
      this.log('Started recording, sessionId:', this.sessionId);

      // 启动路由追踪
      if (!this.restricted) this.startRouteTracking();

      // 启动缓存定时器
      this.startCacheTimer();

      // 启动分段上传定时器
      this.startChunkTimer();

      // 设置最大录制时长（resume 时扣除已录制的时间）
      if (this.options.maxDuration) {
        const elapsed = this.startTime > 0 ? Date.now() - this.startTime : 0;
        const remaining = Math.max(0, this.options.maxDuration - elapsed);
        if (remaining <= 0) {
          this.log('Max duration already exceeded, stopping');
          this.stop().catch((err) => this.log('Error stopping after maxDuration:', err));
        } else {
          this.maxDurationTimer = setTimeout(() => {
            if (this.status === 'recording') {
              this.log('Max duration reached, stopping');
              this.stop().catch((err) => this.log('Error stopping after maxDuration:', err));
            }
          }, remaining) as unknown as number;
        }
      }

      if (this.lifecycle.emitter !== emitter) return;

      // 注册页面卸载处理（先清理旧的，防止 pause/resume 泄漏监听器）
      if (this.options.uploadOnUnload !== false) {
        this.unregisterUnloadHandler();
        this.registerUnloadHandler();
      }
    } catch (error) {
      if (this.lifecycle.emitter !== emitter) {
        release();
        return;
      }
      this.lifecycle.emitter = null;
      const stop = this.stopRecordingFn;
      if (!stop) release();
      this.stopRecordingFn = null;
      try { stop?.(); } catch { /* preserve the startup error */ }
      this.clearTimers();
      this.stopRouteTracking();
      this.unregisterUnloadHandler();
      this.log('Failed to start recording:', error);
      if (resuming) {
        this.lifecycle.pauseClock();
        this.setStatus('paused');
      } else {
        this.identity.rollback();
        this.setStatus('idle');
      }
      applyControls();
      this.emitError(error);
    } finally {
      // A synchronous destroy can end setup before setStatus runs.
      applyControls();
    }
  }

  /**
   * 停止录制
   * 停止后数据保留在内存中，可通过 exportRecording() 导出
   * 下次 start() 或手动 clearRecording() 时清空
   */
  stop(): Promise<void> {
    const controls = this.lifecycle.controls;
    if (controls) {
      return new Promise<void>((resolve, reject) => {
        controls.push(() => { this.finishSession(false).then(resolve, reject); });
      });
    }
    return this.finishSession(false);
  }

  private detachRecording(): boolean {
    if (this.restricted) return this.detachRestrictedRecording();
    if (this.lifecycle.detaching) return false;
    // Detach before calling external code. Cleanup can fail, switch owners
    // or destroy this instance synchronously.
    this.lifecycle.emitter = null;
    const stop = this.stopRecordingFn;
    this.stopRecordingFn = null;
    this.lifecycle.detaching = true;
    try { stop?.(); }
    catch (error) { this.emitError(error); }
    finally { this.lifecycle.detaching = false; }
    return !this.disabled;
  }

  private detachRestrictedRecording(): boolean {
    // The stop callback can reenter pause/stop or trigger revocation.
    // Detach both handles first. Never overwrite a terminal reset afterwards.
    if (this.status === 'recording' && !this.lifecycle.emitter) return false;
    this.lifecycle.emitter = null;
    const stop = this.stopRecordingFn;
    this.stopRecordingFn = null;
    try { stop?.(); }
    catch { this.destroy(); return false; }
    if (!this.access || this.access.signal.aborted) {
      this.destroy();
      return false;
    }
    return true;
  }

  private async finishSession(switching: boolean): Promise<void> {
    if (!this.lifecycle.live) {
      return;
    }

    // A new credential selected by cleanup must never receive this tail.
    const owner = this.identity.revision;
    if (!this.detachRecording()) return;
    if (owner !== this.identity.revision) switching = true;

    // 清理定时器，标记缓存停止（防止 in-flight saveChunk 产生幽灵缓存）
    this.clearTimers();
    this.journal.stopped = true;

    // 停止路由追踪
    this.stopRouteTracking();

    // 移除卸载处理
    this.unregisterUnloadHandler();

    this.lifecycle.stopClock();
    const stoppedSession = this.sessionId;
    const cache = this.cacheManager;
    const journal = this.journal;
    const writing = journal.writing;
    const closing = this.uploads;
    closing.closing = true;
    // An in-flight identity write can invalidate an anonymous prefix.
    const cachedAtStop = writing && !journal.cachedUser && this.metadata?.user
      ? this.eventBaseOffset : Math.max(this.eventBaseOffset, journal.cached);
    // Capture before status callbacks can restart the recorder. A previous write
    // may still commit or fail while the closing upload is in flight.
    const tail = cache && this.eventBaseOffset + this.events.length > 0
      ? this.cacheChunk(journal.next, this.events.slice(cachedAtStop - this.eventBaseOffset))
      : null;
    const finalUpload = !switching && this.uploadFn && (this.events.length > 0 || this.uploads.index > 0)
      ? this.uploadChunk(true) : null;
    this.setStatus('stopped');

    try {
      let uploadSuccess = false;
      if (finalUpload) {
        uploadSuccess = await finalUpload;
        this.log(uploadSuccess ? 'Stopped recording, upload complete' : 'Stopped recording, final upload failed — cache preserved');
      } else {
        this.log('Stopped recording, data retained for export');
        uploadSuccess = !switching;
      }

      if (cache && (!closing.lease || await closing.lease.ready)) {
        await journal.settle(cache, stoppedSession, uploadSuccess, tail, cachedAtStop, closing,
          () => switching || (!this.disabled && !closing.cancelled));
      }
    } catch (error) {
      this.log('Error during stop upload phase:', error);
      if (!this.disabled) this.emitError(error);
    } finally {
      if (writing) await writing;
      closing.lease?.release();
    }
  }

  /**
   * 暂停录制（不上传）
   */
  pause(): void {
    if (this.lifecycle.controls) {
      this.lifecycle.controls.push(() => this.pause());
      return;
    }
    if (this.status !== 'recording') {
      return;
    }

    const owner = this.identity.revision;
    if (!this.detachRecording()) return;
    if (owner !== this.identity.revision) {
      const next = this.identity.pending;
      this.closeForSwitch();
      if (this.disabled || this.getStatus() !== 'stopped' || this.identity.pending !== next) return;
      this.beginSession();
    }
    this.clearTimers();
    this.stopRouteTracking();
    this.unregisterUnloadHandler();
    this.lifecycle.pauseClock();
    this.setStatus('paused');
    this.log('Paused recording');
  }

  /**
   * 恢复录制
   */
  resume(): void {
    if (this.status !== 'paused') {
      return;
    }

    this.log('Resuming recording');
    this.start();
  }

  /**
   * 启动缓存定时器
   */
  private startCacheTimer(): void {
    if (!this.cacheManager || this.options.cache?.enabled === false) {
      return;
    }

    const interval = this.options.cache?.saveInterval ?? 5000;

    this.cacheTimer = setInterval(() => {
      this.saveToCache();
    }, interval) as unknown as number;
  }

  private cacheChunk(cacheChunkIndex: number, events: EventWithTime[]) {
    return {
      recoveryGuard: this.journal.guardFor(this.sessionId),
      sessionId: this.sessionId,
      cacheChunkIndex,
      events,
      tags: [...this.tags],
      startTime: this.startTime,
      ...recordingEnvironment(),
      updatedAt: Date.now(),
      lastChunkEventIndex: this.uploads.confirmed,
      chunkIndex: this.uploads.index,
      metadata: this.metadata || undefined,
    };
  }

  private cacheWriter() {
    const journal = this.journal;
    return {
      makeRow: (index: number, events: EventWithTime[]) => this.cacheChunk(index, events),
      current: () => journal === this.journal,
      trim: () => this.trimUploadedEvents(),
      flush: () => this.saveToCache(),
      offset: () => this.eventBaseOffset,
      error: (error: unknown) => { if (!this.disabled) this.emitError(error); },
    };
  }

  private saveToCache(): void {
    if (!this.cacheManager || this.journal.stopped) return;
    this.journal.save(this.cacheManager, this.cacheWriter(), this.events, this.uploads.confirmed, this.uploads.lease);
  }

  private persistOwner(): void {
    if (this.cacheManager && this.lastCachedEventIndex) this.journal.bind(this.cacheManager, this.cacheWriter());
  }

  /**
   * 恢复缓存的录制
   * 按缓存块顺序合并事件，保留同一毫秒内的多次操作，跳过已确认部分后分段上传
   */
  private async recoverCachedRecordings(): Promise<void> {
    if (!this.cacheManager || !this.canRecover() || !this.uploadFn) return;
    await recoverRecordings(this.cacheManager, {
      ...this.transport(),
      identity: this.identity,
      maxAge: this.options.cache?.maxAge,
      allowed: () => this.canRecover(),
      defer: () => { this.deferredRecovery = true; },
      log: (...args) => this.log(...args),
    });
  }

  /**
   * 清理定时器
   */
  private clearChunkRetry(): void {
    if (this.chunkRetry !== null) clearTimeout(this.chunkRetry);
    this.chunkRetry = null;
  }

  private clearTimers(): void {
    this.clearChunkRetry();
    if (this.cacheTimer) {
      clearInterval(this.cacheTimer);
      this.cacheTimer = null;
    }
    if (this.maxDurationTimer) {
      clearTimeout(this.maxDurationTimer);
      this.maxDurationTimer = null;
    }
    if (this.chunkTimer) {
      clearInterval(this.chunkTimer);
      this.chunkTimer = null;
    }
  }

  /**
   * 使用 pagehide 替代 beforeunload：移动端 WebView 更可靠，且不阻止 bfcache
   */
  private registerUnloadHandler(): void {
    const emitter = this.lifecycle.emitter;
    this.unloadHandler = () => {
      if (emitter !== this.lifecycle.emitter || this.status !== 'recording' || this.events.length === 0) return;

      // 优先使用 sendBeacon 投递未上传数据
      const url = this.options.beaconUrl;
      const sendBeacon = url ? readOptional(() => navigator.sendBeacon, undefined) : undefined;
      if (emitter !== this.lifecycle.emitter) return;
      if (url && typeof sendBeacon === 'function') {
        try {
          const events = this.events.slice(this.uploads.confirmed - this.eventBaseOffset);
          if (!events.length) return;
          const timestamp = Date.now();
          const beacon = {
            sessionId: this.sessionId, events,
            metadata: this.metadata || undefined, summary: this.buildSummary(), timestamp,
          };
          let payload: Record<string, unknown> = beacon;
          if (this.options.beforeUpload) {
            const processed = prepared(this.options.beforeUpload(copyChunk({
              ...beacon, chunkIndex: this.uploads.index, isFinal: true,
              startTime: this.startTime, endTime: timestamp, tags: this.tags,
            })));
            // The hook sees a complete chunk. Keep the beacon's wire shape
            // without merging any raw fields back into the processed result.
            const body: Record<string, unknown> = { ...processed };
            for (const key of ['chunkIndex', 'isFinal', 'startTime', 'endTime', 'tags']) delete body[key];
            payload = body;
          }
          const body = new Blob([JSON.stringify(payload)], { type: 'application/json' });
          if (emitter !== this.lifecycle.emitter) return;
          const sent = Reflect.apply(sendBeacon, navigator, [url, body]);
          if (sent) {
            this.log('Page hide, sent via sendBeacon');
            return;
          }
        } catch {
          // sendBeacon 失败，降级到缓存
        }
      }

      if (emitter !== this.lifecycle.emitter) return;
      this.saveToCache();
      this.log('Page hide, saved to cache');
    };

    window.addEventListener('pagehide', this.unloadHandler);

    if (this.options.saveOnVisibilityHidden === true) {
      this.visibilityHandler = () => {
        const hidden = readOptional(() => document.visibilityState === 'hidden', false);
        if (emitter === this.lifecycle.emitter && hidden && this.status === 'recording' && this.events.length > 0) {
          this.saveToCache();
          this.log('Visibility hidden, saved to cache');
        }
      };
      document.addEventListener('visibilitychange', this.visibilityHandler);
    }
  }

  /**
   * 移除卸载处理
   */
  private unregisterUnloadHandler(): void {
    if (this.unloadHandler) {
      window.removeEventListener('pagehide', this.unloadHandler);
      this.unloadHandler = null;
    }
    if (this.visibilityHandler) {
      document.removeEventListener('visibilitychange', this.visibilityHandler);
      this.visibilityHandler = null;
    }
  }

  private resumeRecovery(): void {
    if (this.disabled || !this.deferredRecovery || this.switchingWrites.size || this.identity.current === undefined) return;
    this.deferredRecovery = false;
    void this.recoverCachedRecordings().catch(() => {});
  }

  // Register before notifying status listeners: destroy() can run inside
  // that notification. Only wait for local writes, never start an upload here.
  private closeForSwitch(): void {
    let finish!: () => void;
    const writing = new Promise<void>(resolve => { finish = resolve; });
    this.switchingWrites.add(writing);
    this.deferredRecovery = true;
    void this.finishSession(true).catch(error => {
      if (!this.disabled) this.emitError(error);
    }).finally(() => {
      this.switchingWrites.delete(writing);
      finish();
      this.resumeRecovery();
    });
  }

  private releaseCache(): void {
    const { lease, closing } = this.uploads;
    if (!lease || closing) return;
    if (this.cacheWrite) void this.cacheWrite.then(lease.release, lease.release);
    else lease.release();
  }

  /**
   * 重置状态
   */
  private resetState(): void {
    this.releaseCache();
    this.events = [];
    this.remainingNodes = 20000;
    this.tags = [];
    this.sessionId = '';
    this.lifecycle.reset();
    this.identity.clearSession();
    this.routeChanges = [];
    this.currentUrl = '';
    this.clickCount = 0;
    this.touchClickCount = 0;
    this.inputCount = 0;
    this.scrollCount = 0;
    this.selectionCount = 0;
    this.uploads = new UploadQueue();
    this.journal = new CacheJournal();
    this.eventBaseOffset = 0;
  }

  // ==================== 公开 API ====================

  /**
   * 获取当前状态
   */
  getStatus(): RecordingStatus {
    return this.status;
  }

  /**
   * 获取会话 ID
   */
  getSessionId(): string {
    return this.sessionId;
  }

  /**
   * 设置会话 ID（用于关联外部系统，如 logger）
   */
  setSessionId(id: string): void {
    if (this.restricted) return;
    if (this.status === 'idle' && !this.lifecycle.controls) {
      if (this.sessionId === id) return;
      this.sessionId = id;
      refreshViews(this);
    } else {
      this.log('Cannot set sessionId while recording');
    }
  }

  /**
   * 关联用户身份，可在录制的任何阶段调用
   * 身份信息会写入 metadata 并作为 rrweb 自定义事件记录到时间线
   */
  identify(userId: string, traits?: Record<string, any>): void {
    if (this.restricted) return;
    if (this.disabled) return;
    const version = this.identity.revision;
    const session = this.uploads;
    let failure: unknown;
    try { if (traits) traits = copyChunk(traits); }
    catch (error) { traits = undefined; failure = error; }
    if (session !== this.uploads || version !== this.identity.revision || this.disabled) return;
    const apply = () => {
      this.applyIdentity(userId, traits);
      // Even broken optional fields must not prevent an account switch.
      if (failure !== undefined) this.emitError(failure);
    };
    if (this.lifecycle.controls) this.lifecycle.controls.push(apply);
    else apply();
  }

  private applyIdentity(userId: string, traits?: Record<string, any>): void {
    if (!this.isEnabled()) return;

    const identity: UserIdentity = { userId, traits, identifiedAt: Date.now() };
    const action = this.identity.change(identity, {
      live: this.lifecycle.live,
      detaching: this.lifecycle.detaching,
      hasDelivery: this.uploads.hasDelivery,
    });
    if (action === 'defer') return;
    if (action === 'rotate') {
      // Credentials may already have changed. Keep the previous recording
      // local until its owner returns, and never relabel its events.
      const paused = this.status === 'paused';
      this.closeForSwitch();
      if (this.disabled || this.getStatus() !== 'stopped' || this.identity.pending !== identity) return;
      if (paused) {
        this.beginSession();
        this.lifecycle.pauseClock();
        this.setStatus('paused');
      } else {
        this.start();
      }
      if (this.identity.current !== userId) return;
    } else if (action === 'bind') {
      this.persistOwner();
    }

    if (this.status === 'recording') {
      try {
        record.addCustomEvent('sigillum-identify', copyChunk({ userId, traits }));
      } catch {
        this.events.push({
          type: 5,
          data: { tag: 'sigillum-identify', payload: { userId, traits } },
          timestamp: Date.now(),
        } as any);
      }
    }

    this.resumeRecovery();
    this.log('User identified:', userId);
  }

  /**
   * 获取事件数量
   */
  getEventCount(): number {
    return this.events.length;
  }

  /**
   * 估算当前录制数据在内存中的大小（bytes）
   * 基于 JSON 序列化估算，适合用于 UI 展示或触发自定义容量告警
   */
  getEstimatedSize(): number {
    if (this.events.length === 0) return 0;
    try {
      const sample = this.events.slice(-10);
      const avgEventSize = new Blob([JSON.stringify(sample)]).size / sample.length;
      return Math.round(avgEventSize * this.events.length);
    } catch {
      return 0;
    }
  }

  /**
   * 获取会话元数据
   */
  getMetadata(): SessionMetadata | null {
    if (!this.metadata) return null;
    return copyChunk(this.metadata);
  }

  /**
   * 获取当前行为摘要（实时）
   */
  getSummary(): RecordingSummary | null {
    if (this.status === 'idle') return null;
    return this.buildSummary();
  }

  /**
   * 获取路由变化历史
   */
  getRouteChanges(): RouteChange[] {
    return this.routeChanges.map(change => ({ ...change }));
  }

  /**
   * 添加标记
   *
   * 使用 rrweb 原生的 addCustomEvent API，确保自定义事件
   * 与录制事件流完全同步，回放时时间线定位准确。
   */
  addTag(name: string, data?: Record<string, any>): void {
    if (this.restricted) return;
    if (this.status !== 'recording') {
      return;
    }

    const emitter = this.lifecycle.emitter;
    if (!emitter) return;
    try { if (data) data = copyChunk(data); }
    catch (error) { data = undefined; this.emitError(error); }
    if (emitter !== this.lifecycle.emitter) return;
    const tag: TagInfo = {
      name,
      data,
      timestamp: Date.now(),
    };

    this.tags.push(tag);

    // 使用 rrweb 原生 API 添加自定义事件
    try {
      record.addCustomEvent('sigillum-tag', copyChunk(tag));
    } catch (err) {
      // 回退：如果 rrweb 的 addCustomEvent 不可用，手动添加
      this.log('record.addCustomEvent not available, falling back to manual event');
      const customEvent: EventWithTime = {
        type: 5, // Custom event type
        data: {
          tag: 'sigillum-tag',
          payload: tag,
        },
        timestamp: Date.now(),
      };
      this.events.push(customEvent);
    }

    this.log('Added tag:', name);
  }

  /**
   * 手动触发全量快照
   */
  takeFullSnapshot(): void {
    // An earlier abort listener can request a snapshot before ours runs.
    if (this.restricted && (!this.lifecycle.emitter || !this.access || this.access.signal.aborted)) return;
    if (this.status !== 'recording') {
      this.log('Cannot take snapshot: not recording');
      return;
    }

    try {
      record.takeFullSnapshot();
      this.log('Full snapshot taken');
    } catch (err) {
      this.log('Failed to take full snapshot:', err);
    }
  }

  /**
   * 导出录制数据
   * 仅在 stopped 状态下可用，返回完整的录制数据副本
   * 数据包含事件流、元数据、行为摘要等，可直接用于 rrweb 回放
   */
  exportRecording(): SigillumRecording<RawRecordingData> | null {
    if (this.status !== 'stopped') {
      this.log('exportRecording() requires stopped state, current:', this.status);
      return null;
    }

    if (this.events.length === 0) {
      this.log('No events to export');
      return null;
    }

    if (this.restricted) {
      if (!this.access?.canExport || this.access.signal.aborted || this.disabled ||
          !hasStructureTimeline(this.events, this.startTime, this.endTime)) return null;
      return {
        sigillum: true, schemaVersion: SIGILLUM_SCHEMA_VERSION, source: 'web',
        sdkVersion: SDK_VERSION, exportedAt: Date.now(),
        recording: {
          captureMode: 'structure', sessionId: this.sessionId,
          events: JSON.parse(JSON.stringify(this.events)),
          startTime: this.startTime, endTime: this.endTime, duration: this.endTime - this.startTime,
          tags: [], url: '', userAgent: '', screenResolution: '', viewport: { width: 0, height: 0 },
        },
      };
    }
    const recording: RawRecordingData = {
      sessionId: this.sessionId,
      events: copyChunk(this.events),
      startTime: this.startTime,
      endTime: this.endTime,
      duration: this.endTime - this.startTime,
      tags: copyChunk(this.tags),
      ...recordingEnvironment(),
      metadata: this.getMetadata() || undefined,
      summary: this.buildSummary(),
    };

    return {
      sigillum: true,
      schemaVersion: SIGILLUM_SCHEMA_VERSION,
      source: 'web',
      sdkVersion: SDK_VERSION,
      exportedAt: Date.now(),
      recording,
    };
  }

  /**
   * 手动清空录制数据
   * 在 exportRecording() 之后调用，释放内存
   */
  clearRecording(): void {
    if (this.lifecycle.controls || this.status === 'recording') {
      this.log('Cannot clear while recording');
      return;
    }
    // A paused session has no final delivery. Retire its queued work before
    // replacing the session. A stop() already in progress still owns its tail.
    if (this.status === 'paused') this.uploads.cancel();
    this.resetState();
    refreshViews(this);
    this.log('Recording data cleared');
  }

  /**
   * 销毁录制器，立即释放全部资源（同步操作，不触发上传）
   * 与 stop() 不同，destroy() 不会尝试上传数据
   */
  destroy(): void {
    if (this.disabled) return;
    this.lifecycle.disabled = true;
    forgetAutoStop(this);
    if (this.restricted) {
      const access = this.access;
      this.access = undefined;
      const stop = this.stopRecordingFn;
      this.stopRecordingFn = null;
      this.lifecycle.emitter = null;
      this.clearTimers();
      this.resetState();
      refreshViews(this);
      try { access?.signal.removeEventListener('abort', this.revokeLocal); } catch { /* detached */ }
      try { stop?.(); } catch { /* revocation is terminal even on a failing cleanup */ }
      return;
    }
    if (this.cacheManager instanceof RecordingCache) this.cacheManager.dispose(this.cacheWrite, this.switchingWrites);
    this.uploads.cancel();
    this.detachRecording();
    this.clearTimers();
    this.stopRouteTracking();
    this.unregisterUnloadHandler();
    this.setStatus('stopped');
    this.resetState();
    refreshViews(this);
    this.cacheManager = null;
    this.log('Destroyed');
  }
}

// ==================== 单例模式 ====================

let instance: SessionRecorder | null = null;

/**
 * 获取录制器实例（单例）
 * 未初始化时返回 null 并输出警告，不会抛出异常
 */
export function getRecorder(options: SessionRecorderOptions): SessionRecorder;
export function getRecorder(): SessionRecorder | null;
export function getRecorder(options?: SessionRecorderOptions): SessionRecorder | null {
  if (!instance && options) {
    instance = new SessionRecorder(options);
  }
  if (!instance) {
    console.warn('[SessionRecorder] Not initialized. Call getRecorder(options) first.');
    return null;
  }
  return instance;
}

/**
 * 重置录制器实例
 */
export function resetRecorder(): void {
  if (instance) {
    instance.destroy();
    instance = null;
  }
}

/**
 * 检查是否已初始化
 */
export function isRecorderInitialized(): boolean {
  return instance !== null;
}
