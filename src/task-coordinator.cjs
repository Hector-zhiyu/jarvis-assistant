'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const LIMITS = Object.freeze({ title: 160, instruction: 8000, resource: 120, dependencies: 32, batch: 30, pending: 100, jobs: 1000, resultBytes: 16000, storeBytes: 40 * 1024 * 1024 });
const ACTIVE = new Set(['running', 'approval']);
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'interrupted', 'blocked']);
const STATES = new Set(['queued', ...ACTIVE, ...TERMINAL]);
const DEVICE_ID = /^[a-f0-9-]{36}$/;
const now = () => new Date().toISOString();
const clone = value => structuredClone(value);
const redact = value => String(value)
  .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, '[密钥已隐藏]')
  .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{12,})\b/g, '[密钥已隐藏]')
  .replace(/\bBearer\s+[^\s"',;}]+/gi, 'Bearer [已隐藏]')
  .replace(/((?:api[_-]?key|access[_-]?token|password|secret|authorization|cookie)\s*[=:]\s*["']?)[^\s"',;}]+/gi, '$1[已隐藏]')
  .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[已隐藏]@');
function text(value, name, limit, optional = false) {
  if (optional && value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim() || value.length > limit || value.includes('\0')) throw new TypeError(`${name} 必须是 1–${limit} 字符的文本。`);
  return redact(value.trim()).slice(0, limit);
}
function boundedResult(value) {
  const seen = new WeakSet(); let nodes = 0;
  const clean = (item, depth = 0) => {
    if (++nodes > 256 || depth > 6) return '[已截断]';
    if (item == null) return null;
    if (typeof item === 'string') { const cleaned = redact(item); return cleaned.length > 8000 ? cleaned.slice(0, 7988) + '…[已截断]' : cleaned; }
    if (typeof item === 'number') return Number.isFinite(item) ? item : null;
    if (typeof item === 'boolean') return item;
    if (typeof item !== 'object') return '[不支持的结果类型]';
    if (seen.has(item)) return '[循环引用]';
    seen.add(item);
    if (Array.isArray(item)) return item.slice(0, 50).map(entry => clean(entry, depth + 1));
    const result = {};
    for (const key of Object.keys(item).slice(0, 50)) {
      const descriptor = Object.getOwnPropertyDescriptor(item, key);
      Object.defineProperty(result, redact(key).slice(0, 120), { enumerable: true, configurable: true, writable: true,
        value: /password|secret|token|authorization|api.?key|credential|cookie|private.?key/i.test(key) ? '[已隐藏]' : descriptor && 'value' in descriptor ? clean(descriptor.value, depth + 1) : '[不可读取]' });
    }
    return result;
  };
  const result = clean(value), serialized = JSON.stringify(result);
  if (Buffer.byteLength(serialized) <= LIMITS.resultBytes) return result;
  return { truncated: true, preview: serialized.slice(0, Math.floor((LIMITS.resultBytes - 100) / 6)) };
}
function persist(file, jobs) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const serialized = JSON.stringify({ version: 1, jobs });
  if (Buffer.byteLength(serialized) > LIMITS.storeBytes) throw new Error('任务记录超过存储限制。');
  const temporary = `${file}.${randomUUID()}.tmp`; let fd;
  try {
    fd = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(fd, serialized); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
    fs.renameSync(temporary, file);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}
function validateGraph(jobs) {
  const byId = new Map(jobs.map(job => [job.id, job])), visiting = new Set(), visited = new Set();
  const visit = job => {
    if (visiting.has(job.id)) throw new Error('任务依赖不能成环。');
    if (visited.has(job.id)) return;
    visiting.add(job.id);
    for (const id of job.dependsOn) {
      if (!byId.has(id)) throw new Error(`依赖任务不存在：${id}`);
      visit(byId.get(id));
    }
    visiting.delete(job.id); visited.add(job.id);
  };
  jobs.forEach(visit);
}
function blockDependents(jobs) {
  let changed;
  do {
    changed = false;
    const byId = new Map(jobs.map(job => [job.id, job]));
    jobs = jobs.map(job => {
      if (job.status !== 'queued') return job;
      const blockedBy = job.dependsOn.filter(id => TERMINAL.has(byId.get(id)?.status) && byId.get(id).status !== 'succeeded');
      if (!blockedBy.length) return job;
      changed = true;
      return { ...job, status: 'blocked', blockedBy, error: '依赖任务未成功；请检查后明确提交新的任务。', updatedAt: now(), finishedAt: now() };
    });
  } while (changed);
  return jobs;
}

class TaskCoordinator {
  constructor({ file, run, emit = () => {}, maxConcurrent = 3, maxPending = LIMITS.pending } = {}) {
    if (typeof file !== 'string' || !file || file.includes('\0')) throw new TypeError('需要任务存储文件路径。');
    if (typeof run !== 'function' || typeof emit !== 'function') throw new TypeError('run 和 emit 必须是函数。');
    if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 3) throw new RangeError('并发任务数必须为 1–3。');
    if (!Number.isInteger(maxPending) || maxPending < 1 || maxPending > LIMITS.pending) throw new RangeError('待处理任务上限必须为 1–100。');
    this.file = path.resolve(file); this.run = run; this.emit = emit;
    this.maxConcurrent = maxConcurrent; this.maxPending = maxPending;
    this._jobs = []; this._active = new Map(); this._started = false; this._closed = false; this._scheduled = false; this._faulted = false;
    let stored;
    try {
      if (fs.statSync(this.file).size > LIMITS.storeBytes) throw new Error('任务记录超过存储限制。');
      stored = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (error) { if (error.code !== 'ENOENT') throw new Error('无法读取任务记录，请保留原文件并检查格式。', { cause: error }); }
    if (!stored) return;
    if (stored.version !== 1 || !Array.isArray(stored.jobs) || stored.jobs.length > LIMITS.jobs) throw new Error('任务记录格式或版本不受支持。');
    const ids = new Set();
    this._jobs = stored.jobs.map(job => {
      if (!job || typeof job.id !== 'string' || !/^[a-zA-Z0-9-]{1,64}$/.test(job.id) || ids.has(job.id) || !STATES.has(job.status)) throw new Error('任务记录含无效或重复任务。');
      ids.add(job.id);
      const data = this._validateInput(job);
      for (const field of ['createdAt', 'updatedAt']) if (typeof job[field] !== 'string' || !Number.isFinite(Date.parse(job[field]))) throw new Error('任务记录时间无效。');
      for (const field of ['startedAt', 'finishedAt', 'cancelRequestedAt']) if (job[field] !== null && (typeof job[field] !== 'string' || !Number.isFinite(Date.parse(job[field])))) throw new Error('任务记录时间无效。');
      if (!Number.isInteger(job.attempt) || job.attempt < 1 || typeof job.rootId !== 'string' || !(job.retryOf === null || typeof job.retryOf === 'string') || !job.progress || !Number.isFinite(job.progress.percent) || typeof job.progress.message !== 'string') throw new Error('任务记录字段无效。');
      return { ...data, id: job.id, rootId: job.rootId.slice(0, 64), retryOf: job.retryOf?.slice(0, 64) ?? null, attempt: job.attempt, status: job.status,
        createdAt: job.createdAt, updatedAt: job.updatedAt, startedAt: job.startedAt, finishedAt: job.finishedAt, cancelRequestedAt: job.cancelRequestedAt,
        effectsMayHaveOccurred: Boolean(job.effectsMayHaveOccurred), progress: { percent: Math.max(0, Math.min(100, job.progress.percent)), message: redact(job.progress.message).slice(0, 500) },
        ...(typeof job.mobileDevice === 'string' && DEVICE_ID.test(job.mobileDevice) ? { mobileDevice: job.mobileDevice } : {}),
        result: boundedResult(job.result), error: job.error == null ? null : redact(job.error).slice(0, 1000),
        ...(job.status === 'blocked' ? { blockedBy: data.dependsOn.filter(id => job.blockedBy?.includes(id)) } : {}) };
    });
    validateGraph(this._jobs);
    const recovered = this._jobs.map(job => ACTIVE.has(job.status) ? { ...job, status: 'interrupted', updatedAt: now(), finishedAt: now(), effectsMayHaveOccurred: true,
      error: '应用重启导致任务中断；已完成的外部操作可能保留。检查结果后可明确重试。' } : job);
    const reconciled = blockDependents(recovered);
    if (JSON.stringify(reconciled) !== JSON.stringify(stored.jobs)) persist(this.file, reconciled);
    this._jobs = reconciled;
  }
  _validateInput(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('任务必须是对象。');
    const title = text(input.title, 'title', LIMITS.title), instruction = text(input.instruction, 'instruction', LIMITS.instruction);
    const resource = text(input.resource, 'resource', LIMITS.resource, true), notify = input.notify ?? 'auto';
    if (!['auto', 'voice', 'silent'].includes(notify)) throw new TypeError('notify 必须为 auto、voice 或 silent。');
    const dependsOn = input.dependsOn ?? [];
    if (!Array.isArray(dependsOn) || dependsOn.length > LIMITS.dependencies || dependsOn.some(id => typeof id !== 'string' || !id || id.length > 65 || id.includes('\0'))) throw new TypeError('dependsOn 必须包含最多 32 个有效任务 ID。');
    if (new Set(dependsOn).size !== dependsOn.length) throw new TypeError('依赖任务不能重复。');
    return { title, instruction, dependsOn: [...dependsOn], notify, ...(resource ? { resource } : {}) };
  }
  _assertOpen() {
    if (this._closed) throw new Error('任务协调器已关闭，请重新创建实例。');
    if (this._faulted) throw new Error('任务记录保存失败，执行已暂停。请检查存储后重启。');
  }
  list() { return clone(this._jobs); }
  get(id) { const job = this._jobs.find(item => item.id === id); return job ? clone(job) : null; }
  start() { this._assertOpen(); this._started = true; this._schedule(); return this.list(); }
  submit(input) { return this.submitBatch([input])[0]; }
  submitMobile(input, deviceId, requestId, { paused = false } = {}) {
    this._assertOpen();
    if (!DEVICE_ID.test(deviceId) || !/^[a-z0-9_-]{8,64}$/i.test(requestId)) throw new TypeError('手机任务请求编号无效。');
    const id = 'phone-' + createHash('sha256').update(`${deviceId}:${requestId}`).digest('hex').slice(0, 40);
    const earlier = this.get(id);
    if (earlier) {
      if (earlier.instruction !== this._validateInput(input).instruction) {
        throw Object.assign(new Error('这个请求编号已有不同内容。'), { code: 'REQUEST_CONFLICT' });
      }
      return { job: earlier, replayed: true };
    }
    if (paused) throw Object.assign(new Error('Mac 上的旧队列已暂停。请先在 Mac 上恢复或处理那批任务。'), { code: 'QUEUE_PAUSED' });
    return { job: this._submitBatch([input], { id, deviceId })[0], replayed: false };
  }
  submitBatch(inputs) { return this._submitBatch(inputs); }
  _submitBatch(inputs, mobile) {
    this._assertOpen();
    if (!Array.isArray(inputs) || !inputs.length || inputs.length > LIMITS.batch) throw new RangeError('每批须包含 1–30 个任务。');
    const pending = this._jobs.filter(job => !TERMINAL.has(job.status)).length;
    if (pending + inputs.length > this.maxPending) throw new Error(`待处理任务已达上限 ${this.maxPending}。`);
    if (this._jobs.length + inputs.length > LIMITS.jobs) throw new Error('任务历史已达 1000 条；请先归档任务记录。');
    const labels = new Map(), ids = mobile ? [mobile.id] : inputs.map(() => randomUUID());
    inputs.forEach((input, index) => {
      if (input?.clientId !== undefined) {
        if (typeof input.clientId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(input.clientId) || labels.has(input.clientId)) throw new Error('clientId 必须是唯一的 1–64 位字母、数字、下划线或连字符。');
        labels.set(input.clientId, ids[index]);
      }
    });
    const jobs = inputs.map((input, index) => {
      const data = this._validateInput(input), timestamp = now();
      data.dependsOn = data.dependsOn.map(id => id.startsWith('@') ? labels.get(id.slice(1)) ?? id : id);
      if (new Set(data.dependsOn).size !== data.dependsOn.length) throw new Error('依赖任务不能重复。');
      return { ...data, id: ids[index], rootId: ids[index], attempt: 1, retryOf: null, status: 'queued', createdAt: timestamp, updatedAt: timestamp,
        startedAt: null, finishedAt: null, cancelRequestedAt: null, effectsMayHaveOccurred: false, progress: { percent: 0, message: '等待执行' }, result: null, error: null,
        ...(mobile ? { mobileDevice: mobile.deviceId } : {}) };
    });
    validateGraph([...this._jobs, ...jobs]);
    this._commit([...this._jobs, ...jobs]); this._schedule();
    return jobs.map(job => this.get(job.id));
  }
  retry(id) {
    this._assertOpen();
    const original = this.get(id);
    if (!original) throw new Error('任务不存在。');
    if (!['failed', 'cancelled', 'interrupted', 'blocked'].includes(original.status)) throw new Error('只能明确重试失败、取消、中断或受阻的任务。');
    if (this._active.has(id)) throw new Error('原任务尚未停止，请等待其执行器退出后重试。');
    // Suppress scheduling until retry lineage is committed in the same durable write.
    const pending = this._jobs.filter(job => !TERMINAL.has(job.status)).length;
    if (pending >= this.maxPending || this._jobs.length >= LIMITS.jobs) throw new Error('任务数量已达上限。');
    const timestamp = now(), retryId = randomUUID();
    const retry = { ...this._validateInput(original), id: retryId, rootId: original.rootId || original.id, attempt: (original.attempt || 1) + 1, retryOf: id,
      status: 'queued', createdAt: timestamp, updatedAt: timestamp, startedAt: null, finishedAt: null, cancelRequestedAt: null,
      effectsMayHaveOccurred: false, progress: { percent: 0, message: '等待执行' }, result: null, error: null,
      ...(original.mobileDevice ? { mobileDevice: original.mobileDevice } : {}) };
    this._commit([...this._jobs, retry]); this._schedule(); return this.get(retryId);
  }
  cancel(id) {
    this._assertOpen();
    const job = this.get(id);
    if (!job) throw new Error('任务不存在。');
    if (TERMINAL.has(job.status)) return job;
    const execution = this._active.get(id), effectsMayHaveOccurred = Boolean(execution?.invoked);
    this._replace(id, { status: 'cancelled', cancelRequestedAt: now(), finishedAt: now(), effectsMayHaveOccurred,
      error: effectsMayHaveOccurred ? '已请求取消；已完成的外部操作可能保留，执行器可能仍在停止。' : '任务已取消，尚未开始执行。' });
    execution?.controller.abort(new Error('任务已取消。')); this._schedule(); return this.get(id);
  }
  shutdown() {
    if (this._closed) return this.list();
    this._started = false; this._closed = true;
    try {
      this._commit(this._jobs.map(job => ACTIVE.has(job.status) ? { ...job, status: 'interrupted', updatedAt: now(), finishedAt: now(),
        effectsMayHaveOccurred: Boolean(this._active.get(job.id)?.invoked), error: '应用关闭导致任务中断；检查已发生的操作后可明确重试。' } : job));
    } finally { for (const execution of this._active.values()) execution.controller.abort(new Error('任务协调器已关闭。')); }
    return this.list();
  }
  _event(event) { try { this.emit(clone(event)); } catch { /* A UI subscriber cannot alter task execution. */ } }
  _commit(next) {
    next = blockDependents(next);
    try { persist(this.file, next); } catch (error) { this._fatal(); throw error; }
    const previous = new Map(this._jobs.map(job => [job.id, job])); this._jobs = next;
    for (const job of next) {
      if (previous.get(job.id) === job) continue;
      this._event({ type: 'job', job });
      if (TERMINAL.has(job.status) && !TERMINAL.has(previous.get(job.id)?.status)) this._event({ type: 'job-finished', job });
    }
  }
  _replace(id, patch) { this._commit(this._jobs.map(job => job.id === id ? { ...job, ...patch, updatedAt: now() } : job)); }
  _schedule() {
    if (!this._started || this._closed || this._faulted || this._scheduled) return;
    this._scheduled = true;
    queueMicrotask(() => {
      this._scheduled = false;
      try { this._drain(); } catch { this._fatal(); }
    });
  }
  _drain() {
    // ponytail: bounded FIFO scan (100 pending); an indexed scheduler is unnecessary here.
    while (this._started && !this._closed && !this._faulted && this._active.size < this.maxConcurrent) {
      const resources = new Set([...this._active.values()].map(item => item.resource).filter(Boolean));
      const job = this._jobs.find(item => item.status === 'queued' && (!item.resource || !resources.has(item.resource)) && item.dependsOn.every(id => this._jobs.find(dep => dep.id === id)?.status === 'succeeded'));
      if (!job) return;
      const execution = { id: job.id, resource: job.resource, controller: new AbortController(), invoked: false };
      this._active.set(job.id, execution);
      try { this._replace(job.id, { status: 'running', startedAt: now(), progress: { percent: 0, message: '正在执行' } }); }
      catch (error) { this._active.delete(job.id); throw error; }
      Promise.resolve().then(() => {
        if (execution.controller.signal.aborted || !ACTIVE.has(this.get(job.id)?.status)) return;
        execution.invoked = true;
        return this.run(this.get(job.id), { signal: execution.controller.signal, progress: update => this._progress(execution, update) });
      }).then(result => this._settle(execution, null, result), error => this._settle(execution, error)).catch(() => this._fatal());
    }
  }
  _progress(execution, update) {
    const job = this.get(execution.id);
    if (this._active.get(execution.id) !== execution || execution.controller.signal.aborted || !ACTIVE.has(job?.status)) return false;
    if (typeof update === 'number') update = { percent: update };
    if (typeof update === 'string') update = { message: update };
    if (!update || typeof update !== 'object' || Array.isArray(update)) throw new TypeError('进度须为数字、文本或对象。');
    const progress = { ...job.progress };
    if (update.percent !== undefined) {
      if (!Number.isFinite(update.percent)) throw new TypeError('进度百分比必须是有限数字。');
      progress.percent = Math.max(0, Math.min(100, update.percent));
    }
    if (update.message !== undefined) {
      if (typeof update.message !== 'string') throw new TypeError('进度说明必须是文本。');
      progress.message = redact(update.message).slice(0, 500);
    }
    if (update.status !== undefined && !ACTIVE.has(update.status)) throw new TypeError('进度状态只能是 running 或 approval。');
    this._replace(job.id, { progress, ...(update.status ? { status: update.status } : {}) }); return true;
  }
  _settle(execution, error, result) {
    try {
      const job = this.get(execution.id);
      if (this._faulted || this._active.get(execution.id) !== execution || !ACTIVE.has(job?.status)) return;
      this._replace(job.id, error ? { status: 'failed', error: redact(error.message || error).slice(0, 1000), finishedAt: now(), effectsMayHaveOccurred: execution.invoked }
        : { status: 'succeeded', result: boundedResult(result), progress: { percent: 100, message: '已完成' }, finishedAt: now() });
    } catch { this._fatal(); }
    finally { this._active.delete(execution.id); this._schedule(); }
  }
  _fatal() {
    if (this._faulted) return;
    this._faulted = true; this._started = false;
    for (const execution of this._active.values()) execution.controller.abort(new Error('任务记录保存失败。'));
    this._event({ type: 'coordinator-error', code: 'PERSISTENCE_ERROR', message: '任务记录保存失败，执行已暂停。请检查存储后重启。' });
  }
}

function chooseNotification({ job, mode = 'normal', liveActive = false, foreground = true, userRequestedVoice = false } = {}) {
  if (!job || !['normal', 'focus', 'quiet'].includes(mode)) throw new TypeError('通知需要任务和有效模式。');
  const important = ['approval', 'failed', 'blocked', 'interrupted'].includes(job.status);
  const decision = { channel: 'silent', text: '', important, jobId: job.id };
  if (job.notify === 'silent' || (!important && job.status !== 'succeeded')) return decision;
  const message = job.status === 'approval' ? '有一项后台任务需要你确认。' : important ? '有一项后台任务需要你查看。' : '有一项后台任务已完成。';
  const voice = userRequestedVoice || job.notify === 'voice';
  if (voice && liveActive && mode !== 'quiet') return { ...decision, channel: 'live-queued', text: message };
  if (important || (mode === 'normal' && (!foreground || voice))) return { ...decision, channel: 'banner', text: message };
  return decision;
}

module.exports = { TaskCoordinator, chooseNotification, LIMITS };
