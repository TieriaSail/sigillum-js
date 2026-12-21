/**
 * 会话录制器
 * 基于 rrweb 实现用户行为录制，用于线上问题复现
 *
 * 特性：
 * - 手动控制录制（start/stop/pause/resume）
 * - 字段映射（适配自定义后端数据结构）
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
import { observeHistory } from './observeHistory';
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
import { CacheManager, type CachedChunk, DEFAULT_MAX_AGE } from './CacheManager';
import {
  activeRecorders, claimCache, inUse, unconfirmedDeletes, type CacheLease,
  createRecoveryGuard, recoveryDecision, markDiscard, forgetDiscard, type RecoveryGuard,
} from './cacheOwnership';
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

// The public cache API tolerates missing storage. A recorder needs proof
// that a write was possible before discarding any in-memory events.
class RecordingCache extends CacheManager {
  claim(id: string): CacheLease {
    const lease = claimCache(id);
    return {
      ready: Promise.resolve(lease.ready).then(async granted => {
        if (!granted || !await this.unusedSession(id)) return false;
        unconfirmedDeletes().delete(id);
        return true;
      }),
      release: lease.release,
    };
  }

  // Only use this under the session lease. The public best-effort delete
  // resolves even on an aborted read or write, so verify it independently.
  async discard(id: string, guard?: RecoveryGuard, unbound = false, snapshot?: CachedChunk[]): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
      // A different generation must neither be deleted nor marked as delivered.
      if (await this.deleteRecording(id, snapshot) === 'changed') return;
      if (await this.unusedSession(id)) {
        if (unconfirmedDeletes().delete(id) && guard) forgetDiscard(guard);
        return;
      }
    }
    unconfirmedDeletes().add(id);
    if (guard?.sessionId === id) markDiscard(guard, unbound);
    throw new Error('Could not confirm recording cache cleanup');
  }

  dispose(writing: Promise<void> | null, switching: Set<Promise<void>>): void {
    const close = () => this.disconnect();
    void Promise.all([this.dbReady, writing, ...switching]).then(close, close);
  }

  override async saveChunk(data: Parameters<CacheManager['saveChunk']>[0]): Promise<void> {
    if (!await this.dbReady || !this.connected) throw new Error('Recording cache unavailable');
    await super.saveChunk(data);
    const id = data.sessionId;
    const user = data.metadata?.user?.userId;
    if (!user || !unconfirmedDeletes().has(id)) return;

    // Read back the exact write before allowing recovery of a previously
    // unbound prefix. A failed transaction must not lift the block.
    const rows = await this.getSessionChunks(id);
    const guard = (data as { recoveryGuard?: RecoveryGuard }).recoveryGuard;
    const confirmed = rows.some(row => {
      const saved = (row as { recoveryGuard?: RecoveryGuard }).recoveryGuard;
      return row.cacheChunkIndex === data.cacheChunkIndex && row.metadata?.user?.userId === user &&
        saved?.token === guard?.token && saved?.sessionId === guard?.sessionId;
    });
    if (!confirmed) return;
    unconfirmedDeletes().delete(id);
    if (guard) forgetDiscard(guard);
  }
}

function discardRecording(
  cache: CacheManager, id: string, guard?: RecoveryGuard, unbound = false, snapshot?: CachedChunk[],
): Promise<void> {
  return cache instanceof RecordingCache ? cache.discard(id, guard, unbound, snapshot) : cache.deleteSession(id);
}

// A cached identity can first appear after the initial snapshot. Check all
// available rows, including identity events, before exposing any data to hooks.
function belongsTo(
  rows: { metadata?: SessionMetadata; events: EventWithTime[] }[],
  userId: string | undefined,
): boolean {
  let identified = false;
  for (const row of rows) {
    if (row.metadata?.user) {
      if (!userId || row.metadata.user.userId !== userId) return false;
      identified = true;
    }
    for (const event of row.events) {
      if (event.type !== 5) continue;
      const data = event.data as { tag?: string; payload?: { userId?: string } };
      if (data?.tag !== 'sigillum-identify') continue;
      if (!userId || data.payload?.userId !== userId) return false;
      identified = true;
    }
  }
  return identified || userId === undefined;
}


interface SealedChunk {
  identityVersion: number;
  chunk: RecordingChunk;
  end: number;
}

// A failed synchronous transform must never be acknowledged as a successful
// upload of an empty object, including on pagehide and crash recovery.
function prepared<T extends object>(value: T): T {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('beforeUpload must return an object');
  }
  if (typeof (value as { then?: unknown }).then === 'function') {
    void Promise.resolve(value).catch(() => {});
    throw new TypeError('beforeUpload must be synchronous');
  }
  return value;
}

class UploadState {
  guard?: RecoveryGuard;
  lease?: CacheLease;
  closing = false;
  active: Promise<boolean> | null = null;
  pending: SealedChunk | null = null;
  index = 0;
  confirmed = 0;
  cached = 0;
  cachedUser?: string;
  cancelled = false;
}

/**
 * SessionRecorder 类
 */
export class SessionRecorder {
  private options: SessionRecorderOptions;
  private cacheManager: CacheManager | null = null;

  private stopRecordingFn: (() => void) | null = null;
  private events: EventWithTime[] = [];
  private tags: TagInfo[] = [];
  private sessionId: string = '';
  private startTime: number = 0;
  private endTime: number = 0;
  private pausedAt: number = 0;
  private status: RecordingStatus = 'idle';

  private cacheTimer: number | null = null;
  private maxDurationTimer: number | null = null;
  private unloadHandler: ((e: PageTransitionEvent) => void) | null = null;
  private visibilityHandler: (() => void) | null = null;

  /** 是否因不兼容而禁用 */
  private disabled: boolean = false;

  // ========== 元数据 ==========
  private metadata: SessionMetadata | null = null;
  private pendingIdentity: UserIdentity | null = null;
  private identityVersion = 0;
  private deferredRecovery = false;
  private readonly switchingWrites = new Set<Promise<void>>();

  private get currentUser(): string | undefined {
    return this.pendingIdentity?.userId ?? this.metadata?.user?.userId;
  }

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
  private uploads = new UploadState();
  private emitter: object | null = null;
  private setupControls: Array<() => void> | null = null;
  private reportingConflict = false;
  private cacheWrite: Promise<void> | null = null;
  private cacheQueued = false;
  // 上传和缓存均以会话开始时的绝对下标计数，不受内存裁剪影响。
  // 内存中的 this.events 是一个从 eventBaseOffset 开始的滑动窗口：
  //   RAM 下标 = 绝对下标 - eventBaseOffset
  private lastCachedEventIndex: number = 0;
  /** 已确认写入 IndexedDB 的绝对事件数（saveChunk 成功后推进，用于安全裁剪） */
  private get lastCachedConfirmedIndex(): number { return this.uploads.cached; }
  /** 已从内存 events 头部裁剪掉的事件数（累积绝对偏移） */
  private eventBaseOffset: number = 0;
  private cacheChunkWriteIndex: number = 0;
  private cacheStopped: boolean = false;

  /** 统一上传回调（从 onUpload / onChunkUpload 解析而来） */
  private uploadFn: ((chunk: RecordingChunk) => Promise<UploadResult>) | null = null;

  constructor(options: SessionRecorderOptions) {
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
      this.disabled = true;
      return;
    }

    // 检查兼容性
    const compatibility = checkCompatibility();
    if (!compatibility.supported) {
      this.disabled = true;
      try {
        this.options.onUnsupported?.(compatibility.reason || 'Browser not supported');
      } catch {
        // 静默处理
      }
      this.log('Browser not supported:', compatibility.reason);
      return;
    }

    // 初始化缓存管理器
    if (this.options.cache?.enabled !== false) {
      this.cacheManager = new RecordingCache(this.options.cache?.maxItems, this.options.cache?.maxAge);
      this.recoverCachedRecordings().catch(() => {});
    }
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
    this.status = newStatus;
    if ((newStatus === 'recording' || newStatus === 'paused') && this.cacheManager) {
      this.uploads.lease ??= claimCache(this.sessionId);
    }
    if (newStatus === 'idle' || newStatus === 'stopped') {
      this.releaseCache();
    }
    if (beforeNotify && !beforeNotify()) return;
    if (prevStatus !== newStatus) {
      try {
        this.options.onStatusChange?.(newStatus, prevStatus);
      } catch (err) {
        this.log('Error in onStatusChange callback:', err);
      }
    }
  }

  /**
   * 安全触发错误回调
   */
  private emitError(error: unknown): void {
    const err = error instanceof Error ? error : new Error(String(error));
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
    if (this.disabled) return false;

    const enabled = this.options.enabled;
    if (typeof enabled === 'function') {
      try {
        return enabled();
      } catch (error) {
        this.log('Error in enabled function:', error);
        return false;
      }
    }
    return enabled !== false;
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
    const nav = navigator as any;
    const conn = nav.connection || nav.mozConnection || nav.webkitConnection;

    return {
      title: document.title || '',
      referrer: document.referrer || '',
      language: navigator.language || '',
      timezone: Intl?.DateTimeFormat?.()?.resolvedOptions?.()?.timeZone || '',
      connectionType: conn?.type || 'unknown',
      connectionEffectiveType: conn?.effectiveType || 'unknown',
      deviceMemory: nav.deviceMemory || 0,
      hardwareConcurrency: navigator.hardwareConcurrency || 0,
      touchSupport: 'ontouchstart' in window || navigator.maxTouchPoints > 0,
      devicePixelRatio: window.devicePixelRatio || 1,
    };
  }

  // ==================== SPA 路由追踪 ====================

  /**
   * 开始监听路由变化
   */
  private startRouteTracking(): void {
    this.currentUrl = window.location.href;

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
      record.addCustomEvent('sigillum-route-change', change);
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
      routeChanges: [...this.routeChanges],
      tagCount: this.tags.length,
      duration: (() => {
        const now = this.endTime > 0 ? this.endTime : Date.now();
        const pauseOffset = this.pausedAt > 0 ? (now - this.pausedAt) : 0;
        return now - this.startTime - pauseOffset;
      })(),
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

    const emitter = this.emitter;
    this.chunkTimer = setInterval(() => {
      if (emitter !== this.emitter || this.uploads.active) return;
      this.uploadChunk(false).then(success => {
        if (emitter !== this.emitter || this.status !== 'recording') return;
        if (success) {
          this.clearChunkRetry();
        } else if (this.chunkRetry === null) {
          this.chunkRetry = setTimeout(() => {
            this.chunkRetry = null;
            if (emitter === this.emitter && this.status === 'recording') {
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
    const state = this.uploads;
    if (state.active && !isFinal) return false;
    const sessionId = this.sessionId;
    const startTime = this.startTime;
    const endTime = Date.now();
    const tags = [...this.tags];
    const summary = this.buildSummary();
    const metadata = this.metadata || undefined;
    const end = this.eventBaseOffset + this.events.length;
    const identityVersion = this.identityVersion;
    const from = state.confirmed;
    const range = this.events.slice(from - this.eventBaseOffset);

    if (state.active) await state.active;
    const work = Promise.resolve().then(async () => {
      if (this.disabled || state.cancelled || identityVersion !== this.identityVersion) return false;
      if (state.pending) {
        const pending = state.pending;
        if (!await this.sendSealed(state, pending)) return false;
        if (pending.chunk.isFinal) return true;
      }
      if (identityVersion !== this.identityVersion) return false;
      // A previous attempt may have acknowledged part of the captured range.
      const events = state.confirmed === from ? range : range.slice(state.confirmed - from);
      if (!events.length && !isFinal) return true;
      const chunk: RecordingChunk = {
        sessionId, chunkIndex: state.index, isFinal, events,
        startTime: state.index === 0 ? startTime : (events[0]?.timestamp ?? endTime),
        endTime, tags, summary,
        metadata: state.index === 0 ? metadata : undefined,
      };
      try {
        const sealed = this.options.beforeUpload
          ? copyChunk(prepared(this.options.beforeUpload(copyChunk(chunk))))
          : copyChunk(chunk);
        state.pending = { chunk: sealed, end, identityVersion };
      } catch (error) {
        this.emitError(error);
        return false;
      }
      return this.sendSealed(state, state.pending);
    });
    state.active = work;
    try {
      return await work;
    } finally {
      if (state.active === work) state.active = null;
    }
  }

  private async sendSealed(state: UploadState, pending: SealedChunk): Promise<boolean> {
    const { chunk, end } = pending;
    const maxRetries = this.options.maxRetries ?? 3;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (this.disabled || state.cancelled || pending.identityVersion !== this.identityVersion) return false;
      try {
        const result = await this.uploadFn!(copyChunk(chunk));
        if (this.disabled || state.cancelled) return false;
        if (result.success) {
          state.pending = null;
          state.confirmed = end;
          state.index++;
          if (state === this.uploads && !chunk.isFinal && this.status !== 'stopped') {
            this.trimUploadedEvents();
          }
          return true;
        }
        if (!result.shouldRetry) return false;
      } catch (error) {
        if (this.disabled || state.cancelled) return false;
        if (attempt >= maxRetries) {
          this.emitError(error);
          return false;
        }
      }
      if (attempt < maxRetries) {
        await new Promise(r => setTimeout(r, Math.min(1000 * Math.pow(2, attempt), 10000)));
      }
    }
    return false;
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
    const cacheActive = !!this.cacheManager && !this.cacheStopped;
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
  private buildRrwebOptions(emitter: object): Record<string, any> {
    const rrwebConfig = this.options.rrwebConfig || {};
    const privacy = rrwebConfig.privacy || {};

    const options: Record<string, any> = {
      emit: (event: EventWithTime) => {
        if (emitter !== this.emitter) return;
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

          this.options.onEventEmit?.(event, this.events.length);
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
      maskInputOptions: privacy.maskInputOptions || { password: true },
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
      plugins: rrwebConfig.plugins,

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
    const requested = this.status === 'idle' ? this.sessionId : '';
    this.resetState();
    const custom = requested && !inUse(requested);
    this.sessionId = custom ? requested : this.generateSessionId();
    if (custom && this.cacheManager instanceof RecordingCache) {
      this.uploads.lease = this.cacheManager.claim(this.sessionId);
    }
    this.startTime = Date.now();

    // 采集元数据
    this.metadata = this.collectMetadata();
    if (this.pendingIdentity) {
      this.metadata.user = this.pendingIdentity;
      this.pendingIdentity = null;
    }
  }

  /**
   * 开始录制
   */
  start(): void {
    if (!this.isEnabled()) {
      this.log('Recording disabled');
      return;
    }

    if (this.emitter || this.status === 'recording') {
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
    } else if (this.pausedAt > 0) {
      // 抵消暂停时长，确保 maxDuration 和 duration 不包含暂停时间
      this.startTime += (Date.now() - this.pausedAt);
      this.pausedAt = 0;
    }

    const emitter = {};
    active.add(record);
    let released = false;
    const release = () => {
      if (!released) active.delete(record);
      released = true;
    };
    // rrweb processors run inside record(), before the stop handle exists.
    // Apply their controls before assigning any pending events to an owner.
    const controls: Array<() => void> = [];
    this.setupControls = controls;
    const applyControls = () => {
      if (this.setupControls !== controls) return;
      this.setupControls = null;
      for (const run of controls) run();
    };
    try {
      this.emitter = emitter;
      const rrwebOptions = this.buildRrwebOptions(emitter);

      // rrweb can emit synchronously before it returns its cleanup handle.
      // Deliver those events with a usable handle and an active cache lease.
      const emit = rrwebOptions.emit as (event: EventWithTime) => void;
      let initial: EventWithTime[] | null = [];
      rrwebOptions.emit = (event: EventWithTime) => {
        if (this.emitter !== emitter) return;
        if (initial) initial.push(event);
        else emit(event);
      };
      const stop = record(rrwebOptions) as (() => void) | undefined;
      if (typeof stop !== 'function') throw new Error('rrweb did not return a recording handle');
      const finish = () => {
        try { stop(); } finally { release(); }
      };
      if (this.emitter !== emitter) {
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
            if (this.emitter !== emitter) return false;
            emit(event);
          }
          return this.emitter === emitter;
        } finally {
          initial = null;
        }
      });
      if (this.emitter !== emitter) return;
      this.log('Started recording, sessionId:', this.sessionId);

      // 启动路由追踪
      this.startRouteTracking();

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

      if (this.emitter !== emitter) return;

      // 注册页面卸载处理（先清理旧的，防止 pause/resume 泄漏监听器）
      if (this.options.uploadOnUnload !== false) {
        this.unregisterUnloadHandler();
        this.registerUnloadHandler();
      }
    } catch (error) {
      if (this.emitter !== emitter) {
        release();
        return;
      }
      this.emitter = null;
      const stop = this.stopRecordingFn;
      if (!stop) release();
      this.stopRecordingFn = null;
      try { stop?.(); } catch { /* preserve the startup error */ }
      this.clearTimers();
      this.stopRouteTracking();
      this.unregisterUnloadHandler();
      this.log('Failed to start recording:', error);
      if (resuming) {
        this.pausedAt = Date.now();
        this.setStatus('paused');
      } else {
        this.pendingIdentity ??= this.metadata?.user ?? null;
        this.metadata = null;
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
    const controls = this.setupControls;
    if (controls) {
      return new Promise<void>((resolve, reject) => {
        controls.push(() => { this.finishSession(false).then(resolve, reject); });
      });
    }
    return this.finishSession(false);
  }

  private async finishSession(switching: boolean): Promise<void> {
    if (this.status !== 'recording' && this.status !== 'paused') {
      return;
    }

    // 停止 rrweb 录制
    this.emitter = null;
    if (this.stopRecordingFn) {
      this.stopRecordingFn();
      this.stopRecordingFn = null;
    }

    // 清理定时器，标记缓存停止（防止 in-flight saveChunk 产生幽灵缓存）
    this.clearTimers();
    this.cacheStopped = true;

    // 停止路由追踪
    this.stopRouteTracking();

    // 移除卸载处理
    this.unregisterUnloadHandler();

    // 如果从 paused 状态 stop，补偿暂停时长
    if (this.pausedAt > 0) {
      this.startTime += (Date.now() - this.pausedAt);
      this.pausedAt = 0;
    }

    this.endTime = Date.now();
    const stoppedSession = this.sessionId;
    const cache = this.cacheManager;
    const writing = this.cacheWrite;
    const closing = this.uploads;
    closing.closing = true;
    // An in-flight identity write can invalidate an anonymous prefix.
    const cachedAtStop = writing && !closing.cachedUser && this.metadata?.user
      ? this.eventBaseOffset : Math.max(this.eventBaseOffset, closing.cached);
    // Capture before status callbacks can restart the recorder. A previous write
    // may still commit or fail while the closing upload is in flight.
    const tail = cache && this.eventBaseOffset + this.events.length > 0
      ? this.cacheChunk(this.cacheChunkWriteIndex, this.events.slice(cachedAtStop - this.eventBaseOffset))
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
        if (writing) await writing;
        if (uploadSuccess) {
          if (closing.cached || !(cache instanceof RecordingCache)) {
            await discardRecording(cache, stoppedSession, closing.guard);
          }
        } else if (tail && (switching || (!this.disabled && !closing.cancelled))) {
          if (closing.cached > cachedAtStop) tail.events = tail.events.slice(closing.cached - cachedAtStop);
          // An acknowledged segment is not proof of a successful final delivery.
          // Even if every event was persisted, checkpoint the failed operation.
          const checkpoint = closing.confirmed > 0 ? 'final' : undefined;
          if (tail.events.length || checkpoint || tail.metadata?.user?.userId !== closing.cachedUser) {
            const row = {
              ...tail, lastChunkEventIndex: closing.confirmed, chunkIndex: closing.index,
              ...(checkpoint ? { pendingDelivery: checkpoint } : {}),
            };
            await cache.saveChunk(row);
          }
        }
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
    if (this.setupControls) {
      this.setupControls.push(() => this.pause());
      return;
    }
    if (this.status !== 'recording') {
      return;
    }

    this.emitter = null;
    if (this.stopRecordingFn) {
      this.stopRecordingFn();
      this.stopRecordingFn = null;
    }

    this.clearTimers();
    this.stopRouteTracking();
    this.pausedAt = Date.now();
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
    this.uploads.guard ??= createRecoveryGuard(this.sessionId);
    return {
      recoveryGuard: this.uploads.guard,
      sessionId: this.sessionId,
      cacheChunkIndex,
      events,
      tags: [...this.tags],
      startTime: this.startTime,
      url: window.location.href,
      userAgent: navigator.userAgent,
      screenResolution: `${window.screen.width}x${window.screen.height}`,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      updatedAt: Date.now(),
      lastChunkEventIndex: this.uploads.confirmed,
      chunkIndex: this.uploads.index,
      metadata: this.metadata || undefined,
    };
  }

  /**
   * 增量保存到缓存（只写入自上次缓存以来的新事件）
   * 每次调用写入一个新的 cache chunk 条目，而非覆盖一个不断膨胀的大条目
   */
  private saveToCache(): void {
    if (!this.cacheManager || this.events.length === 0 || this.cacheStopped) {
      return;
    }

    if (this.cacheWrite) {
      this.cacheQueued = true;
      return;
    }

    // 索引均为累积绝对值；换算成内存窗口下标做 slice
    const startAbs = this.lastCachedEventIndex;
    const startRel = startAbs - this.eventBaseOffset;
    const newEvents = this.events.slice(startRel);
    if (newEvents.length === 0) return;

    const writtenUpToAbs = this.eventBaseOffset + this.events.length;
    const cacheChunkIndex = this.cacheChunkWriteIndex++;

    // 同步推进（乐观），防止下次 saveToCache 重复 slice 相同事件
    this.lastCachedEventIndex = writtenUpToAbs;

    const savingSession = this.uploads;
    const chunk = this.cacheChunk(cacheChunkIndex, newEvents);
    const cache = this.cacheManager;
    const ready = savingSession.lease?.ready ?? true;
    const save = (granted: boolean) => {
      if (!granted) return Promise.reject(new Error('Recording cache busy'));
      return cache.saveChunk(chunk);
    };
    const writing = (typeof ready === 'boolean' ? save(ready) : ready.then(save)).then(() => {
      savingSession.cached = writtenUpToAbs;
      savingSession.cachedUser = chunk.metadata?.user?.userId;
      if (this.cacheStopped || savingSession !== this.uploads) return;
      // 已上传但此前因未确认落盘而暂留内存的事件，现在可安全裁剪
      this.trimUploadedEvents();
      this.log('Saved to cache (incremental)');
    }).catch(() => {
      if (this.cacheStopped || savingSession !== this.uploads) return;
      this.lastCachedEventIndex = Math.min(this.lastCachedEventIndex, startAbs);
      this.log('Failed to save cache chunk, will retry next interval');
    }).finally(() => this.finishCacheWrite(writing));
    this.cacheWrite = writing;
  }

  private finishCacheWrite(writing: Promise<void>): void {
    if (this.cacheWrite !== writing) return;
    this.cacheWrite = null;
    if (this.cacheQueued) {
      this.cacheQueued = false;
      this.saveToCache();
    }
  }

  // A paused recorder may never emit another event. Bind already persisted
  // anonymous rows in write order, even if the first write is still pending.
  private persistOwner(): void {
    const cache = this.cacheManager;
    if (!cache || !this.lastCachedEventIndex || this.cacheStopped) return;
    const state = this.uploads;
    const marker = this.cacheChunk(this.cacheChunkWriteIndex++, []);
    const writing = Promise.resolve(this.cacheWrite).then(async () => {
      const user = marker.metadata?.user;
      if (!state.cached || !user) return;
      try {
        await cache.saveChunk(marker);
      } catch {
        // Optional traits or tags can be uncloneable or exceed the quota.
        // Retry the identity alone before giving up on this cached prefix.
        try {
          await cache.saveChunk({
            ...marker, tags: [],
            metadata: { ...marker.metadata!, user: { userId: user.userId, identifiedAt: user.identifiedAt } },
          });
        } catch (error) {
          // Do not leave an identified recording eligible for anonymous replay.
          // This session has a confirmed write and still holds its cache lease.
          try {
            await discardRecording(cache, marker.sessionId, state.guard, true);
          } catch {
            // The cache remains ineligible for recovery here. Report the
            // original write failure even if the subsequent cleanup failed.
            throw error;
          }
          state.cached = 0;
          if (state === this.uploads && !this.cacheStopped) {
            this.lastCachedEventIndex = this.eventBaseOffset;
          }
          throw error;
        }
      }
      state.cachedUser = user.userId;
    }).catch(error => {
      if (!this.disabled) this.emitError(error);
    }).finally(() => this.finishCacheWrite(writing));
    this.cacheWrite = writing;
  }

  /**
   * 恢复缓存的录制
   * 按缓存块顺序合并事件，保留同一毫秒内的多次操作，跳过已确认部分后分段上传
   */
  private async recoverCachedRecordings(): Promise<void> {
    if (!this.cacheManager) return;

    const sessions = await this.cacheManager.getAllSessions();
    if (sessions.length === 0) return;

    if (!this.uploadFn) {
      this.log(`Found ${sessions.length} cached sessions, no onUpload configured, skipping recovery`);
      return;
    }

    this.log(`Found ${sessions.length} cached sessions, recovering...`);

    for (const session of sessions) {
      const sessionId = session.sessionId;
      if (this.disabled) return;
      if (unconfirmedDeletes().has(sessionId)) continue;
      const lease = claimCache(sessionId);
      try {
        const granted = typeof lease.ready === 'boolean' ? lease.ready : await lease.ready;
        if (!granted || this.disabled) continue;
        const rows = await this.cacheManager.getSessionChunks(sessionId);
        // Cleanup runs concurrently. Recheck retention on every row, including
        // sessions with a fresh tail and expired earlier snapshots.
        const now = Date.now();
        const maxAge = this.options.cache?.maxAge ?? DEFAULT_MAX_AGE;
        const chunks = rows.filter(row => now - row.updatedAt <= maxAge);
        if (this.disabled) return;
        // An empty read can also mean a failed transaction. Never delete on it.
        if (!chunks.length) continue;
        // Never combine a conflicting legacy record and a newer stream.
        if (rows.length > 1 && rows.some(row => !row.sessionId && row.id === sessionId)) continue;
        const decision = recoveryDecision(sessionId, rows);
        if (decision.action === 'skip') continue;
        if (decision.action === 'discard' && decision.guard) {
          await discardRecording(this.cacheManager, sessionId, decision.guard, false, rows);
          forgetDiscard(decision.guard);
          continue;
        }
        if (!belongsTo(rows, this.currentUser)) {
          this.deferredRecovery = true;
          continue;
        }
        const identityVersion = this.identityVersion;
        const owner = this.currentUser;
        const stillCurrent = () => !this.disabled && identityVersion === this.identityVersion &&
          owner === this.currentUser;
        const checkpoint = chunks.find(row => 'pendingDelivery' in row);
        const delivery = checkpoint && 'pendingDelivery' in checkpoint ? checkpoint.pendingDelivery : undefined;
        if (delivery && delivery !== 'final') continue;

        chunks.sort((a, b) => a.cacheChunkIndex - b.cacheChunkIndex);

        const allEvents: EventWithTime[] = [];
        const seenTags = new Set<string>();
        const allTags: TagInfo[] = [];
        const sessionStartTime = chunks[0].startTime;
        let latestUpdatedAt = 0;
        const firstChunk = chunks[0];

        for (const cached of chunks) {
          // Chunk indices already order disjoint writes. Different rrweb
          // mutations can have the same type and millisecond timestamp.
          for (const event of cached.events) allEvents.push(event);
          if (cached.tags) {
            for (const tag of cached.tags) {
              const tagKey = `${tag.timestamp}-${tag.name}`;
              if (!seenTags.has(tagKey)) {
                seenTags.add(tagKey);
                allTags.push(tag);
              }
            }
          }
          if (cached.updatedAt > latestUpdatedAt) latestUpdatedAt = cached.updatedAt;
        }

        // The confirmation count is absolute. After eviction it cannot be
        // interpreted as an offset into the surviving events.
        const complete = chunks.every((chunk, i) => (chunk.cacheChunkIndex ?? 0) === i);
        const maxLastChunkIdx = complete
          ? Math.max(...chunks.map(c => c.lastChunkEventIndex ?? 0)) : 0;
        const pendingEvents = maxLastChunkIdx > 0 ? allEvents.slice(maxLastChunkIdx) : allEvents;

        const emptyFinal = delivery === 'final' && pendingEvents.length === 0;
        if (pendingEvents.length === 0 && !emptyFinal) {
          await discardRecording(this.cacheManager, sessionId, decision.guard, false, rows);
          this.log('Recovered session (all events already uploaded):', sessionId);
          continue;
        }

        // Rebuild the baseline at the first unconfirmed event. Starting at a
        // later checkout would silently discard unacknowledged events.
        let recoveryEvents = pendingEvents;
        const boundary = maxLastChunkIdx;
        const snapshotLimit = allEvents[boundary]?.type === 4 ? boundary + 1 : boundary;
        const lastFullIdx = allEvents.map(e => e.type).lastIndexOf(2, snapshotLimit);
        if (!emptyFinal && lastFullIdx >= 0) {
          let startIdx = lastFullIdx;
          // 带上紧邻在 FullSnapshot 之前的 Meta 事件（rrweb checkout 会成对产生）
          if (startIdx > 0 && allEvents[startIdx - 1].type === 4) {
            startIdx -= 1;
          }
          const candidate = allEvents.slice(startIdx);
          // 防御性校验：快照 id 空间应能覆盖后续 Mutation 的 parentId（计入增量新建的节点）。
          // 若不自洽（如缓存被部分淘汰出现断层），丢弃快照退化为"仅事件"，由业务靠前序段续播。
          if (this.recoveryStreamConsistent(candidate)) {
            recoveryEvents = candidate;
          } else {
            this.log('Recovery snapshot id-space inconsistent, dropping snapshot prefix');
          }
        }

        const maxChunkIndex = Math.max(...chunks.map(c => c.chunkIndex ?? 0));
        let recoveryChunkIndex = maxChunkIndex;

        const RECOVERY_CHUNK_SIZE = 5000;
        let allSuccess = true;

        for (let i = 0; i < Math.max(1, recoveryEvents.length); i += RECOVERY_CHUNK_SIZE) {
          if (!stillCurrent()) return;
          const slice = recoveryEvents.slice(i, i + RECOVERY_CHUNK_SIZE);
          const isFinal = i + RECOVERY_CHUNK_SIZE >= recoveryEvents.length;

          const chunk: RecordingChunk = {
            sessionId,
            chunkIndex: recoveryChunkIndex,
            isFinal,
            events: slice,
            startTime: slice[0]?.timestamp ?? sessionStartTime,
            endTime: slice[slice.length - 1]?.timestamp ?? latestUpdatedAt,
            tags: allTags,
            summary: {
              totalEvents: slice.length,
              clickCount: 0, touchClickCount: 0, inputCount: 0, scrollCount: 0, selectionCount: 0,
              routeChangeCount: 0, routeChanges: [],
              tagCount: allTags.length,
              duration: latestUpdatedAt - sessionStartTime,
              visitedUrls: firstChunk.url ? [firstChunk.url] : [],
            },
            metadata: i === 0
              ? chunks.find(c => c.metadata?.user)?.metadata ?? firstChunk.metadata : undefined,
            isRecovery: true,
          };

          // A failed transformation must leave the session available for a
          // later attempt. Never fall back to sending the unprocessed recording.
          const processedChunk = this.options.beforeUpload
            ? copyChunk(prepared(this.options.beforeUpload(copyChunk(chunk)))) : chunk;

          const maxRetries = this.options.maxRetries ?? 3;
          let success = false;
          let retries = 0;

          while (retries <= maxRetries) {
            if (!stillCurrent()) return;
            try {
              const result = await this.uploadFn!(copyChunk(processedChunk));
              if (this.disabled) return;
              if (result.success) {
                success = true;
                break;
              }
              if (!result.shouldRetry || retries >= maxRetries) break;
            } catch (error) {
              this.log(`Recovery chunk upload error (attempt ${retries + 1}):`, error);
              if (retries >= maxRetries) break;
            }
            retries++;
            await new Promise(r => setTimeout(r, Math.min(1000 * Math.pow(2, retries - 1), 10000)));
          }

          if (success) {
            recoveryChunkIndex++;
          } else {
            allSuccess = false;
            this.log('Failed to recover session, will retry next time:', sessionId);
            break;
          }
        }

        if (allSuccess) {
          await discardRecording(this.cacheManager, sessionId, decision.guard, false, rows);
          this.log('Fully recovered session:', sessionId,
            `(${recoveryEvents.length} events from last FullSnapshot)`);
        }
      } catch (error) {
        this.log('Failed to recover cached session:', error);
      } finally {
        lease.release();
      }
    }
  }

  /**
   * 递归收集 rrweb 序列化节点树上的所有 node id
   */
  private collectNodeIds(node: any, out: Set<number>): void {
    if (!node) return;
    if (typeof node.id === 'number') out.add(node.id);
    const children = node.childNodes;
    if (Array.isArray(children)) {
      for (const child of children) this.collectNodeIds(child, out);
    }
  }

  /**
   * 校验恢复事件流的 node id 空间是否自洽：
   * 以首个 FullSnapshot 的 id 集合为起点，按增量 add 逐步扩充，
   * 统计 Mutation 引用的 parentId 命中率。命中率过低说明快照与增量不同源
   * （如缓存断层），不应作为自包含 chunk 上传。
   */
  private recoveryStreamConsistent(events: EventWithTime[]): boolean {
    if (!events.some(e => e.type === 2)) return false;
    const ids = new Set<number>();

    let total = 0;
    let miss = 0;
    for (const e of events) {
      if (e.type === 2) {
        ids.clear();
        this.collectNodeIds((e as any).data?.node, ids);
      }
      if (e.type === 3 && (e as any).data?.source === 0) {
        const adds = (e as any).data.adds;
        if (Array.isArray(adds)) {
          for (const add of adds) {
            total++;
            if (typeof add.parentId === 'number' && !ids.has(add.parentId)) miss++;
            // 该 add 创建的节点（及其子树）此后成为合法父节点
            this.collectNodeIds(add.node, ids);
          }
        }
      }
    }

    return total === 0 || miss / total < 0.5;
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
    const emitter = this.emitter;
    this.unloadHandler = () => {
      if (emitter !== this.emitter || this.status !== 'recording' || this.events.length === 0) return;

      // 优先使用 sendBeacon 投递未上传数据
      if (this.options.beaconUrl && typeof navigator.sendBeacon === 'function') {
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
          if (emitter !== this.emitter) return;
          const sent = navigator.sendBeacon(
            this.options.beaconUrl,
            body,
          );
          if (sent) {
            this.log('Page hide, sent via sendBeacon');
            return;
          }
        } catch {
          // sendBeacon 失败，降级到缓存
        }
      }

      if (emitter !== this.emitter) return;
      this.saveToCache();
      this.log('Page hide, saved to cache');
    };

    window.addEventListener('pagehide', this.unloadHandler);

    if (this.options.saveOnVisibilityHidden === true) {
      this.visibilityHandler = () => {
        if (emitter === this.emitter && document.visibilityState === 'hidden' && this.status === 'recording' && this.events.length > 0) {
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
    if (this.disabled || !this.deferredRecovery || this.switchingWrites.size || this.currentUser === undefined) return;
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
    this.tags = [];
    this.sessionId = '';
    this.startTime = 0;
    this.endTime = 0;
    this.pausedAt = 0;
    this.status = 'idle';
    this.metadata = null;
    // pendingIdentity is intentionally NOT cleared here — it survives reset so
    // identify() called before start() is applied when metadata is collected
    this.routeChanges = [];
    this.currentUrl = '';
    this.clickCount = 0;
    this.touchClickCount = 0;
    this.inputCount = 0;
    this.scrollCount = 0;
    this.selectionCount = 0;
    this.uploads = new UploadState();
    this.emitter = null;
    this.cacheWrite = null;
    this.cacheQueued = false;
    this.lastCachedEventIndex = 0;
    this.eventBaseOffset = 0;
    this.cacheChunkWriteIndex = 0;
    this.cacheStopped = false;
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
    if (this.status === 'idle' && !this.setupControls) {
      this.sessionId = id;
    } else {
      this.log('Cannot set sessionId while recording');
    }
  }

  /**
   * 关联用户身份，可在录制的任何阶段调用
   * 身份信息会写入 metadata 并作为 rrweb 自定义事件记录到时间线
   */
  identify(userId: string, traits?: Record<string, any>): void {
    if (this.setupControls) {
      this.setupControls.push(() => this.identify(userId, traits));
      return;
    }
    if (!this.isEnabled()) return;

    const previous = this.currentUser;
    if (previous !== userId) this.identityVersion++;
    const identity: UserIdentity = {
      userId,
      traits,
      identifiedAt: Date.now(),
    };

    // Unconfirmed anonymous chunks also belong to the old credentials.
    // Reusing their index or retrying them as the new user is unsafe.
    if (previous !== userId && (previous !== undefined || this.uploads.pending || this.uploads.active) &&
        (this.status === 'recording' || this.status === 'paused')) {
      // Credentials may already have changed. Keep the previous recording
      // local until its owner returns, and never relabel its events.
      const paused = this.status === 'paused';
      this.pendingIdentity = identity;
      this.closeForSwitch();
      if (this.disabled || this.getStatus() !== 'stopped' || this.pendingIdentity !== identity) return;
      if (paused) {
        this.beginSession();
        this.pausedAt = Date.now();
        this.setStatus('paused');
      } else {
        this.start();
      }
      if (this.currentUser !== userId) return;
    } else if (this.metadata && this.status !== 'stopped') {
      this.metadata = { ...this.metadata, user: identity };
      if (previous === undefined) this.persistOwner();
    } else {
      this.pendingIdentity = identity;
    }

    if (this.status === 'recording') {
      try {
        record.addCustomEvent('sigillum-identify', { userId, traits });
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
    const metadata = { ...this.metadata };
    if (metadata.user) metadata.user = { ...metadata.user };
    return metadata;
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
    return [...this.routeChanges];
  }

  /**
   * 添加标记
   *
   * 使用 rrweb 原生的 addCustomEvent API，确保自定义事件
   * 与录制事件流完全同步，回放时时间线定位准确。
   */
  addTag(name: string, data?: Record<string, any>): void {
    if (this.status !== 'recording') {
      return;
    }

    const tag: TagInfo = {
      name,
      data,
      timestamp: Date.now(),
    };

    this.tags.push(tag);

    // 使用 rrweb 原生 API 添加自定义事件
    try {
      record.addCustomEvent('sigillum-tag', tag);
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

    const recording: RawRecordingData = {
      sessionId: this.sessionId,
      events: [...this.events],
      startTime: this.startTime,
      endTime: this.endTime,
      duration: this.endTime - this.startTime,
      tags: [...this.tags],
      url: window.location.href,
      userAgent: navigator.userAgent,
      screenResolution: `${window.screen.width}x${window.screen.height}`,
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
      },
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
    if (this.setupControls || this.status === 'recording') {
      this.log('Cannot clear while recording');
      return;
    }
    this.resetState();
    this.log('Recording data cleared');
  }

  /**
   * 销毁录制器，立即释放全部资源（同步操作，不触发上传）
   * 与 stop() 不同，destroy() 不会尝试上传数据
   */
  destroy(): void {
    this.disabled = true;
    if (this.cacheManager instanceof RecordingCache) this.cacheManager.dispose(this.cacheWrite, this.switchingWrites);
    this.uploads.cancelled = true;
    this.emitter = null;
    if (this.stopRecordingFn) {
      this.stopRecordingFn();
      this.stopRecordingFn = null;
    }
    this.clearTimers();
    this.stopRouteTracking();
    this.unregisterUnloadHandler();
    this.setStatus('stopped');
    this.resetState();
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
