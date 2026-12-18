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

import { Command, Option } from 'commander';
import fs from 'node:fs';
import readline from 'node:readline';
import { WriteStream } from 'node:tty';
import { exitWithError, isJsonMode, printJson } from '../utils/output.js';
import { profileArg, stringArg } from '../utils/arg-parsers.js';
import { resolveTargetCommand } from '../utils/help-json.js';
import { getActiveProfile, requestContext, withRequestContext } from '../lib/request-context.js';
import { getConfigPath, getFormat, isDryRun } from '../utils/flags.js';
import { tryLoadConfig } from '../config.js';
import { migrateCredentials, MigrationSourceMissingError } from '../credentials/migrate.js';
import { CredentialSyncError, CredentialMutationUncertainError, deleteStoredCredentials, recoverNativeCredentialChange } from '../credentials/change.js';
import {
  CredentialBundle,
  selectCredentialStore,
} from '../credentials/keychain.js';
import { timed, type LoginTimings } from '../auth/login-timings.js';
import { LoginError, loginRecovery, serviceRecovery, nextAction, qrPresentation } from '../auth/login-recovery.js';
import { browserLogin } from '../auth/browser-login.js';
import type { ExchangeResult } from '../auth/token-exchange.js';
import { verifyCredentials } from '../auth/verify.js';
import { CredentialScopeChangedError, readCredentialScope } from '../credentials/scope.js';
import { assertCredentialTarget, captureCredentialTarget, fileTargetUnchanged, saveCredentialTarget, type CredentialTarget } from '../credentials/target.js';
import { startLocalScanLogin } from '../auth/local-scan-login.js';
import { startAgentScan } from '../auth/agent-scan-login.js';
import { controlBackgroundScan, startBackgroundScan } from '../auth/background-scan-login.js';
import { runTerminalScanLogin, type TerminalLoginTarget, type TerminalProfileChoice } from '../auth/terminal-scan-login.js';
import { qrLoginHint } from '../auth/login-launcher.js';
import { isRemoteTerminal, useCompactQr } from '../auth/qr-text.js';
import { agentInstructions, agentLoginFlow, cliSignInHint, codexCredentialCheck, codexQrMode, configPathHint, credentialCommand } from '../install/auth-hint.js';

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
    extra: {
      recovery: loginRecovery(error),
      ...(error instanceof CredentialSyncError || error instanceof CredentialMutationUncertainError ? { state: error.state } : {}),
    },
  });
}

async function saveLoginCredentials(creds: ExchangeResult, target: CredentialTarget, beginCommit?: () => void, timings?: LoginTimings) {
  const check = await timed(timings, 'credentialVerify', () => verifyCredentials(creds));
  if (!check.ok) throw new LoginError(`Credential verification failed: ${check.reason}`, check.recovery ?? serviceRecovery('verify'));
  const { revision } = await timed(timings, 'credentialSave', () => saveCredentialTarget(target, creds, beginCommit));
  return { backend: target.store?.name ?? 'file', revision };
}

async function scanLoginOptions(timings?: LoginTimings): Promise<TerminalLoginTarget> {
  if (isDryRun()) throw new Error('QR login is unavailable in --dry-run mode.');
  if (process.env.SWITCHBOT_TOKEN && process.env.SWITCHBOT_SECRET) {
    throw new Error('Remove SWITCHBOT_TOKEN and SWITCHBOT_SECRET before QR login; they override the selected profile.');
  }
  const profile = activeProfile();
  if (timings) timings.workerStartMs = Math.round(performance.now());
  const target = await timed(timings, 'credentialCheck', () => captureCredentialTarget(profile));
  const { scope, fields } = target;
  // captureCredentialTarget has strictly read both fields. A keychain-only
  // destination may be empty after logout, including over private MCP.
  const occupied = fields.token !== null || fields.secret !== null;
  const isMcp = requestContext.getStore()?.transport === 'mcp';
  const switching = !occupied && !scope.requireKeychain && !!tryLoadConfig();
  const replacing = occupied || switching;
  const partial = (fields.token === null) !== (fields.secret === null);
  const credentialNotice = partial ? 'Existing credentials are incomplete.'
    : switching ? 'Saving will switch from file credentials to the keychain.'
    : undefined;
  const isCurrent = (revision: string) => {
    const current = readCredentialScope(profile);
    return current.key === scope.key && current.file === scope.file && current.revision === revision;
  };
  return {
    owner: isMcp ? 'mcp' : 'terminal',
    profile, replacing, credentialNotice, timings, configPath: scope.explicit ? scope.sourceFile : undefined,
    save: (credentials, beginCommit) => withRequestContext({ profile }, () => saveLoginCredentials(credentials, target, beginCommit, timings)),
    isCurrent,
    // Background monitoring must never unlock the keychain. Explicit
    // redisplay and save still recheck the actual native fields.
    isDisplayCurrent: () => isCurrent(scope.revision) && (!target.file || fileTargetUnchanged(target)),
    async canRedisplay() {
      await assertCredentialTarget(target);
      return isCurrent(scope.revision);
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

export async function runInteractiveQrLogin(program: Command, choice = terminalProfileChoice(program), ascii = false) {
  if (process.env.TERM === 'dumb') {
    throw new Error(`This terminal cannot display a QR code (TERM=dumb). ${qrLoginHint('browser')}`);
  }
  const options = await scanLoginOptions();
  options.compact = !ascii && useCompactQr();
  return runTerminalScanLogin(options, choice);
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

interface QrOptions {
  ascii?: boolean;
  here?: boolean;
  browser?: boolean;
  show?: string;
  timings?: boolean;
  wait?: boolean;
  output?: string;
  status?: string | true;
  confirm?: string;
  cancel?: string;
}

function scanAction(state: keyof typeof nextAction, display?: string) {
  if (state === 'waiting_scan' && display) return display === 'unavailable' ? 'check_display' : 'wait_for_scan';
  return nextAction[state];
}

/** Codex can capture a command in its own PTY. Only write to our controlling
 * terminal when it is shared with the caller and we're in its foreground.
 * Never open a parent process's descriptors or draw over another TUI. */
function writeCurrentQr(text: string): boolean {
  const env = process.env;
  if (process.platform !== 'linux' || !env.CODEX_THREAD_ID || env.TERM === 'dumb' || env.CI || isRemoteTerminal()) return false;
  // With a tool PTY even a nested shell shares the PTY with the command.
  // Its terminal output is captured too, so keep the copyable code block.
  if (process.stdout.isTTY || process.stderr.isTTY) return false;
  let fd: number | undefined;
  let terminal: WriteStream | undefined;
  try {
    // /proc stat fields after the final ')' start at state (3). A tool's
    // private PTY has a different session/terminal from its invoking process.
    const stat = (pid: number) => {
      const line = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      return line.slice(line.lastIndexOf(')') + 2).split(' ', 6);
    };
    const [, parent, group, session, tty, foreground] = stat(process.pid);
    if (tty === '0' || group !== foreground || session === String(process.pid)) return false;
    const caller = stat(Number(parent));
    if (caller[3] !== session || caller[4] !== tty) return false;
    fd = fs.openSync('/dev/tty', fs.constants.O_WRONLY | fs.constants.O_NOCTTY | fs.constants.O_NONBLOCK);
    terminal = new WriteStream(fd);
    // The first row is entirely U+2588 quiet zone even for supplementary-plane octants.
    const width = text.indexOf('\n');
    if (!(terminal.columns > width && terminal.rows > Math.ceil(width / 2))) return false;
    fs.writeFileSync(fd, `\r\n\x1b[97;40m${text.replaceAll('\n', '\r\n')}\x1b[0m\r\n`);
    return true;
  } catch {
    return false;
  } finally {
    if (terminal) terminal.destroy();
    else if (fd !== undefined) fs.closeSync(fd);
  }
}

async function runAgentCommand(options: QrOptions, requested?: 'browser' | 'image' | 'text' | 'ascii'): Promise<void> {
  const { output, status, confirm, cancel, show } = options;
  const start = options.wait === false || output !== undefined;
  const actions = [start, status !== undefined, confirm !== undefined, cancel !== undefined, show !== undefined];
  const displayFlags = Number(!!options.browser) + Number(!!options.ascii);
  if (displayFlags !== Number(show !== undefined) || actions.filter(Boolean).length !== 1) {
    exitWithError('Use one QR mode: --ascii, --browser, --no-wait [--output <file.png>], --status, --confirm, --cancel, --show <sessionId> --browser or --show <sessionId> --ascii.');
  }
  if (output !== undefined && (!output.toLowerCase().endsWith('.png') || output.startsWith('--'))) {
    exitWithError('--output requires a new .png file in a private folder.');
  }
  if (start && !requested && !isJsonMode() && (!output || !process.stderr.isTTY || !process.stdin.isTTY)) {
    exitWithError('Private agent login requires --no-wait --json or --output <file.png> in an interactive terminal.');
  }
  const id = typeof status === 'string' ? status : confirm ?? cancel ?? show;
  if (id !== undefined && !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)) {
    exitWithError('Use the session ID returned by auth qr --no-wait.');
  }

  try {
    if (start) {
      const timings: LoginTimings | undefined = options.timings ? {} : undefined;
      const startupMs = Math.round(performance.now());
      // Explicit --output, --browser and text-only Markdown take precedence.
      const mode = output !== undefined ? undefined : requested === 'ascii' ? 'text' : requested ?? codexQrMode();
      const data = await startBackgroundScan(() => scanLoginOptions(timings), {
        output, mode, compact: requested === 'ascii' ? false : undefined,
      });
      if (!data) return; // The worker has already replied to the launching CLI.
      if (data.qrText && writeCurrentQr(data.qrText)) {
        delete data.qrText;
        data.display = 'text_sent';
      }
      const next = scanAction(data.state, data.display);
      if (mode === 'text' && !isJsonMode()) {
        if (data.qrText) {
          console.log(`${agentLoginFlow.textPresentation}\n\`\`\`text\n${data.qrText}\n\`\`\``);
        }
        if (data.state === 'waiting_scan') {
          const destination = data.target === 'config' ? 'the selected config file' : `profile "${data.profile}"`;
          console.log(`Expires ${data.expiresAt}. ${data.replacing ? 'Replace' : 'Save'} credentials for ${destination} only after explicit consent.`);
        }
        console.log(data.message);
        console.log(`Agent only: sessionId=${data.sessionId}. ${agentInstructions(next, data.display) ?? ''}`);
        if (data.qrText) console.log('Ask for a reply after scanning. End this turn without polling.');
        return;
      }
      if (isJsonMode() || mode === 'image') {
        // Put delivery instructions before the QR in bounded tool output.
        return printJson({
          ...(data.file_path && { hint: agentLoginFlow.imagePresentation }),
          nextAction: next, agentInstructions: agentInstructions(next, data.file_path ? 'image' : data.qrText ? 'text' : data.display ?? 'png'),
          ...(data.state === 'waiting_scan' && {
            presentation: data.file_path ? { kind: 'local_png' }
              : data.display === 'text_sent' ? { kind: 'current_terminal' }
              : mode === 'browser' ? { kind: 'private_browser' }
              : data.qrText ? { kind: 'inline_text' } : qrPresentation(data.verificationUrl, !!output),
          }),
          ...data,
          ...(timings && { timings: { ...data.timings, startupMs, presentationReadyMs: Math.round(performance.now()) } }),
        });
      }
      console.error(`QR image saved privately until ${data.expiresAt}. ${data.message}`);
      if (data.verificationUrl) console.error(data.verificationUrl);
      const command = `${credentialCommand()} auth qr`;
      console.error(`${configPathHint()}Check: ${command} --status ${data.sessionId}`);
      console.error(`Only after signing in yourself, ${data.replacing ? 'replace' : 'save'} credentials: ${command} --confirm ${data.sessionId}`);
      console.error(`Cancel: ${command} --cancel ${data.sessionId}`);
      return;
    }
    const action = show ? (options.ascii ? 'ascii' : 'show') : confirm ? 'confirm' : cancel ? 'cancel' : 'status';
    const data = await controlBackgroundScan(action, id, options.timings);
    if ('qrText' in data) {
      if (isJsonMode()) return printJson({
        ...data, presentation: { kind: 'inline_text' }, nextAction: 'present_qr', agentInstructions: agentInstructions('present_qr', 'text'),
      });
      console.log(`${agentLoginFlow.textPresentation}\n\`\`\`text\n${data.qrText}\n\`\`\`\nExpires ${data.expiresAt}. End this turn without polling.`);
      return;
    }
    const recovery = 'recovery' in data ? data.recovery : undefined;
    const display = 'display' in data ? data.display : undefined;
    const next = 'owner' in data ? 'return_to_owner' : recovery?.action ?? scanAction(data.state, display);
    if (action !== 'status' && action !== 'show' && data.state !== 'connected' && !(action === 'cancel' && data.state === 'cancelled')) {
      exitWithError({ code: 1, kind: 'runtime', message: data.message, extra: { state: data.state, nextAction: next, recovery } });
    }
    const check = action === 'status' && !id && (data.state === 'changed' || data.state === 'idle')
      ? codexCredentialCheck() : undefined;
    if (isJsonMode()) printJson({ ...data, nextAction: next, agentInstructions: check ?? agentInstructions(next, display) });
    else {
      console.log(`${data.state}: ${data.message}${'sessionId' in data ? `\nSession: ${data.sessionId}` : ''}`);
      if (check) console.log(check);
    }
  } catch (error) {
    loginError(error);
  }
}

/** Codex's user-initiated ! command shows stdout directly, without an agent
 * copying the QR or turning it into an unsupported image link. */
async function showQrHere(ascii: boolean) {
  try {
    const data = await startBackgroundScan(scanLoginOptions, { mode: 'text', here: true, compact: !ascii && useCompactQr() });
    if (!data) return;
    if (!data.qrText) {
      console.log(`${data.state}: ${data.message}`);
      return;
    }
    const destination = data.target === 'config' ? 'the selected config file' : `profile "${data.profile}"`;
    console.log(`${data.message} Expires ${data.expiresAt}.`);
    console.log(data.qrText);
    console.log(`Report back after scanning. ${data.replacing ? 'Replacing' : 'Saving'} credentials for ${destination} requires separate consent.`);
  } catch (error) {
    loginError(error);
  }
}

function reportQrLogin(result: Awaited<ReturnType<typeof runInteractiveQrLogin>>) {
  if (result.state === 'saved_unsynced') throw new CredentialSyncError();
  if (result.state === 'verification_required') throw new CredentialMutationUncertainError();
  if (result.state !== 'connected') throw new Error(result.message);
  if (isJsonMode()) printJson(result);
  else if (result.target === 'config') console.log('SwitchBot is connected. Credentials saved to the specified --config file.');
  else console.log(`SwitchBot is connected for profile "${result.profile}".`);
}

export function registerAuthCommand(program: Command): void {
  const auth = program
    .command('auth')
    .description('Sign in to SwitchBot or manage credentials in the OS keychain');
  if (codexQrMode()) auth.addHelpText('after', () => `\n${cliSignInHint('AUTH_REQUIRED')}`);

  auth
    .command('qr')
    .description('Sign in with the SwitchBot App by QR in Codex or a private terminal')
    .addHelpText('after', `
Outside Codex, an interactive scan with --profile <name> or --config <path> saves or replaces credentials after sign-in without another prompt. --config takes precedence.
In private Codex chat, use ${agentLoginFlow.start.join(' ')}. ${agentLoginFlow.delivery}
For text-only chat, use auth login --agent --format markdown. No new window opens.
If the QR does not display or scan, use --show <sessionId> --ascii for the same live QR.
For other clients, --no-wait --json returns the QR image and optional official link.
Private chat history is OK. Never show them in a group, public or shared chat, or forward them to another service.
After the user signs in, check --status and ask before --confirm. Use the same destination on every call.`)
    .option('--here', 'Show the live CLI QR or start one in place. Type !switchbot auth qr --here in private Codex chat. Never saves credentials.')
    .option('--ascii', 'Use standard half blocks for the QR without opening a browser')
    .option('--browser', 'Open a private QR page in the browser instead of displaying the code in the terminal')
    .option('--no-wait', 'Start a private QR without waiting for sign-in (--json: local image or text in Codex, PNG otherwise)')
    .option('--output <file.png>', 'Save the QR to a new private PNG instead of returning image data; implies --no-wait')
    .option('--timings', 'Include local phase durations for a background QR session started with --timings (JSON)')
    .option('--show <sessionId>', 'Show the same unscanned QR with --browser, or --ascii for a chat QR')
    .option('--status [sessionId]', 'Check a background QR login without displaying the image or URL')
    .option('--confirm <sessionId>', 'Authorize saving after the user confirms their own sign-in')
    .option('--cancel <sessionId>', 'Cancel a pending background QR login')
    .action(async (options: QrOptions) => {
      const background = options.wait === false || options.show !== undefined || options.output !== undefined ||
        options.status !== undefined || options.confirm !== undefined || options.cancel !== undefined;
      if (options.here) {
        if (background || options.browser || options.timings || isJsonMode() || getFormat()) {
          exitWithError('Use auth qr --here alone or with --ascii in a private terminal.');
        }
        if (!process.stdout.isTTY && !process.send && !codexQrMode()) {
          exitWithError('--here requires a private terminal or a Codex shell command.');
        }
        return showQrHere(!!options.ascii);
      }
      if (options.timings && (!background || !isJsonMode())) {
        exitWithError('--timings requires a background QR action with --json.');
      }
      if (background) return runAgentCommand(options);
      const mode = codexQrMode();
      // A Codex tool PTY is not an interactive user's terminal. Selecting a
      // text style or a credential destination must never authorize saving.
      if (mode && !options.browser) {
        return runAgentCommand({ wait: false }, options.ascii ? 'ascii' : mode);
      }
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
          ? await runInteractiveQrLogin(program, terminalProfileChoice(program), options.ascii)
          : await runBrowserScanLogin(interactive);
        reportQrLogin(result);
      } catch (error) {
        loginError(error);
      }
    });

  const keychain = auth
    .command('keychain')
    .description('OS keychain backend (describe/get/set/delete/migrate/recover)');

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
      let creds: CredentialBundle | null;
      try {
        const scope = readCredentialScope(profile, true);
        creds = store.name === 'file' && scope.requireKeychain ? null : await store.get(profile);
        const current = readCredentialScope(profile, true);
        if (current.revision !== scope.revision || current.file !== scope.file) throw new CredentialScopeChangedError();
      } catch (error) { loginError(error); }
      if (!creds) {
        const check = codexCredentialCheck();
        if (isJsonMode()) {
          printJson({ profile, backend: store.name, present: false, agentInstructions: check });
          return;
        }
        console.log(`No credentials found for profile "${profile}" in backend "${store.name}".`);
        if (check) console.log(check);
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

      let target: CredentialTarget;
      try { target = await captureCredentialTarget(profile, true, store); }
      catch (error) { loginError(error); }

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
        await saveCredentialTarget(target!, bundle);
      } catch (err) {
        if (err instanceof CredentialSyncError || err instanceof CredentialMutationUncertainError) loginError(err);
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
        if (err instanceof CredentialSyncError || err instanceof CredentialMutationUncertainError) loginError(err);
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
    .command('recover')
    .description('Verify a pending native credential change before publishing its revision')
    .action(async () => {
      const profile = activeProfile();
      let recovered: boolean;
      try {
        const store = await selectCredentialStore();
        recovered = await recoverNativeCredentialChange(profile, store, async credentials => (await verifyCredentials(credentials)).ok);
      } catch (error) { loginError(error); }
      if (isJsonMode()) printJson({ profile, recovered: recovered! });
      else console.log(recovered! ? 'Credential state verified and synchronized. Restart affected clients.' : 'No native credential change needs recovery.');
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

      let result: Awaited<ReturnType<typeof migrateCredentials>>;
      try {
        result = await migrateCredentials(profile, store, !!options.deleteFile);
      } catch (err) {
        if (err instanceof CredentialSyncError || err instanceof CredentialMutationUncertainError) loginError(err);
        if (err instanceof MigrationSourceMissingError) exitWithError({ code: 2, kind: 'usage', message: err.message });
        exitWithError({ code: 1, kind: 'runtime', message: err instanceof Error ? err.message : 'Credential migration failed.' });
      }
      const { sourceFile, cleanup, cleanupFailed, recoveryError } = result;
      if (cleanupFailed) {
        const message = 'Credentials migrated, but the source changed or could not be cleaned; cleanup was not completed. Verify the source before retrying cleanup.';
        exitWithError({ code: 1, kind: 'runtime', message: recoveryError ? `${message} ${recoveryError.message}` : message,
          extra: { migrated: true, sourceDeleted: false, sourceScrubbed: false, state: recoveryError?.state } });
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
    .description('Sign in by QR in chat or a private terminal, or via browser OAuth')
    .addHelpText('after', `
In a trusted private chat, use ${agentLoginFlow.start.join(' ')} for an explicit sign-in request or a device task blocked by missing credentials.
${agentLoginFlow.deviceRequest}
${agentLoginFlow.delivery}
${codexQrMode() === 'text' ? '' : agentLoginFlow.presentation}
${agentLoginFlow.redisplay}
${agentLoginFlow.status}
${agentLoginFlow.confirm}
${agentLoginFlow.cancel}
${agentLoginFlow.resume}`)
    .option('--no-open', 'Print the login URL instead of opening the browser automatically')
    .option('--timeout <seconds>', 'Browser login timeout in seconds (default: 120)', '120')
    .addOption(new Option('--method <method>', 'Use browser OAuth even in a terminal').choices(['browser']))
    .option('--timings', 'Include local phase durations for --agent --json')
    .option('--agent', 'Start a private QR session with --json (adaptive text or PNG in Codex) or --format markdown (text QR)')
    .option('--browser', 'With --agent, open the QR on this computer instead of returning the image and link')
    .option('--output <file.png>', 'Export a new private PNG only on request. Omit for automatic chat display.')
    .action(async (options: { open: boolean; timeout: string; agent?: boolean; browser?: boolean; timings?: boolean; method?: 'browser'; output?: string }, command: Command) => {
      // Commander can consume --timeout on the root before dispatching to auth login.
      const browserOptions = options.method === 'browser' || !options.open ||
        command.getOptionValueSource('timeout') === 'cli' || program.getOptionValueSource('timeout') === 'cli';
      if (options.agent) {
        const markdown = getFormat() === 'markdown';
        if ((!isJsonMode() && !markdown) || browserOptions) {
          exitWithError('--agent requires --json or --format markdown and cannot be combined with --method, --no-open or --timeout.');
        }
        if (markdown && (isJsonMode() || options.browser || options.output !== undefined || options.timings)) {
          exitWithError('Use --agent --format markdown without --json, --browser, --output or --timings.');
        }
        if (options.browser && options.output !== undefined) exitWithError('Use either --browser or --output with --agent, not both.');
        return runAgentCommand({ wait: false, output: options.output, timings: options.timings },
          options.browser ? 'browser' : markdown ? 'text' : undefined);
      }
      if (options.browser) exitWithError('auth login --browser requires --agent --json. For browser OAuth use --method browser.');
      if (options.timings) exitWithError('auth login --timings requires --agent --json.');
      if (options.output !== undefined) exitWithError('auth login --output requires --agent --json.');
      const mode = codexQrMode();
      if (mode && !browserOptions) return runAgentCommand({ wait: false }, mode);
      if (!browserOptions && !isJsonMode() && process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY) {
        // Keep the original login target. Naming it is not consent to overwrite it.
        try { return reportQrLogin(await runInteractiveQrLogin(program, 'confirm')); }
        catch (error) { loginError(error); }
      }
      const profile = activeProfile();
      // A timeout after the login command is in seconds. The global option
      // before the command remains an HTTP timeout in milliseconds.
      let seconds = options.timeout;
      if (program.getOptionValueSource('timeout') === 'cli') {
        const { argv } = process;
        for (let i = argv.length - 1; i >= 2; i--) {
          if (argv[i] !== '--timeout' && !argv[i].startsWith('--timeout=')) continue;
          if (resolveTargetCommand(program, argv.slice(2, i)) === command) seconds = program.opts().timeout;
          break;
        }
      }
      const timeoutMs = Math.max(10, parseInt(seconds, 10) || 120) * 1000;
      let target: CredentialTarget;

      let creds: ExchangeResult;
      try {
        target = await captureCredentialTarget(profile);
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
        backendName = (await saveLoginCredentials(creds, target!)).backend;
      } catch (err) {
        loginError(err);
      }

      if (isJsonMode()) {
        printJson({
          profile,
          ...(getConfigPath() && { target: 'config' }),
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
