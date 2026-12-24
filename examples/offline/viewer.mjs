import { locateFeedback } from 'sigillum-js/observation';
import { sample } from './samples.mjs';

const byId = id => document.getElementById(id);
const form = document.querySelector('form');
const panel = document.querySelector('article');
const detail = panel.querySelector('dl');
const title = panel.querySelector('strong');
const buttons = byId('samples').querySelectorAll('button');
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
  byId('chart').replaceChildren();
  byId('source').textContent = title.textContent = byId('note').textContent = '';
  for (const button of buttons) button.setAttribute('aria-pressed','false');
}
function element(tag, text) {
  const el = document.createElement(tag);
  el.textContent = text;
  return el;
}
function line(label, value) {
  if (value !== undefined) detail.append(element('dt',label), element('dd',String(value)));
}
function timeline({ seekMs, hitMs, endMs }) {
  // The colored part is a suggested lead-in, not a claim of coverage from zero.
  const track = element('div','');
  track.className = 'track';
  const lead = element('span','');
  lead.style.left = (seekMs / endMs * 100) + '%';
  lead.style.width = ((hitMs - seekMs) / endMs * 100) + '%';
  track.append(lead);
  const labels = element('div','');
  labels.className = 'scale';
  labels.append(element('span','0 ms'), element('span','起播 → 反馈落点'), element('span',endMs + ' ms'));
  byId('chart').append(track,labels);
}
function show(result, source) {
  byId('source').textContent = source;
  title.textContent = messages[result.state];
  const link = result.link;
  if (link) {
    line('发起访问',link.viewId);
    line('完成时访问',link.observedViewId);
    line('动作',link.actionId);
    line('请求',link.resourceId);
    line('时钟',link.clockQuality);
    if (link.observedViewId && link.viewId !== link.observedViewId)
      byId('note').textContent = '请求在另一次访问中完成。请回到发起访问核对操作，单凭时间顺序无法判断哪次响应改写了页面。';
  }
  if (result.recordingId) {
    line('录像',result.recordingId);
    line('建议起播',result.seekMs + ' ms');
    line('反馈落点',result.hitMs + ' ms');
    line('区间终点（不含）',result.endMs + ' ms');
    timeline(result);
  }
  for (const item of result.candidates ?? [])
    line('候选',item.recordingId + ' · [' + item.startMs + ', ' + item.endMs + ') ms');
  panel.hidden = false;
}
for (const button of buttons) button.addEventListener('click', () => {
  clear();
  byId('grant').checked = false;
  button.setAttribute('aria-pressed','true');
  const { id, feedback, recordings } = sample(button.dataset.case);
  show(locateFeedback(id, feedback, recordings, {
    scope:'demo', identityEpoch:1, policyVersion:'p1',
    feedbackAllowed:() => true, recordingAllowed:() => true,
  }), '合成示例 · ' + id);
});
function edited(event) {
  clear();
  if (!['ticket','grant'].includes(event.target.id)) byId('grant').checked = false;
}
form.addEventListener('input',edited);
form.addEventListener('change',edited);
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
    const bytes = await file.arrayBuffer();
    if (allowed()) return new TextDecoder('utf-8',{ fatal:true }).decode(bytes);
  };
  const present = result => {
    if (!allowed()) return;
    show(result, '本地文件');
    panel.focus();
  };
  try {
    if (!allowed()) return;
    const id = byId('ticket').value;
    const access = {
      scope:byId('scope').value, identityEpoch:byId('epoch').valueAsNumber, policyVersion:byId('policy').value,
      feedbackAllowed:allowed, recordingAllowed:allowed,
    };
    const points = await read('feedback');
    if (!allowed()) return;
    const origin = locateFeedback(id, points, undefined, access);
    if (origin.state !== 'feedback-only') return present(origin);
    const ranges = await read('recordings');
    if (allowed()) present(ranges === undefined ? origin : locateFeedback(id, points, ranges, access));
  } catch { present({state:'invalid'}); }
});
