// Run with the SDK extracted from the candidate, in a fresh browsing context.
export async function verifyResources(SessionRecorder) {
  const check = (ok, reason) => { if (!ok) throw Error(reason); };
  const timer = globalThis.setTimeout;
  const add = window.addEventListener;
  const push = history.pushState;
  const replace = history.replaceState;
  const duration = 192837;
  const expired = [];
  const listeners = [];
  let interrupt = false;
  const recorder = new SessionRecorder({
    maxDuration: duration, cache: { enabled: false }, onUpload: async () => ({ success: true }),
  });

  function outcomes(fn) {
    const attempt = call => {
      try { return 'result:' + String(call()); }
      catch (error) { return 'error:' + error.name; }
    };
    return JSON.stringify([
      attempt(() => fn(null, '')),
      ...[undefined, null, {}, history].map(receiver => attempt(() => fn.call(receiver, null, ''))),
      attempt(() => Reflect.apply(fn, history, [])),
    ]);
  }
  const baseline = [outcomes(push), outcomes(replace)];
  globalThis.setTimeout = function (fn, ms, ...args) {
    if (ms > duration - 15000 && ms <= duration) expired.push(fn);
    return Reflect.apply(timer, this, [fn, ms, ...args]);
  };
  window.addEventListener = function (name, fn, ...args) {
    const result = Reflect.apply(add, this, [name, fn, ...args]);
    if (name === 'popstate') {
      listeners.push(fn);
      if (interrupt) recorder.pause();
    }
    return result;
  };
  try {
    recorder.start();
    check(history.pushState !== push && history.replaceState !== replace, 'history not installed');
    check(expired.length === 1 && listeners.length === 1, 'missing capture callbacks');
    check(outcomes(history.pushState) === baseline[0], 'pushState receiver behavior changed');
    check(outcomes(history.replaceState) === baseline[1], 'replaceState receiver behavior changed');
    const retained = history.pushState;
    const outer = function (...args) { return Reflect.apply(retained, this, args); };
    history.pushState = outer;
    recorder.pause();
    check(history.pushState === outer && history.replaceState === replace, 'lost outer hook');
    history.pushState(null, '', '#paused');
    listeners[0].call(window, new PopStateEvent('popstate'));
    check(recorder.getRouteChanges().length === 0, 'retired observer wrote a route');
    delete history.pushState;
    check(history.pushState === push, 'history did not recover');
    recorder.resume();
    expired[0]();
    check(recorder.getStatus() === 'recording', 'retired timeout stopped capture');
    history.replaceState(null, '', '#active');
    check(recorder.getRouteChanges().length === 1, 'active route missed or duplicated');
    await recorder.stop();
    check(recorder.getStatus() === 'stopped', 'stop failed');
    interrupt = true;
    recorder.start();
    check(recorder.getStatus() === 'paused', 'interrupt not delivered');
    check(history.pushState === push && history.replaceState === replace, 'late hook after pause');
    check(expired.length === 2 && listeners.length === 3, 'unexpected registration count');
  } finally {
    recorder.destroy();
    globalThis.setTimeout = timer;
    window.addEventListener = add;
  }
}
