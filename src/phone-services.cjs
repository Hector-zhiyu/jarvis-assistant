'use strict';

// Structured phone reads use the normal durable task queue, without a second model call.
// User text remains data. No dynamic tool name, script, or write operation is accepted.
const PREFIX = '[JARVIS_DAILY_V1]';
const TITLES = {permissions:'检查服务连接',system:'电脑实时状态',calendar:'查询日程',reminders:'查询待办',notes:'查询备忘录',mail:'查询最近邮件',web:'搜索公开网页',connect:'连接服务'};
const SERVICES = new Set(['permissions', 'system', 'calendar', 'reminders', 'notes', 'mail', 'web', 'connect']);
function parseService(instruction) {
  if (typeof instruction !== 'string' || !instruction.startsWith(PREFIX)) return null;
  const value = JSON.parse(instruction.slice(PREFIX.length));
  if (!value || Array.isArray(value) || typeof value !== 'object' || !SERVICES.has(value.service) ||
      Object.keys(value).some(key => !['service', 'query', 'start', 'end', 'resource'].includes(key))) throw new Error('日常服务请求格式无效。');
  for (const key of ['query', 'start', 'end', 'resource']) if (value[key] !== undefined && (typeof value[key] !== 'string' || value[key].length > 500 || value[key].includes('\0'))) throw new Error('日常服务参数无效。');
  if (value.service === 'connect' && !['calendar', 'reminders', 'notes', 'mail'].includes(value.resource)) throw new Error('请选择有效的授权服务。');
  return value;
}
const unavailable = label => ({ summary: `${label}尚未授权或应用未运行。请打开手机「日常服务 → 连接 Mac 服务」发起授权，并在 Mac 上确认系统提示。`, available: false });
function lines(value, keys) {
  const rows = Array.isArray(value) ? value : [...keys, 'items'].map(key => value?.[key]).find(Array.isArray) || [];
  return rows.slice(0, 12).map(row => [row.title || row.subject || row.name || row.id,
    row.start || row.due || row.dueAt || row.receivedAt || row.status,
    row.sender, row.snippet?.slice(0, 180), row.url || row.link].filter(Boolean).join(' · ')).join('\n');
}
async function runService(request, { mac, core, openApp, signal }) {
  signal.throwIfAborted();
  const execute = (name, args = {}) => mac.execute(name, args, { signal });
  const result = (summary, data) => ({ summary: String(summary).slice(0, 8000), available: true, service: request.service, ...(data ? { data } : {}) });
  if (request.service === 'system') {
    const data = await core('system_status', {});
    return result('Mac 系统实时状态：\n' + JSON.stringify(data, null, 2), data);
  }
  if (request.service === 'web') {
    if (!request.query?.trim()) throw new Error('请填写公开资料的搜索词。');
    const data = await core('search_web', { query: request.query });
    return result('公开网页查询结果：\n' + (lines(data, ['results', 'items']) || JSON.stringify(data)), data);
  }
  if (request.service === 'connect') {
    if (['notes', 'mail'].includes(request.resource)) await openApp?.(request.resource === 'notes' ? 'Notes' : 'Mail', signal);
    let data;
    try { data = await execute('mac_request_access', { resource: request.resource }); }
    catch (error) {
      if (error.code !== 'MAC_TIMEOUT') throw error;
      return { available: false, summary: 'Mac 系统授权尚未返回。请在 Mac 上处理 JARVIS 的权限弹窗，再点「检查服务连接」。无需重复安装或反复提交授权。' };
    }
    return result(`${request.resource} 授权请求已返回。${data.granted ? '已获得访问权限。' : '请在 Mac 上完成系统授权。'}`, data);
  }
  const permissions = await execute('mac_permissions');
  const labels = { calendar: '日历', reminders: '提醒事项', notes: '备忘录', mail: '邮件' };
  const granted = resource => ['fullAccess', 'granted'].includes(typeof permissions[resource] === 'string' ? permissions[resource] : permissions[resource]?.status);
  if (request.service === 'permissions') {
    return result(Object.entries(labels).map(([key, label]) => `${label}：${granted(key) ? '已授权' : '待连接 / 授权'}`).join('\n'), permissions);
  }
  if (!granted(request.service)) return unavailable(labels[request.service]);
  let data;
  if (request.service === 'calendar') {
    const start = Date.parse(request.start), end = Date.parse(request.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end - start > 32 * 86400000) throw new Error('请指定不超过32天、带时区的日历范围。');
    data = await execute('mac_calendar_events', { start: request.start, end: request.end, limit: 12, readWithoutPrompt: true });
    return result('日历：\n' + (lines(data, ['events']) || '此时间范围没有日程。'), data);
  }
  if (request.service === 'reminders') {
    data = await execute('mac_reminders_list', { query: request.query || '', limit: 12 });
    return result('未完成提醒：\n' + (lines(data, ['reminders']) || '没有匹配的未完成提醒。'), data);
  }
  if (request.service === 'notes') {
    data = await execute('mac_notes_search', { query: request.query || '', limit: 12 });
    return result('备忘录标题：\n' + (lines(data, ['notes']) || '没有匹配的备忘录。'), data);
  }
  if (request.service === 'mail') {
    data = await execute('mac_mail_search', { start: new Date(Date.now() - 7 * 86400000).toISOString(), end: new Date().toISOString(), query: request.query || '', mailbox: 'inbox', limit: 8 });
    return result('最近七天收件箱：\n' + (lines(data, ['messages']) || '没有匹配的邮件。'), data);
  }
  throw new Error('日常服务不可用。');
}
function serviceTitle(instruction) { try { const request=parseService(instruction); return request ? TITLES[request.service] : null; } catch { return null; } }
module.exports = { PREFIX, parseService, runService, serviceTitle };
