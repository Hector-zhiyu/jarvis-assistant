'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http2 = require('node:http2');
const { generateKeyPairSync, verify } = require('node:crypto');
const { createAPNs } = require('../providers.cjs');

test('APNs signs real HTTP/2 requests, selects the correct environment and handles delivery results', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'jarvis-apns-check-'));
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const keyFile = path.join(directory, 'test-only.p8');
  await fs.writeFile(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const requests = [];
  let status = 200;
  let reason;
  const server = http2.createServer();
  server.on('stream', (stream, headers) => {
    let body = '';
    stream.setEncoding('utf8');
    stream.on('data', chunk => { body += chunk; });
    stream.on('end', () => {
      requests.push({ headers, body: JSON.parse(body) });
      stream.respond({ ':status': status });
      stream.end(reason ? JSON.stringify({ reason }) : '');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const endpoints = [];
  const connect = endpoint => {
    endpoints.push(endpoint);
    return http2.connect(`http://127.0.0.1:${server.address().port}`);
  };
  const env = { APNS_TEAM_ID: 'TESTTEAM01', APNS_KEY_ID: 'TESTKEY001', APNS_PRIVATE_KEY_FILE: keyFile,
    APNS_TOPIC: 'org.example.jarvis', APNS_ENVIRONMENT: 'development' };
  let now = 1_800_000_000_000;
  const sender = createAPNs(env, () => now, connect);
  const row = { push_token: 'ab'.repeat(32), task_id: 'test-task', event: 'succeeded', scope: 'test-device',
    expires_at: now + 60_000 };
  assert.equal(await sender.send(row), 'sent');
  assert.equal(endpoints[0], 'https://api.sandbox.push.apple.com');
  const first = requests[0];
  assert.equal(first.headers[':method'], 'POST');
  assert.equal(first.headers[':path'], `/3/device/${row.push_token}`);
  assert.equal(first.headers['apns-topic'], env.APNS_TOPIC);
  assert.equal(first.headers['apns-push-type'], 'alert');
  assert.equal(first.headers['apns-expiration'], String(Math.floor(row.expires_at / 1000)));
  assert.equal(first.headers['apns-collapse-id'].length, 64);
  assert.equal(first.body.taskId, row.task_id);
  assert.equal(first.body.aps.sound, 'default');
  assert.ok(first.body.aps.alert.body);
  assert.equal(first.body.summary, undefined);
  const jwt = first.headers.authorization.replace(/^bearer /, '').split('.');
  assert.deepEqual(JSON.parse(Buffer.from(jwt[0], 'base64url')), { alg: 'ES256', kid: env.APNS_KEY_ID });
  assert.deepEqual(JSON.parse(Buffer.from(jwt[1], 'base64url')), { iss: env.APNS_TEAM_ID, iat: now / 1000 });
  assert.ok(verify('sha256', Buffer.from(jwt.slice(0, 2).join('.')),
    { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(jwt[2], 'base64url')));
  now += 1_000;
  status = 503;
  assert.equal(await sender.send(row), 'retry');
  assert.equal(requests[1].headers.authorization, first.headers.authorization);
  now += 45 * 60_000;
  status = 410;
  reason = 'Unregistered';
  assert.equal(await sender.send(row), 'invalidate');
  assert.notEqual(requests[2].headers.authorization, first.headers.authorization);
  status = 400;
  reason = 'DeviceTokenNotForTopic';
  assert.equal(await sender.send(row), 'invalidate');
  status = 200;
  reason = undefined;
  const production = createAPNs({ ...env, APNS_ENVIRONMENT: 'production' }, () => now, connect);
  assert.equal(await production.send(row), 'sent');
  assert.equal(endpoints.at(-1), 'https://api.push.apple.com');
  assert.equal(createAPNs({}), null);
  assert.throws(() => createAPNs({ APNS_TEAM_ID: env.APNS_TEAM_ID }), /配置无效/);
});
