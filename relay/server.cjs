'use strict';

const http = require('node:http');
const path = require('node:path');
const { randomUUID, timingSafeEqual } = require('node:crypto');
const { RelayStore, STATES, apiError, clean, hash, publicTask, redact } = require('./store.cjs');
const { createOpenAI, createAPNs, MODES } = require('./providers.cjs');

const AUTH = /^[A-Za-z0-9._~-]{32,256}$/;
const DEVICE_TOKEN = /^jr_[A-Za-z0-9_-]{43}$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const ID = /^[a-zA-Z0-9_-]{1,96}$/;
const TASK_PATH = /^\/v1\/tasks\/([^/]+)(\/decision)?$/;
const MEMORY_PATH = /^\/v1\/memory\/([^/]+)$/;
const REVOKE_PATH = /^\/v1\/mac\/devices\/([^/]+)\/revoke$/;
const MAC_ARTIFACT_PATH = /^\/v1\/mac\/tasks\/([^/]+)\/artifacts$/;
const ARTIFACT_PATH = /^\/v1\/tasks\/([^/]+)\/artifacts(?:\/([^/]+))?$/;
const ARTIFACT_MAX = 10 * 1024 * 1024;
const ARTIFACT_TYPES = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pdf: 'application/pdf', txt: 'text/plain', png: 'image/png',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', json: 'application/json', csv: 'text/csv'
};
const HEADERS = { 'Cache-Control': 'no-store', 'Content-Type': 'application/json; charset=utf-8',
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
const OK = { ok: true };

function configFromEnv(env) {
  if (!AUTH.test(env.JARVIS_MAC_TOKEN || '')) throw new Error('JARVIS_MAC_TOKEN 必须是 32–256 个 URL 安全字符。');
  const port = Number(env.JARVIS_RELAY_PORT || 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('JARVIS_RELAY_PORT 不是有效端口。');
  let publicOrigin;
  if (env.JARVIS_RELAY_PUBLIC_ORIGIN) {
    const url = new URL(env.JARVIS_RELAY_PUBLIC_ORIGIN);
    if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
      throw new Error('JARVIS_RELAY_PUBLIC_ORIGIN 必须是 HTTPS 源地址。');
    }
    publicOrigin = url.origin;
  }
  return {
    macToken: env.JARVIS_MAC_TOKEN, host: env.JARVIS_RELAY_HOST || '127.0.0.1', port, publicOrigin,
    file: env.JARVIS_RELAY_DB || path.resolve('data', 'relay.sqlite'),
    openAI: createOpenAI({ apiKey: env.OPENAI_API_KEY, chatModel: env.JARVIS_CHAT_MODEL,
      realtimeModel: env.JARVIS_REALTIME_MODEL, realtimeVoice: env.JARVIS_REALTIME_VOICE }),
    apns: createAPNs(env)
  };
}

function send(response, status, data) {
  response.writeHead(status, status === 429 ? { ...HEADERS, 'Retry-After': '60' } : HEADERS);
  response.end(JSON.stringify(data));
}

function validate(condition, code, message) {
  if (!condition) throw apiError(400, code, message);
}

function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }

function validId(value, pattern = UUID) {
  return typeof value === 'string' && pattern.test(value);
}

function requiredText(value, limit) {
  validate(typeof value === 'string' && value.length <= limit && !value.includes('\0'), 'INVALID_TEXT',
    `请输入 1–${limit} 字符的文本。`);
  const cleaned = clean(value, limit);
  validate(cleaned, 'INVALID_TEXT', '请输入有效文本。');
  return cleaned;
}

function mode(body) {
  const selected = body.mode ?? 'daily';
  validate(typeof selected === 'string' && Object.hasOwn(MODES, selected), 'INVALID_MODE', '请选择有效的日常助手模式。');
  return selected;
}

function chatHistory(value = []) {
  validate(Array.isArray(value) && value.length <= 8, 'INVALID_HISTORY', '聊天上下文最多包含八条消息。');
  return value.map(item => {
    validate(object(item) && ['user', 'assistant'].includes(item.role), 'INVALID_HISTORY', '聊天上下文格式不正确。');
    return { role: item.role, text: requiredText(item.text, 4000) };
  });
}

function memoryText(value) {
  const text = requiredText(value, 800);
  validate(redact(value) === value && !text.includes('[凭据已隐藏]'), 'MEMORY_CONTAINS_CREDENTIAL',
    '长期记忆不能保存密码、密钥或访问令牌。');
  return text;
}

async function readJSON(request, limit = 32_768) {
  if (!/^application\/json(?:\s*;|\s*$)/i.test(request.headers['content-type'] || '')) {
    throw apiError(415, 'JSON_REQUIRED', '请发送 JSON 数据。');
  }
  if (Number(request.headers['content-length']) > limit) throw apiError(413, 'BODY_TOO_LARGE', '请求数据太长。');
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) throw apiError(413, 'BODY_TOO_LARGE', '请求数据太长。');
    chunks.push(chunk);
  }
  let body;
  try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))); } catch {}
  validate(object(body), 'INVALID_JSON', '无法读取这条请求。');
  return body;
}

function updatesFromBody(body) {
  const { updates, acknowledgedDecisionIds = [] } = body;
  validate(Array.isArray(updates) && updates.length <= 100 &&
    Array.isArray(acknowledgedDecisionIds) && acknowledgedDecisionIds.length <= 100 && acknowledgedDecisionIds.every(id => validId(id)),
  'INVALID_UPDATE', 'Mac 更新格式不正确。');
  const ids = new Set();
  const normalized = updates.map(update => {
    validate(object(update) && validId(update.id) && !ids.has(update.id) && STATES.has(update.status) &&
      object(update.progress) && Number.isFinite(update.progress.percent) && update.progress.percent >= 0 && update.progress.percent <= 100,
    'INVALID_UPDATE', 'Mac 任务更新格式不正确。');
    ids.add(update.id);
    const info = update.approval;
    let approval = null;
    if (info != null) {
      validate(update.status === 'approval' && object(info) && validId(info.id, ID) && typeof info.preview === 'string',
        'INVALID_APPROVAL', 'Mac 确认格式不正确。');
      approval = { id: info.id, title: clean(info.title, 160), description: clean(info.description, 600),
        preview: clean(info.preview, 10_000), confirmLabel: clean(info.confirmLabel, 80) || '确认执行' };
    }
    return {
      id: update.id, status: update.status, title: clean(update.title, 160) || 'Mac 任务',
      progress: { message: clean(update.progress.message, 500), percent: update.progress.percent },
      summary: clean(update.summary, 4000), error: clean(update.error, 1000), approval
    };
  });
  return { updates: normalized, acknowledgedDecisionIds };
}

function artifactFromBody(body) {
  const { filename, mediaType, dataBase64 } = body;
  validate(typeof filename === 'string' && filename.length <= 120 && /^[\p{L}\p{N}][\p{L}\p{N} ._()\-]*$/u.test(filename) &&
    filename.lastIndexOf('.') > 0 && !/(?:secret|credential|password|passwd|token|private[._ -]?key|api[._ -]?key|密钥|密码|令牌)/i.test(filename) &&
    !/(?:^|[._ -])(?:env|id_rsa|id_ed25519)(?:[._ -]|$)/i.test(filename),
  'INVALID_FILENAME', '文件名包含不支持的字符或敏感信息。');
  const extension = filename.slice(filename.lastIndexOf('.') + 1).toLowerCase();
  validate(Object.hasOwn(ARTIFACT_TYPES, extension) && mediaType === ARTIFACT_TYPES[extension],
    'INVALID_MEDIA_TYPE', '文件格式不受支持。');
  validate(typeof dataBase64 === 'string' && dataBase64.length > 0 && dataBase64.length <= Math.ceil(ARTIFACT_MAX / 3) * 4 &&
    dataBase64.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(dataBase64),
  'INVALID_FILE', '文件编码无效或文件超过 10 MB。');
  const data = Buffer.from(dataBase64, 'base64');
  validate(data.length <= ARTIFACT_MAX && data.toString('base64') === dataBase64, 'INVALID_FILE', '文件编码无效或文件超过 10 MB。');
  if (['docx', 'pptx', 'xlsx'].includes(extension)) {
    validate(data.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])), 'INVALID_FILE', 'Office 文件格式不正确。');
  } else if (extension === 'pdf') {
    validate(data.subarray(0, 5).toString() === '%PDF-', 'INVALID_FILE', 'PDF 文件格式不正确。');
  } else if (extension === 'png') {
    validate(data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'INVALID_FILE', 'PNG 文件格式不正确。');
  } else if (['jpg', 'jpeg'].includes(extension)) {
    validate(data.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])), 'INVALID_FILE', 'JPEG 文件格式不正确。');
  } else {
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(data); } catch {}
    validate(typeof text === 'string' && !text.includes('\0') && redact(text) === text, 'INVALID_FILE', '文本文件编码无效或包含敏感凭据。');
    if (extension === 'json') {
      let valid = true;
      try { JSON.parse(text); } catch { valid = false; }
      validate(valid, 'INVALID_FILE', 'JSON 文件格式不正确。');
    }
  }
  return { filename, mediaType, data };
}

function createRelay({ file = ':memory:', macToken, publicOrigin, openAI = createOpenAI(), apns = null, now = Date.now,
  log = event => process.stderr.write(JSON.stringify(event) + '\n') } = {}) {
  if (!AUTH.test(macToken || '')) throw new Error('A valid JARVIS_MAC_TOKEN is required.');
  const store = new RelayStore({ file, macToken, now });
  const macDigest = Buffer.from(hash(macToken), 'hex');
  const rates = new Map();
  let resetAt = now() + 60_000;
  let pushTimer;
  let pushing;
  let closing = false;

  function limit(scope, max) {
    if (now() >= resetAt) {
      rates.clear();
      resetAt = now() + 60_000;
    }
    const count = (rates.get(scope) || 0) + 1;
    rates.set(scope, count);
    if (count > max) throw apiError(429, 'RATE_LIMIT', '请求太频繁，请稍后再试。');
  }

  function deviceForToken(token) {
    const device = DEVICE_TOKEN.test(token) && store.deviceForToken(token);
    if (!device) throw apiError(401, 'DEVICE_NOT_PAIRED', '这台手机需要重新配对。');
    return device;
  }

  function flushPush() {
    if (!apns || pushing || closing) return pushing;
    pushing = (async () => {
      for (const row of store.dueNotifications()) {
        if (closing) break;
        let outcome = 'sent';
        if (row.push_token) {
          try { outcome = await apns.send(row); }
          catch { outcome = 'retry'; }
        }
        store.settleNotification(row, outcome);
      }
    })().catch(() => log({ level: 'error', event: 'push_queue_failed' })).finally(() => { pushing = null; });
    return pushing;
  }

  async function route(request, response) {
    const method = request.method;
    const { pathname: route } = new URL(request.url, 'http://localhost');
    if (method === 'GET' && route === '/healthz') return send(response, 200, OK);
    if (request.headers.origin && request.headers.origin !== publicOrigin) {
      throw apiError(403, 'ORIGIN_DENIED', '请求来源不受信任。');
    }
    if (method === 'POST' && route === '/v1/pairs') {
      limit('pair', 40);
      const body = await readJSON(request);
      validate(typeof body.code === 'string' && /^\d{8}$/.test(body.code), 'INVALID_CODE', '请输入八位配对码。');
      if (body.name != null) validate(typeof body.name === 'string' && body.name.length <= 40, 'INVALID_NAME', '设备名称过长。');
      return send(response, 201, store.pair(body.code, clean(body.name, 40) || 'iPhone'));
    }
    const token = /^Bearer (\S+)$/i.exec(request.headers.authorization || '')?.[1] || '';
    if (route.startsWith('/v1/mac/')) {
      if (!AUTH.test(token) || !timingSafeEqual(macDigest, Buffer.from(hash(token), 'hex'))) {
        throw apiError(401, 'MAC_UNAUTHORIZED', 'Mac 凭据无效。');
      }
      limit('mac', 360);
      if (method === 'GET' && route === '/v1/mac/work') return send(response, 200, store.getWork());
      if (method === 'POST' && route === '/v1/mac/task-updates') {
        const { updates, acknowledgedDecisionIds } = updatesFromBody(await readJSON(request, 6 * 1024 * 1024));
        store.updateTasks(updates, acknowledgedDecisionIds, Boolean(apns));
        send(response, 200, OK);
        void flushPush();
        return;
      }
      if (method === 'POST' && route === '/v1/mac/pairing-codes') {
        await readJSON(request);
        limit('make-pair', 16);
        return send(response, 201, store.newPairing());
      }
      if (method === 'GET' && route === '/v1/mac/devices') return send(response, 200, { devices: store.deviceList() });
      const artifact = MAC_ARTIFACT_PATH.exec(route);
      if (method === 'POST' && artifact) {
        validate(validId(artifact[1]), 'INVALID_TASK', '任务编号无效。');
        const { filename, mediaType, data } = artifactFromBody(await readJSON(request, 14 * 1024 * 1024));
        return send(response, 201, { artifact: store.addArtifact(artifact[1], filename, mediaType, data) });
      }
      const revoke = REVOKE_PATH.exec(route);
      if (method === 'POST' && revoke) {
        validate(validId(revoke[1]), 'INVALID_DEVICE', '设备编号无效。');
        store.revokeDevice(revoke[1]);
        request.resume();
        return send(response, 200, OK);
      }
      if (route === '/v1/mac/memory') {
        if (method === 'GET') return send(response, 200, { items: store.memories() });
        if (method === 'POST') return addMemory(response, await readJSON(request));
      }
      throw apiError(404, 'NOT_FOUND', '这个 Mac 接口不存在。');
    }

    const device = deviceForToken(token);
    limit(`device:${device.id}`, 150);
    if (method === 'GET' && route === '/v1/status') return send(response, 200, store.status(device));
    if (method === 'GET' && route === '/v1/tasks') return send(response, 200, { tasks: store.listTasks(device.id) });
    if (method === 'POST' && route === '/v1/tasks') {
      const body = await readJSON(request);
      deviceForToken(token);
      limit(`create-task:${device.id}`, 24);
      validate(validId(body.requestId), 'INVALID_REQUEST', '请求编号不正确。');
      const instruction = requiredText(body.instruction, 4000);
      const result = store.createTask(device.id, body.requestId.toLowerCase(), instruction);
      return send(response, result.replayed ? 200 : 202, { task: result.task,
        message: result.replayed ? '中继已收到这项任务。' : '已加入队列，Mac 上线后会处理。' });
    }
    const artifact = ARTIFACT_PATH.exec(route);
    if (method === 'GET' && artifact && validId(artifact[1])) {
      if (!artifact[2]) return send(response, 200, { artifacts: store.artifactList(device.id, artifact[1]) });
      validate(validId(artifact[2]), 'INVALID_ARTIFACT', '文件编号无效。');
      const file = store.artifact(device.id, artifact[1], artifact[2]);
      response.writeHead(200, { ...HEADERS, 'Content-Type': file.mediaType, 'Content-Length': String(file.data.byteLength),
        'Content-Disposition': `attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(file.filename)}` });
      response.end(Buffer.from(file.data));
      return;
    }
    const task = TASK_PATH.exec(route);
    if (task && validId(task[1])) {
      if (method === 'GET' && !task[2]) return send(response, 200, { task: publicTask(store.ownedTask(device.id, task[1])) });
      if (method === 'POST' && task[2]) {
        const body = await readJSON(request);
        deviceForToken(token);
        validate(validId(body.approvalId, ID) && typeof body.allowed === 'boolean', 'INVALID_DECISION', '确认信息不完整。');
        store.decide(device.id, task[1], body.approvalId, body.allowed);
        return send(response, 200, OK);
      }
    }
    if (route === '/v1/memory') {
      if (method === 'GET') return send(response, 200, { items: store.memories() });
      if (method === 'POST') {
        const body = await readJSON(request);
        deviceForToken(token);
        return addMemory(response, body);
      }
    }
    const memory = MEMORY_PATH.exec(route);
    if (method === 'DELETE' && memory && validId(memory[1])) {
      store.deleteMemory(memory[1]);
      return send(response, 200, OK);
    }
    if (method === 'POST' && route === '/v1/push-token') {
      const body = await readJSON(request);
      deviceForToken(token);
      validate(typeof body.token === 'string' && /^(?:[a-f0-9]{2}){16,128}$/i.test(body.token), 'INVALID_PUSH_TOKEN', '推送设备编号无效。');
      store.registerPushToken(device.id, body.token.toLowerCase());
      return send(response, 200, OK);
    }
    if (method === 'POST' && (route === '/v1/chat' || route === '/v1/realtime')) {
      const isChat = route === '/v1/chat';
      const body = await readJSON(request, isChat ? 256 * 1024 : 32_768);
      deviceForToken(token);
      limit(`${route}:${device.id}`, isChat ? 30 : 8);
      const context = { mode: mode(body), memories: store.memories(), deviceId: device.id };
      if (!isChat) {
        const result = await openAI.realtime(context);
        deviceForToken(token);
        return send(response, 200, result);
      }
      const text = requiredText(body.text, 4000);
      const history = chatHistory(body.history);
      const requestId = body.requestId ?? randomUUID();
      validate(validId(requestId), 'INVALID_REQUEST', '请求编号不正确。');
      const run = store.beginChat(device.id, requestId.toLowerCase(), hash(JSON.stringify([text, context.mode])));
      if (run.response) return send(response, 200, run.response);
      const ordinals = new Map();
      let result;
      try {
        result = await openAI.chat({
        ...context, text, history,
        executeTool(name, args, callId) {
          if (closing) throw apiError(503, 'RELAY_STOPPING', '中继正在重启。');
          deviceForToken(token);
          if (name === 'mac_status') return { ...store.status(device), tasks: store.listTasks(device.id).slice(0, 10) };
          if (name === 'mac_task') {
            validate(validId(args.taskId), 'INVALID_TASK', '任务编号无效。');
            return { task: publicTask(store.ownedTask(device.id, args.taskId)) };
          }
          if (name === 'mac_submit') {
            limit(`create-task:${device.id}`, 24);
            const instruction = requiredText(args.instruction, 4000);
            if (!ordinals.has(callId)) ordinals.set(callId, ordinals.size + 1);
            const digest = hash(`${device.id}:${requestId.toLowerCase()}:${ordinals.get(callId)}`);
            const toolRequestId = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}-${digest.slice(16, 20)}-${digest.slice(20, 32)}`;
            const { task } = store.createTask(device.id, toolRequestId, instruction, run.id);
            return { task };
          }
          if (name === 'remember') return { item: store.addMemory(memoryText(args.text), run.id) };
          if (name === 'recall') {
            validate(typeof args.query === 'string' && args.query.length <= 800, 'INVALID_QUERY', '查询内容过长。');
            const query = args.query.trim().toLowerCase();
            return { items: store.memories().filter(item => !query || item.text.toLowerCase().includes(query)).slice(0, 10) };
          }
          throw apiError(400, 'UNKNOWN_TOOL', '不支持这项工具。');
        }
        });
        store.finishChat(run.id, result);
      } catch (cause) {
        if (!closing) store.failChat(run.id);
        throw cause;
      }
      deviceForToken(token);
      return send(response, 200, result);
    }
    throw apiError(404, 'NOT_FOUND', '这个接口不存在。');
  }

  function addMemory(response, body) {
    return send(response, 201, { item: store.addMemory(memoryText(body.text)) });
  }

  const server = http.createServer({ requestTimeout: 15_000, headersTimeout: 10_000, keepAliveTimeout: 5000, maxHeaderSize: 8192 },
    (request, response) => route(request, response).catch(cause => {
      if (response.headersSent || response.destroyed) return;
      const status = Number.isInteger(cause.status) ? cause.status : 500;
      if (status === 500) log({ level: 'error', event: 'request_failed', code: cause.code || 'UNEXPECTED' });
      if (!request.complete) request.resume();
      send(response, status, { error: { code: status === 500 ? 'INTERNAL' : cause.code,
        message: status === 500 ? '中继暂时无法完成请求。' : cause.message } });
    }));
  server.maxConnections = 96;

  return {
    server,
    async start({ host = '127.0.0.1', port = 8787 } = {}) {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.removeListener('error', reject);
          resolve();
        });
      });
      if (apns) {
        pushTimer = setInterval(() => void flushPush(), 15_000);
        pushTimer.unref();
        void flushPush();
      }
      return server.address();
    },
    async close() {
      closing = true;
      clearInterval(pushTimer);
      const closed = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      await closed;
      await pushing;
      store.close();
    }
  };
}

async function main() {
  const config = configFromEnv(process.env);
  const relay = createRelay(config);
  const { address, port } = await relay.start(config);
  process.stdout.write(JSON.stringify({ event: 'relay_started', address, port }) + '\n');
  let stopping = false;
  async function stop() {
    if (stopping) return;
    stopping = true;
    await relay.close();
  }
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

if (require.main === module) main().catch(cause => {
  process.stderr.write(JSON.stringify({ event: 'relay_start_failed', message: cause.message }) + '\n');
  process.exitCode = 1;
});

module.exports = { createRelay, configFromEnv };
