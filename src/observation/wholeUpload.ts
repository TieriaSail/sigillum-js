import { DEFAULT_FIELD_MAPPING } from '../FieldMapper';
import type { FieldMapping, RawRecordingData, RecordingChunk, UploadResult } from '../types';

type Environment = Pick<RawRecordingData, 'url' | 'userAgent' | 'screenResolution' | 'viewport'>;
type Body = Record<string, unknown>;
export interface WholeUploadOptions {
  onUpload(body: Body): Promise<UploadResult>;
  beforeUpload?(body: Body): Body;
  fieldMapping?: FieldMapping[];
  /** Supply approved values for this specific session. Never sample the current tab on recovery. */
  environment?(sessionId: string): Environment;
}

/** Explicit v1 compatibility. The normal chunk queue still owns transport attempts. */
export function wholeUploadV1(options: WholeUploadOptions) {
  const denied = { success:false, shouldRetry:false } as const;
  return {
    chunkedUpload: { enabled:false, trimEventsAfterUpload:false },
    async onUpload(part: RecordingChunk): Promise<UploadResult> {
      if (part.chunkIndex !== 0 || part.isFinal !== true || part.isRecovery ||
          !Number.isSafeInteger(part.startTime) || !Number.isSafeInteger(part.endTime) ||
          part.startTime < 0 || part.endTime < part.startTime || !part.events.length) return { ...denied };
      const { sessionId, events, tags, summary, metadata, startTime, endTime } = part;
      const environment = options.environment?.(sessionId) ?? {
        url:'', userAgent:'', screenResolution:'', viewport:{ width:0, height:0 },
      };
      const raw: RawRecordingData = { ...environment, sessionId, events, tags, summary, metadata,
        startTime, endTime, duration:endTime - startTime };
      const body: Body = {};
      for (const [from,to,convert] of options.fieldMapping ?? DEFAULT_FIELD_MAPPING) {
        if (['__proto__','constructor','prototype'].includes(to) ||
            Object.prototype.hasOwnProperty.call(body,to)) return { ...denied };
        if (!Object.prototype.hasOwnProperty.call(raw,from)) continue;
        const value = raw[from as keyof RawRecordingData];
        if (value !== undefined) body[to] = convert ? convert(value) : value;
      }
      const ready = options.beforeUpload ? options.beforeUpload(body) : body;
      if (!ready || typeof ready !== 'object' || Array.isArray(ready)) return { ...denied };
      return options.onUpload(ready);
    },
  };
}
