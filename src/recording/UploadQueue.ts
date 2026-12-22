import type {
  RecordingChunk, RecordingSummary, SessionMetadata, TagInfo, EventWithTime, SessionRecorderOptions, UploadResult,
} from '../types';
import type { CacheLease } from '../cacheOwnership';
import { copyChunk } from '../copyChunk';
import { uploadDecision } from '../uploadResult';

interface SealedChunk {
  // Transport transforms can change or omit fields. Only this flag closes the session.
  isFinal: boolean;
  identityVersion: number;
  chunk: RecordingChunk;
  end: number;
}

// A failed synchronous transform must never be acknowledged as a successful
// upload of an empty object, including on pagehide and crash recovery.
export function prepared<T extends object>(value: T): T {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('beforeUpload must return an object');
  }
  if (typeof (value as { then?: unknown }).then === 'function') {
    void Promise.resolve(value).catch(() => {});
    throw new TypeError('beforeUpload must be synchronous');
  }
  return value;
}

export interface Transport {
  options: Pick<SessionRecorderOptions, 'beforeUpload' | 'maxRetries'>;
  send(chunk: RecordingChunk): Promise<UploadResult>;
  error(error: unknown): void;
}

export function seal(chunk: RecordingChunk, options: Transport['options']): RecordingChunk {
  return options.beforeUpload
    ? copyChunk(prepared(options.beforeUpload(copyChunk(chunk))))
    : copyChunk(chunk);
}

interface UploadPort extends Transport {
  disabled(): boolean;
  revision(): number;
  checkpoint(): void;
}

interface WindowSnapshot {
  isFinal: boolean;
  sessionId: string;
  startTime: number;
  endTime: number;
  tags: TagInfo[];
  summary: RecordingSummary;
  metadata?: SessionMetadata;
  offset: number;
  events: EventWithTime[];
}

// One queue per recording. A closing queue retains the session lease until
// the final response and any outstanding cache writes have settled.
export class UploadQueue {
  lease?: CacheLease;
  closing = false;
  private retired = false;
  index = 0;
  confirmed = 0;
  private inFlight: Promise<boolean> | null = null;
  private pending: SealedChunk | null = null;

  get cancelled(): boolean { return this.retired; }
  cancel(): void { this.retired = true; }

  get active(): boolean { return !!this.inFlight; }
  get hasDelivery(): boolean { return !!this.pending || this.active; }

  async enqueue(snapshot: WindowSnapshot, port: UploadPort): Promise<boolean> {
    const { isFinal, sessionId, startTime, endTime, tags, summary, metadata, offset } = snapshot;
    if (this.active && !isFinal) return false;
    const end = offset + snapshot.events.length;
    const identityVersion = port.revision();
    const from = this.confirmed;
    const range = snapshot.events.slice(from - offset);

    if (this.inFlight) await this.inFlight;
    const work = Promise.resolve().then(async () => {
      if (port.disabled() || this.cancelled || identityVersion !== port.revision()) return false;
      if (this.pending) {
        const pending = this.pending;
        if (!await this.sendSealed(port, pending)) return false;
        if (pending.isFinal) return true;
      }
      if (identityVersion !== port.revision()) return false;
      // A previous attempt may have acknowledged part of the captured range.
      const events = this.confirmed === from ? range : range.slice(this.confirmed - from);
      if (!events.length && !isFinal) return true;
      const chunk: RecordingChunk = {
        sessionId, chunkIndex: this.index, isFinal, events,
        startTime: this.index === 0 ? startTime : (events[0]?.timestamp ?? endTime),
        endTime, tags, summary,
        metadata: this.index === 0 ? metadata : undefined,
      };
      try {
        const sealed = seal(chunk, port.options);
        this.pending = { chunk: sealed, end, identityVersion, isFinal };
      } catch (error) {
        port.error(error);
        return false;
      }
      return this.sendSealed(port, this.pending);
    });
    this.inFlight = work;
    try {
      return await work;
    } finally {
      if (this.inFlight === work) this.inFlight = null;
    }
  }

  private async sendSealed(port: UploadPort, pending: SealedChunk): Promise<boolean> {
    const { chunk, end } = pending;
    const maxRetries = port.options.maxRetries ?? 3;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (port.disabled() || this.cancelled || pending.identityVersion !== port.revision()) return false;
      try {
        const result = await port.send(copyChunk(chunk));
        if (port.disabled() || this.cancelled) return false;
        const decision = uploadDecision(result);
        if (decision === 'confirmed') {
          this.pending = null;
          this.confirmed = end;
          this.index++;
          if (!pending.isFinal) port.checkpoint();
          return true;
        }
        if (decision === 'invalid') port.error(new Error('Invalid upload result'));
        if (decision !== 'retry') return false;
      } catch (error) {
        if (port.disabled() || this.cancelled) return false;
        if (attempt >= maxRetries) {
          port.error(error);
          return false;
        }
      }
      if (attempt < maxRetries) {
        await new Promise(r => setTimeout(r, Math.min(1000 * Math.pow(2, attempt), 10000)));
      }
    }
    return false;
  }
}
