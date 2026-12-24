import { locateFeedback } from '../../dist/observation.js';

const byId = id => document.getElementById(id);
const form = document.querySelector('form');
const panel = document.querySelector('article');
const detail = panel.querySelector('dl');
const title = panel.querySelector('strong');
const messages = {
  forbidden:'当前授权或身份范围不匹配', invalid:'索引格式错误或文件超出限制',
  missing:'反馈编号没有匹配项', 'no-feedback':'请选择反馈索引',
  'feedback-only':'已定位访问，未提供录像索引', gap:'已定位访问，未找到覆盖该时刻的获准区间',
  approximate:'时间或覆盖范围不确定，仅列出候选', ambiguous:'多个区间重叠，请人工核对',
  explicit:'已匹配指定录像', unique:'已匹配唯一的连续区间',
};
let token = 0;
function clear() {
  token++;
  panel.hidden = true;
  detail.replaceChildren();
  title.textContent = '';
}
function line(label, value) {
  if (value === undefined) return;
  const dt = document.createElement('dt'), dd = document.createElement('dd');
  dt.textContent = label;
  dd.textContent = String(value);
  detail.append(dt,dd);
}
function show(result) {
  title.textContent = messages[result.state];
  const link = result.link;
  if (link) {
    line('发起访问',link.viewId);
    line('完成时访问',link.observedViewId);
    line('动作',link.actionId);
    line('请求',link.resourceId);
    line('时钟',link.clockQuality);
  }
  if (result.recordingId) {
    line('录像',result.recordingId);
    line('建议起播',result.seekMs + ' ms');
    line('反馈落点',result.hitMs + ' ms');
    line('区间终点（不含）',result.endMs + ' ms');
  }
  for (const item of result.candidates ?? [])
    line('候选',item.recordingId + ' · [' + item.startMs + ', ' + item.endMs + ') ms');
  panel.hidden = false;
}
form.addEventListener('input',clear);
form.addEventListener('reset',clear);
window.addEventListener('pagehide',() => form.reset());
form.addEventListener('submit',async event => {
  event.preventDefault();
  clear();
  const attempt = token;
  const allowed = () => token === attempt && byId('grant').checked;
  const read = async field => {
    if (!allowed()) return;
    const file = byId(field).files[0];
    if (!file) return;
    if (file.size > 524288) throw Error();
    return new TextDecoder('utf-8',{ fatal:true }).decode(await file.arrayBuffer());
  };
  try {
    if (!allowed()) return;
    const points = await read('feedback'), ranges = await read('recordings');
    if (!allowed()) return;
    show(locateFeedback(byId('ticket').value, points, ranges, {
      scope:byId('scope').value, identityEpoch:byId('epoch').valueAsNumber, policyVersion:byId('policy').value,
      feedbackAllowed:allowed, recordingAllowed:allowed,
    }));
  } catch { if (allowed()) show({state:'invalid'}); }
});
