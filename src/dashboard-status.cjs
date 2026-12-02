'use strict';

const { listWorkspaceFiles, workspaceStorage } = require('./workspace-capabilities.cjs');
const ACCESS = [
  ['calendar', '日历'], ['reminders', '提醒事项'], ['notes', '备忘录'], ['mail', '邮件']
];
const permissionStatus = value => typeof value === 'string' ? value : value?.status;
const isGranted = value => ['granted', 'fullAccess'].includes(permissionStatus(value));

class DashboardStatus {
  constructor({ mac, requestMac, workspace, mediaStatus, requestMedia, requestScreen, officeReady }) {
    Object.assign(this, { mac, requestMac, workspace, mediaStatus, requestMedia, requestScreen, officeReady });
  }

  async snapshot(day) {
    const workspace = this.workspace();
    const now = new Date();
    const start = new Date(now);
    if (day !== undefined) {
      if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('请选择有效日期。');
      const [year, month, date] = day.split('-').map(Number);
      start.setFullYear(year, month - 1, date);
      if (start.getFullYear() !== year || start.getMonth() !== month - 1 || start.getDate() !== date) {
        throw new Error('请选择有效日期。');
      }
    }
    start.setHours(0, 0, 0, 0);
    const end = new Date(start);
    end.setDate(end.getDate() + 1);
    const [storage, files, permissions, eventRead] = await Promise.all([
      workspaceStorage(workspace).catch(() => null),
      listWorkspaceFiles(workspace).catch(() => []),
      this.mac.status().catch(() => ({})),
      this.mac.execute('mac_calendar_events', {
        start: start.toISOString(), end: end.toISOString(), readWithoutPrompt: true, limit: 16
      }).then(data => ({ status: 'granted', events: data.items.map(({ title, start, end, allDay }) => ({ title, start, end, allDay })) }),
        error => ({ status: error.code === 'PERMISSION_DENIED' ? 'needs-access' : 'unavailable', events: [] }))
    ]);
    const capabilities = ACCESS.map(([id, label]) => ({
      id, label, status: isGranted(permissions[id]) || (id === 'calendar' && eventRead.status === 'granted') ? 'ready'
        : permissionStatus(permissions[id]) || (id === 'calendar' && eventRead.status === 'needs-access') ? 'needs-access' : 'unavailable'
    }));
    capabilities.push({ id: 'files', label: '工作目录', status: storage ? 'ready' : 'unavailable' });
    for (const [id, label] of [['word', 'Word'], ['powerpoint', 'PowerPoint'], ['excel', 'Excel']]) {
      capabilities.push({ id, label, status: this.officeReady() ? 'ready' : 'unavailable' });
    }
    capabilities.push({ id: 'web', label: '联网查询', status: 'ready' });
    for (const [id, label] of [['microphone', '麦克风'], ['camera', '摄像头'], ['screen', '截图']]) {
      capabilities.push({ id, label, status: this.mediaStatus(id) === 'granted' ? 'ready' : 'needs-access' });
    }
    return { at: now.toISOString(), storage, calendar: eventRead, files, capabilities };
  }

  setup() {
    if (this.pendingSetup) return this.pendingSetup;
    this.pendingSetup = this.requestAccess().finally(() => { this.pendingSetup = null; });
    return this.pendingSetup;
  }

  async requestAccess() {
    const current = await this.mac.status().catch(() => ({}));
    const result = {};
    for (const [resource] of ACCESS) {
      if (isGranted(current[resource])) {
        result[resource] = { status: 'granted' };
        continue;
      }
      try {
        await this.requestMac.execute('mac_request_access', { resource });
        result[resource] = { status: 'granted' };
      } catch (error) {
        result[resource] = { status: error.code === 'PERMISSION_DENIED' ? 'needs-access' : 'unavailable' };
      }
    }
    if (this.requestMedia) {
      for (const kind of ['microphone', 'camera']) {
        try { result[kind] = { status: (await this.requestMedia(kind)) ? 'granted' : 'needs-access' }; }
        catch { result[kind] = { status: 'unavailable' }; }
      }
    }
    try {
      const granted = this.mediaStatus('screen') === 'granted' || await this.requestScreen?.();
      result.screen = { status: granted ? 'granted' : 'needs-access' };
    } catch {
      result.screen = { status: 'needs-access' };
    }
    return result;
  }
}

module.exports = { DashboardStatus };
