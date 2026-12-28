import type { SessionMetadata } from '../types';

// Optional host properties may be unavailable or throw in embedded browsers.
// Read them independently so a metadata failure cannot block a cache owner write.
export function readOptional<T>(read: () => T, fallback: T): T {
  try { return read() ?? fallback; }
  catch { return fallback; }
}

function recordingEnvironment() {
  return {
    url: readOptional(() => window.location.href, ''),
    userAgent: readOptional(() => navigator.userAgent, ''),
    screenResolution: readOptional(() => `${window.screen.width}x${window.screen.height}`, ''),
    viewport: {
      width: readOptional(() => window.innerWidth, 0),
      height: readOptional(() => window.innerHeight, 0),
    },
  };
}

// A getter can synchronously request another cache snapshot. Nested reads
// have no usable host context and must not invoke that getter again.
export function environmentReader() {
  let reading = false;
  return () => {
    if (reading) return {
      url: '', userAgent: '', screenResolution: '', viewport: { width: 0, height: 0 },
    };
    reading = true;
    try { return recordingEnvironment(); }
    finally { reading = false; }
  };
}

export function collectMetadata(): SessionMetadata {
  const nav = readOptional(() => navigator as any, undefined);
  const conn = readOptional(() => nav.connection || nav.mozConnection || nav.webkitConnection, undefined);

  return {
    title: readOptional(() => document.title, ''),
    referrer: readOptional(() => document.referrer, ''),
    language: readOptional(() => navigator.language, ''),
    timezone: readOptional(() => Intl.DateTimeFormat().resolvedOptions().timeZone, ''),
    connectionType: readOptional(() => conn?.type || 'unknown', 'unknown'),
    connectionEffectiveType: readOptional(() => conn?.effectiveType || 'unknown', 'unknown'),
    deviceMemory: readOptional(() => nav.deviceMemory || 0, 0),
    hardwareConcurrency: readOptional(() => navigator.hardwareConcurrency || 0, 0),
    touchSupport: readOptional(() => 'ontouchstart' in window || navigator.maxTouchPoints > 0, false),
    devicePixelRatio: readOptional(() => window.devicePixelRatio || 1, 1),
  };
}
