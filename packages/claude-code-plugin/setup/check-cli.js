import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const MIN_VERSION = '3.9.0';

function versionAtLeast(have, need) {
  const a = have.split('.').map(n => parseInt(n, 10) || 0);
  const b = need.split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const ai = a[i] ?? 0;
    const bi = b[i] ?? 0;
    if (ai > bi) return true;
    if (ai < bi) return false;
  }
  return true;
}

export function makeCheckCli(exec) {
  return async function checkCli() {
    let version;
    try {
      const { stdout } = await exec('switchbot', ['--version'], { timeout: 8000 });
      const m = stdout.trim().match(/\d+\.\d+\.\d+/);
      version = m ? m[0] : null;
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return {
          ok: false,
          message: 'switchbot CLI not found. Install with: npm install -g @switchbot/openapi-cli@latest',
        };
      }
      return {
        ok: false,
        message: `Failed to run switchbot --version: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (!version) {
      return {
        ok: false,
        message: `Could not parse CLI version string. Upgrade with: npm install -g @switchbot/openapi-cli@latest`,
      };
    }

    if (!versionAtLeast(version, MIN_VERSION)) {
      return {
        ok: false,
        message: `CLI version ${version} is below the required minimum ${MIN_VERSION}. Upgrade with: npm install -g @switchbot/openapi-cli@latest`,
      };
    }

    return { ok: true, version };
  };
}

const _execFile = promisify(execFile);
const defaultExec = (cmd, args, opts) =>
  _execFile(cmd, args, { ...opts, shell: process.platform === 'win32' });
export const checkCli = makeCheckCli(defaultExec);

// Probe once, before starting a session. A cancelled QR login is not a capability probe.
export async function loginCommand(exec = defaultExec) {
  try {
    const { stdout } = await exec('switchbot', ['auth', '--help', '--json'], { timeout: 8000 });
    const help = JSON.parse(stdout);
    const commands = (help.data ?? help).subcommands;
    if (commands.some(command => command.name === 'qr')) return 'qr';
    if (commands.some(command => command.name === 'login')) return 'login';
  } catch {
    // A broken CLI or unreadable help does not authorize a browser fallback.
  }
  return null;
}
