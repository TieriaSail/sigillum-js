import { EventRecorder } from '../../core/EventRecorder';
import type { MiniAppRecorderOptions, TrackEvent } from '../../core/types';
import type { EventInterceptor, MiniAppPlatformAdapter, Unsubscribe } from '../types';

interface LifecycleAdapter<T extends EventInterceptor> extends MiniAppPlatformAdapter {
  createEventInterceptor(handler: (event: TrackEvent) => void): T;
  emitScrollDepth(handler: (event: TrackEvent) => void, page: string): void;
  destroy(): void;
}

// Both entry points must agree on who owns a pause and which session a callback belongs to.
export function createLifecycle<T extends EventInterceptor>(
  adapter: LifecycleAdapter<T>,
  options: MiniAppRecorderOptions & { appVersion?: string },
  autoCapture = true,
) {
  const recorder = new EventRecorder(options, detach);
  const interceptor = adapter.createEventInterceptor(event => recorder.captureEvent(event));
  const subscriptions: Unsubscribe[] = [];
  let destroyed = false;
  let generation = 0;
  let pausedByHide = false;

  function release(list: Unsubscribe[]): void {
    for (const off of list.splice(0)) {
      try { off(); } catch { /* stale callbacks are also guarded */ }
    }
  }

  function detach(): void {
    generation++;
    pausedByHide = false;
    interceptor.stop();
    release(subscriptions);
  }

  function pause(): void {
    // Calling pause again while hidden takes ownership away from app_show.
    pausedByHide = false;
    if (recorder.getStatus() !== 'recording') return;
    interceptor.stop();
    recorder.pause();
  }

  function resume(): void {
    if (destroyed || recorder.getStatus() !== 'paused') return;
    pausedByHide = false;
    const id = generation;
    recorder.resume();
    if (autoCapture && id === generation && recorder.getStatus() === 'recording') interceptor.start();
  }

  function start(): void {
    if (destroyed || recorder.getStatus() === 'recording' || recorder.getStatus() === 'paused') return;
    const id = ++generation;
    const current = () => id === generation && !destroyed;
    const recording = () => current() && recorder.getStatus() === 'recording';
    recorder.start(adapter.platform, options.appVersion);
    if (autoCapture && recording()) interceptor.start();

    // A native registration can throw or synchronously stop/restart the recorder.
    // Keep incomplete pairs local so rollback never removes a newer session's listeners.
    function subscribe(...register: Array<() => Unsubscribe>): void {
      const pending: Unsubscribe[] = [];
      try {
        for (const add of register) {
          if (!current()) break;
          pending.push(add());
        }
        if (current()) subscriptions.push(...pending);
        else release(pending);
      } catch (error) {
        release(pending);
        try { options.onError?.(error instanceof Error ? error : new Error(String(error))); }
        catch { /* isolate diagnostics */ }
      }
    }

    if (options.monitoring?.capture?.pageLifecycle !== false) {
      subscribe(
        () => adapter.onPageShow(page => {
          if (!recording()) return;
          recorder.captureEvent({
            type: 'page_enter', timestamp: Date.now(),
            data: { page: page.path, from: recorder.getCurrentPage(), query: page.query },
          });
        }),
        () => adapter.onPageHide(page => {
          if (!recording()) return;
          adapter.emitScrollDepth(event => {
            if (recording()) recorder.captureEvent(event);
          }, page.path);
          if (!recording()) return;
          recorder.captureEvent({ type: 'page_leave', timestamp: Date.now(), data: { page: page.path } });
        }),
      );
    }
    subscribe(
      () => adapter.onAppShow(() => {
        if (!current()) return;
        if (pausedByHide) resume();
        if (recording()) recorder.captureEvent({ type: 'app_show', timestamp: Date.now(), data: {} });
      }),
      () => adapter.onAppHide(() => {
        if (!recording()) return;
        recorder.captureEvent({ type: 'app_hide', timestamp: Date.now(), data: {} });
        if (!recording()) return;
        pausedByHide = true;
        interceptor.stop();
        recorder.pause();
      }),
    );
  }

  function destroy(): void {
    if (destroyed) return;
    destroyed = true;
    detach();
    recorder.destroy();
    adapter.destroy();
  }

  return { recorder, interceptor, start, pause, resume, destroy };
}
