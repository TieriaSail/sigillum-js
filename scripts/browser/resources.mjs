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

// Exercise real rrweb startup and history callbacks in the installed package.
export async function verifySessionBoundaries(SessionRecorder) {
  const check = (ok, reason) => { if (!ok) throw Error(reason); };
  const original = location.href;
  const descriptor = Object.getOwnPropertyDescriptor(navigator, 'userAgent');
  let first;
  const recorder = new SessionRecorder({
    cache: { enabled: false }, maxDuration: 0,
    onEventEmit() { first ??= recorder.getSummary()?.visitedUrls; },
  });
  try {
    recorder.identify('first');
    recorder.start();
    check(first?.length === 1 && first[0] === original, 'Initial URL missing');
    recorder.pause();
    history.pushState(null, '', '#skipped');
    history.replaceState(null, '', '#current');
    recorder.resume();
    const summary = recorder.getSummary();
    check(summary.visitedUrls.length === 2 && summary.visitedUrls[0] === location.href &&
      summary.visitedUrls[1] === original && summary.routeChangeCount === 0, 'Paused navigation recorded');
    await recorder.stop();
    check(recorder.exportRecording()?.recording.metadata.user.userId === 'first', 'Missing original user');
    const previous = recorder.getSessionId();
    let reads = 0;
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      get() {
        if (++reads === 1) { recorder.identify('second'); recorder.start(); }
        return 'browser';
      },
    });
    const exported = recorder.exportRecording();
    check(reads > 0 && exported === null, 'Export crossed session boundary');
    check(recorder.getStatus() === 'recording' && recorder.getSessionId() !== previous &&
      recorder.getMetadata()?.user?.userId === 'second', 'Replacement session lost');
  } finally {
    if (descriptor) Object.defineProperty(navigator, 'userAgent', descriptor);
    else Reflect.deleteProperty(navigator, 'userAgent');
    recorder.destroy();
    history.replaceState(null, '', original);
  }
}
