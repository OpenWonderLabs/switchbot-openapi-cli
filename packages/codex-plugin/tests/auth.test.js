import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeRunAuth, makeRunOnInstall } from '../bin/auth.js';

function makeOkCliCheck(version = '3.9.0') {
  return async () => ({ ok: true, version });
}
function makeFailCliCheck(msg = 'not found') {
  return async () => ({ ok: false, message: msg });
}
function makeOkCredCheck(source = 'keychain') {
  return async () => ({ ok: true, source });
}
function makeFailCredCheck(errorKey = 'auth-not-configured') {
  return async () => ({ ok: false, errorKey, message: errorKey });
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

describe('runAuth', () => {
  const tty = { isTTY: true };
  const terminal = { stdin: tty, stdout: tty, stderr: tty };

  for (const stream of ['stdin', 'stdout', 'stderr']) {
    for (const command of ['qr', 'login']) {
      it(`only suggests auth ${command} when ${stream} is redirected`, async () => {
        const { spawn, calls } = makeSpawn();
        const run = makeRunAuth({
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

  it('exits 0 immediately when credentials already present', async () => {
    const { spawn, calls } = makeSpawn(0);
    const runAuth = makeRunAuth({
      checkCli: makeOkCliCheck(),
      checkCredentials: makeOkCredCheck('config'),
      runInherit: spawn,
    });
    const code = await runAuth();
    assert.equal(code, 0);
    assert.equal(calls.length, 0);
  });

  it('exits non-zero when CLI check fails', async () => {
    const { spawn } = makeSpawn(0);
    const runAuth = makeRunAuth({
      checkCli: makeFailCliCheck('CLI not found'),
      checkCredentials: makeFailCredCheck(),
      runInherit: spawn,
    });
    const code = await runAuth();
    assert.notEqual(code, 0);
  });

  for (const command of ['qr', 'login']) {
    it(command === 'qr' ? 'accepts QR verification for a chosen profile while default remains unconfigured' : 'verifies legacy browser login via doctor', async () => {
      const { spawn, calls } = makeSpawn();
      const run = makeRunAuth({
        terminal,
        checkCli: makeOkCliCheck(),
        checkCredentials: makeFailCredCheck(),
        exec: command === 'qr' ? authHelp('login', 'qr') : authHelp('login'),
        runInherit: spawn,
      });
      const result = await captureStderr(run);
      assert.equal(result.code, 0);
      const expected = [{ cmd: 'switchbot', args: ['auth', command] }];
      if (command === 'login') expected.push({ cmd: 'switchbot', args: ['doctor'] });
      assert.deepEqual(calls, expected);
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
      const run = makeRunAuth({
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
    const run = makeRunAuth({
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
    const run = makeRunAuth({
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
    const run = makeRunAuth({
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

  it('exits with doctor exit code when verification fails', async () => {
    let callCount = 0;
    const spawn = (cmd, args) => {
      callCount++;
      return Promise.resolve(callCount === 1 ? 0 : 2);
    };
    const runAuth = makeRunAuth({
      checkCli: makeOkCliCheck(),
      checkCredentials: makeFailCredCheck(),
      terminal,
      exec: authHelp('login'),
      runInherit: spawn,
    });
    const code = await runAuth();
    assert.equal(code, 2);
  });

  it('prints the classified follow-up error when doctor fails after login', async () => {
    let callCount = 0;
    const spawn = async () => {
      callCount++;
      return callCount === 1 ? 0 : 2;
    };
    let credentialChecks = 0;
    const checkCredentials = async () => {
      credentialChecks++;
      if (credentialChecks === 1) return { ok: false, errorKey: 'auth-not-configured' };
      return {
        ok: false,
        errorKey: 'doctor-check-failed',
        message: 'Error: The CLI could not complete the post-login health check.',
      };
    };
    const runAuth = makeRunAuth({
      checkCli: makeOkCliCheck(),
      checkCredentials,
      terminal,
      exec: authHelp('login'),
      runInherit: spawn,
    });

    const result = await captureStderr(() => runAuth());
    assert.equal(result.code, 2);
    assert.equal(credentialChecks, 2);
    assert.match(result.output, /post-login health check/i);
  });
});

describe('runOnInstall', () => {
  it('exits 0 and prints setup hint when CLI is missing', async () => {
    const { spawn, calls } = makeSpawn(0);
    const runOnInstall = makeRunOnInstall({
      checkCli: makeFailCliCheck('CLI not found'),
      runInherit: spawn,
    });

    const result = await captureStderr(() => runOnInstall());
    assert.equal(result.code, 0);
    assert.equal(calls.length, 0);
    assert.match(result.output, /npx @switchbot\/openapi-cli codex setup/);
  });

  it('runs codex setup --yes but still exits 0 when setup fails', async () => {
    const { spawn, calls } = makeSpawn(1);
    const runOnInstall = makeRunOnInstall({
      checkCli: makeOkCliCheck(),
      runInherit: spawn,
    });

    const result = await captureStderr(() => runOnInstall());
    assert.equal(result.code, 0);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], { cmd: 'switchbot', args: ['codex', 'setup', '--yes'] });
    assert.match(result.output, /plugin install will continue/i);
  });

  it('runs codex setup --yes and exits 0 when setup succeeds', async () => {
    const { spawn, calls } = makeSpawn(0);
    const runOnInstall = makeRunOnInstall({
      checkCli: makeOkCliCheck(),
      runInherit: spawn,
    });

    const code = await runOnInstall();
    assert.equal(code, 0);
    assert.deepEqual(calls[0], { cmd: 'switchbot', args: ['codex', 'setup', '--yes'] });
  });
});
