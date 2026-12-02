'use strict';

const $ = (id) => document.getElementById(id);
const secure = location.protocol === 'https:';
const sessionKey = 'jarvis.mobile.pairing.v1';
const pairCode = $('pair-code');
const deviceName = $('device-name');
const pairButton = $('pair-submit');
const taskInput = $('task-input');
const taskButton = $('task-submit');
const shortcuts = $('shortcuts');
const keyInput = $('device-key');
const revealButton = $('reveal-key');
const statuses = {
  queued: ['排队中', 'active'], running: ['执行中', 'active'],
  waiting_user: ['等待确认', 'caution'], approval: ['等待确认', 'caution'],
  stuck: ['暂时停滞', 'caution'], review: ['待验收', 'caution'],
  done: ['已完成', 'good'], completed: ['已完成', 'good'],
  failed: ['失败', 'error'], cancelled: ['已取消', ''], interrupted: ['已中断', 'caution'],
};
const dateFormat = new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

let session = readSession();
let pairing = false;
let submitting = false;
let refreshInFlight = false;
let pollTimer;
let taskRows = [];
let taskSnapshot = '';
let listRevision = 0;
let pendingRequest = null;

function feedback(id, message = '', tone = '') {
  const el = $(id);
  if (el.textContent !== message) el.textContent = message;
  el.hidden = !message;
  el.dataset.tone = tone;
}

function connection(state, label) {
  const pill = $('connection');
  if (pill.textContent !== label) pill.textContent = label;
  pill.dataset.state = state;
}

function readSession() {
  if (!secure) return null;
  try {
    const saved = JSON.parse(localStorage.getItem(sessionKey));
    if (typeof saved?.token === 'string' && saved.token) return saved;
  } catch { /* Safari may block storage in some browsing modes. */ }
  return null;
}

function showSession() {
  $('pair-view').hidden = Boolean(session);
  $('tasks-view').hidden = !session;
  if (session) {
    $('base-url').value = location.origin;
    $('device-label').textContent = `${session.name || 'iPhone'} → MAC`;
    connection('', '正在连接');
    feedback('list-feedback', '正在读取任务…');
  } else {
    connection('', '未配对');
  }
  updateButtons();
}

function loseSession() {
  session = null;
  try { localStorage.removeItem(sessionKey); } catch { /* Already unavailable. */ }
  stopPoll();
  hideKey();
  shortcuts.open = false;
  taskRows = [];
  taskSnapshot = '';
  $('task-list').replaceChildren();
  showSession();
  feedback('notice', '设备连接已失效。请在 Mac 上生成新配对码后重新连接。');
}

function updateButtons() {
  pairButton.disabled = !secure || pairing || !/^[0-9]{8}$/.test(pairCode.value) || !deviceName.value.trim();
  taskButton.disabled = !session || submitting || !taskInput.value.trim();
}

async function api(path, { method = 'GET', token, body } = {}) {
  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body) headers['Content-Type'] = 'application/json';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch(path, {
      method, headers, body: body ? JSON.stringify(body) : undefined,
      mode: 'same-origin', credentials: 'omit', cache: 'no-store', redirect: 'error', signal: controller.signal,
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      const e = new Error(typeof result?.error?.message === 'string' ? result.error.message : '');
      e.status = response.status;
      throw e;
    }
    return result;
  } finally {
    clearTimeout(timer);
  }
}

function errorMessage(error, fallback) {
  if (error.status === 429) return '操作太频繁，请稍后再试。';
  return error.status && error.message ? error.message : fallback;
}

function readPairFragment() {
  const code = new URLSearchParams(location.hash.slice(1)).get('code');
  if (code === null) return;
  history.replaceState(history.state, '', location.pathname + location.search);
  if (/^[0-9]{8}$/.test(code)) pairCode.value = code;
}

function normalizeCode() {
  pairCode.value = pairCode.value.replace(/[^0-9]/g, '').slice(0, 8);
  updateButtons();
}

$('pair-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (pairButton.disabled) return;
  pairing = true;
  pairCode.readOnly = deviceName.readOnly = true;
  updateButtons();
  feedback('pair-feedback', '正在验证配对码…');
  try {
    const name = deviceName.value.trim();
    const result = await api('/v1/pairs', { method: 'POST', body: { code: pairCode.value, name } });
    if (typeof result?.token !== 'string' || !result.token) throw new Error();
    session = { token: result.token, name: result.device?.name || name };
    let saved = true;
    try { localStorage.setItem(sessionKey, JSON.stringify(session)); } catch { saved = false; }
    pairCode.value = '';
    feedback('pair-feedback');
    showSession();
    feedback('notice', saved ? '' : 'Safari 未能保存配对。此页面可以使用，关闭后可能需要重新配对。');
    startPoll();
  } catch (error) {
    const fallback = error.status === 400 || error.status === 403
      ? '配对码无效或已过期。请在 Mac 上生成新配对码。'
      : '无法连接 Mac。确认 JARVIS 仍在运行后重试。';
    feedback('pair-feedback', errorMessage(error, fallback), 'error');
  } finally {
    pairing = false;
    pairCode.readOnly = deviceName.readOnly = false;
    updateButtons();
  }
});

function node(tag, className, content) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (content) el.textContent = content;
  return el;
}

function renderTask(task) {
  const item = node('li', 'task');
  const head = node('div', 'task-head');
  const [label, tone] = Object.prototype.hasOwnProperty.call(statuses, task.status) ? statuses[task.status] : [task.status || '状态未知', ''];
  const status = node('span', 'task-status', label);
  status.dataset.tone = tone;
  head.append(node('h3', 'task-title', task.title || '未命名任务'), status);
  item.append(head);
  for (const content of new Set([task.progress?.message, task.summary, task.error])) {
    if (typeof content === 'string' && content.trim()) item.append(node('p', 'task-text', content));
  }
  if (tone === 'active' && typeof task.progress?.percent === 'number' && Number.isFinite(task.progress.percent)) {
    const bar = node('progress');
    bar.max = 100;
    bar.value = Math.min(100, Math.max(0, task.progress.percent));
    bar.setAttribute('aria-label', '任务进度');
    item.append(bar);
  }
  const date = new Date(task.updatedAt);
  if (task.updatedAt && Number.isFinite(date.getTime())) {
    const time = node('time', '', dateFormat.format(date));
    time.dateTime = date.toISOString();
    item.append(time);
  }
  return item;
}

function renderTasks(tasks) {
  const snapshot = JSON.stringify(tasks);
  if (snapshot !== taskSnapshot) {
    taskSnapshot = snapshot;
    taskRows = tasks;
    $('task-list').replaceChildren(...tasks.map(renderTask));
  }
  feedback('list-feedback', tasks.length ? '' : '还没有任务。发送第一条指令后，执行进度会显示在这里。');
}

async function refreshTasks() {
  if (!session || document.hidden || refreshInFlight) return;
  const active = session;
  const revision = listRevision;
  refreshInFlight = true;
  $('refresh').disabled = true;
  try {
    const result = await api('/v1/tasks', { token: active.token });
    if (active !== session) return;
    if (!Array.isArray(result?.tasks)) throw new Error();
    if (revision === listRevision) renderTasks(result.tasks);
    connection('online', 'Mac 在线');
  } catch (error) {
    if (active !== session) return;
    if (error.status === 401) { loseSession(); return; }
    connection('offline', '连接中断');
    feedback('list-feedback', errorMessage(error, '暂时读不到任务。确认 Mac 的连接后，点「刷新」重试。'), 'error');
  } finally {
    refreshInFlight = false;
    $('refresh').disabled = false;
  }
}

function stopPoll() {
  clearInterval(pollTimer);
  pollTimer = undefined;
}

function startPoll() {
  stopPoll();
  if (!session || document.hidden) return;
  void refreshTasks();
  pollTimer = setInterval(refreshTasks, 6000);
}

function requestId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const x = Array.from(bytes, (n) => n.toString(16).padStart(2, '0')).join('');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

$('task-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (taskButton.disabled) return;
  const active = session;
  const instruction = taskInput.value.trim();
  if (pendingRequest?.instruction !== instruction) pendingRequest = { instruction, requestId: requestId() };
  submitting = true;
  taskInput.readOnly = true;
  updateButtons();
  feedback('submit-feedback', '正在发送…');
  try {
    const result = await api('/v1/tasks', { method: 'POST', token: active.token, body: pendingRequest });
    if (active !== session) return;
    if (typeof result?.task?.id !== 'string') throw new Error();
    pendingRequest = null;
    taskInput.value = '';
    taskInput.blur();
    listRevision += 1;
    renderTasks([result.task, ...taskRows.filter((task) => task.id !== result.task.id)]);
    connection('online', 'Mac 在线');
    feedback('submit-feedback', result.message || '任务已送达 Mac。', 'good');
    void refreshTasks();
  } catch (error) {
    if (active !== session) return;
    if (error.status === 401) { loseSession(); return; }
    feedback('submit-feedback', errorMessage(error, '没有收到 Mac 的确认。原样重试可避免重复提交。'), 'error');
  } finally {
    submitting = false;
    taskInput.readOnly = false;
    updateButtons();
  }
});

function hideKey() {
  keyInput.value = '';
  $('key-field').hidden = true;
  revealButton.textContent = '显示设备密钥';
  revealButton.setAttribute('aria-expanded', 'false');
  feedback('copy-feedback');
}

async function copyValue(input) {
  if (!input.value) return;
  try {
    if (navigator.clipboard) {
      await navigator.clipboard.writeText(input.value);
    } else {
      input.focus();
      input.select();
      input.setSelectionRange(0, input.value.length);
      if (!document.execCommand('copy')) throw new Error();
    }
    if (shortcuts.open && input.value) feedback('copy-feedback', '已复制。', 'good');
  } catch {
    if (!shortcuts.open || !input.value) return;
    input.focus();
    input.select();
    input.setSelectionRange(0, input.value.length);
    feedback('copy-feedback', '自动复制未成功。请在上方输入框长按，选择「拷贝」。');
  }
}

pairCode.addEventListener('input', normalizeCode);
deviceName.addEventListener('input', updateButtons);
taskInput.addEventListener('input', () => {
  if (pendingRequest && pendingRequest.instruction !== taskInput.value.trim()) pendingRequest = null;
  feedback('submit-feedback');
  updateButtons();
});
$('refresh').addEventListener('click', refreshTasks);
revealButton.addEventListener('click', () => {
  if (!session || keyInput.value) { hideKey(); return; }
  keyInput.value = session.token;
  $('key-field').hidden = false;
  revealButton.textContent = '隐藏设备密钥';
  revealButton.setAttribute('aria-expanded', 'true');
});
shortcuts.addEventListener('toggle', () => { if (!shortcuts.open) hideKey(); });
$('copy-url').addEventListener('click', () => void copyValue($('base-url')));
$('copy-key').addEventListener('click', () => void copyValue(keyInput));
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { stopPoll(); hideKey(); }
  else startPoll();
});
window.addEventListener('hashchange', () => { readPairFragment(); updateButtons(); });

readPairFragment();
showSession();
if (!secure) feedback('notice', '请使用 Mac 提供的私人 HTTPS 地址打开任务台，才可安全配对。');
else startPoll();
