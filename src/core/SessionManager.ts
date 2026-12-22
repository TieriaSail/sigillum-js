/**
 * 小程序会话管理器
 *
 * 管理会话 ID、会话元数据、上传（含重试）和分段上传逻辑。
 * 纯逻辑，不含任何平台 API 调用。
 */

import type {
  MiniAppSessionMetadata,
  MiniAppRecordingSummary,
  MiniAppRawRecordingData,
  MiniAppRecordingChunk,
  MiniAppRecorderOptions,
  TrackEvent,
} from './types';
import { SIGILLUM_SCHEMA_VERSION } from './types';
import { SDK_VERSION } from '../version';

import { diagnosticError, uploadDecision } from '../uploadResult';
import { copyChunk } from '../copyChunk';

interface Segment {
  chunk: MiniAppRecordingChunk;
  inFlight?: Promise<boolean>;
}

class ChunkState {
  next = 0;
  reserved = 0;
  confirmed = 0;
  pending = new Map<number, Segment>();
  sealed = false;
  final?: Promise<void>;
}

export class SessionManager {
  private sessionId = '';
  private startTime = 0;
  private endTime = 0;
  private metadata: MiniAppSessionMetadata | null = null;
  private options: MiniAppRecorderOptions;

  private chunks = new ChunkState();

  constructor(options: MiniAppRecorderOptions) {
    this.options = options;
  }

  /** 生成新会话 */
  initSession(metadata: MiniAppSessionMetadata): string {
    this.sessionId = `${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
    this.startTime = Date.now();
    this.endTime = 0;
    this.metadata = metadata;
    this.chunks = new ChunkState();
    return this.sessionId;
  }

  getSessionId(): string {
    return this.sessionId;
  }

  getStartTime(): number {
    return this.startTime;
  }

  getChunkIndex(): number {
    return this.chunks.confirmed;
  }

  markEnd(): number {
    this.endTime = Date.now();
    return this.endTime;
  }

  getMetadata(): MiniAppSessionMetadata | null {
    return this.metadata;
  }

  /** 构建完整录制数据 */
  buildRecordingData(
    events: TrackEvent[],
    summary: MiniAppRecordingSummary,
  ): MiniAppRawRecordingData {
    return {
      sessionId: this.sessionId,
      events: [...events],
      startTime: this.startTime,
      endTime: this.endTime || Date.now(),
      duration: (this.endTime || Date.now()) - this.startTime,
      metadata: this.metadata || undefined,
      summary,
    };
  }

  /** 带指数退避的重试执行器，返回是否成功 */
  private async retryWithBackoff(
    fn: () => Promise<{ success: boolean; shouldRetry?: boolean }>,
  ): Promise<boolean> {
    const state = this.chunks;
    const maxRetries = this.options.maxRetries ?? 3;
    let retries = 0;
    let lastError: Error | null = null;

    while (retries <= maxRetries) {
      if (state !== this.chunks) return false;
      try {
        const result = await fn();
        if (state !== this.chunks) return false;
        const decision = uploadDecision(result);
        if (decision === 'confirmed') return true;
        lastError = new Error(decision === 'invalid' ? 'Invalid upload result' : 'Upload failed');
        if (decision !== 'retry') {
          this.safeOnError(lastError);
          return false;
        }
      } catch (error) {
        if (state !== this.chunks) return false;
        lastError = diagnosticError(error);
        if (retries >= maxRetries) {
          this.safeOnError(lastError);
          return false;
        }
      }
      if (retries >= maxRetries) break;
      retries++;
      await new Promise(r => setTimeout(r, Math.min(1000 * Math.pow(2, retries - 1), 10000)));
    }

    if (lastError) {
      this.safeOnError(lastError);
    }
    return false;
  }

  /** 上传完整录制（含重试），自动包裹 SigillumRecording 信封 */
  async upload(
    events: TrackEvent[],
    summary: MiniAppRecordingSummary,
  ): Promise<void> {
    if (!this.options.onUpload || events.length === 0) return;
    const recording = this.buildRecordingData(events, summary);
    const envelope = {
      sigillum: true as const,
      schemaVersion: SIGILLUM_SCHEMA_VERSION,
      source: 'miniapp' as const,
      sdkVersion: SDK_VERSION,
      exportedAt: Date.now(),
      recording,
    };
    const snapshot = copyChunk(envelope);
    await this.retryWithBackoff(() => this.options.onUpload!(copyChunk(snapshot)));
  }

  /** Reserve a range once. Out-of-order responses cannot rewind it. */
  async uploadChunk(
    events: TrackEvent[],
    summary: MiniAppRecordingSummary,
    isFinal: boolean,
  ): Promise<void> {
    if (!this.options.onChunkUpload) return;
    const state = this.chunks;
    if (state.final) {
      if (isFinal) await state.final;
      return;
    }

    if (state.sealed && !isFinal) return;
    const earlier = [...state.pending.values()];
    const newEvents = events.slice(state.reserved);
    let next: Segment | undefined;
    if (!state.sealed && (newEvents.length || isFinal)) {
      try {
        const chunk = copyChunk({
          sessionId: this.sessionId,
          chunkIndex: state.next,
          isFinal,
          events: newEvents,
          startTime: state.next === 0 ? this.startTime : (newEvents[0]?.timestamp ?? Date.now()),
          endTime: Date.now(),
          summary,
          metadata: state.next === 0 ? (this.metadata || undefined) : undefined,
        });
        next = { chunk };
        state.pending.set(state.next++, next);
        state.sealed = isFinal;
        state.reserved = Math.max(state.reserved, events.length);
      } catch (error) {
        this.safeOnError(diagnosticError(error));
        return;
      }
    }

    const flush = async () => {
      for (const previous of earlier) {
        if (previous.inFlight) {
          if (!isFinal) continue;
          await previous.inFlight;
        }
        if (state.pending.has(previous.chunk.chunkIndex) &&
            !await this.sendSegment(state, previous)) return;
      }
      if (next) await this.sendSegment(state, next);
    };
    if (isFinal) {
      // Mark the session closed before invoking a potentially reentrant callback.
      state.final = Promise.resolve().then(flush);
      await state.final;
      if (state.pending.size) state.final = undefined;
    } else {
      await flush();
    }
  }

  private sendSegment(state: ChunkState, part: Segment): Promise<boolean> {
    if (!state.pending.has(part.chunk.chunkIndex)) return Promise.resolve(true);
    if (part.inFlight) return part.inFlight;
    if (state !== this.chunks) return Promise.resolve(false);
    let settle!: (success: boolean) => void;
    const task = new Promise<boolean>(resolve => { settle = resolve; });
    part.inFlight = task;
    const finish = (success: boolean) => {
      if (success) {
        state.pending.delete(part.chunk.chunkIndex);
        while (state.confirmed < state.next && !state.pending.has(state.confirmed)) {
          state.confirmed++;
        }
      }
      part.inFlight = undefined;
      settle(success);
    };
    this.retryWithBackoff(() => this.options.onChunkUpload!(copyChunk(part.chunk)))
      .then(finish, () => finish(false));
    return task;
  }

  private safeOnError(error: Error): void {
    try {
      this.options.onError?.(error);
    } catch {
      // Consumer onError must not break SDK internals
    }
  }

  reset(): void {
    this.sessionId = '';
    this.startTime = 0;
    this.endTime = 0;
    this.metadata = null;
    this.chunks = new ChunkState();
  }
}
