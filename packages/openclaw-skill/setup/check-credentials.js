import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { formatError } from '../lib/error-messages.js';
import { switchbotInvocation } from './cli-invocation.js';

function credentialsResult(stdout) {
  const parsed = JSON.parse(stdout);
  const data = parsed?.data ?? parsed;
  if (parsed?.error?.kind === 'auth') return { ok: false, reason: 'credentials-invalid' };
  const credentials = data?.checks?.find((check) => check?.name === 'credentials');
  if (credentials?.status === 'ok' || credentials?.status === 'warn') return { ok: true };
  if (credentials?.status !== 'fail') return { ok: false, reason: 'doctor-check-failed' };
  const { detail } = credentials;
  const message = detail?.message ?? detail;
  if (detail?.source === 'none' || /\b(missing token\/secret|no credentials|credentials not configured)\b/i.test(message)) {
    return { ok: false, reason: 'auth-not-configured' };
  }
  if (/\b(unauthorized|invalid (?:token|secret|credentials)|token expired)\b/i.test(message)) {
    return { ok: false, reason: 'credentials-invalid' };
  }
  return { ok: false, reason: 'doctor-check-failed' };
}

async function tryDoctor(exec) {
  try {
    const { stdout } = await exec('switchbot', ['doctor', '--section', 'credentials', '--json'], { timeout: 10000 });
    return credentialsResult(stdout);
  } catch (err) {
    if (err?.code === 'ENOENT') throw err;
    if (typeof err?.stdout === 'string') {
      try {
        return credentialsResult(err.stdout);
      } catch {
        // Fall through when a failing command did not return a doctor envelope.
      }
    }
    return { ok: false, reason: 'doctor-check-failed' };
  }
}

async function tryKeychainGet(exec) {
  try {
    const { stdout } = await exec('switchbot', ['auth', 'keychain', 'get', '--json'], { timeout: 8000 });
    const parsed = JSON.parse(stdout);
    return (parsed?.data ?? parsed)?.present === true;
  } catch {
    return false;
  }
}

async function loginCommand(exec) {
  try {
    const { stdout } = await exec('switchbot', ['auth', '--help', '--json'], { timeout: 8000 });
    const help = JSON.parse(stdout);
    const commands = (help?.data ?? help)?.subcommands;
    if (!Array.isArray(commands)) return;
    if (commands.some(command => command?.name === 'qr')) return 'qr';
    if (commands.some(command => command?.name === 'login')) return 'login';
  } catch {
    // Unreadable or failed help is not evidence of either login method.
  }
}

export function makeCheckCredentials(exec) {
  return async function checkCredentials() {
    let result;
    try {
      result = await tryDoctor(exec);
    } catch {
      if (await tryKeychainGet(exec)) return { ok: true };
      result = { ok: false, reason: 'doctor-check-failed' };
    }
    if (result.ok) return result;
    const errorKey = result.reason;
    const command = errorKey === 'auth-not-configured' || errorKey === 'credentials-invalid'
      ? await loginCommand(exec) : undefined;
    return { ok: false, errorKey, message: formatError(errorKey, command) };
  };
}

const exec = promisify(execFile);
const defaultExec = (_command, args, options) => {
  const invocation = switchbotInvocation(args);
  return exec(invocation.command, invocation.args, options);
};
export const checkCredentials = makeCheckCredentials(defaultExec);
