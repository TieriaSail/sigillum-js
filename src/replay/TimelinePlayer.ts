/**
 * 事件时间轴回放器
 *
 * 将追踪事件按时间顺序播放，提供播放控制（播放/暂停/跳转/倍速）。
 * 纯逻辑，不依赖 DOM —— UI 渲染由外层组件负责。
 */

import type { TrackEvent } from '../core/types';

export type TimelinePlayerStatus = 'idle' | 'playing' | 'paused' | 'finished';

export interface TimelinePlayerOptions {
  events: TrackEvent[];
  speed?: number;
  onEvent?: (event: TrackEvent, index: number) => void;
  onStatusChange?: (status: TimelinePlayerStatus) => void;
  onProgress?: (currentTime: number, totalDuration: number) => void;
}

// Internal to the optional projection. A standalone timeline has no owner
// to notify and still propagates the application's original callback error.
export const frameFailures = new WeakMap<TimelinePlayer, () => void>();

export class TimelinePlayer {
  private events: TrackEvent[];
  private speed: number;
  private status: TimelinePlayerStatus = 'idle';

  private startTimestamp = 0;
  private totalDuration = 0;
  private currentIndex = 0;
  private playbackStart = 0;
  // Recording milliseconds, independent of the current playback speed.
  private pauseOffset = 0;
  private generation = 0;
  private ticking = false;
  private reportedTime?: number;
  private rafId: ReturnType<typeof requestAnimationFrame> | null = null;

  private onEvent?: (event: TrackEvent, index: number) => void;
  private onStatusChange?: (status: TimelinePlayerStatus) => void;
  private onProgress?: (currentTime: number, totalDuration: number) => void;

  constructor(options: TimelinePlayerOptions) {
    this.events = [...options.events].sort((a, b) => a.timestamp - b.timestamp);
    this.speed = Math.max(0.1, Number.isFinite(options.speed) ? options.speed! : 1);
    this.onEvent = options.onEvent;
    this.onStatusChange = options.onStatusChange;
    this.onProgress = options.onProgress;

    if (this.events.length > 0) {
      this.startTimestamp = this.events[0].timestamp;
      const lastEvent = this.events[this.events.length - 1];
      this.totalDuration = lastEvent.timestamp - this.startTimestamp;
    }
  }

  play(): void {
    if (this.status === 'playing') return;
    if (this.status === 'finished') {
      this.currentIndex = 0;
      this.pauseOffset = 0;
    }

    this.playbackStart = Date.now();
    const generation = ++this.generation;
    this.setStatus('playing');
    this.tick(generation);
  }

  pause(): void {
    if (this.status !== 'playing') return;
    this.pauseOffset = this.getCurrentTime();
    this.cancelFrame();
    this.setStatus('paused');
  }

  seekTo(timeMs: number): void {
    if (typeof timeMs !== 'number' || Number.isNaN(timeMs)) return;
    const clampedTime = Math.max(0, Math.min(timeMs, this.totalDuration));
    if (this.reportedTime === clampedTime) return;
    this.cancelFrame();
    const generation = this.generation;
    this.pauseOffset = clampedTime;
    this.playbackStart = Date.now();

    const targetTimestamp = this.startTimestamp + clampedTime;
    this.currentIndex = 0;
    for (let i = 0; i < this.events.length; i++) {
      if (this.events[i].timestamp > targetTimestamp) break;
      this.currentIndex = i;
    }

    if (this.status === 'finished') this.setStatus('paused');
    if (generation !== this.generation) return;
    if (this.status === 'playing') {
      this.tick(generation);
    } else {
      this.reportProgress(clampedTime);
    }
  }

  setSpeed(speed: number): void {
    if (!Number.isFinite(speed) || speed <= 0) return;
    if (this.status === 'playing') {
      this.pauseOffset = this.getCurrentTime();
      this.playbackStart = Date.now();
    }
    this.speed = speed;
  }

  getStatus(): TimelinePlayerStatus {
    return this.status;
  }

  getDuration(): number {
    return this.totalDuration;
  }

  getCurrentTime(): number {
    if (this.status === 'finished') return this.totalDuration;
    if (this.status !== 'playing') return this.pauseOffset;
    const elapsed = Math.max(0, Date.now() - this.playbackStart);
    return Math.min(this.pauseOffset + elapsed * this.speed, this.totalDuration);
  }

  getEvents(): TrackEvent[] {
    return this.events;
  }

  destroy(): void {
    this.cancelFrame();
    this.pauseOffset = 0;
    this.currentIndex = 0;
    this.setStatus('idle');
  }

  private reportProgress(time: number): void {
    if (this.reportedTime !== undefined) return;
    this.reportedTime = time;
    try {
      this.onProgress?.(time, this.totalDuration);
    } finally {
      this.reportedTime = undefined;
    }
  }

  private cancelFrame(): void {
    this.generation++;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private schedule(generation: number): void {
    this.rafId = requestAnimationFrame(() => {
      if (generation !== this.generation) return;
      this.rafId = null;
      try { this.tick(generation); }
      catch (error) {
        if (generation === this.generation) frameFailures.get(this)?.();
        throw error;
      }
    });
  }

  private tick(generation: number): void {
    if (generation !== this.generation || this.status !== 'playing') return;
    // A user callback can seek or restart. Never recurse into the old batch.
    if (this.ticking) {
      this.schedule(generation);
      return;
    }
    this.ticking = true;
    try {
      const elapsed = this.getCurrentTime();
      const currentTimestamp = this.startTimestamp + elapsed;
      while (this.currentIndex < this.events.length) {
        const event = this.events[this.currentIndex];
        if (event.timestamp > currentTimestamp) break;
        const index = this.currentIndex++;
        this.onEvent?.(event, index);
        if (generation !== this.generation) return;
      }

      this.reportProgress(elapsed);
      if (generation !== this.generation) return;
      if (elapsed >= this.totalDuration) this.setStatus('finished');
      else this.schedule(generation);
    } finally {
      this.ticking = false;
    }
  }

  private setStatus(status: TimelinePlayerStatus): void {
    const prev = this.status;
    this.status = status;
    if (prev !== status) {
      this.onStatusChange?.(status);
    }
  }
}
