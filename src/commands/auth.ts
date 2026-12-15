/**
 * `switchbot auth` command group (v2.9 preview, part of Phase 3A).
 *
 * Surfaces the credential store abstraction added in F1/F2 so users
 * can introspect, write to, delete from, and migrate into the OS
 * keychain without editing `~/.switchbot/config.json` by hand.
 *
 * All subcommands honour the active `--profile <name>` flag so a user
 * who runs multiple accounts keeps the keychain entries cleanly
 * partitioned.
 *
 * No credential material is ever printed in plain text. `get` emits
 * a masked summary only; `set` reads via a TTY prompt (echo-off) or a
 * file passed via `--stdin-file <path>`. `migrate` never touches the
 * keychain unless the backend reports `writable: true`.
 */

import { Command } from 'commander';
import fs from 'node:fs';
import readline from 'node:readline';
import { exitWithError, isJsonMode, printJson } from '../utils/output.js';
import { profileArg, stringArg } from '../utils/arg-parsers.js';
import { getActiveProfile, withRequestContext } from '../lib/request-context.js';
import { getConfigPath, isDryRun } from '../utils/flags.js';
import { saveConfig, tryLoadConfig } from '../config.js';
import { InvalidCredentialFileError, readConfigForUpdate, writeConfigFile } from '../credentials/files.js';
import { assertCredentialStore, commitCredentialChange, CredentialSyncError, deleteStoredCredentials } from '../credentials/change.js';
import {
  CredentialBundle,
  selectCredentialStore,
} from '../credentials/keychain.js';
import { browserLogin } from '../auth/browser-login.js';
import type { ExchangeResult } from '../auth/token-exchange.js';
import { verifyCredentials } from '../auth/verify.js';
import { CredentialScopeChangedError, readCredentialScope, type CredentialScope } from '../credentials/scope.js';
import { startLocalScanLogin } from '../auth/local-scan-login.js';
import { startAgentScan } from '../auth/agent-scan-login.js';
import { controlBackgroundScan, startBackgroundScan } from '../auth/background-scan-login.js';
import { runTerminalScanLogin, type TerminalLoginTarget, type TerminalProfileChoice } from '../auth/terminal-scan-login.js';
import { qrLoginHint } from '../auth/login-launcher.js';
import { configPathHint, credentialCommand } from '../install/auth-hint.js';

function activeProfile(): string {
  return getActiveProfile() ?? 'default';
}

function maskValue(value: string): string {
  if (value.length === 0) return '';
  if (value.length <= 4) return '*'.repeat(value.length);
  const head = value.slice(0, 2);
  const tail = value.slice(-2);
  return `${head}${'*'.repeat(Math.max(4, value.length - 4))}${tail}`;
}

async function promptSecret(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
  return new Promise((resolve) => {
    process.stderr.write(question);
    const stdin = process.stdin as unknown as NodeJS.ReadStream & { setRawMode?: (m: boolean) => void };
    let answer = '';
    const onData = (chunk: Buffer) => {
      const s = chunk.toString('utf-8');
      for (const ch of s) {
        if (ch === '\r' || ch === '\n') {
          stdin.removeListener('data', onData);
          if (stdin.setRawMode) stdin.setRawMode(false);
          stdin.pause();
          process.stderr.write('\n');
          rl.close();
          resolve(answer);
          return;
        }
        if (ch === '\u0003') {
          process.exit(130);
        }
        if (ch === '\u007f' || ch === '\b') {
          answer = answer.slice(0, -1);
          continue;
        }
        answer += ch;
      }
    };
    if (stdin.setRawMode) stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', onData);
  });
}

function loginError(error: unknown): never {
  exitWithError({
    code: 1, kind: 'runtime', message: error instanceof Error ? error.message : 'Login failed.',
    ...(error instanceof CredentialSyncError && { extra: { state: 'saved_unsynced' } }),
  });
}

async function loginStore(scope: CredentialScope) {
  if (scope.explicit) return;
  const store = await selectCredentialStore();
  assertCredentialStore(scope, store);
  return store;
}

async function saveLoginCredentials(creds: ExchangeResult, scope: CredentialScope, beforeSave?: (backend: string) => void) {
  const check = await verifyCredentials(creds);
  if (!check.ok) throw new Error(`Credential verification failed: ${check.reason}`);
  const store = await loginStore(scope);
  const backend = store?.name ?? 'file';
  const { revision } = await commitCredentialChange(scope, backend === 'file' ? 'file' : 'keychain', async () => {
    try {
      if (store) await store.set(activeProfile(), creds);
      else saveConfig(creds.token, creds.secret, creds.accountName ? { accountName: creds.accountName } : undefined);
    } catch (error) {
      if (error instanceof InvalidCredentialFileError) throw error;
      throw new Error('Failed to save credentials.');
    }
  }, () => beforeSave?.(backend));
  return { backend, revision };
}

async function scanLoginOptions(): Promise<TerminalLoginTarget> {
  if (isDryRun()) throw new Error('QR login is unavailable in --dry-run mode.');
  if (process.env.SWITCHBOT_TOKEN && process.env.SWITCHBOT_SECRET) {
    throw new Error('Remove SWITCHBOT_TOKEN and SWITCHBOT_SECRET before QR login; they override the selected profile.');
  }
  const profile = activeProfile();
  const scope = readCredentialScope();
  const store = await loginStore(scope);
  const backend = store?.name ?? 'file';
  // The priming cache is a snapshot. Check the actual file again under the
  // writer lock, including for a profile using the fallback file backend.
  const file = backend === 'file' ? readConfigForUpdate(scope.file) : undefined;
  const replacing = file
    ? !!(file.token || file.secret)
    : scope.requireKeychain || !!tryLoadConfig() || !!(await store?.get(profile));
  return {
    profile, replacing, configPath: scope.explicit ? scope.sourceFile : undefined,
    save: (credentials, beginCommit) => withRequestContext({ profile }, () => saveLoginCredentials(credentials, scope, selected => {
      if (backend !== selected) throw new CredentialScopeChangedError();
      if (file) {
        const current = readConfigForUpdate(scope.file);
        if (current.token !== file.token || current.secret !== file.secret) throw new CredentialScopeChangedError();
      }
      beginCommit();
    })),
    isCurrent(revision) {
      const current = readCredentialScope(profile);
      return current.key === scope.key && current.file === scope.file && current.revision === revision;
    },
  };
}

async function selectLoginProfile(profile: string) {
  profileArg(profile);
  return withRequestContext({ profile }, scanLoginOptions);
}

function terminalProfileChoice(program: Command): TerminalProfileChoice {
  // Only a CLI flag naming the actual write destination can skip confirmation.
  const option = getConfigPath() ? 'config' : 'profile';
  if (program.getOptionValueSource(option) === 'cli') return option;
  return option === 'profile' && getActiveProfile() === undefined ? selectLoginProfile : 'confirm';
}

export async function runInteractiveQrLogin(program: Command) {
  if (process.env.TERM === 'dumb') {
    throw new Error(`This terminal cannot display a QR code (TERM=dumb). ${qrLoginHint('browser')}`);
  }
  return runTerminalScanLogin(await scanLoginOptions(), terminalProfileChoice(program));
}

export async function startAgentLoginForProfile() {
  return startAgentScan(await scanLoginOptions());
}

export async function startScanLoginForProfile(onLaunchFailure?: (url: string) => void) {
  return startLocalScanLogin({ ...await scanLoginOptions(), onLaunchFailure });
}

async function runBrowserScanLogin(interactive: boolean) {
  if (interactive) {
    console.error(`Opening a private sign-in page. If it does not appear, wait for a link or cancel with Ctrl+C. ${qrLoginHint('terminal')}`);
  }
  const session = await startScanLoginForProfile(interactive ? (url) => {
    console.error(`Open this address privately on the same machine: ${url}`);
  } : undefined);
  process.on('SIGINT', session.close);
  process.on('SIGTERM', session.close);
  try {
    return await session.wait();
  } finally {
    process.off('SIGINT', session.close);
    process.off('SIGTERM', session.close);
  }
}

function readStdinFile(filePath: string): CredentialBundle {
  if (!fs.existsSync(filePath)) {
    exitWithError({
      code: 2,
      kind: 'usage',
      message: `--stdin-file: file not found: ${filePath}`,
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch (err) {
    exitWithError({
      code: 2,
      kind: 'usage',
      message: `--stdin-file: invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    typeof (parsed as { token?: unknown }).token !== 'string' ||
    typeof (parsed as { secret?: unknown }).secret !== 'string'
  ) {
    exitWithError({
      code: 2,
      kind: 'usage',
      message: '--stdin-file must contain a JSON object with "token" and "secret" strings.',
    });
  }
  const { token, secret } = parsed as { token: string; secret: string };
  if (!token || !secret) {
    exitWithError({
      code: 2,
      kind: 'usage',
      message: '--stdin-file: token and secret must be non-empty.',
    });
  }
  return { token, secret };
}

type MigrationSourceCleanup = 'kept' | 'deleted' | 'scrubbed';

function cleanupMigratedSourceFile(sourceFile: string, parsed: Record<string, unknown>): MigrationSourceCleanup {
  const next = { ...parsed };
  delete next.token;
  delete next.secret;

  if (Object.keys(next).length === 0) {
    fs.unlinkSync(sourceFile);
    return 'deleted';
  }

  writeConfigFile(sourceFile, next);
  return 'scrubbed';
}

interface QrOptions {
  ascii?: boolean;
  browser?: boolean;
  wait?: boolean;
  output?: string;
  status?: string | true;
  confirm?: string;
  cancel?: string;
}

async function runAgentCommand(options: QrOptions): Promise<void> {
  const { output, status, confirm, cancel } = options;
  const start = options.wait === false || output !== undefined;
  const actions = [start, status !== undefined, confirm !== undefined, cancel !== undefined];
  if (options.browser || options.ascii || actions.filter(Boolean).length !== 1) {
    exitWithError('Use one QR mode: --ascii, --browser, --no-wait [--output <file.png>], --status, --confirm or --cancel.');
  }
  if (output !== undefined && (!output.toLowerCase().endsWith('.png') || output.startsWith('--'))) {
    exitWithError('--output requires a new .png file in a private folder.');
  }
  if (start && !isJsonMode() && (!output || !process.stderr.isTTY || !process.stdin.isTTY)) {
    exitWithError('Private agent login requires --no-wait --json or --output <file.png> in an interactive terminal.');
  }
  const id = typeof status === 'string' ? status : confirm ?? cancel;
  if (id !== undefined && !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)) {
    exitWithError('Use the session ID returned by auth qr --no-wait.');
  }

  try {
    if (start) {
      const data = await startBackgroundScan(scanLoginOptions, output);
      if (!data) return; // The worker has already replied to the launching CLI.
      if (isJsonMode()) return printJson(data);
      console.error(`QR image saved privately until ${data.expiresAt}. ${data.message}`);
      if (data.verificationUrl) console.error(data.verificationUrl);
      const command = `${credentialCommand()} auth qr`;
      console.error(`${configPathHint()}Check: ${command} --status ${data.sessionId}`);
      console.error(`Only after signing in yourself, ${data.replacing ? 'replace' : 'save'} credentials: ${command} --confirm ${data.sessionId}`);
      console.error(`Cancel: ${command} --cancel ${data.sessionId}`);
      return;
    }
    const action = confirm ? 'confirm' : cancel ? 'cancel' : 'status';
    const data = await controlBackgroundScan(action, id);
    if (action !== 'status' && data.state !== 'connected' && !(action === 'cancel' && data.state === 'cancelled')) {
      exitWithError({ code: 1, kind: 'runtime', message: data.message, extra: { state: data.state } });
    }
    if (isJsonMode()) printJson(data);
    else console.log(`${data.state}: ${data.message}${'sessionId' in data ? `\nSession: ${data.sessionId}` : ''}`);
  } catch (error) {
    loginError(error);
  }
}

export function registerAuthCommand(program: Command): void {
  const auth = program
    .command('auth')
    .description('Manage SwitchBot credentials in the OS keychain');

  auth
    .command('qr')
    .description('Sign in with the SwitchBot App (QR in a private terminal; browser for JSON or pipes)')
    .addHelpText('after', `
In the terminal, --profile <name> or --config <path> saves or replaces credentials after sign-in without another prompt. --config takes precedence.
On a sign-in request in a trusted private chat, use --no-wait --json and show the QR image and optional official link directly.
Private chat history is OK. Never show them in a group, public or shared chat, or forward them to another service.
After the user signs in, check --status and ask before --confirm. Use the same destination on every call.`)
    .option('--ascii', 'Show the QR code, countdown and SwitchBot sign-in link without opening a browser')
    .option('--browser', 'Open a private QR page in the browser instead of displaying the code in the terminal')
    .option('--no-wait', 'Return a one-time QR image and optional link immediately for a private chat (use with --json)')
    .option('--output <file.png>', 'Save the QR to a new private PNG instead of returning image data; implies --no-wait')
    .option('--status [sessionId]', 'Check a background QR login without displaying the image or URL')
    .option('--confirm <sessionId>', 'Authorize saving after the user confirms their own sign-in')
    .option('--cancel <sessionId>', 'Cancel a pending background QR login')
    .action(async (options: QrOptions) => {
      if (options.wait === false || options.output !== undefined || options.status !== undefined ||
          options.confirm !== undefined || options.cancel !== undefined) return runAgentCommand(options);
      if (options.browser && options.ascii) {
        exitWithError('--browser cannot be combined with --ascii.');
      }
      const interactive = process.stdin.isTTY && process.stderr.isTTY && !isJsonMode();
      if (options.ascii && !interactive) {
        exitWithError(`--ascii requires an interactive terminal and cannot be used with --json. ${qrLoginHint('browser')}`);
      }
      const terminal = interactive && !options.browser;
      if (terminal && process.env.TERM === 'dumb') {
        exitWithError(`This terminal cannot display a QR code (TERM=dumb). ${qrLoginHint('browser')}`);
      }
      try {
        const result = terminal
          ? await runInteractiveQrLogin(program)
          : await runBrowserScanLogin(interactive);
        if (result.state === 'saved_unsynced') throw new CredentialSyncError();
        if (result.state !== 'connected') throw new Error(result.message);
        if (isJsonMode()) printJson(result);
        else if (result.target === 'config') console.log('SwitchBot is connected. Credentials saved to the specified --config file.');
        else console.log(`SwitchBot is connected for profile "${result.profile}".`);
      } catch (error) {
        loginError(error);
      }
    });

  const keychain = auth
    .command('keychain')
    .description('OS keychain backend (describe/get/set/delete/migrate)');

  keychain
    .command('describe')
    .description('Show which credential backend is active on this machine')
    .action(async () => {
      const store = await selectCredentialStore();
      const desc = store.describe();
      if (isJsonMode()) {
        printJson(desc);
        return;
      }
      console.log(`backend : ${desc.backend}`);
      console.log(`tag     : ${desc.tag}`);
      console.log(`writable: ${desc.writable ? 'yes' : 'no'}`);
      if (desc.notes) console.log(`notes   : ${desc.notes}`);
    });

  keychain
    .command('get')
    .description('Check whether the active profile has credentials (masked output)')
    .action(async () => {
      const profile = activeProfile();
      const store = await selectCredentialStore();
      const blocked = store.name === 'file' && readCredentialScope(profile, true).requireKeychain;
      const creds = blocked ? null : await store.get(profile);
      if (!creds) {
        if (isJsonMode()) {
          printJson({ profile, backend: store.name, present: false });
          return;
        }
        console.log(`No credentials found for profile "${profile}" in backend "${store.name}".`);
        process.exit(1);
      }
      if (isJsonMode()) {
        printJson({
          profile,
          backend: store.name,
          present: true,
          token: { length: creds.token.length, masked: maskValue(creds.token) },
          secret: { length: creds.secret.length, masked: maskValue(creds.secret) },
        });
        return;
      }
      console.log(`profile : ${profile}`);
      console.log(`backend : ${store.name}`);
      console.log(`token   : ${maskValue(creds.token)} (${creds.token.length} chars)`);
      console.log(`secret  : ${maskValue(creds.secret)} (${creds.secret.length} chars)`);
    });

  keychain
    .command('set')
    .description('Write token and secret to the keychain for the active profile')
    .option('--stdin-file <path>', 'Read {"token","secret"} JSON from file (for non-TTY environments)', stringArg('--stdin-file'))
    .action(async (options: { stdinFile?: string }) => {
      const profile = activeProfile();
      const store = await selectCredentialStore();

      if (!store.describe().writable) {
        exitWithError({
          code: 1,
          kind: 'runtime',
          message: `backend "${store.name}" is not writable on this machine`,
          hint: 'Install the OS keychain helper or use ~/.switchbot/config.json directly.',
        });
      }

      let bundle: CredentialBundle;
      if (options.stdinFile) {
        bundle = readStdinFile(options.stdinFile);
      } else if (process.stdin.isTTY) {
        const token = (await promptSecret('Token : ')).trim();
        const secret = (await promptSecret('Secret: ')).trim();
        if (!token || !secret) {
          exitWithError({
            code: 2,
            kind: 'usage',
            message: 'Both token and secret are required.',
          });
        }
        bundle = { token, secret };
      } else {
        exitWithError({
          code: 2,
          kind: 'usage',
          message: 'Non-TTY input requires --stdin-file <path>.',
        });
      }

      try {
        const scope = readCredentialScope(profile, true);
        assertCredentialStore(scope, store);
        await commitCredentialChange(scope, store.name === 'file' ? 'file' : 'keychain', () => store.set(profile, bundle));
      } catch (err) {
        if (err instanceof CredentialSyncError) loginError(err);
        exitWithError({
          code: 1,
          kind: 'runtime',
          message: `keychain write failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }

      if (isJsonMode()) {
        printJson({ profile, backend: store.name, written: true });
        return;
      }
      console.log(`Stored credentials for profile "${profile}" in backend "${store.name}".`);
    });

  keychain
    .command('delete')
    .description('Remove credentials for the active profile from the keychain')
    .option('--yes', 'Skip the interactive confirmation prompt')
    .action(async (options: { yes?: boolean }) => {
      const profile = activeProfile();
      const store = await selectCredentialStore();

      if (!options.yes && process.stdin.isTTY) {
        const reply = (await promptSecret(`Delete credentials for profile "${profile}" from backend "${store.name}"? type DELETE to confirm: `)).trim();
        if (reply !== 'DELETE') {
          if (isJsonMode()) {
            printJson({ profile, backend: store.name, deleted: false, reason: 'cancelled' });
            return;
          }
          console.log('Aborted.');
          process.exit(0);
        }
      }

      try {
        await deleteStoredCredentials(readCredentialScope(profile, true), store, profile);
      } catch (err) {
        if (err instanceof CredentialSyncError) exitWithError({ code: 1, kind: 'runtime', message: err.message, extra: { state: 'deleted_unsynced' } });
        exitWithError({
          code: 1,
          kind: 'runtime',
          message: `keychain delete failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }

      if (isJsonMode()) {
        printJson({ profile, backend: store.name, deleted: true });
        return;
      }
      console.log(`Deleted credentials for profile "${profile}" in backend "${store.name}".`);
    });

  keychain
    .command('migrate')
    .description('Copy credentials from ~/.switchbot/config.json (or --profile) into the keychain')
    .option('--delete-file', 'Remove the source credential file when possible; otherwise scrub token/secret and keep metadata')
    .action(async (options: { deleteFile?: boolean }) => {
      const profile = activeProfile();
      const store = await selectCredentialStore();

      if (!store.describe().writable) {
        exitWithError({
          code: 1,
          kind: 'runtime',
          message: `backend "${store.name}" is not writable on this machine`,
        });
      }

      const scope = readCredentialScope(profile, true);
      const sourceFile = scope.file;

      if (!fs.existsSync(sourceFile)) {
        exitWithError({
          code: 2,
          kind: 'usage',
          message: `source file not found: ${sourceFile}`,
          hint: 'Run "switchbot config set-token" first or use "switchbot auth keychain set" directly.',
        });
      }

      let parsed: Record<string, unknown>;
      try {
        const raw = JSON.parse(fs.readFileSync(sourceFile, 'utf-8'));
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          throw new Error('expected a JSON object');
        }
        parsed = raw as Record<string, unknown>;
      } catch (err) {
        exitWithError({
          code: 1,
          kind: 'runtime',
          message: `failed to parse ${sourceFile}: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
      const token = typeof parsed!.token === 'string' ? parsed!.token : '';
      const secret = typeof parsed!.secret === 'string' ? parsed!.secret : '';
      if (!token || !secret) {
        exitWithError({
          code: 1,
          kind: 'runtime',
          message: `source file missing token or secret: ${sourceFile}`,
        });
      }

      let cleanup: MigrationSourceCleanup;
      try {
        assertCredentialStore(scope, store);
        const { result } = await commitCredentialChange(scope, store.name === 'file' ? 'file' : 'keychain', async (): Promise<MigrationSourceCleanup> => {
          await store.set(profile, { token, secret });
          if (!options.deleteFile) return 'kept';
          try {
            return cleanupMigratedSourceFile(sourceFile, parsed);
          } catch (err) {
            console.error(`warning: could not remove ${sourceFile}: ${err instanceof Error ? err.message : String(err)}`);
            return 'kept';
          }
        });
        cleanup = result;
      } catch (err) {
        if (err instanceof CredentialSyncError) loginError(err);
        exitWithError({
          code: 1,
          kind: 'runtime',
          message: `keychain write failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
      if (isJsonMode()) {
        printJson({
          profile,
          backend: store.name,
          migrated: true,
          sourceFile,
          sourceDeleted: cleanup === 'deleted',
          sourceScrubbed: cleanup === 'scrubbed',
        });
        return;
      }
      console.log(`Migrated profile "${profile}" to backend "${store.name}".`);
      const cleanupNote = cleanup === 'deleted'
        ? ' (deleted)'
        : cleanup === 'scrubbed'
        ? ' (credentials removed; metadata kept)'
        : '';
      console.log(`source: ${sourceFile}${cleanupNote}`);
      if (!options.deleteFile) {
        console.log('Source file kept — pass --delete-file on the next run to remove it.');
      }
    });

  // -------------------------------------------------------------------------
  // auth login
  // -------------------------------------------------------------------------
  auth
    .command('login')
    .description('Sign in via browser and save credentials to the OS keychain')
    .option('--no-open', 'Print the login URL instead of opening the browser automatically')
    .option('--timeout <seconds>', 'Browser login timeout in seconds (default: 120)', '120')
    .action(async (options: { open: boolean; timeout: string }) => {
      const profile = activeProfile();
      const timeoutMs = Math.max(10, parseInt(options.timeout, 10) || 120) * 1000;
      const scope = readCredentialScope();

      let creds: ExchangeResult;
      try {
        creds = await browserLogin({
          noOpen: !options.open,
          timeoutMs,
          log: (msg) => isJsonMode() ? console.error(msg) : console.log(msg),
        });
      } catch (err) {
        exitWithError({
          code: 1,
          kind: 'runtime',
          message: `Login failed: ${err instanceof Error ? err.message : String(err)}`,
        });
        return;
      }

      (isJsonMode() ? console.error : console.log)('Verifying credentials…');
      let backendName: string;
      try {
        backendName = (await saveLoginCredentials(creds, scope)).backend;
      } catch (err) {
        loginError(err);
      }

      if (isJsonMode()) {
        printJson({
          ...(getConfigPath() ? { target: 'config' } : { profile }),
          backend: backendName,
          loggedIn: true,
          verified: true,
          accountName: creds.accountName,
          token: { length: creds.token.length, masked: maskValue(creds.token) },
        });
        return;
      }

      if (getConfigPath()) console.log('Credentials verified and saved to the specified --config file.');
      else console.log(`✓ Credentials verified and saved to backend "${backendName}" for profile "${profile}".`);
      if (creds.accountName) console.log(`account: ${creds.accountName}`);
      console.log(`token : ${maskValue(creds.token)} (${creds.token.length} chars)`);
      console.log(`secret: ${maskValue(creds.secret)} (${creds.secret.length} chars)`);
    });
}
