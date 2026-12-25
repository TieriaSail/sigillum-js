// One synthetic checkout flow. The uninstrumented host is the oracle.
export const modes = ['none', 'logging', 'replay', 'both'];
function check(result, label) { if (!result) throw Error('Checkout: ' + label); }
export async function checkout({ mode, logging, replay, document, request, resource }) {
  const trace = [];
  const container = document.querySelector('main');
  const button = document.querySelector('button');
  const expected = new Error('callback sentinel');
  const active = new AbortController();
  let tick = 0, epoch = 1, consent = true, callbacks = 0;
  const scope = { scope:'lab', identityEpoch:epoch, policyVersion:'v1' };
  const allowed = () => consent;
  const grant = { allowed, allowExport:allowed };
  const session = logging && new logging.ObservationSession({ ...scope,
    wall:() => 1700000000000 + tick, monotonic:() => tick, grant:{mode:'send',policyVersion:'v1'} });
  const index = logging?.createFeedbackIndex(session,grant);
  const records = replay?.createRecordingIndex(grant);
  const detach = index && records ? index.attach(records) : undefined;
  const projection = replay?.createSafeReplay(container,JSON.stringify({events:[
    {type:2,timestamp:0,data:{node:{type:0,id:1,childNodes:[]}}},
    {type:3,timestamp:7000,data:{source:0}},
  ]}),active.signal);
  const rows = Array.from({length:80},(_,i)=>({id:i,selected:false}));
  let clicks = 0;
  function click(event) {
    check(this === button && event.currentTarget === button, 'event receiver');
    rows[79].selected = !rows[79].selected;
    clicks++;
  }
  async function update(cb) {
    const response = await request('/checkout');
    return cb.call(rows[79],response.status);
  }
  button.addEventListener('click',click);
  try {
    check(!!logging === ['both','logging'].includes(mode) && !!replay === ['both','replay'].includes(mode),'mode');
    trace.push('login',epoch);
    const first = session?.startView('list');
    const part = detach && records.begin('visit',0);
    button.click();
    check(rows[79].selected && clicks === 1,'selection');
    tick = 6200;
    const pending = session?.startResource();
    const late = update(function(status) {
      callbacks++;
      check(this === rows[79], 'async receiver');
      return status;
    });
    tick = 7000;
    if (detach) check(part.end(7000),'seal');
    const detail = session?.startView('detail');
    trace.push('detail',await late);
    tick = 7800;
    const completion = pending?.completion();
    if (logging) {
      check(completion.viewId === first.link.viewId && completion.observedViewId === detail.link.viewId,'late result');
      check(index.mark('fault',completion),'feedback');
    }
    let hit;
    if (detach) {
      const feedback = index.exportJSON(), recordings = records.exportJSON();
      const lookup = () => replay.locateFeedback('fault',feedback,recordings,
        {...scope,feedbackAllowed:allowed,recordingAllowed:allowed});
      hit = lookup();
      check(hit.state === 'unique' && hit.hitMs === 6200 && hit.seekMs === 1200, 'jump');
      projection.seek(hit.seekMs);
      consent = false;
      check(lookup().state === 'forbidden' && !index.exportJSON() && !records.exportJSON(), 'withdrawal');
    }
    if (projection) check(projection.status().visual && container.childElementCount === 1, 'projection');
    try { await update(function() { callbacks++; throw expected; }); }
    catch (error) { check(error === expected,'error identity'); trace.push('caught'); }
    try { await request('/offline'); }
    catch (error) { check(error.name === 'TypeError','network error'); trace.push('offline'); }
    trace.push(await resource());
    const stale = session?.startResource();
    trace.push('logout',++epoch);
    session?.changeIdentity(epoch);
    if (session) check(!stale.completion() && !session.forLog(),'retired session');
    detach?.(); records?.dispose(); index?.dispose();
    active.abort();
    check(!container.childElementCount, 'clear projection');
    session?.destroy();
    button.click();
    button.removeEventListener('click',click);
    button.click();
    trace.push('after',callbacks,clicks,rows[79].selected);
    check(JSON.stringify(trace) === JSON.stringify(['login',1,'detail',503,'caught','offline','image-error','logout',2,'after',2,2,false]),'native trace');
    return { mode, trace, hitMs:hit?.hitMs ?? null };
  } finally {
    button.removeEventListener('click',click);
    active.abort(); detach?.(); records?.dispose(); index?.dispose(); session?.destroy();
  }
}
