// Create one per application. Each show (including a return to a cached page)
// obtains fresh authorization, recording ID and storage from the host.
export function pageVisits(open) {
  let current, disposed = false, switching = false;
  function close(visit, complete) {
    if (!visit || current !== visit) return false;
    current = undefined;
    try {
      if (complete) visit.recorder.hide();
      return true;
    } finally {
      visit.recorder();
    }
  }
  return {
    show(page) {
      if (disposed || switching) return;
      switching = true;
      try {
        close(current, true);
        if (disposed) return;
        const recorder = open(page);
        if (!recorder) return;
        if (disposed) { recorder(); return; }
        const visit = { recorder };
        current = visit;
        return { recorder, hide: () => close(visit, true), unload: () => close(visit, true) };
      } finally { switching = false; }
    },
    dispose() {
      disposed = true;
      close(current, false);
    },
  };
}
