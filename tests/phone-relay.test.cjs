'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { createRelay } = require('../relay/server.cjs');
const { PhoneRelay, connection } = require('../src/phone-relay.cjs');
const { TaskCoordinator } = require('../src/task-coordinator.cjs');
const { generatedArtifacts } = require('../src/phone-artifacts.cjs');

async function until(read, predicate) {
  for (let attempt = 0; attempt < 80; attempt++) {
    const value = await read();
    if (predicate(value)) return value;
    await delay(25);
  }
  throw new Error('未在测试期限内收到预期状态。');
}

test('Mac outbounds, iPhone pairing, offline queue, approvals and dedupe share one durable task path', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jarvis-native-link-'));
  const token = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '');
  const service = createRelay({ file: path.join(dir, 'relay.sqlite'), macToken: token });
  const { port } = await service.start({ host: '127.0.0.1', port: 0 });
  const server = `http://127.0.0.1:${port}`;
  let calls = 0;
  let pending;
  const jobs = new TaskCoordinator({ file: path.join(dir, 'jobs.json'), run: async (job, context) => {
    calls++;
    const id = randomUUID();
    context.progress({ status: 'approval', message: '等待确认' });
    const allowed = await new Promise(resolve => { pending = { id, resolve, jobId: job.id, title: '写入测试', preview: job.instruction }; });
    if (!allowed) throw new Error('已拒绝');
    await fs.writeFile(path.join(dir, 'verified.txt'), job.instruction);
    return { summary: '已写出文件', verifiedActions: [{ name: '保存文件', result: { saved: true, file: 'verified.txt' } }] };
  } });
  jobs.start();
  t.after(async () => {
    pending?.resolve(false);
    jobs.shutdown();
    await service.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const mac = new PhoneRelay({ dir, jobs, delayMs: 160, artifacts: job => generatedArtifacts(job, dir),
    approvalFor: jobId => pending?.jobId === jobId ? pending : null,
    decide: (jobId, id, allowed) => {
      if (pending?.jobId !== jobId || pending?.id !== id) return false;
      const { resolve } = pending;
      pending = null;
      resolve(allowed);
      return true;
    } });
  t.after(() => mac.stop());
  mac.configure({ server, token });
  const { code } = await mac.makePairing();
  mac.stop();
  async function request(route, bearer, body) {
    const response = await fetch(server + route, { method: body ? 'POST' : 'GET',
      headers: { ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, data: await response.json() };
  }
  const paired = await request('/v1/pairs', null, { name: 'iPhone QA', code });
  assert.equal(paired.status, 201);
  const phone = paired.data.token;
  const instruction = '来自 iPhone 的真实文件内容';
  const input = { requestId: randomUUID(), instruction };
  const { data: { task } } = await request('/v1/tasks', phone, input);
  assert.equal(task.status, 'queued');
  assert.equal(calls, 0);
  assert.equal((await request('/v1/tasks', phone, input)).data.task.id, task.id);
  mac.start();
  const readTask = async () => (await request(`/v1/tasks/${task.id}`, phone)).data.task;
  const approval = (await until(readTask, value => value?.status === 'approval' && value.approval)).approval;
  assert.equal(approval.preview, instruction);
  assert.equal((await request(`/v1/tasks/${task.id}/decision`, phone, { approvalId: randomUUID(), allowed: true })).status, 409);
  assert.equal((await request(`/v1/tasks/${task.id}/decision`, phone, { approvalId: approval.id, allowed: true })).status, 200);
  assert.equal((await until(readTask, value => value?.status === 'succeeded')).summary, '已写出文件');
  assert.equal(await fs.readFile(path.join(dir, 'verified.txt'), 'utf8'), instruction);
  const artifacts = await until(async () => (await request(`/v1/tasks/${task.id}/artifacts`, phone)).data.artifacts, items => items?.length === 1);
  assert.equal(artifacts[0].filename, 'verified.txt');
  const download = await fetch(`${server}/v1/tasks/${task.id}/artifacts/${artifacts[0].id}`, { headers: { authorization: `Bearer ${phone}` } });
  assert.equal(await download.text(), instruction);
  assert.equal(calls, 1);
  assert.ok((await request('/v1/status', phone)).data.macOnline);
  assert.equal((await mac.devices()).length, 1);
  await mac.revoke(paired.data.device.id);
  assert.equal((await request('/v1/tasks', phone)).status, 401);
});

test('remote connection accepts only a credential-free HTTPS origin outside development loopback', () => {
  const token = 'a'.repeat(48);
  assert.equal(connection({ server: 'https://private.example', token }).server, 'https://private.example');
  assert.equal(connection({ server: 'http://127.0.0.1:8787', token }).server, 'http://127.0.0.1:8787');
  for (const server of ['http://private.example', 'https://name:secret@private.example', 'https://private.example/v1', 'https://private.example/?redirect=1']) {
    assert.throws(() => connection({ server, token }));
  }
});

test('phone file transfer reads only verified generated workspace files and rejects symlink escapes', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jarvis-phone-files-'));
  const workspace = path.join(dir, 'workspace');
  await fs.mkdir(workspace);
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(workspace, 'report.txt'), 'report');
  await fs.writeFile(path.join(dir, 'private.txt'), 'private');
  await fs.symlink(path.join(dir, 'private.txt'), path.join(workspace, 'linked.txt'));
  await fs.writeFile(path.join(workspace, '.env.local'), 'fixture secret');
  const action = file => ({ name: '保存文件', result: { saved: true, file } });
  const job = { result: { verifiedActions: [action('report.txt'), action('linked.txt'), action('.env.local'),
    { name: '读取文件', result: { file: 'private.txt', text: 'private' } }] } };
  const files = await generatedArtifacts(job, workspace);
  assert.equal(files.length, 1);
  assert.equal(files[0].filename, 'report.txt');
  assert.equal(Buffer.from(files[0].dataBase64, 'base64').toString(), 'report');
});
