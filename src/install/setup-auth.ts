import type { Command } from 'commander';
import { runInteractiveQrLogin } from '../commands/auth.js';
import { tryLoadConfig } from '../config.js';
import { primeCredentials } from '../credentials/prime.js';
import { CredentialChangePendingError } from '../credentials/scope.js';
import { getActiveProfile, withRequestContext } from '../lib/request-context.js';
import { getConfigPath } from '../utils/flags.js';
import { isJsonMode } from '../utils/output.js';
import { configPathHint, credentialCommand, signInHint } from './auth-hint.js';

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
      const hint = signInHint();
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
