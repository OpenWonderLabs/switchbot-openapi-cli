import { existsSync } from 'node:fs';
import open from 'open';
import { getActiveProfile } from '../lib/request-context.js';
import { getConfigPath } from '../utils/flags.js';

/** Give the user a runnable alternative without echoing the private URL or a local path into MCP. */
export function qrLoginHint(mode: 'terminal' | 'browser' | 'browser-retry'): string {
  const profile = getActiveProfile();
  const config = getConfigPath();
  const target = config ? ' --config "$SWITCHBOT_CONFIG"' : profile ? ` --profile ${profile}` : '';
  const option = mode === 'terminal' ? '--ascii' : '--browser';
  const setup = config ? 'Set SWITCHBOT_CONFIG to your original --config path first. ' : '';
  const prompt = mode === 'browser-retry' ? 'Run' : 'In a private terminal, run';
  return `${setup}${prompt} \`switchbot auth qr ${option}${target}\`.`;
}

/** `open` resolves after spawn, not after the browser accepts the URL. Never wait for the browser to exit. */
export async function launchLoginPage(url: string, failed: () => void): Promise<void> {
  // In WSL `open` delegates to Windows PowerShell, which can be missing when interop is disabled.
  if (process.platform === 'linux' && process.env.WSL_DISTRO_NAME !== undefined &&
      !existsSync('/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe')) {
    failed();
    return;
  }
  let launcher;
  try {
    launcher = await open(url);
  } catch {
    failed();
    return;
  }
  launcher.once('error', failed);
  launcher.once('exit', code => { if (code !== 0) failed(); });
}
