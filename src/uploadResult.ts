// A truthy string (including "false") must never authorize cache deletion
// or advance a recording's confirmed prefix. Both SDK entry points use
// the same boolean contract, even when a JS caller returns untyped JSON.
export function uploadDecision(value: unknown): 'confirmed' | 'retry' | 'failed' | 'invalid' {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'invalid';
  const { success } = value as { success?: unknown };
  if (success === true) return 'confirmed';
  if (success !== false) return 'invalid';
  const { shouldRetry } = value as { shouldRetry?: unknown };
  if (shouldRetry === true) return 'retry';
  return shouldRetry === undefined || shouldRetry === false ? 'failed' : 'invalid';
}

// Promise rejections and thrown values need not have a string representation.
// Never let error reporting bypass retry exhaustion or the closing cache write.
export function diagnosticError(error: unknown): Error {
  try { return error instanceof Error ? error : new Error(String(error)); }
  catch { return new Error('Unable to describe the original error'); }
}
