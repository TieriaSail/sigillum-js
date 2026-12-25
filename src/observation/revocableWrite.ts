/** A synchronous host may revoke consent from inside its storage setter.
 * Finish the outer write (even if it throws) before writing the tombstone.
 * This only orders operations for one owner. Storage still has to provide CAS. */
export function revocableWrite(remove: () => boolean) {
  let writing = false, pending = false, erasing = false;
  function erase(): boolean {
    if (writing) {
      pending = true;
      return false; // The caller cannot claim a durable deletion yet.
    }
    if (erasing) return false;
    erasing = true;
    try { return remove(); }
    finally { erasing = false; }
  }
  function write(commit: () => boolean): boolean {
    if (writing || erasing) return false;
    writing = true;
    try {
      const saved = commit();
      return saved && !pending;
    } finally {
      writing = false;
      if (pending) {
        pending = false;
        erase();
      }
    }
  }
  return { write, erase };
}

// A retained abort listener must not retain a retired storage adapter.
export function abortListener(onAbort: () => void) {
  let action: (() => void) | undefined = onAbort;
  return {
    notify: () => action?.(),
    detach() { action = undefined; },
  };
}
