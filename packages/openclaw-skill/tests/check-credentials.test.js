import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { makeCheckCredentials } from '../setup/check-credentials.js';

function execReturningCredentialsSection(status) {
  return async (_cmd, args) => {
    if (args[0] === 'doctor') {
      assert.deepEqual(args, ['doctor', '--section', 'credentials', '--json']);
      return { stdout: JSON.stringify({ data: {
        overall: status,
        checks: [{ name: 'credentials', status, detail: { source: 'env' } }],
      } }) };
    }
    throw Object.assign(new Error('keychain error'), { code: 1 });
  };
}

function execDoctorFails() {
  return async (_cmd, args) => {
    if (args[0] === 'doctor') {
      const err = new Error('non-zero exit');
      err.code = 1;
      throw err;
    }
    throw Object.assign(new Error('keychain error'), { code: 1 });
  };
}

function execCliMissing() {
  return async () => {
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  };
}

function execKeychainOk() {
  return async (_cmd, args) => {
    if (args[0] === 'doctor') throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    if (args[1] === 'keychain') return { stdout: JSON.stringify({ data: { present: true } }) };
    throw new Error('unexpected');
  };
}

describe('makeCheckCredentials', () => {
  it('accepts a healthy credentials section independently of unrelated doctor checks', async () => {
    const check = makeCheckCredentials(execReturningCredentialsSection('ok'));
    assert.deepEqual(await check(), { ok: true });
  });

  it('offers only profile login when a legacy CLI reports missing credentials', async () => {
    const exec = async (_cmd, args) => {
      if (args[0] === 'doctor') return { stdout: JSON.stringify({ data: {
        checks: [{ name: 'credentials', status: 'fail', detail: { source: 'none' } }],
      } }) };
      if (args[1] === 'keychain') return { stdout: JSON.stringify({ data: { backend: 'file', available: true, present: false } }) };
      return { stdout: JSON.stringify({ data: { subcommands: [{ name: 'login' }] } }) };
    };
    const result = await makeCheckCredentials(exec)();
    assert.equal(result.ok, false);
    assert.equal(result.errorKey, 'auth-not-configured');
    assert.match(result.message, /Fix:\s+switchbot auth login/);
    assert.match(result.message, /profiles only/i);
    assert.doesNotMatch(result.message, /auth qr/);
  });

  it('does not infer missing credentials from an unexplained diagnostic failure', async () => {
    const result = await makeCheckCredentials(execReturningCredentialsSection('fail'))();
    assert.equal(result.errorKey, 'doctor-check-failed');
    assert.doesNotMatch(result.message, /auth (qr|login|logout)/);
  });

  it('accepts a migration warning without asking for a new login', async () => {
    assert.deepEqual(await makeCheckCredentials(execReturningCredentialsSection('warn'))(), { ok: true });
  });

  it('offers QR sign-in on a rejected credential without clearing it', async () => {
    const exec = async (_cmd, args) => {
      if (args[0] === 'auth') return { stdout: JSON.stringify({ subcommands: [{ name: 'qr' }] }) };
      throw Object.assign(new Error('doctor failed'), { stdout: JSON.stringify({ error: { kind: 'auth' } }) });
    };
    const result = await makeCheckCredentials(exec)();
    assert.equal(result.errorKey, 'credentials-invalid');
    assert.match(result.message, /switchbot auth qr/);
    assert.doesNotMatch(result.message, /auth logout/);
  });

  it('does not trust a failed help command even when stdout advertises login', async () => {
    const result = await makeCheckCredentials(async (_cmd, args) => {
      if (args[0] === 'doctor') return { stdout: JSON.stringify({ error: { kind: 'auth' } }) };
      throw Object.assign(new Error('private diagnostic'), { stdout: '{"subcommands":[{"name":"login"}]}' });
    })();
    assert.equal(result.errorKey, 'credentials-invalid');
    assert.match(result.message, /Fix:\s+npm install -g @switchbot\/openapi-cli@latest/);
    assert.doesNotMatch(result.message, /private diagnostic|auth (login|qr)/);
  });

  it('classifies an unusable doctor result separately from authentication failure', async () => {
    const check = makeCheckCredentials(execDoctorFails());
    const result = await check();
    assert.equal(result.ok, false);
    assert.equal(result.errorKey, 'doctor-check-failed');
  });

  it('does not accept a present keychain pair while a credential change is pending', async () => {
    const check = makeCheckCredentials(async (_cmd, args) => {
      if (args[0] === 'doctor') {
        const error = { code: 1, kind: 'runtime', message: 'Another credential change is in progress or incomplete.' };
        throw Object.assign(new Error('doctor failed'), { stdout: JSON.stringify({ error }) });
      }
      return { stdout: JSON.stringify({ data: { present: true } }) };
    });
    const result = await check();
    assert.equal(result.ok, false);
    assert.equal(result.errorKey, 'doctor-check-failed');
    assert.match(result.message, /switchbot doctor --section credentials/);
    assert.doesNotMatch(result.message, /auth (qr|login|logout)/);
  });

  it('returns ok:true when CLI missing but keychain succeeds', async () => {
    const check = makeCheckCredentials(execKeychainOk());
    assert.deepEqual(await check(), { ok: true });
  });

  it('reports a diagnostic failure when CLI missing and keychain fails', async () => {
    const check = makeCheckCredentials(execCliMissing());
    const result = await check();
    assert.equal(result.ok, false);
    assert.equal(result.errorKey, 'doctor-check-failed');
  });
});
