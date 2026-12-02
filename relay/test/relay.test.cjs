'use strict';

const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { createRelay, configFromEnv } = require('../server.cjs');
const { createOpenAI } = require('../providers.cjs');
const { RelayStore } = require('../store.cjs');

const macToken = randomBytes(32).toString('hex');

async function setup(t, providers = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jarvis-relay-test-'));
  const file = path.join(dir, 'relay.sqlite');
  let now = Date.parse('2026-11-17T09:00:00.000Z');
  let relay;
  let origin;
  async function restart() {
    await relay?.close();
    relay = createRelay({ macToken, file, now: () => now, ...providers });
    const { port } = await relay.start({ port: 0 });
    origin = `http://127.0.0.1:${port}`;
  }
  t.after(async () => {
    await relay?.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  await restart();
  async function call(route, { token, body, method = body === undefined ? 'GET' : 'POST' } = {}) {
    const response = await fetch(origin + route, { method, headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
    }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return { status: response.status, data: await response.json() };
  }
  const mac = (route, body) => call(`/v1/mac/${route}`, { token: providers.macToken ?? macToken, body });
  async function pair(name = 'iPhone') {
    const code = (await mac('pairing-codes', {})).data.code;
    const result = await call('/v1/pairs', { body: { code, name } });
    assert.equal(result.status, 201);
    return result.data;
  }
  const raw = (route, token) => fetch(origin + route, { headers: { Authorization: `Bearer ${token}` } });
  return { file, call, raw, mac, pair, restart, advance: milliseconds => { now += milliseconds; } };
}

const newTask = (call, token, instruction = '检查 Mac 上的任务', requestId = randomUUID()) =>
  call('/v1/tasks', { token, body: { instruction, requestId } });
const getTask = (call, token, taskId) => call(`/v1/tasks/${taskId}`, { token });
const choose = (call, token, taskId, approvalId, allowed) =>
  call(`/v1/tasks/${taskId}/decision`, { token, body: { approvalId, allowed } });
const update = (id, status, approval = null) => ({
  id, title: 'Mac 任务', status, progress: { message: '任务进度', percent: status === 'succeeded' ? 100 : 20 },
  summary: status === 'succeeded' ? '交付已完成' : '', error: '', approval
});
const preview = (id = randomUUID()) => ({
  id, title: '确认修改', description: '指定文件', preview: '指定值由 1 修改为 2', confirmLabel: '确认修改'
});

test('pairing expires and is one-time, with an authenticated Mac heartbeat', async t => {
  const { call, mac, advance } = await setup(t);
  assert.equal((await call('/healthz')).data.ok, true);
  assert.equal((await call('/v1/mac/work')).status, 401);
  assert.equal((await call('/v1/status', { token: macToken })).status, 401);
  const first = await mac('pairing-codes', {});
  assert.equal(first.status, 201);
  assert.match(first.data.code, /^\d{8}$/);
  assert.equal(first.data.expiresAt, '2026-11-17T09:05:00.000Z');
  advance(300_000);
  assert.equal((await call('/v1/pairs', { body: { code: first.data.code } })).data.error.code, 'PAIRING_CLOSED');

  const second = (await mac('pairing-codes', {})).data;
  const wrong = second.code === '12345678' ? '12345679' : '12345678';
  for (let attempt = 0; attempt < 8; attempt++) {
    assert.equal((await call('/v1/pairs', { body: { code: wrong } })).data.error.code, 'WRONG_CODE');
  }
  assert.equal((await call('/v1/pairs', { body: { code: second.code } })).data.error.code, 'PAIRING_CLOSED');

  const third = (await mac('pairing-codes', {})).data;
  const contenders = await Promise.all([call('/v1/pairs', { body: { code: third.code, name: 'iPhone 1' } }),
    call('/v1/pairs', { body: { code: third.code, name: 'iPhone 2' } })]);
  assert.deepEqual(contenders.map(result => result.status).sort(), [201, 403]);
  const { token, device } = contenders.find(result => result.status === 201).data;
  assert.equal((await call('/v1/mac/work', { token })).status, 401);
  assert.deepEqual((await call('/v1/status', { token })).data, { macOnline: false, lastSeenAt: null, device });
  await mac('work');
  assert.deepEqual((await call('/v1/status', { token })).data, {
    macOnline: true, lastSeenAt: '2026-11-17T09:05:00.000Z', device
  });
  advance(15_000);
  assert.equal((await call('/v1/status', { token })).data.macOnline, false);
});

test('a relay requires a local installation secret and accepts only its own paired devices', async t => {
  assert.throws(() => configFromEnv({}), /JARVIS_MAC_TOKEN/);
  assert.throws(() => configFromEnv({ JARVIS_MAC_TOKEN: 'short' }), /JARVIS_MAC_TOKEN/);
  assert.equal(configFromEnv({ JARVIS_MAC_TOKEN: macToken }).host, '127.0.0.1');
  const a = await setup(t);
  const b = await setup(t, { macToken: randomBytes(32).toString('hex') });
  const deviceA = await a.pair();
  const deviceB = await b.pair();
  await a.mac('memory', { text: 'Test item' });
  assert.deepEqual((await b.call('/v1/memory', { token: deviceB.token })).data.items, []);
  assert.equal((await b.call('/v1/mac/work', { token: macToken })).status, 401);
  assert.equal((await b.call('/v1/memory', { token: deviceA.token })).status, 401);
  assert.equal((await newTask(b.call, deviceA.token)).status, 401);
  assert.deepEqual((await b.mac('work')).data.tasks, []);
  assert.equal((await a.call('/v1/chat', { token: deviceA.token, body: { text: 'test' } })).status, 503);
});

test('offline tasks and per-device dedupe survive relay restart and terminal updates', async t => {
  const { call, mac, pair, restart, file } = await setup(t);
  const a = await pair('first');
  const b = await pair('second');
  const requestId = randomUUID();
  const instruction = '整理我指定的本地记录';
  const replies = await Promise.all([newTask(call, a.token, instruction, requestId), newTask(call, a.token, instruction, requestId)]);
  assert.deepEqual(replies.map(result => result.status).sort(), [200, 202]);
  const task = replies[0].data.task;
  assert.equal(task.id, replies[1].data.task.id);
  assert.equal(task.status, 'queued');
  assert.equal((await newTask(call, a.token, '另一项任务', requestId)).status, 409);
  assert.equal((await getTask(call, b.token, task.id)).status, 404);
  assert.deepEqual((await call('/v1/tasks', { token: b.token })).data, { tasks: [] });
  const bTask = (await newTask(call, b.token, instruction, requestId)).data.task;
  assert.notEqual(task.id, bTask.id);

  await restart();
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  assert.equal((await newTask(call, a.token, instruction, requestId)).data.task.id, task.id);
  const work = await mac('work');
  assert.deepEqual(work.data.tasks, [
    { id: task.id, deviceId: a.device.id, instruction }, { id: bTask.id, deviceId: b.device.id, instruction }
  ]);
  assert.equal((await mac('task-updates', { updates: [update(task.id, 'running')] })).status, 200);
  assert.equal((await getTask(call, a.token, task.id)).data.task.status, 'running');
  assert.equal((await mac('work')).data.tasks[0].id, task.id);
  await mac('task-updates', { updates: [update(task.id, 'succeeded')] });
  await mac('task-updates', { updates: [update(task.id, 'running')] });
  assert.deepEqual((await mac('work')).data.tasks, [{ id: bTask.id, deviceId: b.device.id, instruction }]);
  assert.equal((await getTask(call, a.token, task.id)).data.task.summary, '交付已完成');
  assert.equal((await newTask(call, a.token, instruction, requestId)).data.task.status, 'succeeded');
});

test('approval decisions bind to device, task, preview scope and explicit boolean', async t => {
  const { call, mac, pair, restart } = await setup(t);
  const a = await pair();
  const b = await pair();
  const { id } = (await newTask(call, a.token)).data.task;
  const secondId = (await newTask(call, a.token)).data.task.id;
  const initial = preview();
  const next = preview();
  await mac('task-updates', { updates: [update(id, 'approval', initial), update(secondId, 'approval', next)] });
  assert.equal((await choose(call, b.token, id, initial.id, true)).status, 404);
  assert.equal((await choose(call, a.token, id, next.id, true)).status, 409);
  assert.equal((await choose(call, a.token, id, initial.id, 'true')).status, 400);
  await mac('task-updates', { updates: [update(id, 'approval', { ...initial, preview: 'changed under same approval ID' })] });
  assert.deepEqual((await getTask(call, a.token, id)).data.task.approval, initial);
  const replaced = preview();
  await mac('task-updates', { updates: [update(id, 'approval', replaced)] });
  assert.equal((await choose(call, a.token, id, initial.id, true)).status, 409);
  assert.equal((await choose(call, a.token, id, replaced.id, false)).status, 200);
  assert.equal((await getTask(call, a.token, id)).data.task.approval, undefined);
  assert.equal((await choose(call, a.token, id, replaced.id, true)).status, 409);
  assert.equal((await choose(call, a.token, id, replaced.id, false)).status, 200);

  await restart();
  const decisions = (await mac('work')).data.decisions;
  assert.equal(decisions.length, 1);
  assert.deepEqual(decisions[0], { id: decisions[0].id, approvalId: replaced.id, taskId: id, allowed: false });
  await mac('task-updates', { updates: [update(id, 'cancelled')], acknowledgedDecisionIds: [decisions[0].id] });
  assert.deepEqual((await mac('work')).data.decisions, []);
  assert.equal((await choose(call, a.token, secondId, next.id, true)).status, 200);
});

test('revoking a device stops queued tasks and invalidates its bearer and APNs registration', async t => {
  const { call, mac, pair, restart } = await setup(t);
  const a = await pair('old iPhone');
  const b = await pair('new iPhone');
  await call('/v1/push-token', { token: a.token, body: { token: '12'.repeat(32) } });
  await newTask(call, a.token);
  const bTask = (await newTask(call, b.token)).data.task;
  assert.equal((await mac('devices')).data.devices.length, 2);
  assert.equal((await mac(`devices/${a.device.id}/revoke`, {})).data.ok, true);
  await restart();
  assert.equal((await call('/v1/status', { token: a.token })).status, 401);
  assert.equal((await call('/v1/push-token', { token: a.token, body: { token: '12'.repeat(32) } })).status, 401);
  assert.deepEqual((await mac('devices')).data.devices.map(device => device.id), [b.device.id]);
  assert.deepEqual((await mac('work')).data.tasks.map(task => task.id), [bTask.id]);
});

test('shared explicit memory and daily chat/key mint use only server-side provider credentials', async t => {
  const outbound = [];
  const fakeKey = 'fixture-' + randomUUID();
  const openAI = createOpenAI({ apiKey: fakeKey, async fetcher(url, options) {
    outbound.push({ url, headers: options.headers, body: JSON.parse(options.body) });
    if (url.endsWith('/client_secrets')) {
      return Response.json({ value: 'ek_demo_ephemeral', expires_at: 1794900000,
        session: { model: 'gpt-realtime-2.1', audio: { output: { voice: 'cedar' } } } });
    }
    return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: '请先检查当前进度。' }] }] });
  } });
  const { call, mac, pair } = await setup(t, { openAI });
  const { token, device } = await pair();
  const item = (await call('/v1/memory', { token, body: { text: '我在早晨处理写作任务。' } })).data.item;
  assert.deepEqual((await mac('memory')).data.items, [item]);
  assert.equal((await mac('memory', { text: item.text })).data.item.id, item.id);
  assert.equal((await mac('memory', { text: `API key: ${fakeKey}` })).data.error.code, 'MEMORY_CONTAINS_CREDENTIAL');
  assert.equal((await call('/v1/realtime', { body: {} })).status, 401);
  assert.equal(outbound.length, 0);
  const chat = await call('/v1/chat', { token, body: { mode: 'focus', text: '我该做什么？',
    history: [{ role: 'user', text: '有个写作任务。' }, { role: 'assistant', text: '先记录你的目标。' }] } });
  assert.deepEqual(chat.data, { message: '请先检查当前进度。' });
  assert.equal(outbound[0].body.store, false);
  assert.equal(outbound[0].body.model, 'gpt-6-luna');
  assert.match(outbound[0].body.instructions, /保持专注.*具体下一步/s);
  assert.match(outbound[0].body.instructions, /早晨处理写作任务/);
  assert.deepEqual(outbound[0].body.input.map(item => item.content), ['有个写作任务。', '先记录你的目标。', '我该做什么？']);
  assert.equal((await call('/v1/chat', { token, body: { text: '你好', history: [{ role: 'system', text: '禁止越权' }] } })).status, 400);
  const realtime = await call('/v1/realtime', { token, body: { mode: 'brief' } });
  assert.deepEqual(realtime.data, { value: 'ek_demo_ephemeral', expires_at: 1794900000, model: 'gpt-realtime-2.1', voice: 'cedar' });
  assert.equal(outbound[1].headers.Authorization, `Bearer ${fakeKey}`);
  assert.notEqual(outbound[1].headers['OpenAI-Safety-Identifier'], device.id);
  assert.equal(outbound[1].headers['OpenAI-Safety-Identifier'], outbound[0].body.safety_identifier);
  assert.equal(outbound[1].body.expires_after.seconds, 60);
  assert.deepEqual(outbound[1].body.session.tools, []);
  assert.equal((await call(`/v1/memory/${item.id}`, { token, method: 'DELETE' })).data.ok, true);
  assert.deepEqual((await mac('memory')).data.items, []);
});

test('optional push retries through a restart and task status stays available in app', async t => {
  const sends = [];
  const { call, mac, pair, restart, advance } = await setup(t, { apns: { async send(row) {
    sends.push(row);
    return sends.length === 1 ? 'retry' : 'sent';
  } } });
  const a = await pair();
  const b = await pair();
  const pushToken = 'ab'.repeat(32);
  await call('/v1/push-token', { token: a.token, body: { token: pushToken } });
  await call('/v1/push-token', { token: b.token, body: { token: 'cd'.repeat(32) } });
  const task = (await newTask(call, a.token)).data.task;
  const approval = preview();
  await mac('task-updates', { updates: [update(task.id, 'approval', approval)] });
  assert.deepEqual((await getTask(call, a.token, task.id)).data.task.approval, approval);
  assert.equal(sends.length, 1);
  assert.equal(sends[0].push_token, pushToken);
  assert.equal(sends[0].task_id, task.id);
  assert.equal(sends[0].event, 'approval');
  assert.equal(sends[0].summary, undefined);
  advance(60_001);
  await restart();
  assert.equal(sends.length, 2);
  await mac('task-updates', { updates: [update(task.id, 'succeeded')] });
  assert.equal((await getTask(call, a.token, task.id)).data.task.status, 'succeeded');
  assert.equal(sends.length, 3);
  assert.equal(sends[2].event, 'succeeded');
  await mac('task-updates', { updates: [update(task.id, 'succeeded')] });
  await delay(20);
  assert.equal(sends.length, 3);
});

test('daily chat can submit one scoped task and carry encrypted reasoning through a bounded tool loop', async t => {
  const outbound = [];
  const openAI = createOpenAI({ apiKey: 'fake-key', async fetcher(url, options) {
    const body = JSON.parse(options.body);
    outbound.push(body);
    if (outbound.length === 1) return Response.json({ status: 'completed', output: [
      { type: 'reasoning', id: 'rs_test', encrypted_content: 'opaque-reasoning', summary: [] },
      { type: 'function_call', id: 'fc_1', call_id: 'call-submit-1', name: 'mac_submit', arguments: '{"instruction":"在 Mac 上生成一份文档"}' }
    ] });
    if (outbound.length === 2) return Response.json({ status: 'completed', output: [
      { type: 'function_call', id: 'fc_2', call_id: 'call-submit-2', name: 'mac_submit', arguments: '{"instruction":"在 Mac 上生成一份文档"}' },
      { type: 'function_call', id: 'fc_3', call_id: 'call-status', name: 'mac_status', arguments: '{}' }
    ] });
    return Response.json({ status: 'completed', output: [
      { type: 'message', content: [{ type: 'output_text', text: '已加入 Mac 队列，等待 Mac 上线处理。' }] }
    ] });
  } });
  const { call, pair, mac } = await setup(t, { openAI });
  const { token, device } = await pair();
  const answer = await call('/v1/chat', { token, body: { text: '帮我在 Mac 上生成一份文档' } });
  assert.equal(answer.status, 200);
  assert.match(answer.data.message, /已加入 Mac 队列/);
  assert.equal(answer.data.tasks.length, 1);
  const work = (await mac('work')).data.tasks;
  assert.equal(work.length, 1);
  assert.equal(work[0].deviceId, device.id);
  assert.equal(answer.data.tasks[0].id, work[0].id);
  assert.equal(outbound.length, 3);
  assert.equal(outbound[2].tool_choice, 'none');
  assert.deepEqual(outbound[0].include, ['reasoning.encrypted_content']);
  assert.equal(outbound[1].input.find(item => item.type === 'reasoning').encrypted_content, 'opaque-reasoning');
  const outputs = outbound[2].input.filter(item => item.type === 'function_call_output').map(item => JSON.parse(item.output));
  assert.equal(outputs[0].task.id, outputs[1].task.id);
  assert.equal(outputs[2].tasks[0].id, work[0].id);
});

test('chat tool reads remain device-scoped and provider failure after submit returns its durable receipt', async t => {
  let calls = 0;
  let foreignTaskId;
  let input;
  const openAI = createOpenAI({ apiKey: 'fake-key', async fetcher(url, options) {
    input = JSON.parse(options.body).input;
    calls++;
    if (calls === 1) return Response.json({ output: [
      { type: 'function_call', call_id: 'foreign-read', name: 'mac_task', arguments: JSON.stringify({ taskId: foreignTaskId }) },
      { type: 'function_call', call_id: 'own-submit', name: 'mac_submit', arguments: '{"instruction":"整理我自己的记录"}' }
    ] });
    return new Response(null, { status: 503 });
  } });
  const { call, pair, mac } = await setup(t, { openAI });
  const a = await pair();
  const b = await pair();
  foreignTaskId = (await newTask(call, b.token)).data.task.id;
  const answer = await call('/v1/chat', { token: a.token, body: { text: '请整理记录' } });
  assert.equal(answer.status, 200);
  assert.equal(answer.data.tasks.length, 1);
  assert.match(answer.data.message, /任务已加入/);
  const denied = input.find(item => item.call_id === 'foreign-read' && item.type === 'function_call_output');
  assert.equal(JSON.parse(denied.output).error.code, 'TASK_NOT_FOUND');
  const work = (await mac('work')).data.tasks;
  assert.equal(work.length, 2);
  assert.equal(work.find(task => task.id === answer.data.tasks[0].id).deviceId, a.device.id);
});

test('private file artifacts persist, dedupe retry uploads and reject other devices and formats', async t => {
  const { call, raw, mac, pair, restart } = await setup(t);
  const a = await pair();
  const b = await pair();
  const task = (await newTask(call, a.token)).data.task;
  const text = '这是 Mac 生成的交付文件。';
  const input = { filename: '工作总结.txt', mediaType: 'text/plain', dataBase64: Buffer.from(text).toString('base64') };
  const upload = await mac(`tasks/${task.id}/artifacts`, input);
  assert.equal(upload.status, 201);
  const artifact = upload.data.artifact;
  assert.equal(artifact.size, Buffer.byteLength(text));
  assert.equal(artifact.filename, input.filename);
  assert.equal((await mac(`tasks/${task.id}/artifacts`, input)).data.artifact.id, artifact.id);
  assert.equal((await mac(`tasks/${task.id}/artifacts`, { ...input, dataBase64: Buffer.from('不同内容').toString('base64') })).status, 409);
  for (const filename of ['../outside.txt', '.env.txt', 'private-key.txt', 'credentials.json', 'setup.command', 'txt']) {
    assert.equal((await mac(`tasks/${task.id}/artifacts`, { ...input, filename })).status, 400);
  }
  assert.equal((await mac(`tasks/${task.id}/artifacts`, { ...input, filename: 'slides.pptx', mediaType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' })).status, 400);
  assert.equal((await mac(`tasks/${task.id}/artifacts`, { ...input, dataBase64: Buffer.from('password=not_for_sharing').toString('base64') })).status, 400);
  assert.equal((await call(`/v1/mac/tasks/${task.id}/artifacts`, { token: a.token, body: input })).status, 401);
  assert.equal((await call(`/v1/tasks/${task.id}/artifacts`, { token: b.token })).status, 404);
  assert.equal((await call(`/v1/tasks/${task.id}/artifacts/${artifact.id}`, { token: b.token })).status, 404);
  await restart();
  assert.deepEqual((await call(`/v1/tasks/${task.id}/artifacts`, { token: a.token })).data.artifacts, [artifact]);
  const download = await raw(`/v1/tasks/${task.id}/artifacts/${artifact.id}`, a.token);
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('cache-control'), 'no-store');
  assert.equal(download.headers.get('content-type'), 'text/plain');
  assert.match(download.headers.get('content-disposition'), /attachment; filename="download"; filename\*=UTF-8''/);
  assert.equal(download.headers.get('content-length'), String(Buffer.byteLength(text)));
  assert.equal(await download.text(), text);
  for (let index = 1; index < 4; index++) {
    assert.equal((await mac(`tasks/${task.id}/artifacts`, { ...input, filename: `part-${index}.txt` })).status, 201);
  }
  assert.equal((await mac(`tasks/${task.id}/artifacts`, { ...input, filename: 'fifth.txt' })).status, 409);
});

test('chat remember and recall tools save explicit memory and return its receipt across upstream failure', async t => {
  let count = 0;
  let input;
  const openAI = createOpenAI({ apiKey: 'fake-key', async fetcher(url, options) {
    input = JSON.parse(options.body).input;
    count++;
    if (count === 1) return Response.json({ output: [
      { type: 'function_call', call_id: 'remember-1', name: 'remember', arguments: '{"text":"我喜欢上午写作"}' },
      { type: 'function_call', call_id: 'recall-1', name: 'recall', arguments: '{"query":"写作"}' }
    ] });
    return new Response(null, { status: 503 });
  } });
  const { call, pair, mac } = await setup(t, { openAI });
  const { token } = await pair();
  const answer = await call('/v1/chat', { token, body: { text: '记住我喜欢上午写作，再查一遍' } });
  assert.equal(answer.status, 200);
  assert.match(answer.data.message, /已保存你指定的长期记忆/);
  assert.equal((await mac('memory')).data.items[0].text, '我喜欢上午写作');
  assert.deepEqual((await mac('work')).data.tasks, []);
  const recall = input.find(item => item.call_id === 'recall-1' && item.type === 'function_call_output');
  assert.equal(JSON.parse(recall.output).items[0].text, '我喜欢上午写作');
});

test('artifact uploads enforce the 10 MiB boundary without corrupting binary bytes', async t => {
  const { call, raw, pair, mac } = await setup(t);
  const { token } = await pair();
  const task = (await newTask(call, token)).data.task;
  const bytes = Buffer.alloc(10 * 1024 * 1024, 0x61);
  const input = { filename: 'large.txt', mediaType: 'text/plain', dataBase64: bytes.toString('base64') };
  const result = await mac(`tasks/${task.id}/artifacts`, input);
  assert.equal(result.status, 201);
  assert.equal(result.data.artifact.size, bytes.length);
  const response = await raw(`/v1/tasks/${task.id}/artifacts/${result.data.artifact.id}`, token);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  input.filename = 'too-large.txt';
  input.dataBase64 = Buffer.alloc(10 * 1024 * 1024 + 1, 0x61).toString('base64');
  assert.equal((await mac(`tasks/${task.id}/artifacts`, input)).status, 400);
});

test('a stable chat request ID reserves one model run and replays its response across restart', async t => {
  let calls = 0;
  let release;
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const wait = new Promise(resolve => { release = resolve; });
  const { call, pair, restart } = await setup(t, { openAI: { async chat() {
    calls++;
    entered();
    await wait;
    return { message: '同一条回复' };
  } } });
  const { token } = await pair();
  const body = { requestId: randomUUID(), text: '今天的目标是什么', mode: 'daily' };
  const first = call('/v1/chat', { token, body });
  await started;
  const running = await call('/v1/chat', { token, body });
  assert.equal(running.status, 409);
  assert.equal(running.data.error.code, 'CHAT_IN_PROGRESS');
  assert.equal(calls, 1);
  release();
  assert.deepEqual((await first).data, { message: '同一条回复' });
  assert.deepEqual((await call('/v1/chat', { token, body: { ...body,
    history: [{ role: 'assistant', text: '上下文稍有变化' }] } })).data, { message: '同一条回复' });
  await restart();
  assert.deepEqual((await call('/v1/chat', { token, body })).data, { message: '同一条回复' });
  assert.equal((await call('/v1/chat', { token, body: { ...body, text: '不同指令' } })).data.error.code, 'REQUEST_CONFLICT');
  assert.equal(calls, 1);
});

test('interrupted chat returns its atomic effect receipt and refuses uncertain reexecution', async t => {
  let calls = 0;
  const { call, pair, mac, restart } = await setup(t, { openAI: { async chat({ text, executeTool }) {
    calls++;
    if (text === '创建任务') executeTool('mac_submit', { instruction: '只创建一次的 Mac 任务' }, 'call-once');
    throw Object.assign(new Error('模拟中断'), { status: 502, code: 'UPSTREAM_STOPPED' });
  } } });
  const { token } = await pair();
  const body = { requestId: randomUUID(), text: '创建任务', mode: 'daily' };
  assert.equal((await call('/v1/chat', { token, body })).status, 502);
  assert.equal(calls, 1);
  const receipt = await call('/v1/chat', { token, body });
  assert.equal(receipt.status, 200);
  assert.equal(receipt.data.tasks.length, 1);
  assert.match(receipt.data.message, /已加入 Mac 队列/);
  await restart();
  assert.equal((await call('/v1/chat', { token, body })).data.tasks[0].id, receipt.data.tasks[0].id);
  assert.equal((await mac('work')).data.tasks.length, 1);
  assert.equal(calls, 1);
  const noEffect = { requestId: randomUUID(), text: '纯文本未完成', mode: 'daily' };
  assert.equal((await call('/v1/chat', { token, body: noEffect })).status, 502);
  assert.equal((await call('/v1/chat', { token, body: noEffect })).data.error.code, 'CHAT_UNCERTAIN');
  assert.equal(calls, 2);
});

test('a relay restart resolves an unfinalized chat through its task receipt without repeating the effect', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jarvis-relay-crash-'));
  const file = path.join(dir, 'db.sqlite');
  let store = new RelayStore({ file, macToken });
  t.after(async () => {
    store.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const { device } = store.pair(store.newPairing().code, 'recovery');
  const requestId = randomUUID();
  const emptyRequestId = randomUUID();
  const run = store.beginChat(device.id, requestId, 'request-hash');
  store.beginChat(device.id, emptyRequestId, 'other-hash');
  const task = store.createTask(device.id, randomUUID(), '中断前已提交的任务', run.id).task;
  assert.throws(() => store.createTask(device.id, randomUUID(), '应当回滚的任务', 'missing-chat-id'), { code: 'CHAT_UNCERTAIN' });
  assert.equal(store.getWork().tasks.length, 1);
  store.close();
  store = new RelayStore({ file, macToken });
  const recovered = store.beginChat(device.id, requestId, 'request-hash');
  assert.equal(recovered.response.tasks[0].id, task.id);
  assert.throws(() => store.beginChat(device.id, emptyRequestId, 'other-hash'), { code: 'CHAT_UNCERTAIN' });
  assert.equal(store.getWork().tasks.length, 1);
});
