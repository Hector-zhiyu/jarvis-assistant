'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TaskCoordinator, chooseNotification, LIMITS } = require('../src/task-coordinator.cjs');
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(predicate) {
  for (let n = 0; n < 100; n++) { if (predicate()) return; await tick(); }
  assert.fail('expected task state was not reached');
}
function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-coordinator-'));
  const file = path.join(dir, 'jobs.json'), events = [];
  const coordinator = new TaskCoordinator({ file, run: async () => 'done', emit: event => events.push(event), ...options });
  t.after(() => { coordinator.shutdown(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { coordinator, file, events };
}
const input = (title, extra = {}) => ({ title, instruction: `Do ${title}`, ...extra });

test('explicit start, maximum three physical runners, independent completion and snapshot isolation', async t => {
  const gates = new Map(), starts = []; let active = 0, peak = 0;
  const { coordinator } = fixture(t, { run: async job => {
    starts.push(job.title); active++; peak = Math.max(peak, active);
    const gate = deferred(); gates.set(job.title, gate); await gate.promise; active--; return { done: job.title };
  } });
  const jobs = coordinator.submitBatch(['a', 'b', 'c', 'd', 'e'].map(title => input(title)));
  await tick(); assert.deepEqual(starts, []);
  coordinator.start(); await until(() => starts.length === 3);
  assert.deepEqual(starts, ['a', 'b', 'c']);
  const snapshot = coordinator.get(jobs[0].id); snapshot.status = 'succeeded'; snapshot.progress.percent = 99;
  assert.equal(coordinator.get(jobs[0].id).status, 'running');
  gates.get('b').resolve(); await until(() => starts.length === 4);
  assert.equal(coordinator.get(jobs[1].id).status, 'succeeded');
  assert.equal(coordinator.get(jobs[0].id).status, 'running');
  gates.get('a').resolve(); await until(() => starts.length === 5);
  gates.get('c').resolve(); gates.get('d').resolve(); gates.get('e').resolve();
  await until(() => coordinator.list().every(job => job.status === 'succeeded'));
  assert.equal(peak, 3);
});

test('cancel settles immediately, signals only its runner, ignores late progress/results and holds slot until runner stops', async t => {
  const gate = deferred(), starts = []; let oldProgress, oldSignal;
  const { coordinator, events } = fixture(t, { maxConcurrent: 1, run: async (job, { signal, progress }) => {
    starts.push(job.title);
    if (job.title === 'first') { oldProgress = progress; oldSignal = signal; return gate.promise; }
    return 'second done';
  } });
  const [first, second] = coordinator.submitBatch([input('first'), input('second')]); coordinator.start();
  await until(() => starts.length === 1);
  const cancelled = coordinator.cancel(first.id);
  assert.equal(cancelled.status, 'cancelled'); assert.equal(oldSignal.aborted, true); assert.equal(cancelled.effectsMayHaveOccurred, true);
  assert.equal(oldProgress({ percent: 100, message: 'late' }), false);
  await tick(); assert.deepEqual(starts, ['first']);
  assert.throws(() => coordinator.retry(first.id), /尚未停止/);
  gate.resolve('late external success'); await until(() => coordinator.get(second.id).status === 'succeeded');
  assert.equal(coordinator.get(first.id).status, 'cancelled'); assert.equal(coordinator.get(first.id).result, null);
  assert.equal(events.filter(event => event.type === 'job-finished' && event.job.id === first.id).length, 1);
});

test('queued cancellation never invokes runner and blocks dependents transitively', async t => {
  const starts = []; const { coordinator } = fixture(t, { run: async job => { starts.push(job.title); } });
  const [a, b, c] = coordinator.submitBatch([input('a', { clientId: 'a' }), input('b', { clientId: 'b', dependsOn: ['@a'] }), input('c', { dependsOn: ['@b'] })]);
  assert.equal(coordinator.cancel(a.id).effectsMayHaveOccurred, false);
  assert.equal(coordinator.get(b.id).status, 'blocked'); assert.equal(coordinator.get(c.id).status, 'blocked');
  coordinator.start(); await tick(); assert.deepEqual(starts, []);
});

test('batch forward dependencies wait for success and a failed branch blocks only its dependents', async t => {
  const gate = deferred(), starts = [];
  const { coordinator } = fixture(t, { run: async job => {
    starts.push(job.title);
    if (job.title === 'root') await gate.promise;
    if (job.title === 'failure') throw new Error('failure');
    return job.title;
  } });
  const jobs = coordinator.submitBatch([
    input('child', { dependsOn: ['@root'] }), input('root', { clientId: 'root' }),
    input('failure', { clientId: 'bad' }), input('blocked', { dependsOn: ['@bad'] }), input('independent')
  ]);
  coordinator.start(); await until(() => coordinator.get(jobs[3].id).status === 'blocked');
  assert.equal(starts.includes('child'), false); assert.equal(starts.includes('blocked'), false);
  gate.resolve(); await until(() => coordinator.get(jobs[0].id).status === 'succeeded');
  assert.ok(starts.indexOf('child') > starts.indexOf('root'));
  assert.equal(coordinator.get(jobs[4].id).status, 'succeeded');
});

test('shared resource serializes even after cancellation while other resources proceed', async t => {
  const gate = deferred(), starts = [];
  const { coordinator } = fixture(t, { run: async job => { starts.push(job.title); if (job.title === 'first') await gate.promise; return job.title; } });
  const [first, second, third] = coordinator.submitBatch([input('first', { resource: 'workspace' }), input('second', { resource: 'workspace' }), input('third', { resource: 'browser' })]);
  coordinator.start(); await until(() => coordinator.get(third.id).status === 'succeeded');
  assert.deepEqual(starts, ['first', 'third']); coordinator.cancel(first.id); await tick();
  assert.equal(coordinator.get(second.id).status, 'queued');
  gate.resolve(); await until(() => coordinator.get(second.id).status === 'succeeded');
});

test('restart turns old running/approval into interrupted; queued tasks stay paused until start and retry creates a new attempt', async t => {
  const never = deferred();
  const { coordinator, file } = fixture(t, { maxConcurrent: 1, run: async (_job, { progress }) => { progress({ status: 'approval', message: 'waiting' }); return never.promise; } });
  const [first, queued] = coordinator.submitBatch([input('interrupted'), input('pending')]); coordinator.start();
  await until(() => coordinator.get(first.id).status === 'approval');
  // Snapshot the on-disk running process as a crash image, without sharing an active writer.
  const crashFile = path.join(path.dirname(file), 'crash.json'); fs.copyFileSync(file, crashFile);
  coordinator.shutdown(); never.resolve(); await tick();
  const starts = [];
  const recovered = new TaskCoordinator({ file: crashFile, run: async job => { starts.push(job.id); return 'recovered'; } });
  t.after(() => recovered.shutdown());
  assert.equal(recovered.get(first.id).status, 'interrupted');
  assert.equal(recovered.get(first.id).effectsMayHaveOccurred, true);
  await tick(); assert.deepEqual(starts, []); assert.equal(recovered.get(queued.id).status, 'queued');
  recovered.start(); await until(() => recovered.get(queued.id).status === 'succeeded');
  assert.deepEqual(starts, [queued.id]);
  const retry = recovered.retry(first.id);
  assert.notEqual(retry.id, first.id); assert.equal(retry.rootId, first.id); assert.equal(retry.retryOf, first.id); assert.equal(retry.attempt, 2);
  await until(() => recovered.get(retry.id).status === 'succeeded');
  assert.equal(recovered.get(first.id).status, 'interrupted');
  assert.throws(() => recovered.retry(queued.id), /只能明确重试/);
  recovered.shutdown();
});

test('shutdown aborts all running tasks, persists queued work, and does not allow late successes', async t => {
  const gate = deferred(), signals = [];
  const { coordinator, file } = fixture(t, { maxConcurrent: 2, run: async (_job, { signal }) => { signals.push(signal); return gate.promise; } });
  const jobs = coordinator.submitBatch([input('a'), input('b'), input('c')]); coordinator.start(); await until(() => signals.length === 2);
  coordinator.shutdown(); assert.ok(signals.every(signal => signal.aborted));
  assert.deepEqual(coordinator.list().map(job => job.status), ['interrupted', 'interrupted', 'queued']);
  assert.throws(() => coordinator.start(), /已关闭/);
  gate.resolve('late'); await tick();
  assert.equal(coordinator.get(jobs[0].id).result, null);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).jobs.map(job => job.status), ['interrupted', 'interrupted', 'queued']);
});

test('invalid batches are atomic, unknown dependencies and cycles rejected, limits enforced', t => {
  const { coordinator, file } = fixture(t, { maxPending: 2 });
  assert.throws(() => coordinator.submitBatch([input('a', { clientId: 'a', dependsOn: ['@b'] }), input('b', { clientId: 'b', dependsOn: ['@a'] })]), /成环/);
  assert.throws(() => coordinator.submitBatch([input('a'), input('invalid', { dependsOn: ['missing'] })]), /不存在/);
  assert.deepEqual(coordinator.list(), []); assert.equal(fs.existsSync(file), false);
  assert.throws(() => coordinator.submit(input('x', { instruction: 'x'.repeat(LIMITS.instruction + 1) })), /instruction/);
  assert.throws(() => coordinator.submit(input('x', { notify: 'loud' })), /notify/);
  coordinator.submitBatch([input('a'), input('b')]);
  assert.throws(() => coordinator.submit(input('c')), /上限/);
  assert.equal(coordinator.list().length, 2);
});

test('progress and results are bounded/redacted; subscribers cannot mutate internal state or break execution', async t => {
  const secret = 'sk-' + 'fixture'.repeat(4); let progress;
  const { coordinator, file } = fixture(t, { emit: event => { if (event.job) event.job.status = 'failed'; throw new Error('broken subscriber'); },
    run: async (_job, context) => {
      progress = context.progress;
      progress({ percent: 999, message: `Bearer ${secret} ${'x'.repeat(800)}`, status: 'approval' });
      const result = { apiKey: secret, nested: { text: `password=testing ${secret}` }, rows: Array.from({ length: 50 }, () => 'x'.repeat(8000)) };
      result.circular = result; return result;
    } });
  const job = coordinator.submit(input('redaction')); coordinator.start();
  await until(() => coordinator.get(job.id).status === 'succeeded');
  assert.equal(coordinator.get(job.id).progress.percent, 100);
  assert.ok(Buffer.byteLength(JSON.stringify(coordinator.get(job.id).result)) <= LIMITS.resultBytes);
  assert.equal(fs.readFileSync(file, 'utf8').includes(secret), false);
  assert.equal(fs.readFileSync(file, 'utf8').includes('password=testing'), false);
  assert.equal(progress('late update'), false);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('bad/corrupt persisted data is preserved and never silently overwritten', t => {
  const { file } = fixture(t); fs.writeFileSync(file, '{broken');
  assert.throws(() => new TaskCoordinator({ file, run: async () => {} }), /无法读取/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{broken');
});

test('notification policy is generic, respects silence/focus/quiet, queues explicit live speech without speaking', () => {
  const job = { id: 'job', status: 'succeeded', notify: 'auto', title: 'private title', result: 'secret document' };
  assert.equal(chooseNotification({ job }).channel, 'silent');
  const background = chooseNotification({ job, foreground: false }); assert.equal(background.channel, 'banner');
  assert.equal(background.text.includes('private'), false); assert.equal(background.text.includes('secret'), false);
  assert.equal(chooseNotification({ job, foreground: false, mode: 'focus' }).channel, 'silent');
  assert.equal(chooseNotification({ job: { ...job, notify: 'voice' }, liveActive: true }).channel, 'live-queued');
  assert.equal(chooseNotification({ job: { ...job, notify: 'voice' }, liveActive: true, mode: 'quiet' }).channel, 'silent');
  for (const status of ['failed', 'approval', 'interrupted', 'blocked']) {
    assert.equal(chooseNotification({ job: { ...job, status }, mode: 'quiet' }).channel, 'banner');
    assert.equal(chooseNotification({ job: { ...job, status, notify: 'silent' }, mode: 'quiet' }).channel, 'silent');
  }
  assert.equal(chooseNotification({ job: { ...job, status: 'cancelled' }, foreground: false }).channel, 'silent');
});

test('a completion persistence failure pauses scheduling before another queued job starts', async t => {
  const gate = deferred(), starts = [];
  const { coordinator, file, events } = fixture(t, { maxConcurrent: 1, run: async job => { starts.push(job.title); return gate.promise; } });
  coordinator.submitBatch([input('a'), input('b')]); coordinator.start(); await until(() => starts.length === 1);
  // Turning the destination into a directory causes rename to fail without modifying any external paths.
  fs.unlinkSync(file); fs.mkdirSync(file); gate.resolve('done');
  await until(() => events.some(event => event.type === 'coordinator-error'));
  await tick(); assert.deepEqual(starts, ['a']);
  assert.equal(coordinator.list()[0].status, 'running'); // Never announce an unpersisted success.
  assert.throws(() => coordinator.start(), /保存失败/);
  fs.rmdirSync(file); // Restore the fixture destination so teardown can record interruption.
});
