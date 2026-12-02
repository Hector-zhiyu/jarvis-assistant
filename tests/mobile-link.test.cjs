'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { TaskCoordinator } = require('../src/task-coordinator.cjs');
const { MobileLink } = require('../src/mobile-link.cjs');

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jarvis-mobile-'));
  const links = [];
  const queues = [];
  let now = Date.now();
  let calls = 0;
  const make = async (paused = () => false) => {
    const jobs = new TaskCoordinator({ file: path.join(dir, 'jobs.json'),
      run: async job => {
        calls++;
        await fs.writeFile(path.join(dir, 'output.txt'), job.instruction);
        return { summary: '文件已写好。' };
      } });
    const link = new MobileLink({ dir, jobs, paused, port: 0, now: () => now });
    queues.push(jobs);
    links.push(link);
    await link.start();
    const request = async (route, { body, token, headers = {}, method, raw } = {}) => {
      const response = await fetch(link.address + route, { method: method || (body ? 'POST' : 'GET'),
        headers: { ...headers, ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: response.status, body: raw ? await response.text() : await response.json(), headers: response.headers };
    };
    const pair = async () => (await request('/v1/pairs', { body: { code: link.makePairing().code, name: '测试 iPhone' } })).body.token;
    return { link, jobs, request, pair };
  };
  t.after(async () => {
    await Promise.allSettled(links.map(link => link.stop()));
    for (const queue of queues) queue.shutdown();
    await fs.rm(dir, { recursive: true, force: true });
  });
  return { dir, make, advance: milliseconds => { now += milliseconds; }, calls: () => calls };
}

test('iPhone command reaches the real task queue, writes a file and retries safely across restart', async t => {
  const { dir, make, calls } = await fixture(t);
  const first = await make();
  const token = await first.pair();
  assert.match(token, /^jm_[a-z0-9_-]{43}$/i);
  const body = { instruction: '手机配对链路正常。', requestId: 'fixture-request-123' };
  const [created, retried] = await Promise.all([first.request('/v1/tasks', { body, token }), first.request('/v1/tasks', { body, token })]);
  assert.deepEqual([created.status, retried.status].sort(), [200, 202]);
  assert.equal(created.body.task.id, retried.body.task.id);
  first.jobs.start();
  const id = created.body.task.id;
  for (let i = 0; i < 40 && first.jobs.get(id).status !== 'succeeded'; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal((await first.request(`/v1/tasks/${id}`, { token })).body.task.summary, '文件已写好。');
  assert.equal(await fs.readFile(path.join(dir, 'output.txt'), 'utf8'), body.instruction);
  assert.equal(calls(), 1);
  assert.doesNotMatch(await fs.readFile(path.join(dir, 'mobile-devices.json'), 'utf8'), /jm_/);
  await first.link.stop();
  first.jobs.shutdown();
  const restarted = await make();
  assert.equal((await restarted.request('/v1/tasks', { body, token })).status, 200);
  assert.equal((await restarted.request('/v1/tasks', { body: { ...body, instruction: '另一项任务' }, token })).status, 409);
  assert.equal(restarted.jobs.list().length, 1);
});

test('the bridge binds to loopback and rejects foreign browsers, guessed pairing, other devices and revoked tokens', async t => {
  const { make, advance } = await fixture(t);
  const { link, request, pair } = await make();
  assert.equal(link.server.address().address, '127.0.0.1');
  const code = link.makePairing().code;
  assert.equal((await request('/v1/pairs', { body: { code }, headers: { origin: 'https://unrelated.test' } })).status, 403);
  const wrong = code === '00000000' ? '00000001' : '00000000';
  for (let i = 0; i < 8; i++) assert.equal((await request('/v1/pairs', { body: { code: wrong } })).body.error.code, 'WRONG_CODE');
  assert.equal((await request('/v1/pairs', { body: { code } })).body.error.code, 'PAIRING_CLOSED');
  const expiring = link.makePairing().code;
  advance(5 * 60_000 + 1);
  assert.equal((await request('/v1/pairs', { body: { code: expiring } })).status, 403);
  assert.equal((await request('/v1/tasks')).status, 401);
  const phone = await pair();
  const other = await pair();
  const task = (await request('/v1/tasks', { body: { instruction: '测试任务' }, token: phone })).body.task;
  assert.deepEqual((await request('/v1/tasks', { token: other })).body.tasks, []);
  assert.equal((await request(`/v1/tasks/${task.id}`, { token: other })).status, 404);
  link.revoke(link.status().devices[0].id);
  assert.equal((await request('/v1/tasks', { token: phone })).status, 401);
  assert.equal((await request('/v1/tasks', { token: other })).status, 200);
});

test('private HTTPS proxy origins are accepted and a paused Mac queue is clearly reported', async t => {
  const { make } = await fixture(t);
  const { link, request } = await make(() => true);
  const headers = { origin: 'https://desk.private.ts.net:8443', 'x-forwarded-host': 'desk.private.ts.net:8443' };
  const page = await request('/', { raw: true });
  assert.equal(page.status, 200);
  assert.match(page.body, /JARVIS/);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  const token = (await request('/v1/pairs', { body: { code: link.makePairing().code }, headers })).body.token;
  assert.equal((await request('/v1/tasks', { body: { instruction: '继续工作' }, token, headers })).body.error.code, 'QUEUE_PAUSED');
  assert.equal((await request('/v1/tasks', { body: { instruction: 'x'.repeat(20_000) }, token })).status, 413);
});
