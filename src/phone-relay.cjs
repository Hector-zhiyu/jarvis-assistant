'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { serviceTitle } = require('./phone-services.cjs');
const { writeJSON } = require('./core.cjs');
const { redactMemoryCredentials } = require('./memory-store.cjs');

const UUID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const TASK_STATUS = new Set(['queued', 'running', 'approval', 'succeeded', 'failed', 'cancelled', 'interrupted', 'blocked']);

const clean = (text, length) => typeof text === 'string' ? redactMemoryCredentials(text)
  .replace(/\bjm_[a-z\d_-]{43}\b/gi, '[凭据已隐藏]')
  .replace(/[\p{Cf}\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/gu, '')
  .trim().slice(0, length).toWellFormed() : '';

function connection(input) {
  const server = new URL(String(input?.server || ''));
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(server.hostname);
  if (server.username || server.password || server.pathname !== '/' || server.search || server.hash ||
      (server.protocol !== 'https:' && (!local || server.protocol !== 'http:'))) {
    throw new Error('请输入中继的 HTTPS 地址。');
  }
  const token = input.token;
  if (typeof token !== 'string' || !/^[!-~]{32,200}$/.test(token)) throw new Error('Mac 连接密钥无效。');
  return { server: server.origin, token, shareMemory: input.shareMemory === true };
}

function load(file) {
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd);
      if (stat.isFile() && stat.uid === process.getuid() && (stat.mode & 0o777) === 0o600 && stat.size <= 4096) {
        return connection(JSON.parse(fs.readFileSync(fd, 'utf8')));
      }
    } finally { fs.closeSync(fd); }
  } catch {}
  return null;
}

async function relayResponse(response) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('中继返回了无效的响应。');
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 2 * 1024 * 1024) throw new Error('中继响应过大。');
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
  } finally { void reader.cancel().catch(() => {}); reader.releaseLock(); }
}

function visibleApproval(approval) {
  if (!UUID.test(approval?.id)) return null;
  if (typeof approval.preview === 'string' && approval.preview.length > 8000) return null;
  return { id: approval.id, title: clean(approval.title, 120), description: clean(approval.description, 480),
    preview: clean(approval.preview, 8000), confirmLabel: clean(approval.confirmLabel, 36) || '确认执行' };
}

function snapshot(id, job, approval) {
  const preview = job.status === 'approval' ? visibleApproval(approval) : null;
  return { id, title: clean(job.title, 120), status: job.status,
    progress: { percent: Math.max(0, Math.min(100, Number(job.progress?.percent) || 0)),
      message: job.status === 'approval' && approval && !preview ? '确认内容较长，请到 Mac 查看完整预览。' : clean(job.progress?.message, 300) },
    summary: clean(job.result?.summary, 3000), error: clean(job.error, 500),
    approval: preview };
}

class PhoneRelay {
  constructor({ dir, jobs, paused, approvalFor, decide, memories, artifacts, fetcher = fetch, delayMs = 3000 }) {
    Object.assign(this, { jobs, paused, approvalFor, decide, memories, artifacts, fetcher, delayMs });
    this.file = path.join(dir, 'phone-relay.json');
    this.memoryFile = path.join(dir, 'phone-shared-memory.json');
    this.artifactFile = path.join(dir, 'phone-artifacts.json');
    this.connection = load(this.file);
    this.secureState = this.connection ? 'waiting' : 'disabled';
    this.remoteMemory = [];
    this.syncedMemory = this.savedMemoryKeys();
    this.artifactJobs = this.savedArtifactJobs();
  }

  status() {
    return { state: this.secureState, server: this.connection?.server || '', shareMemory: this.connection?.shareMemory === true,
      lastConnectedAt: this.lastConnectedAt || null, error: this.error || '' };
  }

  configure(input) {
    if (typeof input?.server !== 'string' || input.server.length > 500) throw new Error('中继地址无效。');
    const next = !input.server.trim() ? null : connection({ ...input, token: input.token || this.connection?.token });
    if (next && this.connection && next.server !== this.connection.server && !input.token) throw new Error('更换中继时请提供该中继的 Mac 密钥。');
    if (next) writeJSON(this.file, next);
    else fs.rmSync(this.file, { force: true });
    this.stop();
    this.connection = next;
    this.secureState = next ? 'waiting' : 'disabled';
    this.error = '';
    this.lastConnectedAt = null;
    this.remoteMemory = [];
    this.syncedMemory = this.savedMemoryKeys();
    this.artifactJobs = this.savedArtifactJobs();
    this.nextMemorySync = 0;
    this.start();
    return this.status();
  }

  start() {
    if (this.controller || !this.connection) return;
    const controller = new AbortController();
    this.controller = controller;
    const loop = async () => {
      if (controller.signal.aborted) return;
      try { await this.tick(controller.signal); }
      catch (error) {
        if (!controller.signal.aborted) {
          this.secureState = 'offline';
          this.error = error.code === 'RELAY_AUTH' ? '中继拒绝了 Mac 连接密钥。' : '暂时连不上中继，稍后会重试。';
        }
      } finally {
        if (!controller.signal.aborted) {
          this.timer = setTimeout(loop, this.delayMs);
          this.timer.unref?.();
        }
      }
    };
    void loop();
  }

  stop() {
    clearTimeout(this.timer);
    this.controller?.abort();
    this.controller = null;
  }

  async request(route, body, signal) {
    const endpoint = this.connection;
    if (!endpoint) throw new Error('请先配置 JARVIS 手机中继。');
    const timeout = AbortSignal.timeout(6000);
    const response = await this.fetcher(endpoint.server + route, {
      method: body === undefined ? 'GET' : 'POST', redirect: 'error', cache: 'no-store',
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      headers: { authorization: `Bearer ${endpoint.token}`, accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      const auth = [401, 403].includes(response.status);
      throw Object.assign(new Error(auth ? '中继没有接受 Mac 密钥。' : '中继暂时无法处理请求。'), { code: auth ? 'RELAY_AUTH' : 'RELAY_FAILED' });
    }
    return relayResponse(response);
  }

  async makePairing() {
    const result = await this.request('/v1/mac/pairing-codes', {});
    if (!/^\d{8}$/.test(result?.code) || !Number.isFinite(Date.parse(result?.expiresAt))) throw new Error('中继未返回有效的配对码。');
    return result;
  }

  async devices() {
    const result = await this.request('/v1/mac/devices');
    return (Array.isArray(result?.devices) ? result.devices : []).filter(device => UUID.test(device?.id)).slice(0, 30)
      .map(device => ({ id: device.id, name: clean(device.name, 40) }));
  }

  async revoke(id) {
    if (typeof id !== 'string' || !UUID.test(id)) throw new Error('设备编号无效。');
    const result = await this.request(`/v1/mac/devices/${id}/revoke`, {});
    for (const job of this.jobs.list()) {
      if (job.mobileDevice === id && ['queued', 'running', 'approval'].includes(job.status)) this.jobs.cancel(job.id);
    }
    return result;
  }

  async tick(signal) {
    const work = await this.request('/v1/mac/work', undefined, signal);
    signal?.throwIfAborted();
    if (!Array.isArray(work?.tasks) || !Array.isArray(work?.decisions)) throw new Error('中继缺少任务列表。');
    const active = new Map();
    for (const item of work.tasks.slice(0, 100)) {
      if (!UUID.test(item?.id) || !UUID.test(item?.deviceId)) continue;
      const instruction = clean(item.instruction, 4000);
      if (!instruction) continue;
      try {
        const { job } = this.jobs.submitMobile({ title: `[iPhone] ${serviceTitle(instruction) || instruction.slice(0, 86).toWellFormed()}`, instruction,
          notify: serviceTitle(instruction) ? 'silent' : 'auto' },
          item.deviceId, item.id, { paused: this.paused?.() });
        active.set(item.id, job.id);
      } catch (error) {
        // A paused or busy Mac leaves unclaimed tasks durably queued on the relay.
        if (error.code === 'REQUEST_CONFLICT') continue;
      }
    }
    const acknowledgedDecisionIds = [];
    for (const decision of work.decisions.slice(0, 100)) {
      const jobId = active.get(decision?.taskId);
      if (!jobId || !UUID.test(decision.id) || !UUID.test(decision.approvalId) || typeof decision.allowed !== 'boolean') continue;
      this.decide?.(jobId, decision.approvalId, decision.allowed);
      acknowledgedDecisionIds.push(decision.id);
    }
    const updates = [];
    for (const [id, jobId] of active) {
      const job = this.jobs.get(jobId);
      if (job && TASK_STATUS.has(job.status)) {
        if (job.status === 'succeeded' && this.artifacts && !this.artifactJobs.has(id)) {
          this.artifactJobs.set(id, jobId);
          this.saveArtifactJobs();
        }
        updates.push(snapshot(id, job, this.approvalFor?.(jobId)));
      }
    }
    if (updates.length || acknowledgedDecisionIds.length) {
      await this.request('/v1/mac/task-updates', { updates, acknowledgedDecisionIds }, signal);
    }
    signal?.throwIfAborted();
    this.secureState = 'online';
    this.error = '';
    this.lastConnectedAt = new Date().toISOString();
    if (this.artifacts && !this.artifactSync && this.artifactJobs.size) {
      this.artifactSync = this.uploadArtifacts(signal).catch(() => {}).finally(() => { this.artifactSync = null; });
    }
    if (this.connection.shareMemory && !this.memorySync && Date.now() >= (this.nextMemorySync || 0)) {
      this.nextMemorySync = Date.now() + 45_000;
      this.memorySync = this.syncMemory(signal).catch(() => {}).finally(() => { this.memorySync = null; });
    }
  }

  savedMemoryKeys() {
    try {
      const saved = JSON.parse(fs.readFileSync(this.memoryFile, 'utf8'));
      if (saved.server === this.connection?.server && Array.isArray(saved.keys)) {
        return new Set(saved.keys.filter(key => typeof key === 'string' && /^[a-f\d]{64}$/.test(key)).slice(-500));
      }
    } catch {}
    return new Set();
  }

  savedArtifactJobs() {
    try {
      const saved = JSON.parse(fs.readFileSync(this.artifactFile, 'utf8'));
      if (saved.server === this.connection?.server && Array.isArray(saved.jobs)) {
        return new Map(saved.jobs.filter(item => Array.isArray(item) && UUID.test(item[0]) && typeof item[1] === 'string').slice(-100));
      }
    } catch {}
    return new Map();
  }

  saveArtifactJobs() {
    writeJSON(this.artifactFile, { server: this.connection.server, jobs: [...this.artifactJobs].slice(-100) });
  }

  async uploadArtifacts(signal) {
    for (const [taskId, jobId] of [...this.artifactJobs].slice(0, 2)) {
      const job = this.jobs.get(jobId);
      if (!job || job.status !== 'succeeded') continue;
      for (const file of await this.artifacts(job)) {
        signal?.throwIfAborted();
        await this.request(`/v1/mac/tasks/${taskId}/artifacts`, file, signal);
      }
      signal?.throwIfAborted();
      this.artifactJobs.delete(taskId);
      this.saveArtifactJobs();
    }
  }

  async syncMemory(signal) {
    const result = await this.request('/v1/mac/memory', undefined, signal);
    signal?.throwIfAborted();
    const items = (Array.isArray(result?.items) ? result.items : []).map(item => clean(item?.text, 600)).filter(Boolean).slice(0, 100);
    this.remoteMemory = items;
    const known = new Set(items);
    const local = this.memories?.() || [];
    const oldSize = this.syncedMemory.size;
    try {
      for (const item of local.slice(0, 100)) {
        const text = clean(item?.text, 600);
        if (!text) continue;
        const key = createHash('sha256').update(`${item.id || ''}\0${text}`).digest('hex');
        if (this.syncedMemory.has(key)) continue;
        if (!known.has(text)) await this.request('/v1/mac/memory', { text }, signal);
        signal?.throwIfAborted();
        known.add(text);
        this.syncedMemory.add(key);
      }
    } finally {
      if (!signal?.aborted && this.syncedMemory.size > oldSize) {
        writeJSON(this.memoryFile, { server: this.connection.server, keys: [...this.syncedMemory].slice(-500) });
      }
    }
  }

  memoryContext(query = '', limit = 4) {
    if (!this.connection?.shareMemory) return [];
    const terms = String(query).trim().toLowerCase().split(/\s+/u).filter(Boolean);
    return [...this.remoteMemory].sort((a, b) => Number(terms.some(term => b.toLowerCase().includes(term))) -
      Number(terms.some(term => a.toLowerCase().includes(term)))).slice(0, limit).map(text => text.slice(0, 180));
  }
}

module.exports = { PhoneRelay, connection };
