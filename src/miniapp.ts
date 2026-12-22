/**
 * sigillum-js 小程序入口
 *
 * import { createMiniAppRecorder, getSigillum } from 'sigillum-js/miniapp';
 *
 * 适用于微信原生小程序。声明式埋点模式：在事件处理函数中调用 sigillum.track() 采集事件。
 */

import type {
  MiniAppRecorderOptions,
  MiniAppRecordingStatus,
  MiniAppRecordingSummary,
  MiniAppRawRecordingData,
  MiniAppSessionMetadata,
} from './core/types';
import { createLifecycle } from './platform/miniapp/lifecycle';
import { WechatAdapter } from './platform/miniapp/wechat';
import type { MiniAppEventObject } from './platform/miniapp/types';

export interface MiniAppRecorderInstance {
  start(): void;
  stop(): Promise<void>;
  pause(): void;
  resume(): void;
  destroy(): void;

  /** 声明式埋点：在事件处理函数中调用 */
  track(type: string, e: MiniAppEventObject): void;

  /** 关联用户 */
  identify(userId: string, traits?: Record<string, unknown>): void;

  getStatus(): MiniAppRecordingStatus;
  getSessionId(): string;
  getEventCount(): number;
  getSummary(): MiniAppRecordingSummary | null;
  getMetadata(): MiniAppSessionMetadata | null;
  exportRecording(): import('./core/types').SigillumRecording<MiniAppRawRecordingData> | null;
}

let globalInstance: MiniAppRecorderInstance | null = null;

export function createMiniAppRecorder(
  options: MiniAppRecorderOptions & { platform?: 'wechat'; appVersion?: string },
): MiniAppRecorderInstance {
  const adapter = new WechatAdapter({ monitoring: options.monitoring });
  const { recorder, interceptor, start, pause, resume, destroy } = createLifecycle(
    adapter, options,
  );

  const instance: MiniAppRecorderInstance = {
    start,
    stop: () => recorder.stop(),
    pause,
    resume,
    destroy() {
      destroy();
      if (globalInstance === instance) globalInstance = null;
    },

    track(type: string, e: MiniAppEventObject) {
      try { interceptor.track(type, e); }
      catch (error) {
        try { options.onError?.(error instanceof Error ? error : new Error(String(error))); }
        catch { /* isolate diagnostics */ }
      }
    },

    identify(userId: string, traits?: Record<string, unknown>) {
      recorder.captureEvent({
        type: 'identify',
        timestamp: Date.now(),
        data: { userId, traits },
      });
    },

    getStatus: () => recorder.getStatus(),
    getSessionId: () => recorder.getSessionId(),
    getEventCount: () => recorder.getEventCount(),
    getSummary: () => recorder.getSummary(),
    getMetadata: () => recorder.getMetadata(),
    exportRecording: () => recorder.exportRecording(),
  };

  globalInstance = instance;
  return instance;
}

/**
 * 获取全局小程序录制器实例
 */
export function getSigillum(): MiniAppRecorderInstance | null {
  return globalInstance;
}

// 重新导出类型
export type {
  MiniAppRecorderOptions,
  TrackEvent,
  TrackEventType,
  MiniAppRecordingStatus,
  MiniAppRecordingSummary,
  MiniAppRawRecordingData,
  MiniAppSessionMetadata,
  MiniAppRecordingChunk,
  MiniAppUploadResult,
  MonitoringConfig,
  MonitoringPreset,
  CaptureConfig,
  ThrottleConfig,
  ActionRule,
  ActionRuleContext,
  SigillumRecording,
  SigillumRecordingSource,
} from './core/types';

export {
  SIGILLUM_SCHEMA_VERSION,
  MINIAPP_SDK_VERSION,
  isSigillumRecording,
  unwrapRecording,
  detectRecordingSource,
  detectRecordingSourceWithReason,
} from './core/types';

export type {
  MiniAppPlatformAdapter,
  PageInfo,
  EventInterceptor,
  PlatformStorage,
} from './platform/types';
