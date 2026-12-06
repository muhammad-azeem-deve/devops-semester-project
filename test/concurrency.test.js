// test/concurrency.test.js
// Verifies that independent service processes can run and stop separately.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const readline = require('node:readline');
const path = require('node:path');

const serverPath = path.join(__dirname, '..', 'tools', 'server.js');

function waitForListening(child) {
  return new Promise((resolve, reject) => {
    const reader = readline.createInterface({
      input: child.stdout,
    });

    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Server did not start within 10 seconds'));
    }, 10000);

    function cleanup() {
      clearTimeout(timer);
      reader.close();
      child.removeListener('error', onError);
    }

    function onError(error) {
      cleanup();
      reject(error);
    }

    reader.on('line', (line) => {
      let event;

      try {
        event = JSON.parse(line);
      } catch {
        return;
      }

      if (event.msg === 'listening') {
        cleanup();
        resolve(event);
      }
    });

    child.once('error', onError);
  });
}

function startInstance(appEnv) {
  return spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      PORT: '0',
      APP_ENV: appEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function stopInstance(child) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  const closed = once(child, 'close');

  child.kill('SIGTERM');

  await closed;
}

test('two server processes operate independently', async () => {
  const children = [];

  try {
    const copyA = startInstance('copy-a');
    children.push(copyA);

    const copyB = startInstance('copy-b');
    children.push(copyB);

    // Wait until both processes are listening.
    const [startupA, startupB] = await Promise.all([
      waitForListening(copyA),
      waitForListening(copyB),
    ]);

    assert.notEqual(startupA.port, startupB.port);
    assert.equal(startupA.env, 'copy-a');
    assert.equal(startupB.env, 'copy-b');

    // Both processes must answer independently.
    const responseA = await fetch(
      `http://127.0.0.1:${startupA.port}/health`
    );

    const responseB = await fetch(
      `http://127.0.0.1:${startupB.port}/health`
    );

    assert.equal(responseA.status, 200);
    assert.equal(responseB.status, 200);

    const bodyA = await responseA.json();
    const bodyB = await responseB.json();

    assert.equal(bodyA.env, 'copy-a');
    assert.equal(bodyB.env, 'copy-b');

    // Stop Copy A and wait for its process to terminate.
    const closedA = once(copyA, 'close');

    copyA.kill('SIGTERM');

    const [exitCodeA, signalA] = await closedA;

    assert.equal(exitCodeA, 0);
    assert.equal(signalA, null);

    // Copy B must remain available after Copy A stops.
    const responseBAfterShutdown = await fetch(
      `http://127.0.0.1:${startupB.port}/health`
    );

    assert.equal(responseBAfterShutdown.status, 200);

    const bodyBAfterShutdown = await responseBAfterShutdown.json();

    assert.equal(bodyBAfterShutdown.env, 'copy-b');
  } finally {
    // Ensure that no child process is left running after the test.
    await Promise.all(children.map(async (child) => {
      if (child.exitCode === null && child.signalCode === null) {
        await stopInstance(child);
      }
    }));
  }
});
