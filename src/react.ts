/**
 * React Hook 支持
 * 提供在 React 组件中使用 SessionRecorder 的便捷方式
 */

import { useEffect, useRef, useCallback, useState } from 'react';
import {
  SessionRecorder,
  getRecorder,
  isRecorderInitialized,
} from './SessionRecorder';
import { observeStatus, retain, releaseInitialHandler, shouldStart } from './recording/owners';
import { isBrowser } from './compatibility';
import type { SessionRecorderOptions, RecordingStatus, RecordingSummary, SessionMetadata, RouteChange } from './types';

// Optionless views can mount before the sibling that supplies the configuration.
const waiting = new Set<(recorder: SessionRecorder) => void>();

/**
 * useSessionRecorder Hook
 *
 * @example
 * ```tsx
 * function MyPage() {
 *   const { start, stop, status, sessionId } = useSessionRecorder({
 *     onUpload: async (data) => {
 *       await fetch('/api/recordings', { method: 'POST', body: JSON.stringify(data) });
 *       return { success: true };
 *     },
 *   });
 *
 *   useEffect(() => {
 *     start();
 *     return () => stop();
 *   }, []);
 *
 *   return <div>Recording: {status}</div>;
 * }
 * ```
 */
export function useSessionRecorder(options?: SessionRecorderOptions) {
  const recorderRef = useRef<SessionRecorder | null>(null);
  const optionsRef = useRef(options);
  const [status, setStatus] = useState<RecordingStatus>('idle');
  const [sessionId, setSessionIdState] = useState<string>('');

  useEffect(() => {
    optionsRef.current = options;
  }, [options]);

  const getOrCreateRecorder = useCallback((): SessionRecorder | null => {
    if (!isBrowser()) return null;

    if (recorderRef.current) {
      return recorderRef.current;
    }

    if (isRecorderInitialized()) {
      recorderRef.current = getRecorder();
      return recorderRef.current;
    }

    if (optionsRef.current) {
      recorderRef.current = getRecorder(optionsRef.current);
      // Only the creating hook owns this callback. Subscriptions use the latest props.
      releaseInitialHandler(recorderRef.current);
      return recorderRef.current;
    }

    return null;
  }, []);

  const configured = options !== undefined;
  useEffect(() => {
    let detach: (() => void) | undefined;
    function attach(recorder: SessionRecorder) {
      recorderRef.current = recorder;
      const sync = () => {
        setStatus(recorder.getStatus());
        setSessionIdState(recorder.getSessionId());
      };
      sync();
      detach = observeStatus(recorder, (previous, ...change) => {
        sync();
        if (!change.length) return;
        const handler = optionsRef.current?.onStatusChange;
        if (handler && handler !== previous) handler(...change);
      });
    }
    const recorder = getOrCreateRecorder();
    if (recorder) {
      for (const pending of [...waiting]) {
        if (waiting.delete(pending)) pending(recorder);
      }
      attach(recorder);
    } else if (isBrowser()) {
      waiting.add(attach);
    }
    return () => {
      waiting.delete(attach);
      detach?.();
    };
  }, [getOrCreateRecorder, configured]);

  const start = useCallback(() => {
    const recorder = getOrCreateRecorder();
    recorder?.start();
  }, [getOrCreateRecorder]);

  const stop = useCallback(async () => {
    const recorder = getOrCreateRecorder();
    await recorder?.stop();
  }, [getOrCreateRecorder]);

  const pause = useCallback(() => {
    const recorder = getOrCreateRecorder();
    recorder?.pause();
  }, [getOrCreateRecorder]);

  const resume = useCallback(() => {
    const recorder = getOrCreateRecorder();
    recorder?.resume();
  }, [getOrCreateRecorder]);

  const addTag = useCallback((name: string, data?: Record<string, any>) => {
    const recorder = getOrCreateRecorder();
    recorder?.addTag(name, data);
  }, [getOrCreateRecorder]);

  const getStatusFn = useCallback((): RecordingStatus => {
    const recorder = getOrCreateRecorder();
    return recorder?.getStatus() || 'idle';
  }, [getOrCreateRecorder]);

  const getSessionIdFn = useCallback((): string => {
    const recorder = getOrCreateRecorder();
    return recorder?.getSessionId() || '';
  }, [getOrCreateRecorder]);

  const setSessionId = useCallback((id: string) => {
    const recorder = getOrCreateRecorder();
    recorder?.setSessionId(id);
  }, [getOrCreateRecorder]);

  const getSummary = useCallback((): RecordingSummary | null => {
    const recorder = getOrCreateRecorder();
    return recorder?.getSummary() || null;
  }, [getOrCreateRecorder]);

  const getMetadata = useCallback((): SessionMetadata | null => {
    const recorder = getOrCreateRecorder();
    return recorder?.getMetadata() || null;
  }, [getOrCreateRecorder]);

  const getRouteChanges = useCallback((): RouteChange[] => {
    const recorder = getOrCreateRecorder();
    return recorder?.getRouteChanges() || [];
  }, [getOrCreateRecorder]);

  const identify = useCallback((userId: string, traits?: Record<string, any>) => {
    const recorder = getOrCreateRecorder();
    recorder?.identify(userId, traits);
  }, [getOrCreateRecorder]);

  return {
    start,
    stop,
    pause,
    resume,
    addTag,
    identify,
    /** 响应式状态，随录制状态变化自动更新 */
    status,
    /** 响应式 sessionId，随录制生命周期自动更新 */
    sessionId,
    /** 命令式获取状态（非响应式） */
    getStatus: getStatusFn,
    /** 命令式获取 sessionId（非响应式） */
    getSessionId: getSessionIdFn,
    setSessionId,
    getSummary,
    getMetadata,
    getRouteChanges,
    /** 获取底层 recorder 实例（高级用法） */
    getRecorder: getOrCreateRecorder,
  };
}

/**
 * useAutoRecord Hook
 * 自动在挂载时开始录制，最后一个自动录制组件卸载时停止
 *
 * @example
 * ```tsx
 * function MyPage() {
 *   const { sessionId, status, addTag } = useAutoRecord({
 *     onUpload: async (data) => { ... },
 *   });
 *
 *   return <div>Status: {status}, SessionId: {sessionId}</div>;
 * }
 * ```
 */
export function useAutoRecord(options: SessionRecorderOptions) {
  const { getRecorder: current, status, sessionId, addTag, identify } = useSessionRecorder(options);

  useEffect(() => {
    const recorder = current();
    if (!recorder) return;
    const start = shouldStart(recorder, true);
    const release = retain(recorder);
    if (start) recorder.start();
    return release;
  }, [current]);

  return {
    /** 响应式状态 */
    status,
    /** 响应式 sessionId */
    sessionId,
    addTag,
    identify,
  };
}
