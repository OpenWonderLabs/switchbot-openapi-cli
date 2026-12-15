import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { formatError } from '../lib/error-messages.js';

// Older CLIs may report a failed check as plain text, even with --json.
function failureKey(message) {
  if (/\b(network|proxy|dns|timeout|timed? out|fetch failed|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH)\b/i.test(message)) {
    return 'inconclusive';
  }
  if (/\b(not logged in|no credentials?|credentials? (?:not configured|missing|required)|login required|missing (?:credentials?|token\/secret))\b/i.test(message)) {
    return 'auth-not-configured';
  }
  if (/\b(401|unauthorized|authentication failed|invalid (?:token|secret|credentials?)|(?:token|credentials?) (?:invalid|expired)|expired token)\b/i.test(message)) {
    return 'credentials-invalid';
  }
  return 'inconclusive';
}

async function checkDoctor(exec) {
  let stdout;
  try {
    ({ stdout } = await exec('switchbot', ['doctor', '--section', 'credentials', '--json'], { timeout: 10000 }));
  } catch (err) {
    // Doctor also emits the credentials row on a non-zero exit.
    if (!err.stdout) return failureKey(err.stderr || err.message);
    stdout = err.stdout;
  }

  let result;
  try {
    result = JSON.parse(stdout);
  } catch {
    return failureKey(stdout);
  }
  if (result?.error) {
    // A runtime error can mean a pending credential change, even with both fields present.
    if (result.error.kind === 'runtime') return 'doctor-check-failed';
    return result.error.kind === 'auth' ? 'credentials-invalid' : 'inconclusive';
  }
  const checks = (result?.data ?? result)?.checks;
  const row = Array.isArray(checks) && checks.find(check => check?.name === 'credentials');
  if (row?.status === 'ok' || row?.status === 'warn') return null;
  if (row?.status !== 'fail') return 'inconclusive';
  if (row.detail?.source === 'none') return 'auth-not-configured';
  return failureKey(row.detail?.message ?? row.detail);
}

async function hasKeychainCredentials(exec) {
  try {
    const { stdout } = await exec('switchbot', ['auth', 'keychain', 'get', '--json'], { timeout: 8000 });
    const parsed = JSON.parse(stdout);
    return (parsed.data ?? parsed).present === true;
  } catch {
    return false;
  }
}

export function makeCheckCredentials(exec) {
  return async function checkCredentials() {
    let errorKey = await checkDoctor(exec);
    if (!errorKey) return { ok: true, source: 'doctor' };
    if (errorKey === 'inconclusive') {
      if (await hasKeychainCredentials(exec)) return { ok: true, source: 'keychain' };
      errorKey = 'doctor-check-failed';
    }
    return { ok: false, errorKey, message: formatError(errorKey) };
  };
}

const exec = promisify(execFile);
const defaultExec = (cmd, args, options) =>
  exec(cmd, args, { ...options, shell: process.platform === 'win32' });
export const checkCredentials = makeCheckCredentials(defaultExec);
