import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeRunAuthSetup } from '../bin/auth.js';

function makeOkCliCheck(version = '3.9.0') {
  return async () => ({ ok: true, version });
}
function makeFailCliCheck(msg = 'switchbot CLI not found. Install with: npm install -g @switchbot/openapi-cli@latest') {
  return async () => ({ ok: false, message: msg });
}
function makeOkCredCheck(source = 'keychain') {
  return async () => ({ ok: true, source });
}
function makeFailCredCheck(errorKey = 'auth-not-configured') {
  return async () => ({ ok: false, errorKey, message: `Error: no creds (${errorKey})` });
}
function authHelp(...names) {
  return async (cmd, args) => {
    assert.equal(cmd, 'switchbot');
    assert.deepEqual(args, ['auth', '--help', '--json']);
    return { stdout: JSON.stringify({ data: { name: 'auth', subcommands: names.map(name => ({ name })) } }) };
  };
}
function makeSpawn(exitCode = 0) {
  const calls = [];
  const spawn = (cmd, args) => {
    calls.push({ cmd, args });
    return Promise.resolve(exitCode);
  };
  return { spawn, calls };
}

async function captureStderr(fn) {
  const originalWrite = process.stderr.write;
  let output = '';
  process.stderr.write = ((chunk, encoding, callback) => {
    output += String(chunk);
    if (typeof encoding === 'function') encoding();
    if (typeof callback === 'function') callback();
    return true;
  });
  try {
    return { code: await fn(), output };
  } finally {
    process.stderr.write = originalWrite;
  }
}

describe('runAuthSetup', () => {
  const tty = { isTTY: true };
  const terminal = { stdin: tty, stdout: tty, stderr: tty };

  for (const stream of ['stdin', 'stdout', 'stderr']) {
    for (const command of ['qr', 'login']) {
      it(`only suggests auth ${command} when ${stream} is redirected`, async () => {
        const { spawn, calls } = makeSpawn();
        const run = makeRunAuthSetup({
          terminal: { ...terminal, [stream]: {} },
          checkCli: makeOkCliCheck(),
          checkCredentials: makeFailCredCheck(command === 'qr' ? 'credentials-invalid' : 'auth-not-configured'),
          exec: authHelp(command),
          runInherit: spawn,
        });
        const result = await captureStderr(run);
        assert.equal(result.code, 1);
        assert.deepEqual(calls, []);
        assert.match(result.output, new RegExp(`switchbot auth ${command} in a private terminal`));
        assert.doesNotMatch(result.output, command === 'qr' ? /auth login/ : /auth qr/);
      });
    }
  }

  it('exits 1 when CLI is missing', async () => {
    const { spawn, calls } = makeSpawn(0);
    const run = makeRunAuthSetup({
      checkCli: makeFailCliCheck(),
      checkCredentials: makeOkCredCheck(),
      runInherit: spawn,
    });
    const result = await captureStderr(() => run());
    assert.equal(result.code, 1);
    assert.equal(calls.length, 0);
    assert.match(result.output, /npm install -g @switchbot\/openapi-cli/);
  });

  it('exits 0 when credentials are already present', async () => {
    const { spawn, calls } = makeSpawn(0);
    const run = makeRunAuthSetup({
      checkCli: makeOkCliCheck(),
      checkCredentials: makeOkCredCheck('doctor'),
      runInherit: spawn,
    });
    const result = await captureStderr(() => run());
    assert.equal(result.code, 0);
    assert.equal(calls.length, 0);
    assert.match(result.output, /Setup complete/);
  });

  for (const command of ['qr', 'login']) {
    it(command === 'qr' ? 'accepts QR verification for a chosen profile while default remains unconfigured' : 'verifies legacy browser login via doctor', async () => {
      const { spawn, calls } = makeSpawn();
      let checks = 0;
      const run = makeRunAuthSetup({
        terminal,
        checkCli: makeOkCliCheck(),
        checkCredentials: async () => {
          checks++;
          if (command === 'login' && checks === 2) return { ok: true, source: 'doctor' };
          return { ok: false, errorKey: 'auth-not-configured' };
        },
        exec: command === 'qr' ? authHelp('login', 'qr') : authHelp('login'),
        runInherit: spawn,
      });
      const result = await captureStderr(run);
      assert.equal(result.code, 0);
      assert.equal(checks, command === 'qr' ? 1 : 2);
      assert.deepEqual(calls, [
        { cmd: 'switchbot', args: ['auth', command] },
      ]);
      assert.match(result.output, command === 'qr' ? /QR code.*sign-in link/ : /browser login/);
      assert.match(result.output, /Setup complete/);
    });
  }

  for (const [exitCode, diagnostic] of [
    [130, 'Sign-in cancelled.'],
    [1, 'Credentials saved, but account cache synchronization failed. Run switchbot cache clear.'],
    [1, 'Credential change incomplete: the destination requires verification. Use auth keychain recover.'],
  ]) {
    it(`preserves the QR outcome without recommending another login: ${diagnostic}`, async () => {
      const { spawn, calls } = makeSpawn(exitCode);
      const run = makeRunAuthSetup({
        checkCli: makeOkCliCheck(),
        checkCredentials: makeFailCredCheck('credentials-invalid'),
        terminal,
        exec: authHelp('login', 'qr'),
        runInherit: (cmd, args) => {
          process.stderr.write(`${diagnostic}\n`);
          return spawn(cmd, args);
        },
      });
      const result = await captureStderr(run);
      assert.equal(result.code, exitCode);
      assert.deepEqual(calls, [{ cmd: 'switchbot', args: ['auth', 'qr'] }]);
      assert.ok(result.output.includes(diagnostic));
      assert.doesNotMatch(result.output, /auth (login|qr|logout)|Login failed|retry|Setup complete/i);
    });
  }

  for (const args of [['--config', 'private.json'], ['--profile=office']]) {
    it(`does not silently use the active profile for ${args[0]}`, () => {
      const helper = fileURLToPath(new URL('../bin/auth.js', import.meta.url));
      const result = spawnSync(process.execPath, [helper, ...args], { encoding: 'utf8', env: { PATH: '' } });
      assert.equal(result.status, 2);
      assert.match(result.stderr, /--profile.*--config.*private terminal/);
      assert.match(result.stderr, /upgrade.*QR/i);
      assert.doesNotMatch(result.stderr, /private\.json|office|auth login|switchbot auth qr/);
    });
  }

  it('keeps legacy recovery instructions compatible after browser login fails', async () => {
    const { spawn, calls } = makeSpawn(1);
    const run = makeRunAuthSetup({
      checkCli: makeOkCliCheck(),
      checkCredentials: makeFailCredCheck(),
      terminal,
      exec: authHelp('login'),
      runInherit: spawn,
    });
    const result = await captureStderr(run);
    assert.equal(result.code, 1);
    assert.deepEqual(calls, [{ cmd: 'switchbot', args: ['auth', 'login'] }]);
    assert.match(result.output, /auth login in a private terminal/);
    assert.doesNotMatch(result.output, /auth qr/);
  });

  it('does not infer legacy support from a failed help probe', async () => {
    const { spawn, calls } = makeSpawn();
    const run = makeRunAuthSetup({
      checkCli: makeOkCliCheck(),
      checkCredentials: makeFailCredCheck(),
      exec: async () => { throw new Error('timed out'); },
      runInherit: spawn,
    });
    const result = await captureStderr(run);
    assert.equal(result.code, 1);
    assert.match(result.output, /switchbot auth --help.*private terminal/);
    assert.match(result.output, /upgrade/i);
    assert.doesNotMatch(result.output, /auth (login|qr)/);
    assert.deepEqual(calls, []);
  });

  it('does not initiate login on a diagnostic failure', async () => {
    const { spawn, calls } = makeSpawn();
    const run = makeRunAuthSetup({
      checkCli: makeOkCliCheck(),
      checkCredentials: makeFailCredCheck('doctor-check-failed'),
      terminal,
      exec: authHelp('login', 'qr'),
      runInherit: spawn,
    });
    const result = await captureStderr(run);
    assert.equal(result.code, 1);
    assert.match(result.output, /doctor-check-failed/);
    assert.deepEqual(calls, []);
  });

  it('exits 1 when post-login credential check fails', async () => {
    const { spawn } = makeSpawn(0);
    let credCallCount = 0;
    const checkCredentials = async () => {
      credCallCount++;
      return { ok: false, errorKey: 'auth-not-configured', message: 'Error: still not configured' };
    };
    const run = makeRunAuthSetup({
      checkCli: makeOkCliCheck(),
      checkCredentials,
      terminal,
      exec: authHelp('login'),
      runInherit: spawn,
    });
    const result = await captureStderr(() => run());
    assert.equal(result.code, 1);
    assert.equal(credCallCount, 2);
    assert.match(result.output, /still not configured/);
  });
});
