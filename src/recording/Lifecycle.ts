import type { RecordingStatus } from '../types';

// Internal entry states include idle → paused when the owner changes during pause,
// and recording → idle when setup fails after the driver returned its handle.
const allowed: Record<RecordingStatus, readonly RecordingStatus[]> = {
  idle: ['recording', 'paused', 'stopped'],
  recording: ['idle', 'paused', 'stopped'],
  paused: ['recording', 'stopped'],
  stopped: [],
};

export class RecordingLifecycle {
  private phase: RecordingStatus = 'idle';
  private pausedAt: number | null = null;
  startTime = 0;
  endTime = 0;
  disabled = false;
  detaching = false;
  emitter: symbol | null = null;
  controls: Array<() => void> | null = null;

  get status(): RecordingStatus { return this.phase; }
  get live(): boolean { return this.phase === 'recording' || this.phase === 'paused'; }

  transition(next: RecordingStatus): boolean {
    if (this.disabled && next !== 'stopped') return false;
    if (this.phase === next || !allowed[this.phase].includes(next)) return false;
    this.phase = next;
    return true;
  }

  duration(): number {
    return (this.pausedAt ?? (this.endTime || Date.now())) - this.startTime;
  }

  startClock(): void { this.startTime = Date.now(); }
  pauseClock(): void { this.pausedAt = Date.now(); }

  resumeClock(): void {
    if (this.pausedAt !== null) {
      this.startTime += Date.now() - this.pausedAt;
      this.pausedAt = null;
    }
  }

  stopClock(): void {
    this.resumeClock();
    this.endTime = Date.now();
  }

  // rrweb may call into the SDK before returning the cleanup function.
  // Drain this generation's controls only once, even on startup failure.
  beginSetup(): () => void {
    // Keep the identity returned by the host, including a reactive array.
    this.controls = [];
    const queue = this.controls;
    return () => {
      if (this.controls !== queue) return;
      this.controls = null;
      for (const action of queue) action();
    };
  }

  reset(): void {
    this.phase = 'idle';
    this.startTime = this.endTime = 0;
    this.pausedAt = null;
    this.emitter = null;
    // A disabled instance must stay disabled across reset.
  }
}
