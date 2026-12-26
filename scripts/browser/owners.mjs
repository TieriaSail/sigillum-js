// Use the package's original ESM entries. The React renderer is supplied by the host.
// The Vue entry accepts inject, onUnmounted and ref directly, without a Vue dependency.
export async function checkOwners({ React, createRoot, react, vue, SessionRecorder }) {
  const options = { cache: { enabled: false }, onUpload: async () => ({ success: true }) };
  const expect = (ok, step) => { if (!ok) throw Error('Shared recorder: ' + step); };
  const wait = async (ready, step) => {
    const deadline = performance.now() + 4000;
    while (!ready()) {
      expect(performance.now() < deadline, step);
      await new Promise(resolve => requestAnimationFrame(resolve));
    }
  };
  const views = [], mounted = new Set();
  const seen = [];
  const roots = [];
  let clicks = 0;
  function Tile({ id }) {
    views[id] = react.useSessionRecorder({
      ...options,
      onStatusChange(next) {
        if (id === 0 && next === 'recording') views[id].pause();
        if (id === 1) seen.push(next);
      },
    });
    React.useEffect(() => {
      mounted.add(id);
      return () => { mounted.delete(id); };
    }, [id]);
    return React.createElement('button', { onClick: () => { clicks++; } }, views[id].status);
  }
  let recorder;
  try {
    for (const id of [0, 1]) {
      const parent = document.body.appendChild(document.createElement('section'));
      const root = createRoot(parent);
      roots.push({ root, parent });
      root.render(React.createElement(Tile, { id }));
      await wait(() => mounted.has(id), 'render');
    }
    views[0].setSessionId('shared');
    await wait(() => views.every(v => v.sessionId === 'shared'), 'initial ID');
    recorder = views[0].getRecorder();
    expect(recorder === views[1].getRecorder(), 'different owners');
    views[1].start();
    await wait(() => views.every(v => v.status === 'paused'), 'nested pause');
    expect(seen.join(',') === 'recording,paused', 'transition order');
    views[0].setSessionId('ignored');
    const first = roots.shift();
    first.root.unmount();
    first.parent.remove();
    roots[0].parent.querySelector('button').click();
    views[1].resume();
    await wait(() => views[1].status === 'recording', 'resume');
    expect(clicks === 1 && views[1].sessionId === 'shared', 'remaining owner');
    views[1].pause();
    recorder.clearRecording();
    await wait(() => views[1].status === 'idle' && !views[1].sessionId, 'clear');
  } finally {
    for (const { root, parent } of roots) { root.unmount(); parent.remove(); }
    recorder?.destroy();
  }
  const mount = (injected, initial = 'recording') => {
    let release;
    const handle = vue.useAutoRecord(() => injected, fn => { release = fn; }, {
      ref: value => ({ value }), recorderOptions: options,
    });
    expect(handle.status.value === initial, 'Vue auto start');
    return { release, handle };
  };
  try {
    const first = mount();
    first.release();
    expect(first.handle.recorder.getStatus() === 'stopped', 'Vue stop');
    const second = mount();
    expect(second.handle.sessionId.value !== first.handle.sessionId.value, 'Vue remount');
    second.handle.recorder.pause();
    second.handle.recorder.clearRecording();
    expect(second.handle.status.value === 'idle' && !second.handle.sessionId.value, 'Vue clear');
    second.release();
  } finally {
    vue.resetRecorder();
  }
  // These entries have separate module scopes in the distributed package.
  const injected = new SessionRecorder(options);
  try {
    const a = mount(injected);
    expect(a.handle.recorder === injected, 'Vue injection');
    a.release();
    const b = mount(injected);
    await injected.stop();
    b.release();
    const c = mount(injected, 'stopped');
    injected.clearRecording();
    expect(c.handle.status.value === 'idle' && !c.handle.sessionId.value, 'injected clear');
    injected.setSessionId('chosen');
    expect(c.handle.sessionId.value === 'chosen', 'injected ID');
    injected.start();
    injected.destroy();
    expect(c.handle.status.value === 'idle' && !c.handle.sessionId.value, 'injected destroy');
    c.release();
  } finally {
    injected.destroy();
  }
  return { clicks, seen };
}
