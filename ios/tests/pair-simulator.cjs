'use strict';

const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createRelay } = require('../../relay/server.cjs');

function run(program, args, env = process.env, stdio = 'inherit') {
  return new Promise((resolve, reject) => {
    const proc = spawn(program, args, { env, stdio });
    proc.once('error', reject);
    proc.once('close', status => status === 0 ? resolve() : reject(new Error(program + ' failed: ' + status)));
  });
}

async function main() {
  const [device, results] = process.argv.slice(2);
  if (!device || !results) throw new Error('Usage: node ios/tests/pair-simulator.cjs SIMULATOR_UDID NEW_RESULT_BUNDLE.xcresult');
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'jarvis-ios-pair-'));
  const bundleID = 'org.example.jarvisqa.t' + randomUUID().slice(0, 8);
  const token = randomBytes(32).toString('hex');
  let relay;
  try {
    const build = [
      '-quiet', '-project', path.resolve(__dirname, '../Jarvis.xcodeproj'), '-scheme', 'Jarvis',
      '-destination', 'platform=iOS Simulator,id=' + device, '-parallel-testing-enabled', 'NO',
      '-derivedDataPath', path.join(temp, 'Build'), 'JARVIS_BUNDLE_ID=' + bundleID
    ];
    await run('xcodebuild', [...build, 'build-for-testing']);
    relay = createRelay({ file: path.join(temp, 'relay.sqlite'), macToken: token });
    const { port } = await relay.start({ host: '127.0.0.1', port: 0 });
    const origin = 'http://127.0.0.1:' + port;
    const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
    const response = await fetch(origin + '/v1/mac/pairing-codes', { method: 'POST', headers, body: '{}' });
    assert.equal(response.status, 201);
    const { code } = await response.json();
    assert.match(code, /^[0-9]{8}$/);
    await run('xcodebuild', [...build, '-resultBundlePath', path.resolve(results),
      '-only-testing:JarvisUITests/OnboardingTests/testPairWithLocalRelay', 'test-without-building'
    ], { ...process.env, TEST_RUNNER_JARVIS_TEST_RELAY: origin, TEST_RUNNER_JARVIS_TEST_PAIR_CODE: code });
    const devices = await fetch(origin + '/v1/mac/devices', { headers });
    assert.equal(devices.status, 200);
    const list = await devices.json();
    assert.equal(list.devices.length, 1);
    assert.equal(list.devices[0].name, 'iPhone');
    console.log('The simulator paired with the local relay and restored the connection after relaunch.');
  } finally {
    if (relay) await relay.close();
    await Promise.allSettled([bundleID, bundleID + '.uitests.xctrunner'].map(id =>
      run('xcrun', ['simctl', 'uninstall', device, id], process.env, 'ignore')));
    await fs.rm(temp, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
