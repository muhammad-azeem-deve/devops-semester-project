// test/process.test.js
// Tests the server as a real operating-system process.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const readline = require('node:readline');
const path = require('node:path');

const serverPath = path.join(__dirname, '..', 'tools', 'server.js');

// Collect individual lines from the child's stdout.
function collectLines(stream) {
  const lines = [];
  const waiters = [];

  const reader = readline.createInterface({ input: stream });

  reader.on('line', (line) => {
    lines.push(line);

    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const waiter = waiters[i];

      if (waiter.predicate(line)) {
        waiters.splice(i, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(line);
      }
    }
  });

  return {
    lines,

    waitFor(predicate, timeoutMs = 10000) {
      const existing = lines.find(predicate);

      if (existing) {
        return Promise.resolve(existing);
      }

      return new Promise((resolve, reject) => {
        const waiter = {
          predicate,
          resolve,
          timer: setTimeout(() => {
            const index = waiters.indexOf(waiter);

            if (index !== -1) {
              waiters.splice(index, 1);
            }

            reject(new Error(
              `Timed out waiting for child output. Received: ${lines.join(' | ')}`
            ));
          }, timeoutMs),
        };

        waiters.push(waiter);
      });
    },
  };
}

// Add a timeout so a broken process cannot hang the test suite forever.
function withTimeout(promise, timeoutMs = 10000) {
  let timer;

  return Promise.race([
    promise,
    new Promise((resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error('Child process did not exit in time')),
        timeoutMs
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

function parseJson(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function forceStop(child) {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) {
    return Promise.resolve();
  }

  const closed = once(child, 'close');
  child.kill('SIGKILL');
  return closed;
}

test('server starts, serves health, and shuts down gracefully on SIGTERM',
  async () => {
    const child = spawn(process.execPath, [serverPath], {
      env: {
        ...process.env,
        PORT: '0',
        APP_ENV: 'process-test',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const output = collectLines(child.stdout);
    let stderr = '';

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });

    try {
      // Wait until the real server announces that it is listening.
      const startupLine = await output.waitFor((line) => {
        return parseJson(line)?.msg === 'listening';
      });

      const startup = parseJson(startupLine);

      assert.ok(Number.isInteger(startup.port));
      assert.ok(startup.port > 0 && startup.port <= 65535);
      assert.equal(startup.env, 'process-test');
      assert.ok(Number.isFinite(startup.startup_ms));

      // Send a real HTTP request to the child process.
      const response = await fetch(
        `http://127.0.0.1:${startup.port}/health`
      );

      assert.equal(response.status, 200);

      const body = await response.json();

      assert.equal(body.status, 'ok');
      assert.equal(body.env, 'process-test');

      // Register the close listener before sending SIGTERM.
      const closed = once(child, 'close');

      assert.equal(child.kill('SIGTERM'), true);

      const [exitCode, signal] = await withTimeout(closed);

      assert.equal(signal, null);
      assert.equal(exitCode, 0);

      const events = output.lines.map(parseJson).filter(Boolean);

      assert.ok(events.some((event) => (
        event.msg === 'shutting down' && event.signal === 'SIGTERM'
      )));

      assert.ok(events.some((event) => event.msg === 'stopped'));

      assert.equal(stderr, '');
    } finally {
      await forceStop(child);
    }
  }
);

test('server exits with code 1 when PORT is invalid', async () => {
  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      PORT: 'eighty',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderr = '';

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });

  try {
    const [exitCode, signal] = await withTimeout(
      once(child, 'close')
    );

    assert.equal(signal, null);
    assert.equal(exitCode, 1);

    assert.match(
      stderr,
      /PORT must be a whole number from 0 to 65535/
    );
  } finally {
    await forceStop(child);
  }
});
