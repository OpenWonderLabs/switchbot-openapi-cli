import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { makeCheckCli } from '../setup/check-cli.js';

describe('checkCli', () => {
  it('returns ok:true when CLI is >= 3.9.0', async () => {
    const fakeExec = async () => ({ stdout: '3.9.0\n' });
    const checkCli = makeCheckCli(fakeExec);
    const result = await checkCli();
    assert.deepEqual(result, { ok: true, version: '3.9.0' });
  });

  it('returns ok:false when CLI is below minimum', async () => {
    const fakeExec = async () => ({ stdout: '3.2.9\n' });
    const checkCli = makeCheckCli(fakeExec);
    const result = await checkCli();
    assert.equal(result.ok, false);
  });

  it('returns ok:false when CLI is missing (ENOENT)', async () => {
    const err = Object.assign(new Error('not found'), { code: 'ENOENT' });
    const fakeExec = async () => { throw err; };
    const checkCli = makeCheckCli(fakeExec);
    const result = await checkCli();
    assert.equal(result.ok, false);
  });

  it('returns ok:false when version string is unparseable', async () => {
    const fakeExec = async () => ({ stdout: 'development\n' });
    const checkCli = makeCheckCli(fakeExec);
    const result = await checkCli();
    assert.equal(result.ok, false);
  });

  it('returns ok:true when CLI is above minimum (e.g. 5.0.0)', async () => {
    const fakeExec = async () => ({ stdout: '5.0.0\n' });
    const checkCli = makeCheckCli(fakeExec);
    const result = await checkCli();
    assert.deepEqual(result, { ok: true, version: '5.0.0' });
  });

  it('returns ok:false on non-ENOENT exec error', async () => {
    const fakeExec = async () => { throw new Error('permission denied'); };
    const checkCli = makeCheckCli(fakeExec);
    const result = await checkCli();
    assert.equal(result.ok, false);
  });
});

import { makeCheckCredentials } from '../setup/check-credentials.js';

describe('checkCredentials', () => {
  it('returns ok:true from the credentials doctor section row', async () => {
    const fakeExec = async (_cmd, args) => {
      assert.deepEqual(args, ['doctor', '--section', 'credentials', '--json']);
      return { stdout: JSON.stringify({ data: { checks: [{ name: 'credentials', status: 'ok', detail: { source: 'env' } }] } }) };
    };
    const check = makeCheckCredentials(fakeExec);
    const result = await check();
    assert.deepEqual(result, { ok: true, source: 'doctor' });
  });

  it('returns credentials-invalid when doctor reports an auth failure and keychain credentials exist', async () => {
    const fakeExec = async (cmd, args) => {
      if (args.includes('doctor')) {
        const err = new Error('401 Unauthorized');
        err.stderr = 'HTTP 401 unauthorized';
        throw err;
      }
      if (args.includes('get')) return { stdout: JSON.stringify({ data: { present: true } }) };
      throw new Error('unexpected');
    };
    const check = makeCheckCredentials(fakeExec);
    const result = await check();
    assert.equal(result.ok, false);
    assert.equal(result.errorKey, 'credentials-invalid');
    assert.match(result.message, /rejected/i);
    assert.match(result.message, /switchbot auth qr/);
    assert.match(result.message, /same --profile or --config.*[Uu]pgrade.*QR/);
    assert.doesNotMatch(result.message, /auth logout/);
  });

  it('returns ok:true from keychain when doctor fails with a network error and keychain has credentials', async () => {
    const fakeExec = async (cmd, args) => {
      if (args.includes('doctor')) {
        const err = new Error('ETIMEDOUT');
        err.stderr = 'connect ETIMEDOUT api.switch-bot.com';
        throw err;
      }
      if (args.includes('get')) return { stdout: JSON.stringify({ data: { present: true } }) };
      throw new Error('unexpected');
    };
    const check = makeCheckCredentials(fakeExec);
    const result = await check();
    assert.deepEqual(result, { ok: true, source: 'keychain' });
  });

  it('returns ok:false with doctor-check-failed when network error and no keychain', async () => {
    const fakeExec = async (cmd, args) => {
      if (args.includes('doctor')) {
        const err = new Error('ETIMEDOUT');
        err.stderr = 'connect ETIMEDOUT api.switch-bot.com';
        throw err;
      }
      if (args.includes('get')) return { stdout: JSON.stringify({ data: { present: false } }) };
      throw new Error('unexpected');
    };
    const check = makeCheckCredentials(fakeExec);
    const result = await check();
    assert.equal(result.ok, false);
    assert.equal(result.errorKey, 'doctor-check-failed');
    assert.match(result.message, /health check/i);
    assert.match(result.message, /switchbot doctor/);
  });

  it('returns ok:true from keychain when doctor fails for a non-auth reason and keychain has credentials', async () => {
    const fakeExec = async (cmd, args) => {
      if (args.includes('doctor')) {
        const err = new Error('doctor failed');
        err.stdout = JSON.stringify({ data: { overall: 'fail', checks: [{ name: 'policy', status: 'fail' }] } });
        throw err;
      }
      if (args.includes('get')) return { stdout: JSON.stringify({ data: { present: true } }) };
      throw new Error('unexpected');
    };
    const check = makeCheckCredentials(fakeExec);
    const result = await check();
    assert.deepEqual(result, { ok: true, source: 'keychain' });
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

  it('accepts a present keychain pair when an older doctor does not support --section', async () => {
    const check = makeCheckCredentials(async (_cmd, args) => {
      if (args[0] === 'doctor') {
        const error = { code: 2, kind: 'usage', message: 'Unknown option --section' };
        throw Object.assign(new Error('doctor failed'), { stdout: JSON.stringify({ error }) });
      }
      return { stdout: JSON.stringify({ data: { present: true } }) };
    });
    assert.deepEqual(await check(), { ok: true, source: 'keychain' });
  });

  it('does not prompt for login when both diagnostic commands fail', async () => {
    const result = await makeCheckCredentials(async () => { throw new Error('permission denied'); })();
    assert.equal(result.errorKey, 'doctor-check-failed');
    assert.doesNotMatch(result.message, /auth (qr|login|logout)/);
  });

  for (const [reason, response, expected] of [
    ['missing credentials', { data: { checks: [{ name: 'credentials', status: 'fail', detail: { source: 'none' } }] } }, 'auth-not-configured'],
    ['unreadable config', { data: { checks: [{ name: 'credentials', status: 'fail', detail: { source: 'file', message: 'Unreadable config' } }] } }, 'doctor-check-failed'],
    ['network failure', { error: { kind: 'network', message: 'proxy rejected authentication' } }, 'doctor-check-failed'],
    ['rejected credentials', { error: { kind: 'auth', message: 'invalid token' } }, 'credentials-invalid'],
  ]) {
    it('recognizes ' + reason + ' on non-zero doctor exit', async () => {
      const check = makeCheckCredentials(async (_cmd, args) => {
        if (args[0] === 'doctor') throw Object.assign(new Error('doctor failed'), { stdout: JSON.stringify(response) });
        return { stdout: JSON.stringify({ data: { present: false } }) };
      });
      const result = await check();
      assert.equal(result.errorKey, expected);
      if (expected === 'doctor-check-failed') assert.doesNotMatch(result.message, /auth (qr|login|logout)/);
      else assert.match(result.message, /switchbot auth qr[\s\S]*private terminal/);
    });
  }

  it('never passes token or secret values to exec', async () => {
    const passedArgs = [];
    const fakeExec = async (cmd, args) => {
      passedArgs.push(...args);
      if (args.includes('doctor')) {
        return { stdout: JSON.stringify({ data: { checks: [{ name: 'credentials', status: 'ok' }] } }) };
      }
      throw new Error('unexpected');
    };
    const check = makeCheckCredentials(fakeExec);
    await check();
    const sensitive = passedArgs.filter(
      (a) => typeof a === 'string' && (a.includes('token') || a.includes('secret'))
    );
    assert.deepEqual(sensitive, [], `Sensitive args leaked: ${sensitive.join(', ')}`);
  });

  it('falls back to keychain when the credentials check fails', async () => {
    const fakeExec = async (cmd, args) => {
      if (args.includes('doctor')) {
        return { stdout: JSON.stringify({ data: { checks: [{ name: 'credentials', status: 'fail' }] } }) };
      }
      if (args.includes('get')) return { stdout: JSON.stringify({ data: { present: true } }) };
      throw new Error('unexpected');
    };
    const check = makeCheckCredentials(fakeExec);
    const result = await check();
    assert.deepEqual(result, { ok: true, source: 'keychain' });
  });
});
