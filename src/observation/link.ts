/** Independent wire reader. Never import a logger, device identifier or recorder here. */
export interface RecordingLink {
  readonly version: 1;
  readonly scope: string;
  readonly sessionId: string;
  readonly runtimeId: string;
  readonly policyVersion: string;
  readonly identityEpoch: number;
  readonly occurredAtMs: number;
  readonly elapsedMs: number;
  readonly clockEpoch: number;
  readonly clockQuality: 'estimated' | 'monotonic' | 'discontinuous';
  readonly sampleRate: number;
  readonly viewId?: string;
  readonly actionId?: string;
  readonly resourceId?: string;
  readonly observedViewId?: string;
}

export const identifier = (v: unknown): v is string =>
  typeof v === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(v);
export const counter = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

export function readRecordingLink(value: unknown): RecordingLink | undefined {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const field = (key: string): unknown => Object.getOwnPropertyDescriptor(value, key)?.value;
    const scope = field('scope'), sessionId = field('sessionId'), runtimeId = field('runtimeId');
    const policyVersion = field('policyVersion'), identityEpoch = field('identityEpoch');
    const occurredAtMs = field('occurredAtMs'), elapsedMs = field('elapsedMs');
    const clockEpoch = field('clockEpoch'), clockQuality = field('clockQuality'), sampleRate = field('sampleRate');
    if (field('version') !== 1 || !identifier(scope) || !identifier(sessionId) || !identifier(runtimeId) ||
        !identifier(policyVersion) || !counter(identityEpoch) || !counter(occurredAtMs) ||
        !counter(elapsedMs) || !counter(clockEpoch) || typeof sampleRate !== 'number' ||
        !(sampleRate >= 0 && sampleRate <= 1) || (clockQuality !== 'monotonic' &&
          clockQuality !== 'estimated' && clockQuality !== 'discontinuous')) return;
    const refs: Record<string, string> = Object.create(null);
    for (const key of ['viewId', 'actionId', 'resourceId', 'observedViewId']) {
      const prop = Object.getOwnPropertyDescriptor(value, key);
      if (!prop) continue;
      if (!identifier(prop.value)) return;
      refs[key] = prop.value;
    }
    if (refs.observedViewId && !refs.resourceId) return;
    return Object.freeze({ version: 1 as const, scope, sessionId, runtimeId, policyVersion,
      identityEpoch, occurredAtMs, elapsedMs, clockEpoch, clockQuality, sampleRate, ...refs });
  } catch { return; }
}

// Only call on a projected link. Optional identifiers never come from prototypes.
export function hasView(link?: RecordingLink): link is RecordingLink & { viewId: string } {
  return !!link && Object.prototype.hasOwnProperty.call(link, 'viewId');
}
