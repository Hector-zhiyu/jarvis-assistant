'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } = require('node:crypto');
const { writeJSON } = require('./core.cjs');
const { redactMemoryCredentials } = require('./memory-store.cjs');

const PORT = 47282;
const MAX_BODY = 16_384;
const MOBILE_ORIGIN = /^https:\/\/[a-z0-9](?:[a-z0-9.-]{0,249}[a-z0-9])?\.ts\.net(?::(?:443|8443))?$/i;
const TYPE = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'] };
const HEADERS = {
  'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; connect-src 'self'; style-src 'self'; form-action 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'"
};
const error = (status, code, message) => Object.assign(new Error(message), { status, code });
const hash = text => createHash('sha256').update(text).digest('hex');
const clean = (text, length) => typeof text === 'string' ? redactMemoryCredentials(text)
  .replace(/\bjm_[a-z0-9_-]{43}\b/gi, '[凭据已隐藏]')
  .replace(/[\p{Cf}\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/gu, '').trim().slice(0, length).toWellFormed() : '';

function write(response, status, value, type = 'application/json') {
  response.writeHead(status, { ...HEADERS, 'Content-Type': `${type}; charset=utf-8` });
  response.end(type === 'application/json' ? JSON.stringify(value) : value);
}

function checkOrigin(request) {
  const host = request.headers.host || '';
  const forwarded = request.headers['x-forwarded-host'] || '';
  const httpsHost = `https://${host}`;
  const origin = request.headers.origin;
  const loopback = /^(?:127\.0\.0\.1|localhost):\d+$/.test(host);
  if (!loopback && !MOBILE_ORIGIN.test(httpsHost)) throw error(403, 'ORIGIN_DENIED', '请从配对时使用的网址连接。');
  if (!origin) return;
  if (origin === httpsHost && MOBILE_ORIGIN.test(httpsHost)) return;
  if (loopback && (origin === `http://${host}` || (origin === `https://${forwarded}` && MOBILE_ORIGIN.test(origin)))) return;
  throw error(403, 'ORIGIN_DENIED', '网页来源与连接地址不一致。');
}

async function readJSON(request) {
  if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] || '')) {
    throw error(415, 'JSON_REQUIRED', '请发送 JSON 数据。');
  }
  if (Number(request.headers['content-length']) > MAX_BODY) throw error(413, 'BODY_TOO_LARGE', '指令太长。');
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    if ((size += chunk.length) > MAX_BODY) throw error(413, 'BODY_TOO_LARGE', '指令太长。');
    chunks.push(chunk);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks, size).toString('utf8')); } catch {}
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw error(400, 'INVALID_JSON', '无法读取这条请求。');
  return body;
}

function publicTask(job) {
  return {
    id: job.id, title: clean(job.title, 120), status: job.status, updatedAt: job.updatedAt,
    progress: { message: clean(job.progress?.message, 300), percent: job.progress?.percent || 0 },
    summary: clean(job.result?.summary, 3000), error: clean(job.error, 500)
  };
}

class MobileLink {
  constructor({ dir, jobs, paused, port = PORT, now = Date.now }) {
    Object.assign(this, { dir, jobs, paused, port, now });
    this.file = path.join(dir, 'mobile-devices.json');
    this.devices = [];
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (Array.isArray(saved)) this.devices = saved.filter(device => device &&
        /^[a-f\d-]{36}$/.test(device.id) && /^[a-f\d]{64}$/.test(device.secretHash) && typeof device.name === 'string').slice(0, 8);
    } catch {}
    this.limit = new Map();
  }

  get address() { return `http://127.0.0.1:${this.server?.address()?.port || this.port}`; }

  status() {
    return { running: this.server?.listening === true, address: this.address,
      devices: this.devices.map(({ id, name, pairedAt }) => ({ id, name, pairedAt })) };
  }

  start() {
    if (this.starting) return this.starting;
    if (this.server?.listening) return Promise.resolve(this.status());
    const server = http.createServer({ requestTimeout: 12_000, headersTimeout: 10_000, keepAliveTimeout: 5000, maxHeaderSize: 8192 },
      (request, response) => this.route(request, response).catch(cause => {
        if (response.headersSent || response.destroyed) return;
        const known = Number.isInteger(cause.status);
        write(response, known ? cause.status : 500, { error: { code: known ? cause.code : 'FAILED',
          message: known ? cause.message : 'Mac 暂时无法处理，请稍后重试。' } });
      }));
    server.maxConnections = 24;
    this.server = server;
    this.starting = new Promise((resolve, reject) => {
      server.once('error', cause => {
        if (this.server === server) this.server = null;
        reject(new Error(cause.code === 'EADDRINUSE' ? '手机连接端口正在被使用。' : '无法在 Mac 上开启手机连接。'));
      });
      server.listen(this.port, '127.0.0.1', () => resolve(this.status()));
    }).finally(() => { this.starting = null; });
    return this.starting;
  }

  async stop() {
    await this.starting?.catch(() => {});
    const server = this.server;
    this.server = null;
    this.pairing = null;
    if (server) {
      const closed = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      await closed;
    }
    return this.status();
  }

  makePairing() {
    if (!this.server?.listening) throw new Error('请先开启手机连接。');
    if (this.devices.length >= 8) throw new Error('已达到配对设备上限，请先移除一台。');
    this.pairing = { code: String(randomInt(0, 100_000_000)).padStart(8, '0'), expiresAt: this.now() + 5 * 60_000, attempts: 0 };
    return { code: this.pairing.code, expiresAt: this.pairing.expiresAt };
  }

  saveDevices(devices) {
    writeJSON(this.file, devices);
    this.devices = devices;
  }

  revoke(id) {
    this.saveDevices(this.devices.filter(device => device.id !== id));
    return this.status();
  }

  pair({ code, name }) {
    if (typeof code !== 'string' || !/^\d{8}$/.test(code)) throw error(400, 'INVALID_CODE', '请输入八位配对码。');
    const pairing = this.pairing;
    if (!pairing || this.now() > pairing.expiresAt || pairing.attempts >= 8) {
      this.pairing = null;
      throw error(403, 'PAIRING_CLOSED', '配对码已失效，请在 Mac 上重新生成。');
    }
    pairing.attempts++;
    if (!timingSafeEqual(Buffer.from(code), Buffer.from(pairing.code))) throw error(403, 'WRONG_CODE', '配对码不正确。');
    const token = `jm_${randomBytes(32).toString('base64url')}`;
    const device = { id: randomUUID(), name: clean(name, 40) || 'iPhone', pairedAt: new Date(this.now()).toISOString(), secretHash: hash(token) };
    this.saveDevices([...this.devices, device]);
    this.pairing = null;
    return { token, device: { name: device.name } };
  }

  authenticate(request) {
    const match = /^Bearer (jm_[A-Za-z\d_-]{43})$/.exec(request.headers.authorization || '');
    const digest = match && Buffer.from(hash(match[1]), 'hex');
    const device = digest && this.devices.find(record => timingSafeEqual(digest, Buffer.from(record.secretHash, 'hex')));
    if (!device) throw error(401, 'DEVICE_NOT_PAIRED', '这台手机需要重新配对。');
    return device;
  }

  consume(id, type, max) {
    const key = `${id}:${type}`;
    const now = this.now();
    for (const [entry, period] of this.limit) if (now >= period.reset) this.limit.delete(entry);
    const current = this.limit.get(key) || { reset: now + 60_000, count: 0 };
    if (++current.count > max) throw error(429, 'RATE_LIMIT', '请求太频繁，请稍后再试。');
    this.limit.set(key, current);
  }

  async route(request, response) {
    checkOrigin(request);
    const url = new URL(request.url, 'http://127.0.0.1');
    const route = url.pathname;
    const method = request.method;
    if (method === 'GET' && Object.hasOwn(TYPE, route)) {
      const [name, type] = TYPE[route];
      return write(response, 200, await fs.promises.readFile(path.join(__dirname, 'mobile-client', name)), type);
    }
    if (method === 'POST' && route === '/v1/pairs') {
      this.consume('pair', 'write', 24);
      const body = await readJSON(request);
      if (!this.server?.listening) throw error(503, 'LINK_OFF', 'Mac 上的手机连接已关闭。');
      return write(response, 201, this.pair(body));
    }
    const match = /^\/v1\/tasks\/([a-z\d-]{1,64})$/i.exec(route);
    if (route !== '/v1/tasks' && !match) throw error(404, 'NOT_FOUND', '找不到这个页面。');
    let device = this.authenticate(request);
    if (method === 'GET' && !match) {
      this.consume(device.id, 'read', 90);
      const tasks = this.jobs.list().filter(job => job.mobileDevice === device.id)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 25).map(publicTask);
      return write(response, 200, { tasks });
    }
    if (method === 'GET' && match) {
      this.consume(device.id, 'read', 90);
      const job = this.jobs.get(match[1]);
      if (job?.mobileDevice !== device.id) throw error(404, 'TASK_NOT_FOUND', '找不到这项手机任务。');
      return write(response, 200, { task: publicTask(job) });
    }
    if (method === 'POST' && !match) {
      this.consume(device.id, 'write', 12);
      const body = await readJSON(request);
      if (!this.server?.listening) throw error(503, 'LINK_OFF', 'Mac 上的手机连接已关闭。');
      device = this.authenticate(request);
      const instruction = clean(body.instruction, 4000);
      if (!instruction || body.instruction.length > 4000) throw error(400, 'INVALID_TASK', '请输入一段不超过 4000 字的任务。');
      // Shortcuts can keep an explicit key for retries. Calls without one are individual requests.
      const requestId = body.requestId === undefined ? randomUUID() : body.requestId;
      if (typeof requestId !== 'string' || !/^[a-z0-9_-]{8,64}$/i.test(requestId)) throw error(400, 'INVALID_REQUEST', '请求编号不正确。');
      let result;
      try { result = this.jobs.submitMobile({ title: `[iPhone] ${instruction.slice(0, 86).toWellFormed()}`, instruction }, device.id, requestId, { paused: this.paused?.() }); }
      catch (cause) {
        if (cause.code === 'REQUEST_CONFLICT') throw error(409, cause.code, '这个请求编号已有不同内容。');
        if (cause.code === 'QUEUE_PAUSED') throw error(409, cause.code, cause.message);
        throw error(409, 'QUEUE_UNAVAILABLE', 'Mac 队列暂时无法接单，请查看任务面板。');
      }
      return write(response, result.replayed ? 200 : 202, { task: publicTask(result.job),
        message: result.replayed ? 'Mac 已收到这项任务。' : 'Mac 上的 Jarvis 已接单。' });
    }
    throw error(405, 'METHOD_NOT_ALLOWED', '这个操作在手机连接中不可用。');
  }
}

module.exports = { MobileLink, MOBILE_ORIGIN };
