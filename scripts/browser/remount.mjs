// Shared by the hosted page and the local, synthetic DOM acceptance harness.
// Keep user-visible effects independent of the two optional SDKs.
export async function remount({ logging, SessionRecorder }) {
  const root = document.querySelector('main');
  const before = history.pushState;
  const check = (value, message) => { if (!value) throw Error('Remount: ' + message); };
  const trace = [], persisted = [], sessions = new Set();
  for (let cycle = 1; cycle <= 2; cycle++) {
    const owner = 'owner-' + cycle;
    const original = location.href;
    const form = document.createElement('form');
    form.innerHTML = '<button type="submit">Save</button><output></output>';
    root.replaceChildren(form);
    const button = form.querySelector('button');
    const output = form.querySelector('output');
    let logger, first, calls = 0, finish;
    const saved = new Promise(resolve => { finish = resolve; });
    const recorder = SessionRecorder && new SessionRecorder({
      cache: { enabled: false }, maxDuration: 0,
      onEventEmit() { first ??= recorder.getSummary()?.visitedUrls; },
    });
    function submit(event) {
      event.preventDefault();
      check(this === form && event.currentTarget === form, 'changed callback receiver');
      calls++;
      output.textContent = 'Saved ' + cycle;
      trace.push(output.textContent);
      logger?.info('submitted-' + cycle);
      history.pushState({ cycle }, '', '#saved-' + cycle);
    }
    try {
      form.addEventListener('submit', submit);
      if (logging) {
        const { AemeathLogger, UploadPlugin, OfflinePersistencePlugin } = logging;
        logger = new AemeathLogger({ enableConsole: false });
        const name = 'remount-' + cycle;
        const offline = new OfflinePersistencePlugin({ storage: 'indexeddb', dbName: name, key: name });
        logger.on('delivery:persisted', ({ logId }) => persisted.push(logId));
        logger.use(offline);
        logger.use(new UploadPlugin({
          cache: { enabled: false }, saveOnUnload: false,
          queue: { deduplicationDelay: 10 },
          onUpload: async log => { finish(log); return { success: true }; },
        }));
        await offline.whenReady();
        check(offline.getStatus().backend === 'indexeddb', 'wrong storage');
      }
      if (recorder) {
        recorder.identify(owner);
        recorder.start();
        check(first?.[0] === original && history.pushState !== before, 'driver not attached');
        recorder.pause();
        check(history.pushState === before, 'driver not detached');
      }
      history.replaceState(null, '', '#hidden-' + cycle);
      history.replaceState(null, '', '#edit-' + cycle);
      const edit = location.href;
      recorder?.resume();
      button.click();
      check(calls === 1 && location.hash === '#saved-' + cycle, 'lost submission');
      if (logger) {
        let timer;
        try {
          const log = await Promise.race([saved, new Promise((_, reject) => {
            timer = setTimeout(() => reject(Error('Missing upload')), 4000);
          })]);
          check(log.message === 'submitted-' + cycle && persisted.length === cycle &&
            persisted[cycle - 1] === log.logId, 'wrong durable owner');
        } finally { clearTimeout(timer); }
      }
      if (recorder) {
        await recorder.stop();
        const { sessionId, metadata, summary, events } = recorder.exportRecording().recording;
        check(!sessions.has(sessionId) && metadata.user.userId === owner, 'mixed recording owners');
        sessions.add(sessionId);
        check(events.some(event => event.type === 2), 'missing snapshot');
        check(summary.visitedUrls.length === 3 && summary.visitedUrls[0] === location.href &&
          summary.visitedUrls.includes(original) && summary.visitedUrls.includes(edit), 'wrong visits');
        check(summary.routeChangeCount === 1 && summary.routeChanges[0].from === edit, 'wrong route');
      }
    } finally {
      form.removeEventListener('submit', submit);
      form.remove();
      recorder?.destroy();
      logger?.destroy();
    }
    check(history.pushState === before, 'history not restored');
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    check(calls === 1 && !root.childElementCount, 'detached page still active');
    history.pushState(null, '', '#after-' + cycle);
    trace.push(location.hash);
  }
  return { trace, persisted: new Set(persisted).size, sessions: sessions.size };
}
