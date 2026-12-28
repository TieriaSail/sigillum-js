type Action = () => void;

// A host can retain a callback even after removal. Leave it with no recorder
// reference and no work to do, including when cleanup itself throws.
function relay(action: Action | undefined) {
  return { invoke: () => action?.(), detach: () => { action = undefined; } };
}

// One scope per successful start or resume. Registration can synchronously
// pause or restart capture before returning its cleanup handle.
export function recordingResources(report: (error: unknown) => void) {
  const pending = new Set<Action>();
  let closed = false;

  function run(cleanup: Action) {
    try { cleanup(); } catch (error) { report(error); }
  }
  function own(cleanup: Action): Action {
    if (closed) run(cleanup);
    else pending.add(cleanup);
    return () => { if (pending.delete(cleanup)) run(cleanup); };
  }

  function listen(target: EventTarget, name: string, handler: Action) {
    if (closed) return;
    const slot = relay(handler);
    try { target.addEventListener(name, slot.invoke); }
    finally {
      own(() => {
        slot.detach();
        target.removeEventListener(name, slot.invoke);
      });
    }
  }

  function interval(handler: Action, ms: number) {
    if (closed) return;
    const slot = relay(handler);
    let handle: ReturnType<typeof setInterval>;
    try { handle = setInterval(slot.invoke, ms); }
    catch (error) { slot.detach(); throw error; }
    own(() => { slot.detach(); clearInterval(handle); });
  }

  function timeout(handler: Action, ms: number): Action | undefined {
    if (closed) return;
    let fired = false;
    let cancel: Action | undefined;
    const slot = relay(() => {
      if (closed || fired) return;
      fired = true;
      cancel?.();
      handler();
    });
    let handle: ReturnType<typeof setTimeout>;
    try { handle = setTimeout(slot.invoke, ms); }
    catch (error) { slot.detach(); throw error; }
    cancel = own(() => { slot.detach(); clearTimeout(handle); });
    if (fired) cancel();
    return fired || closed ? undefined : cancel;
  }

  function close() {
    if (closed) return;
    closed = true;
    for (const release of pending) run(release);
    pending.clear();
  }
  return Object.freeze({ listen, interval, timeout, own, close });
}

export type RecordingResources = ReturnType<typeof recordingResources>;
