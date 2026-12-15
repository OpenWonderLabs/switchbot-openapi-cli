import type { Command } from 'commander';
import { spawnSync } from 'node:child_process';
import { delimiter } from 'node:path';
import { runInteractiveQrLogin } from '../commands/auth.js';
import { tryLoadConfig } from '../config.js';
import { primeCredentials } from '../credentials/prime.js';
import { CredentialChangePendingError } from '../credentials/scope.js';
import { getActiveProfile, withRequestContext } from '../lib/request-context.js';
import { getConfigPath } from '../utils/flags.js';
import type { CommandJson } from '../utils/help-json.js';
import { isJsonMode } from '../utils/output.js';
import { configPathHint, credentialCommand, signInHint } from './auth-hint.js';

// Probe help only, not `capabilities` (which primes credentials) or a login.
function installedAuthHelp(env: NodeJS.ProcessEnv, qr = false): CommandJson | undefined {
  const args = qr ? ['auth', 'qr', '--help', '--json'] : ['auth', '--help', '--json'];
  const result = spawnSync('switchbot', args, {
    env, encoding: 'utf-8', shell: process.platform === 'win32', timeout: 3000,
    stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024,
  });
  if (result.status !== 0) return;
  try {
    const help = JSON.parse(result.stdout);
    return help?.data ?? help;
  } catch {
    // Unreadable help is not evidence of login support.
    return;
  }
}

function setupSignInHint(): string {
  // npx prepends its own and the project's .bin directories. Neither describes
  // the command the user will run after setup exits.
  const PATH = (process.env.PATH ?? '').split(delimiter).filter(dir =>
    dir && !/[\\/]_npx[\\/]/i.test(dir) &&
    !(process.env.npm_command === 'exec' && /[\\/]node_modules[\\/]\.bin[\\/]?$/i.test(dir))
  ).join(delimiter);
  const { HOME, USERPROFILE, SystemRoot, PATHEXT } = process.env;
  const env = { PATH, HOME, USERPROFILE, SystemRoot, PATHEXT };
  const commands = PATH ? installedAuthHelp(env)?.subcommands : undefined;
  if (Array.isArray(commands)) {
    if (commands.some(command => command?.name === 'qr')) {
      const qr = installedAuthHelp(env, true);
      const agent = qr?.name === 'qr' && Array.isArray(qr.options) &&
        ['--no-wait', '--status', '--confirm', '--cancel'].every(flag =>
          qr.options.some(option => typeof option?.flags === 'string' &&
            (option.flags === flag || option.flags.startsWith(`${flag} `))));
      return signInHint(agent);
    }
    // Legacy browser login may save to the keychain instead of --config.
    if (!getConfigPath() && commands.some(command => command?.name === 'login')) {
      return `In a private terminal, run \`${credentialCommand()} auth login\` for browser sign-in. ` +
        'For QR sign-in and a clickable link, upgrade with `npm install -g @switchbot/openapi-cli@latest`.';
    }
  }
  return `${configPathHint()}Install or upgrade with \`npm install -g @switchbot/openapi-cli@latest\`. ` +
    `Then check \`${credentialCommand()} auth --help\` in a private terminal.`;
}

function credentialStatus(): 'present' | 'missing' | CredentialChangePendingError {
  try {
    const config = tryLoadConfig();
    return config?.token && config.secret ? 'present' : 'missing';
  } catch (error) {
    if (error instanceof CredentialChangePendingError) return error;
    throw error;
  }
}

export function credentialsPresent(): boolean {
  return credentialStatus() === 'present';
}

/** The terminal picker can select a different profile from the one setup started with. */
export class SetupAuth {
  private profile = getActiveProfile();

  constructor(private readonly program: Command, private readonly yes = false) {}

  async run(step: 'auth' | 're-auth'): Promise<{ step: string; status: 'ok' | 'failed'; message: string }> {
    const status = credentialStatus();
    if (status === 'present') return { step, status: 'ok', message: 'credentials present' };
    if (status instanceof CredentialChangePendingError) return { step, status: 'failed', message: status.message };
    const json = isJsonMode();
    if (this.yes || json || !process.stdin.isTTY || !process.stdout.isTTY || !process.stderr.isTTY) {
      const reason = 'credentials-missing';
      const hint = setupSignInHint();
      return { step, status: 'failed', message: json ? JSON.stringify({ reason, hint }) : `${reason}: ${hint}` };
    }

    try {
      // Pass the root command unchanged: only CLI-sourced --profile (even default)
      // or --config may bypass the terminal's destination prompt.
      const result = await runInteractiveQrLogin(this.program);
      if (result.state !== 'connected') return { step, status: 'failed', message: result.message };
      if (result.profile) {
        this.profile = result.profile;
        // The credential commit evicted the old cache entry. Reload before doctor.
        await primeCredentials(result.profile);
      }
      const destination = result.target === 'config' ? 'the specified --config file' : `profile "${result.profile}"`;
      return { step, status: 'ok', message: `SwitchBot is connected. Credentials saved to ${destination}.` };
    } catch (error) {
      return { step, status: 'failed', message: error instanceof Error ? error.message : 'QR login failed.' };
    }
  }

  verify<T>(check: () => Promise<T>): Promise<T> {
    return withRequestContext({ profile: this.profile }, check);
  }

  nextStep(): string {
    if (getConfigPath() || (this.profile && this.profile !== 'default')) {
      return `MCP uses the default profile unless configured separately. ${configPathHint()}Verify with \`${credentialCommand(this.profile)} devices list\`.`;
    }
    return 'After restart, ask: "List my SwitchBot devices."';
  }
}
