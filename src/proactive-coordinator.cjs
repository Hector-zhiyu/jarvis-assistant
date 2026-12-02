'use strict';

const { ProactiveButler, normalizeProactive } = require('./proactive-butler.cjs');

const MINUTE = 60_000;
const labels = {
  queued: '排队', running: '进行中', approval: '需要确认',
  succeeded: '已完成',
  failed: '未完成', blocked: '因依赖受阻', interrupted: '执行中断',
  cancelled: '已取消'
};
const actionable = new Set(['approval', 'failed', 'blocked', 'interrupted']);
const nextAction = {
  approval: '请打开确认卡查看请求。',
  failed: '建议先查看失败原因，再决定是否重试。',
};

function taskEvent(task, source, voice, stale = false) {
  const detail = stale ? '有一段时间没有更新，可以先看看是否需要调整优先级' : labels[task.status];
  const urgent = actionable.has(task.status);
  const kind = urgent ? 'approval' : stale ? 'progress' : 'task';
  const at = task.updatedAt || task.finishedAt || '';
  const eventTime = Date.parse(at);
  const name = '本机任务';
  return {
    id: `${source}:${task.id}:${stale ? 'stale' : task.status}:${Number.isFinite(eventTime) ? eventTime : 'unknown'}`,
    kind, urgent, title: `${name} · ${detail.split('，')[0]}`, target: task.id,
    body: `${name} · ${String(task.title || '任务').slice(0, 85)} ${detail}。${!stale && nextAction[task.status] || ''}`,
    speak: stale ? '有一项任务暂时没有新的进展，详情在通知里。' :
      urgent ? '有一项任务需要你看一下，详情在通知里。' : `有一项任务${detail}。`,
    forceSpeech: voice === true, ...(at ? { at } : {})
  };
}

class ProactiveCoordinator {
  constructor({ dir, state, sources, notify, now = Date.now }) {
    this.state = state;
    this.sources = sources;
    this.now = now;
    this.policy = new ProactiveButler({ dir, notify, now });
    this.controller = new AbortController();
  }

  settings() { return normalizeProactive(this.state().settings.proactive); }

  status() {
    const config = this.settings();
    const sources = this.sources?.status() || {};
    if (!config.enabled || !config.mailSenders.length) sources.mail = { state: 'disabled' };
    return {
      history: this.policy.recent(30), sources
    };
  }

  publish(event) {
    return this.policy.publish(event, this.settings(), this.state().settings.assistantMode || 'normal');
  }

  task(task, { source = 'local', voice = false } = {}) {
    const settings = this.settings();
    if (!settings.tasks || task.notify === 'silent' || !labels[task.status]) return;
    this.publish(taskEvent(task, source, voice));
  }

  digest() {
    const {jobs} = this.state();
    const since = new Date(this.now());
    since.setHours(0, 0, 0, 0);
    const items = jobs.filter(job => job.notify !== 'silent');
    const needs = items.filter(task => actionable.has(task.status) &&
      (!['failed', 'interrupted'].includes(task.status) || Date.parse(task.updatedAt) >= +since));
    const active = items.filter(task => ['running', 'queued'].includes(task.status));
    const finished = items.filter(task => task.status === 'succeeded' && Date.parse(task.updatedAt) >= +since);
    const names = group => group.slice(0, 2).map(task => `「${String(task.title || '任务').slice(0, 35)}」`).join('、');
    const parts = [needs.length && `${needs.length} 项需要处理${names(needs)}`,
      active.length && `${active.length} 项进行中或排队`, finished.length && `今天完成 ${finished.length} 项`].filter(Boolean);
    return {
      body: (parts.length ? parts.join('，') : '当前没有需要你跟进的任务') + '。',
      speak: parts.length ? '任务汇报已整理。需要你处理的事项排在最前面。' : '当前没有需要你跟进的任务。'
    };
  }

  async tick() {
    if (this.pending || this.controller.signal.aborted) return;
    const settings = this.settings();
    this.pending = true;
    try {
      if (!settings.enabled) {
        await this.sources?.poll(settings, { signal: this.controller.signal });
        return;
      }
      const events = await this.sources?.poll(settings, { signal: this.controller.signal });
      if (this.controller.signal.aborted || !this.settings().enabled) return;
      const current = this.settings();
      const due = this.policy.dueDigest(current);
      if (due) this.publish({ id: `digest:${due}`, kind: 'digest', title: 'JARVIS · 每日任务汇报', ...this.digest() });
      if (current.tasks) {
        const { jobs } = this.state();
        const cutoff = this.now() - current.staleHours * 60 * MINUTE;
        for (const task of jobs) {
          if (task.status === 'running' && task.notify !== 'silent' &&
              Date.parse(task.updatedAt) < cutoff) this.publish(taskEvent(task, 'local', false, true));
        }
      }
      for (const event of events || []) this.publish(event);
      this.policy.flush(current, this.state().settings.assistantMode || 'normal');
    } finally { this.pending = false; }
  }

  close() { this.controller.abort(); }
}

module.exports = { ProactiveCoordinator };
