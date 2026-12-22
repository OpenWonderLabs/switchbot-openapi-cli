import { afterEach, beforeEach, describe, expect, it, onTestFailed, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import QRCode from 'qrcode';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { OAUTH_CLIENT_ID, OAUTH_SCOPE } from '../../src/auth/constants.js';

// External boundaries only: the account/OpenAPI HTTPS endpoints and the OS
// browser opener. The CLI, stdio MCP transport, viewer and store are real.
const boundaries = `
  import axios from 'axios';
  import { createCipheriv, createHmac } from 'node:crypto';
  import cp from 'node:child_process';
  import { Server } from 'node:net';
  import fs, { writeFileSync } from 'node:fs';
  import { syncBuiltinESMExports } from 'node:module';
  const mode = process.env.QR_TEST_MODE;
  // Keep the fictional service clock monotonic across host wall-clock corrections.
  // Real timers and countdown assertions still run; production clocks are untouched.
  const clockEpoch = Date.now() - performance.now() + Number(process.env.QR_TEST_CLOCK_OFFSET ?? 0);
  Date.now = () => Math.floor(clockEpoch + performance.now());
  const event = (kind, pid = process.pid) => {
    try { fs.appendFileSync(process.env.HOME + '/fixture-processes.jsonl', JSON.stringify({ kind, pid }) + '\\n'); } catch {}
  };
  event('start');
  process.once('exit', () => event('exit'));
  const fork = cp.fork;
  const recordWindow = (name, options) => {
    if (process.platform === 'win32' && mode === 'partial-native') {
      fs.appendFileSync(process.env.HOME + '/window-flags', name + ':' + options?.windowsHide + '\\n');
    }
  };
  cp.fork = (...args) => {
    recordWindow('worker', args[2]);
    const child = fork(...args);
    event('start', child.pid);
    child.once('exit', () => event('exit', child.pid));
    return child;
  };
  if (mode === 'drop-control-events') {
    const watch = fs.watch;
    fs.watch = (file, listener) => watch(file, (type, name) => {
      if (!/\\.(confirm|cancel)$/.test(String(name))) listener(type, name);
    });
  }
  writeFileSync(process.env.HOME + '/fixture-platform', process.platform);
  if (mode === 'legacy-service') process.env.SWITCHBOT_SCAN_SERVICE_ID = 'ifttt';
  else delete process.env.SWITCHBOT_SCAN_SERVICE_ID;
  if (mode === 'sync-error') {
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (String(to).endsWith('.credential-revision')) throw new Error('cannot publish ' + to);
      return rename(from, to);
    };
  }
  if (mode === 'status-ebusy-once' || mode === 'status-ebusy-always') {
    const rename = fs.renameSync;
    let remaining = mode === 'status-ebusy-once' ? 1 : Number.POSITIVE_INFINITY;
    fs.renameSync = (from, to) => {
      if (String(to).endsWith('status.json') && fs.existsSync(process.env.HOME + '/config.json') && remaining > 0) {
        remaining--;
        const err = Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
        throw err;
      }
      return rename(from, to);
    };
  }
  let polls = 0;
  let callbackUrl;
  // Do not claim the registered callback port in the developer's environment.
  const listen = Server.prototype.listen;
  Server.prototype.listen = function (port, ...args) {
    if (mode === 'no-loopback' || mode === 'unscanned-no-loopback') {
      process.nextTick(() => this.emit('error', Object.assign(new Error('Local port denied'), { code: 'EACCES' })));
      return this;
    }
    if (port === 53245) {
      if (mode === 'callback-busy') {
        process.nextTick(() => this.emit('error', Object.assign(new Error('Port busy'), { code: 'EADDRINUSE' })));
        return this;
      }
      this.once('listening', () => { callbackUrl = 'http://127.0.0.1:' + this.address().port + '/callback'; });
      return listen.call(this, 0, ...args);
    }
    return listen.call(this, port, ...args);
  };
  // Keep process.platform real: mock the browser and native helper boundaries
  // independently. These filenames are valid on Windows as well as POSIX.
  delete process.env.WSL_DISTRO_NAME;
  if (mode === 'preview-denied') {
    const open = fs.openSync;
    fs.openSync = (file, ...args) => {
      if (String(file).endsWith('.png') && args[0] === 'wx') throw new Error('No image storage');
      return open(file, ...args);
    };
  }
  const spawn = cp.spawn;
  const native = ['service-down', 'interrupt-write', 'hold-write', 'keychain', 'partial-native', 'unreadable-native', 'write-denied'].includes(mode);
  const fixture = (code, options, env = {}) => {
    const child = spawn(process.execPath, ['-e', code], {
      stdio: options?.stdio, detached: options?.detached,
      env: { ...process.env, ...env },
    });
    event('start', child.pid);
    child.once('exit', () => event('exit', child.pid));
    return child;
  };
  cp.spawn = (command, args = [], options) => {
    if (command === 'where' || command === 'powershell.exe') recordWindow(command, options);
    const encoded = args.includes('-EncodedCommand') ? Buffer.from(args[args.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le') : '';
    if (/\\/(xterm|x-terminal-emulator)$/.test(command) || encoded.startsWith('Start-Process')) {
      writeFileSync(process.env.HOME + '/terminal-launch', '1');
      throw new Error('Unexpected new terminal');
    }
    const browser = command === 'open' || /xdg-open$/.test(command) || encoded.startsWith('Start ');
    if (browser) {
      const url = encoded ? encoded.split('"').find(part => part.startsWith('http')) : args.at(-1);
      if (mode === 'open-throw') throw new Error('Cannot launch ' + url);
      if (mode === 'open-error') return spawn(process.env.HOME + '/missing-browser', [], {});
      if (mode === 'open-exit' || mode === 'agent-open-exit') return fixture('process.exit(1)', options);
      // The parent waits for this file to appear before reading the URL.
      const pending = process.env.QR_TEST_URL + '.tmp';
      writeFileSync(pending, url, { mode: 0o600 });
      fs.renameSync(pending, process.env.QR_TEST_URL);
      if (mode === 'viewer') {
        return fixture('fetch(process.env.VIEWER_URL).then(page => page.text())', options, { VIEWER_URL: url });
      }
      return fixture('', options);
    }
    if ((command === 'which' && ['security', 'secret-tool'].includes(args[0])) || (command === 'where' && args[0] === 'powershell.exe')) {
      return fixture(native ? 'process.stdout.write("fixture-helper")' : 'process.exit(1)', options);
    }
    if (command === 'secret-tool') writeFileSync(process.env.HOME + '/secret-tool-call', '1');
    if (command === 'secret-tool' && args[0] === 'search') return fixture(mode === 'service-down' ? 'process.exit(2)' : '', options);
    if (command === 'security' || command === 'secret-tool' || encoded.includes('[Win32.CredApi]')) {
      let action, account, value;
      if (mode === 'partial-native') fs.appendFileSync(process.env.HOME + '/native-access', '1');
      if (command === 'security') {
        action = { 'find-generic-password': 'read', 'add-generic-password': 'write', 'delete-generic-password': 'delete' }[args[0]];
        account = args[args.indexOf('-a') + 1];
        value = args[args.indexOf('-w') + 1];
      } else if (command === 'secret-tool') {
        action = { lookup: 'read', store: 'write', clear: 'delete' }[args[0]];
        account = args[args.indexOf('account') + 1];
      } else {
        action = encoded.includes('::CredReadW($target') ? 'read' : encoded.includes('::CredWriteW([ref]') ? 'write' : 'delete';
        account = options.env.SWITCHBOT_CRED_TARGET.replace('com.openclaw.switchbot:', '');
        value = options.env.SWITCHBOT_CRED_VALUE;
      }
      if (!action || !/^[A-Za-z0-9_-]+:(token|secret)$/.test(account)) throw new Error('Unexpected native fixture call');
      if (mode === 'interrupt-write' && action === 'write' && account === 'work:token') process.emit('SIGINT');
      return fixture(\`
        const fs = require('node:fs');
        const path = require('node:path');
        const file = path.join(process.env.HOME, process.env.FIXTURE_ACCOUNT.replace(':', '-'));
        const action = process.env.FIXTURE_ACTION;
        if (action === 'read') {
          if (process.env.QR_TEST_MODE === 'unreadable-native') process.exit(5);
          const value = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : process.env.QR_TEST_MODE === 'keychain' ? 'saved-keychain-value' : null;
          if (value === null) process.exit(Number(process.env.FIXTURE_MISS));
          process.stdout.write(process.env.FIXTURE_BASE64 === 'yes' ? Buffer.from(value).toString('base64') : value);
        } else if (action === 'delete') fs.rmSync(file, { force: true });
        else {
          const save = value => {
            if (process.env.QR_TEST_MODE === 'write-denied') process.exit(5);
            fs.writeFileSync(file, value);
            if (process.env.QR_TEST_MODE === 'hold-write' && process.env.FIXTURE_ACCOUNT === 'work:token') {
              const ready = () => { if (fs.existsSync(path.join(process.env.HOME, 'release'))) process.exit(0); };
              fs.watch(process.env.HOME, ready); ready();
            }
          };
          if (process.env.FIXTURE_STDIN === 'yes') {
            let value = ''; process.stdin.on('data', chunk => value += chunk); process.stdin.on('end', () => save(value));
          } else save(process.env.FIXTURE_VALUE);
        }
      \`, options, {
        FIXTURE_ACTION: action, FIXTURE_ACCOUNT: account, FIXTURE_VALUE: value ?? '',
        FIXTURE_STDIN: command === 'secret-tool' ? 'yes' : 'no',
        FIXTURE_BASE64: encoded ? 'yes' : 'no',
        FIXTURE_MISS: command === 'security' ? '44' : command === 'secret-tool' ? '1' : '2',
      });
    }
    return spawn(command, args, options);
  };
  syncBuiltinESMExports();
  const aesKey = process.env.SWITCHBOT_TOKEN_AES_KEY;
  const aesIv = process.env.SWITCHBOT_TOKEN_AES_IV;
  const token = '53424f54';
  const secret = '53454352';
  const encrypt = (hex) => {
    const cipher = createCipheriv('aes-128-cbc', aesKey, aesIv);
    return Buffer.concat([cipher.update(Buffer.from(hex, 'hex')), cipher.final()]).toString('hex');
  };
  axios.defaults.adapter = async config => {
    const { url, headers } = config;
    const accepted = (body) => ({ statusCode: 100, body });
    let data;
    if (url.endsWith('/scanlogin/qrcode')) {
      fs.appendFileSync(process.env.HOME + '/challenge-count', '1');
      if (mode === 'offline') throw new axios.AxiosError('fixture-private-network', 'ERR_NETWORK', config);
      if (mode === 'account-down') return { status: 200, data: { statusCode: 500, message: 'fixture-private-body' } };
      if (mode === 'no-scan') {
        writeFileSync(process.env.HOME + '/scan-requested', '');
        throw new Error('Unexpected QR request');
      }
      if (JSON.parse(config.data).serviceID !== 'switchbot') throw new Error('Wrong QR sign-in service');
      writeFileSync(process.env.HOME + '/mock-server-mode', mode ?? '');
      writeFileSync(process.env.HOME + '/mock-server-polls', '0');
      const qrContent = process.env.QR_TEST_CONTENT ?? 'https://example.test/scan/fixture';
      data = accepted({ qrContent, qrToken: 'fixture-private-qr-token', expiresIn: mode === 'expired' ? 1 : 30, pollInterval: 1 });
    }
    else if (url.endsWith('/scanlogin/status') && config.params?.qrToken === 'fixture-private-qr-token') {
      const savedMode = fs.existsSync(process.env.HOME + '/mock-server-mode')
        ? fs.readFileSync(process.env.HOME + '/mock-server-mode', 'utf8') : '';
      const statusMode = (mode && mode !== 'no-scan') ? mode : savedMode;
      const pollFile = process.env.HOME + '/mock-server-polls';
      const currentPolls = fs.existsSync(pollFile) ? Number(fs.readFileSync(pollFile, 'utf8')) || 0 : polls;
      polls = currentPolls + 1;
      try { writeFileSync(pollFile, String(polls)); } catch {}
      if (statusMode === 'poll-offline') throw new axios.AxiosError('fixture-private-qr-token', 'ETIMEDOUT', config);
      if (statusMode === 'scan-back') data = accepted({ status: fs.existsSync(process.env.HOME + '/resume-scan') ? 1 : 2 });
      else if (statusMode === 'cancelled') data = accepted({ status: 5 });
      else if (statusMode === 'scanned' && currentPolls === 0) data = accepted({ status: 2 });
      else if (['linked', 'agent-open-exit', 'viewer', 'unscanned-no-loopback', 'preview-denied'].includes(statusMode)) data = accepted({ status: 1 });
      else data = accepted({ status: 3, authCode: 'fixture-scan-code' });
    }
    else if (url.endsWith('/scanlogin/token')) {
      const { serviceID, authCode } = JSON.parse(config.data);
      if (serviceID !== 'switchbot' || authCode !== 'fixture-scan-code') throw new Error('Wrong scan grant');
      data = accepted({ accessToken: 'fixture-account-token' });
    }
    else if (url.endsWith('/merchant/v1/oauth/code') && headers.get('Authorization') === 'fixture-account-token') {
      const { clientId, scope } = JSON.parse(config.data);
      if (clientId !== ${JSON.stringify(OAUTH_CLIENT_ID)} || scope !== ${JSON.stringify(OAUTH_SCOPE)}) {
        throw new Error('Scan login must use the browser OAuth client and scope');
      }
      data = accepted({ code: 'fixture-merchant-code' });
    }
    else if (url.endsWith('/merchant/v1/oauth/token')) {
      if (mode === 'exchange-offline') throw new axios.AxiosError('fixture-private', 'ERR_NETWORK', config);
      const form = new URLSearchParams(config.data);
      const expected = mode === 'linked' ? 'fixture-browser-code' : 'fixture-merchant-code';
      if (form.get('code') !== expected || (mode === 'linked' && form.get('redirect_uri') !== callbackUrl)) {
        throw new Error('Unexpected OAuth grant');
      }
      data = { access_token: 'fixture-oauth-token' };
    }
    else if (url.endsWith('/user/userinfo') && headers.get('Authorization') === 'fixture-oauth-token') data = accepted({ botRegion: 'us' });
    else if (url.endsWith('/openapi/openUser/token') && headers.get('Authorization') === 'fixture-oauth-token') data = accepted({ token: encrypt(token), secretKey: encrypt(secret) });
    else if (url.endsWith('/v1.1/devices')) {
      if (mode === 'verify-offline') throw new axios.AxiosError('fixture-private', 'ETIMEDOUT', config);
      if (mode === 'no-scan') throw new axios.AxiosError('denied', 'ERR_BAD_REQUEST', config, {}, { status: 401, data: {} });
      const sign = createHmac('sha256', secret).update(token + headers.get('t') + headers.get('nonce')).digest('base64').toUpperCase();
      if (mode === 'interrupt-verify') process.emit('SIGINT');
      if (mode === 'verification' || headers.get('Authorization') !== token || headers.get('sign') !== sign) data = { statusCode: 190 };
      else data = accepted({ deviceList: [{ deviceId: 'SCANNED-DEVICE', deviceName: 'Scan fixture', deviceType: 'Bot' }], infraredRemoteList: [] });
    } else throw new Error('Unexpected fixture request: ' + url);
    return { status: 200, statusText: 'OK', data, headers: {}, config };
  };
`;

const setup = `${boundaries}
  process.argv = [process.execPath, process.cwd() + '/dist/index.js', ...process.argv.slice(1)];
  process.execArgv = [];
  // Detached login runs the real CLI entry point, with the same isolated HTTP/OS boundaries.
  if (process.env.QR_TEST_PRELOAD) {
    const preload = process.env.QR_TEST_PRELOAD.replace("'axios'", JSON.stringify(import.meta.resolve('axios')));
    process.execArgv = ['--import', 'data:text/javascript;base64,' + Buffer.from(preload).toString('base64')];
  }
  // Load the entry point only after installing the OS and HTTPS boundaries.
  if (mode === 'hang-cli') { setInterval(() => {}, 1000); await new Promise(() => {}); }
  await import('./dist/index.js');
`;

let home: string;
let config: string;
let urlFile: string;
const children: ChildProcess[] = [];
const clients: Client[] = [];
const trace: Array<{ command: string; pid?: number; started: number; elapsedMs: number; state: string }> = [];

function fixtureProcesses(): number[] {
  const live = new Set<number>();
  try {
    for (const line of readFileSync(join(home, 'fixture-processes.jsonl'), 'utf8').trim().split('\n')) {
      const { kind, pid } = JSON.parse(line);
      if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) continue;
      if (kind === 'start') live.add(pid); else if (kind === 'exit') live.delete(pid);
    }
  } catch { /* No process started, or a final event is still being appended. */ }
  return [...live];
}

async function stopFixtureProcess(pid: number): Promise<void> {
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    if (!alive()) return;
    try { process.kill(pid, signal); } catch { return; }
    const deadline = performance.now() + 1500;
    while (alive() && performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
  }
  if (alive()) throw new Error(`Fixture process ${pid} did not terminate`);
}

// Vitest reports matcher inputs, diffs and nested causes as well as messages.
// Keep the original assertions, but never hand their errors (or parser, URL or
// filesystem errors containing private input) to the reporter.
async function runPrivate(run: () => void | Promise<void>) {
  try {
    await run();
  } catch (error) {
    const kind = error instanceof Error && ['AssertionError', 'SyntaxError', 'TypeError'].includes(error.name)
      ? error.name : 'Error';
    const location = error instanceof Error && error.stack?.match(/[/\\]scan-login\.test\.ts:(\d+:\d+)\)?$/m)?.[1];
    throw new Error(`QR fixture ${kind}${location ? ` at scan-login.test.ts:${location}` : ''} (private details omitted)`);
  }
}

function qrTest(name: string, run: () => Promise<void>, timeout?: number) {
  it(name, () => runPrivate(run), timeout);
}
qrTest.each = <T>(cases: readonly T[]) =>
  (name: string, run: (row: T) => Promise<void>, timeout?: number) =>
    it.for(cases)(name, { timeout }, row => runPrivate(() => run(row)));

function startPhase(command: string, pid?: number) {
  const record = { command, pid, started: performance.now(), elapsedMs: 0, state: 'running' };
  trace.push(record);
  return record;
}

beforeEach(() => runPrivate(() => {
  trace.length = 0;
  home = mkdtempSync(join(tmpdir(), 'switchbot-scan-test-'));
  config = join(home, 'config.json');
  urlFile = join(home, 'private-page');
}));
afterEach(({ task }) => runPrivate(async () => {
  // onTestFailed runs after cleanup, when the worker ledger is already gone.
  const live = task.result?.state === 'fail' ? fixtureProcesses() : undefined;
  onTestFailed(() => {
    const commands = trace.map(({ command, pid, started, elapsedMs, state }) =>
      ({ command, pid, state, elapsedMs: elapsedMs || performance.now() - started }));
    console.error('QR fixture lifecycle:', JSON.stringify({ commands, liveFixturePids: live ?? fixtureProcesses() }));
  });
  await Promise.all(clients.splice(0).map(client => client.close()));
  const active = children.splice(0).filter(child => child.exitCode === null && child.signalCode === null && child.pid);
  await Promise.all(active.map(child => stopFixtureProcess(child.pid!)));
  // Detached QR workers and native helper fixtures are not direct children of
  // Vitest. Their private fixture ledger lets cleanup wait before removing HOME.
  await Promise.all(fixtureProcesses().map(stopFixtureProcess));
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}));

function processOptions(mode = '') {
  return {
    command: process.execPath,
    env: {
      HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, APPDATA: home, LOCALAPPDATA: home,
      SWITCHBOT_TOKEN: mode === 'env' ? 'env-token' : '', SWITCHBOT_SECRET: mode === 'env' ? 'env-secret' : '',
      SWITCHBOT_OAUTH_CLIENT_SECRET: 'fixture-client-secret',
      SWITCHBOT_TOKEN_AES_KEY: 'test-only-key123', SWITCHBOT_TOKEN_AES_IV: 'test-only-iv1234',
      QR_TEST_MODE: mode, QR_TEST_URL: urlFile,
      CODEX_THREAD_ID: '', CODEX_CI: '', CLAUDECODE: '', CLAUDE_CODE_ENTRYPOINT: '',
      GEMINI_CLI: '', OPENCODE: '', CURSOR_AGENT: '', ANTIGRAVITY_AGENT: '',
      WT_SESSION: '', WSL_DISTRO_NAME: '', WSL_INTEROP: '', SWITCHBOT_QR_COMPACT: '', SWITCHBOT_QR_MODE: '',
    },
  };
}

function cliArgs(...args: string[]) {
  const explicit = args.some(arg => /^--(profile|config)(=|$)/.test(arg));
  const target = explicit ? [] : ['--config', config];
  return ['--input-type=module', '--eval', setup, '--', ...target, '--no-quota', ...args];
}

interface CliResult {
  code: number | null;
  out: string;
  err: string;
}

function hasAgentEnv(env: NodeJS.ProcessEnv): boolean {
  return !!(env.CODEX_THREAD_ID || env.CODEX_CI === '1' || env.CLAUDECODE === '1' ||
    env.CLAUDE_CODE_ENTRYPOINT || env.GEMINI_CLI === '1' || env.OPENCODE === '1' ||
    env.CURSOR_AGENT === '1' || env.ANTIGRAVITY_AGENT === '1');
}

function cli(args: string[], mode = '', timeoutMs = 8_000, environment?: NodeJS.ProcessEnv) {
  const env: NodeJS.ProcessEnv = { ...process.env, ...processOptions(mode).env, ...environment };
  if (hasAgentEnv(env) || args.some(arg => (arg === '--agent' && args.includes('login')) || arg === '--no-wait' || arg === '--here' || arg.startsWith('--output'))) env.QR_TEST_PRELOAD = boundaries;
  // Ordinary captured commands must not inherit the developer's controlling
  // terminal. Tests for shared terminals allocate their own PTY below.
  const child = spawn(process.execPath, cliArgs(...args), { env, detached: process.platform === 'linux' && hasAgentEnv(env) });
  children.push(child);
  const command = args.includes('qr') ? 'auth qr ' + (['--status', '--confirm', '--cancel', '--no-wait'].find(flag => args.includes(flag)) ?? 'start')
    : ['install', 'reset', 'devices', 'config', 'mcp'].find(name => args.includes(name)) ?? 'cli';
  const record = startPhase(command, child.pid);
  let out = '';
  let err = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { err += chunk; });
  return new Promise<CliResult>((resolve, reject) => {
    const timeout = setTimeout(() => { record.state = 'timed_out'; child.kill('SIGKILL'); }, timeoutMs);
    child.once('error', () => {
      clearTimeout(timeout);
      record.state = 'spawn_error';
      reject(new Error(`QR fixture command ${command} failed to spawn`));
    });
    child.once('close', code => {
      clearTimeout(timeout);
      record.elapsedMs = performance.now() - record.started;
      if (record.state === 'spawn_error') return;
      if (record.state === 'timed_out') reject(new Error(`QR fixture command ${command} (pid ${child.pid}) timed out after ${timeoutMs}ms`));
      else { record.state = `exit_${code}`; resolve({ code, out, err }); }
    });
  });
}

// util-linux script supplies an actual controlling terminal, including readline's raw mode.
function terminal(
  flag: '--ascii' | '--browser' | '' = '', mode = '', profile = 'work',
  placement: 'before' | 'after' | 'equals' = 'before', extraFlags = '',
  action: 'auth qr' | 'auth login' | 'config set-token' = 'auth qr',
) {
  const profileArg = !profile ? '' : placement === 'equals' ? '--profile="$PROFILE"' : '--profile "$PROFILE"';
  const configArg = mode !== 'config' ? '' : placement === 'equals' ? '--config="$QR_CONFIG"' : '--config "$QR_CONFIG"';
  const command = action + ' ${FLAG:+"$FLAG"}';
  const args = placement === 'before' ? `${profileArg} ${configArg} ${command}` : `${command} ${profileArg} ${configArg}`;
  const child = spawn('/usr/bin/script', ['-qefc',
    'stty rows "$ROWS" cols 80; exec "$NODE" --input-type=module --eval "$SETUP" -- --no-quota ' + args + ' ' + extraFlags,
    '/dev/null',
  ], {
    env: {
      ...process.env, ...processOptions(mode).env, TERM: mode === 'dumb' ? 'dumb' : 'xterm-256color',
      NODE: process.execPath, SETUP: setup, FLAG: flag, ROWS: mode === 'small' ? '10' : '24',
      PROFILE: profile, QR_CONFIG: mode === 'config' ? config : '',
      ...(extraFlags.includes('--output') && { QR_TEST_PRELOAD: boundaries }),
    },
  });
  children.push(child);
  let text = '';
  child.stdout.on('data', chunk => { text += chunk; });
  child.stderr.on('data', chunk => { text += chunk; });
  const record = startPhase(`${action} terminal`, child.pid);
  const done = once(child, 'close').then(([code]) => {
    record.elapsedMs = performance.now() - record.started;
    record.state = `exit_${code}`;
    return code;
  }, () => {
    record.state = 'spawn_error';
    throw new Error('QR fixture terminal failed to spawn');
  });
  return {
    done, output: () => text,
    async link(timeout = 4_000) {
      const url = /http:\/\/127\.0\.0\.1:\d+\/[\w-]+/;
      await vi.waitFor(() => expect(text).toMatch(url), { timeout });
      return text.match(url)![0];
    },
    async oauthLink() {
      const pattern = /\x1b]8;;(https:\/\/sp\.oauth\.switchbot\.net\/login\?[^\x1b]+)\x1b\\([^\x1b]+)\x1b]8;;/;
      await vi.waitFor(() => expect(text).toMatch(pattern), { timeout: 5_000 });
      const [, target, visible] = text.match(pattern)!;
      expect(visible).toBe(target);
      return new URL(visible);
    },
    async answer(value: string, question = /Press Enter to authorize|Replace existing credentials/) {
      await vi.waitFor(() => expect(text).toMatch(question), { timeout: 6_000 });
      child.stdin.write(value + '\n');
    },
    interrupt() { child.stdin.write('\x03'); },
  };
}

async function localClient(args: string[] = [], mode = '') {
  const transport = new StdioClientTransport({ ...processOptions(mode), args: cliArgs('mcp', 'serve', '--local-auth', ...args), stderr: 'pipe' });
  const client = new Client({ name: 'scan-login-test', version: '1.0.0' });
  clients.push(client);
  const record = startPhase('mcp');
  await client.connect(transport);
  record.pid = transport.pid ?? undefined;
  return client;
}

function loginAction(client: Client, action: 'start' | 'status' | 'confirm' | 'cancel' | 'show', sessionId?: string) {
  return client.callTool({ name: 'auth_login', arguments: { action, sessionId } });
}

function oauthCallback(link: string) {
  const url = new URL(link);
  expect(url.origin + url.pathname).toBe('https://sp.oauth.switchbot.net/login');
  expect(url.searchParams.get('client_id')).toBe(OAUTH_CLIENT_ID);
  expect(url.searchParams.get('scope')).toBe(OAUTH_SCOPE);
  expect(url.searchParams.get('response_type')).toBe('code');
  const callback = new URL(url.searchParams.get('redirect_uri')!);
  expect(callback.href).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
  const state = url.searchParams.get('state')!;
  expect(state).toMatch(/^[a-f0-9]{64}$/);
  callback.searchParams.set('state', state);
  callback.searchParams.set('code', 'fixture-browser-code');
  return callback;
}

async function privatePage() {
  await vi.waitFor(() => expect(existsSync(urlFile)).toBe(true), { timeout: 5_000 });
  return readFileSync(urlFile, 'utf8');
}

async function confirm(page: string, check?: (html: string) => void) {
  let origin = new URL(page).origin;
  await vi.waitFor(async () => {
    const response = await fetch(page);
    const html = await response.text();
    expect(html).toContain('Authorize SwitchBot OpenAPI access');
    check?.(html);
    // Match browser form submissions: no-referrer serializes a POST Origin as null.
    if (response.headers.get('Referrer-Policy') === 'no-referrer') origin = 'null';
  }, { timeout: 4_000 });
  return fetch(`${page}/confirm`, { method: 'POST', headers: { Origin: origin } });
}

describe('trusted agent QR login', () => {
  const qr = (...args: string[]) => cli(['--json', 'auth', 'qr', ...args]);

  async function background(mode: string, ...flags: string[]) {
    const result = await cli(['--json', 'auth', 'qr', '--no-wait', ...flags], mode);
    return privateStart(result);
  }

  function privateStart(result: CliResult) {
    expect(result.code).toBe(0);
    expect(result.out + result.err).not.toMatch(/fixture-private|fixture-scan|53424f54|53454352|example\.test/);
    expect(result.out + result.err).not.toContain(home);
    expect(existsSync(urlFile)).toBe(false);
    expect(readFileSync(join(home, 'fixture-platform'), 'utf8')).toBe(process.platform);
    const data = JSON.parse(result.out).data;
    expect(data).toMatchObject({ state: 'waiting_scan', sessionId: expect.any(String), expiresAt: expect.any(String) });
    return data;
  }

  async function waitForState(id: string, state: string, ...target: string[]) {
    return vi.waitFor(async () => {
      const result = await qr('--status', id, ...target);
      expect(result.code).toBe(0);
      expect(result.out).not.toMatch(/file_path|\.png|qrPng|qrText|[█▀▄]|verificationUrl|fixture-|sp\.oauth|127\.0\.0\.1/);
      const data = JSON.parse(result.out).data;
      expect(data).toMatchObject({ sessionId: id, state });
      return data;
    }, { timeout: 6_000, interval: 150 });
  }

  qrTest.each([
    ['--agent'], ['--agent', '--no-open', '--json'], ['--agent', '--method', 'browser', '--json'],
    ['--agent', '--timeout', '120', '--json'], ['--output', 'qr.png', '--json'],
    ['--browser', '--json'], ['--agent', '--browser', '--output', 'qr.png', '--json'],
    ...['--json', '--browser', '--timings', '--output=qr.png'].map(flag => ['--agent', '--format', 'markdown', flag]),
  ])('rejects conflicting agent login flags before sign-in (case %#)', async flags => {
    const result = await cli(['auth', 'login', ...flags], 'no-loopback');
    expect(result.code).toBe(2);
    expect(result.out + result.err).toMatch(/--agent/);
    expect(existsSync(urlFile)).toBe(false);
  });

  const localCodex = {
    CODEX_THREAD_ID: 'local-test-thread', DISPLAY: ':99', TERM: 'xterm-256color',
    SSH_CONNECTION: '', SSH_CLIENT: '', SSH_TTY: '', CI: '',
    WT_SESSION: '', WSL_INTEROP: '', KITTY_WINDOW_ID: '', WEZTERM_EXECUTABLE: '', WEZTERM_VERSION: '', TERM_PROGRAM: '',
    TMUX: '', TMUX_PANE: '', STY: '', ZELLIJ: '', ZELLIJ_SESSION_NAME: '', MOSH_IP: '',
  };

  // Read both halves of each character independently, including the white border.
  function expectChatQr(text: string, payload = 'https://example.test/scan/fixture') {
    const { modules } = QRCode.create(payload, { errorCorrectionLevel: 'L' });
    const width = modules.size + 8;
    const rows = text.split('\n');
    expect(rows).toHaveLength(Math.ceil(width / 2));
    for (const row of rows) expect(row).toMatch(new RegExp(`^[█▀▄ ]{${width}}$`));
    for (let y = 0; y < rows.length * 2; y++) {
      const dark = y % 2 ? ' ▀' : ' ▄';
      for (let x = 0; x < width; x++) {
        const inside = y >= 4 && x >= 4 && y < width - 4 && x < width - 4;
        expect(dark.includes(rows[y >> 1][x])).toBe(inside && !!modules.get(y - 4, x - 4));
      }
    }
  }

  function expectCompactQr(text: string, payload: string) {
    const side = QRCode.create(payload, { errorCorrectionLevel: 'L' }).modules.size + 8;
    const width = Math.ceil(side / 2);
    const rows = text.split('\n');
    expect(rows).toHaveLength(Math.ceil(side / 4));
    expect(rows[0]).toBe('█'.repeat(width));
    expect(rows.at(-1)).toBe(rows[0]);
    for (const row of rows) {
      expect([...row]).toHaveLength(width);
      expect(row).toMatch(/^██.*██$/u);
    }
    // First four rows of the upper-left finder, including the white separator:
    // light octants 468, 34, 3468, then the right half. Check orientation and polarity.
    expect(rows[1].slice(2)).toMatch(/^\u{1cd96}\u{1cd06}\u{1cd99}▐/u);
    // The final column of the finder ends halfway through a cell; never clip the last row.
    expect([...rows.at(-2)!][5]).toBe('\u{1cde5}');
  }

  function directQr(result: CliResult) {
    expect(result.code).toBe(0);
    // Standard blocks have two completely white rows at each edge.
    return result.out.match(/^█.+(?:\n█.+)*/m)![0];
  }

  const windowsTerminal = { ...localCodex, WT_SESSION: 'windows-terminal', CI: '1' };
  const windowsImage = { ...windowsTerminal, SWITCHBOT_QR_MODE: 'image' };
  const compactWindowsTerminal = { ...windowsTerminal, SWITCHBOT_QR_COMPACT: '1' };
  const codexPngTerminal = process.platform === 'win32'
    ? { ...localCodex, TERM: 'xterm-kitty', KITTY_WINDOW_ID: '1' }
    : localCodex;

  function localPreview(result: CliResult) {
    expect(result.code).toBe(0);
    expect(result.out + result.err).not.toMatch(/!\[|file:\/\/|qrMarkdown|qrPng|qrText|[█▀▄]|https?:|iVBOR|fixture-private|verificationUrl|--browser/);
    const { data } = JSON.parse(result.out);
    expect(data).toMatchObject({
      state: 'waiting_scan', nextAction: 'present_qr', presentation: { kind: 'local_png' },
      hint: expect.stringMatching(/file_path.*inline.*--show <sessionId> --ascii/),
      agentInstructions: expect.stringMatching(/data\.hint.*End this turn without polling.*--status.*--cancel/),
    });
    const path = data.file_path;
    expect(path.startsWith(join(home, '.switchbot', 'qr-sessions'))).toBe(true);
    expect(path).not.toContain(data.sessionId);
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
    const png = readFileSync(path);
    expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    expect(png.readUInt32BE(16)).toBe(256);
    expect(png.readUInt32BE(20)).toBe(256);
    expect(existsSync(urlFile)).toBe(false);
    expect(existsSync(join(home, 'terminal-launch'))).toBe(false);
    return data;
  }

  describe('Codex inline image', () => {
    const imageTerminal = { ...localCodex, TERM: 'xterm-kitty', KITTY_WINDOW_ID: '1', CI: '1' };

    qrTest.each([
      { ...localCodex, TERM: 'dumb', DISPLAY: '', CODEX_CI: '1' },
      { ...localCodex, TERM: '', DISPLAY: '' },
      { ...imageTerminal, SWITCHBOT_QR_MODE: 'text' },
      { ...localCodex, SSH_CONNECTION: 'remote', SWITCHBOT_QR_MODE: 'image' },
      { ...windowsTerminal, SWITCHBOT_QR_COMPACT: '0' },
    ])('selects standard text for Codex JSON without a usable preview (case %#)', async env => {
      const data = privateStart(await cli(['auth', 'login', '--agent', '--json'], 'linked', 8_000, env));
      try {
        expect(data.presentation.kind).toBe('inline_text');
        expect(data.file_path).toBeUndefined();
        expectChatQr(data.qrText);
      } finally {
        await qr('--cancel', data.sessionId);
      }
    }, 12_000);

    qrTest('falls back to compact text if an opt-in compact Windows Terminal PNG cannot be saved', async () => {
      const payload = 'https://example.test/q/' + 'a'.repeat(62);
      const start = await cli(['auth', 'login', '--agent', '--json'], 'preview-denied', 8_000,
        { ...windowsImage, SWITCHBOT_QR_COMPACT: '1', QR_TEST_CONTENT: payload });
      const data = privateStart(start);
      expect(data.presentation.kind).toBe('inline_text');
      expect(start.out).not.toMatch(/file_path|\.png|qrMarkdown|verificationUrl/);
      // The image worker survived the preview failure and can still reopen a viewer.
      const summary = await cli(['agent-bootstrap', '--sections', 'auth']);
      expect(JSON.parse(summary.out).data.auth.redisplayModes).toEqual(['ascii', 'browser']);
      expect((await qr('--show', data.sessionId, '--ascii')).code).toBe(0);
      expectCompactQr(data.qrText, payload);
      expect((await qr('--cancel', data.sessionId)).code).toBe(0);
    }, 10_000);

    qrTest('returns compact text on opt-in for Windows Terminal JSON login and allows standard --ascii redisplay', async () => {
      const payload = 'https://example.test/q/' + 'a'.repeat(62);
      const start = await cli(['auth', 'login', '--agent', '--json'], 'linked', 8_000,
        { ...compactWindowsTerminal, QR_TEST_CONTENT: payload });
      const data = privateStart(start);
      expect(data.presentation.kind).toBe('inline_text');
      expect(start.out).not.toMatch(/file_path|\.png|qrMarkdown|verificationUrl/);
      expectCompactQr(data.qrText, payload);
      const standard = await cli(['auth', 'qr', '--show', data.sessionId, '--ascii'], 'linked', 8_000, compactWindowsTerminal);
      expect(standard.code).toBe(0);
      expectChatQr(standard.out.match(/^```text\n([^`]+)\n```$/m)![1], payload);
      expect(readFileSync(join(home, 'challenge-count'), 'utf8')).toBe('1');
      expect((await qr('--cancel', data.sessionId)).code).toBe(0);
    }, 10_000);

    qrTest.each(['scan-back', 'expired'])('denies standard QR fallback after %s', async mode => {
      const result = await cli(['auth', 'login', '--agent', '--format', 'markdown'], mode, 8_000,
        { ...windowsTerminal, TERM_PROGRAM: 'WindowsTerminal' });
      expect(result.code).toBe(0);
      expectChatQr(result.out.match(/^```text\n([^`]+)\n```$/m)![1], 'https://example.test/scan/fixture');
      const id = result.out.match(/sessionId=([a-f0-9-]{36})/)![1];
      await waitForState(id, mode === 'expired' ? 'expired' : 'waiting_app');
      const denied = await qr('--show', id, '--ascii');
      expect(denied.code).toBe(1);
      expect(denied.out).not.toMatch(/qrText|[█▀▄]/);
      if (mode !== 'expired') expect((await qr('--cancel', id)).code).toBe(0);
      expect(existsSync(config)).toBe(false);
    }, 10_000);

    qrTest.each([
      { env: windowsTerminal, compact: false },
      { env: compactWindowsTerminal, compact: true },
      { env: { ...compactWindowsTerminal, TERM: 'dumb', CODEX_CI: '1' }, compact: true },
      { env: { ...compactWindowsTerminal, TMUX: 'multiplexer' }, compact: false },
      { env: { ...localCodex, WSL_INTEROP: 'wsl' }, compact: false },
    ])('delivers a complete QR rather than an image label for a Windows or WSL device task (case %#)', async ({ env, compact }) => {
      const blocked = await cli(['--no-cache', 'devices', 'list', '--json'], 'no-scan', 8_000, env);
      const { recovery, hint } = JSON.parse(blocked.out).error;
      expect(hint).toMatch(/--agent --format markdown.*code block/);
      expect(hint).not.toMatch(/file_path|--browser/);
      const bootstrap = await cli(['agent-bootstrap', '--sections', 'auth'], 'no-scan', 8_000, env);
      expect(JSON.parse(bootstrap.out).data.auth).toMatchObject({
        presentation: 'terminal_or_text', agentCommand: recovery.agentCommand,
      });
      const payload = 'https://example.test/q/' + 'a'.repeat(62);
      const start = await cli(recovery.agentCommand, 'linked', 8_000, { ...env, QR_TEST_CONTENT: payload });
      expect(start.code).toBe(0);
      expect(start.out + start.err).not.toMatch(/!\[|file_path|\.png|https?:|verificationUrl|fixture-|--browser/);
      expect(start.out).toContain('Ctrl+T');
      const text = start.out.match(/^```text\n([^`]+)\n```$/m)![1];
      if (compact) expectCompactQr(text, payload);
      else expectChatQr(text, payload);
      const id = start.out.match(/sessionId=([a-f0-9-]{36})/)![1];
      expectChatQr(JSON.parse((await qr('--show', id, '--ascii')).out).data.qrText, payload);
      expect(readFileSync(join(home, 'challenge-count'), 'utf8')).toBe('1');
      expect(existsSync(urlFile)).toBe(false);
      expect(existsSync(join(home, 'terminal-launch'))).toBe(false);
      expect((await qr('--cancel', id)).code).toBe(0);
    }, 12_000);

    qrTest.each([
      { name: 'Claude Code', env: { CLAUDECODE: '1', WT_SESSION: 'windows-terminal' } },
      { name: 'Gemini CLI', env: { GEMINI_CLI: '1', WSL_DISTRO_NAME: 'Ubuntu' } },
      { name: 'Cursor Agent', env: { CURSOR_AGENT: '1' } },
      { name: 'OpenCode', env: { OPENCODE: '1' } },
      { name: 'Antigravity', env: { ANTIGRAVITY_AGENT: '1', WSL_INTEROP: 'wsl' } },
    ])('defaults $name on WSL/Windows to non-blocking standard text QR without opening a browser', async ({ env }) => {
      const blocked = await cli(['--no-cache', 'devices', 'list', '--json'], 'no-scan', 8_000, env);
      const { recovery, hint } = JSON.parse(blocked.out).error;
      expect(recovery).toMatchObject({
        reason: 'AUTH_REQUIRED', action: 'start_private_qr',
        agentCommand: ['auth', 'login', '--agent', '--format', 'markdown'],
      });
      expect(hint).toMatch(/auth login --agent --format markdown.*non-destructive/);

      const bootstrap = await cli(['agent-bootstrap', '--sections', 'auth'], 'no-scan', 8_000, env);
      expect(JSON.parse(bootstrap.out).data.auth).toMatchObject({
        presentation: 'terminal_or_text', agentCommand: recovery.agentCommand,
      });

      const direct = await cli(['auth', 'login'], 'linked', 8_000, env);
      expect(direct.code).toBe(0);
      expect(direct.out + direct.err).not.toMatch(/!\[|file_path|\.png|https?:|verificationUrl|iVBOR|Ctrl\+T/);
      expectChatQr(direct.out.match(/^```text\n([^`]+)\n```$/m)![1]);
      const id = direct.out.match(/sessionId=([a-f0-9-]{36})/)![1];
      expect(existsSync(urlFile)).toBe(false);
      expect((await qr('--cancel', id)).code).toBe(0);

      const jsonStart = await cli(['auth', 'login', '--agent', '--json'], 'linked', 8_000, env);
      const data = privateStart(jsonStart);
      expect(data.presentation.kind).toBe('inline_text');
      expect(data.qrPng).toBeUndefined();
      expect(data.file_path).toBeUndefined();
      expectChatQr(data.qrText);
      expect(existsSync(urlFile)).toBe(false);
      expect((await qr('--cancel', data.sessionId)).code).toBe(0);
    }, 15_000);

    qrTest.each([
      imageTerminal, { ...imageTerminal, WT_SESSION: 'inherited', WSL_INTEROP: 'wsl' },
    ])('lets the local client present a private PNG and fall back to the same live QR (case %#)', async env => {
      const blocked = await cli(['--no-cache', 'devices', 'list', '--json'], 'no-scan', 8_000, env);
      const { recovery, hint } = JSON.parse(blocked.out).error;
      expect(hint).toMatch(/--agent --json.*file_path/);
      const payload = 'https://example.test/q/' + 'a'.repeat(62);
      const start = await cli(recovery.agentCommand, 'linked', 8_000, { ...env, QR_TEST_CONTENT: payload });
      const { sessionId: id, file_path: path } = localPreview(start);
      const status = await waitForState(id, 'waiting_scan');
      expect(status.agentInstructions).toContain('--show <sessionId> --ascii');
      const text = await cli(['auth', 'qr', '--show', id, '--ascii'], 'linked', 8_000, env);
      expect(text.code).toBe(0);
      expectChatQr(text.out.match(/^```text\n([^`]+)\n```$/m)![1], payload);
      expect(readFileSync(join(home, 'challenge-count'), 'utf8')).toBe('1');
      expect(existsSync(urlFile)).toBe(false);
      expect((await qr('--cancel', id)).code).toBe(0);
      expect(existsSync(path)).toBe(false);
      expect((await qr('--show', id, '--ascii')).code).toBe(1);
      expect(existsSync(config)).toBe(false);
    }, 12_000);

    qrTest.each(['expired', 'scan-back', 'no-loopback'])('removes the image and refuses text after %s', async mode => {
      const data = localPreview(await cli(['auth', 'qr', '--no-wait', '--json'], mode, 8_000, windowsImage));
      await waitForState(data.sessionId, mode === 'expired' ? 'expired' : mode === 'scan-back' ? 'waiting_app' : 'awaiting_confirmation');
      expect(existsSync(data.file_path)).toBe(false);
      expect((await qr('--show', data.sessionId, '--ascii')).code).toBe(1);
      if (mode !== 'expired') expect((await qr('--cancel', data.sessionId)).code).toBe(0);
      expect(existsSync(config)).toBe(false);
    }, 10_000);

    qrTest.each([
      { mode: 'preview-denied', env: imageTerminal },
      { mode: 'preview-denied', env: { ...imageTerminal, TMUX: 'multiplexer' } },
      { mode: 'linked', env: { ...imageTerminal, SSH_TTY: 'remote' } },
      { mode: 'preview-denied', env: { ...windowsTerminal, TERM_PROGRAM: 'vscode' } },
      { mode: 'preview-denied', env: { ...windowsTerminal, SWITCHBOT_QR_COMPACT: '0' } },
      { mode: 'preview-denied', env: { ...windowsTerminal, TMUX: 'multiplexer' } },
      { mode: 'linked', env: { ...windowsTerminal, SSH_CONNECTION: 'remote' } },
      { mode: 'preview-denied', env: { ...localCodex, TERM: 'xterm-sixel' } },
    ])('keeps one scannable code when local previews are unavailable (case %#)', async ({ mode, env }) => {
      const data = privateStart(await cli(['auth', 'login', '--agent', '--json'], mode, 8_000, env));
      expect(data.presentation.kind).toBe('inline_text');
      expect(data.file_path).toBeUndefined();
      expectChatQr(data.qrText);
      expect(readFileSync(join(home, 'challenge-count'), 'utf8')).toBe('1');
      expect((await qr('--cancel', data.sessionId)).code).toBe(0);
    }, 10_000);

    qrTest.each([['qr'], ['login'], ['qr', '--json'], ['login', '--json']])(
      'keeps implicit Windows Terminal sign-in scannable with standard blocks without opening a window (case %#)', async flags => {
        const start = await cli(['auth', ...flags], 'linked', 8_000, windowsTerminal);
        expect(start.code).toBe(0);
        expect(start.out + start.err).not.toMatch(/file_path|\.png|verificationUrl|https?:|qrPng|iVBOR/);
        const data = flags.includes('--json') ? privateStart(start) : undefined;
        expectChatQr(data?.qrText ?? start.out.match(/^```text\n([^`]+)\n```$/m)![1], 'https://example.test/scan/fixture');
        const id = data?.sessionId ?? start.out.match(/sessionId=([a-f0-9-]{36})/)![1];
        expect(existsSync(urlFile)).toBe(false);
        expect(existsSync(join(home, 'terminal-launch'))).toBe(false);
        expect((await qr('--cancel', id)).code).toBe(0);
      }, 10_000);

    qrTest('shows the original login in Codex shell mode and cleans up reply handoff files', async () => {
      const payload = 'https://example.test/q/' + 'a'.repeat(62);
      const start = await cli(['--profile', 'work', 'auth', 'login', '--agent', '--format', 'markdown'], 'linked', 8_000,
        { ...compactWindowsTerminal, QR_TEST_CONTENT: payload });
      const id = start.out.match(/sessionId=([a-f0-9-]{36})/)![1];
      expect(start.out).toContain('!switchbot --profile work auth qr --here');
      const here = (...flags: string[]) => cli(['--profile', 'work', 'auth', 'qr', '--here', ...flags], 'no-scan', 8_000, compactWindowsTerminal);
      const direct = await here();
      expect(direct.out + direct.err).not.toMatch(/```|https?:|\.png|sessionId|Agent only|--confirm|fixture-/);
      expect(direct.out).not.toContain(id);
      expect(direct.out).toContain('profile "work"');
      const frame = directQr(direct);
      expectCompactQr(frame, payload);
      expect(frame).toBe(start.out.match(/^```text\n([^`]+)\n```$/m)![1]);
      expectChatQr(directQr(await here('--ascii')), payload);
      const sessionsRoot = join(home, '.switchbot', 'qr-sessions');
      const replyFiles = readdirSync(sessionsRoot).flatMap(dir =>
        readdirSync(join(sessionsRoot, dir)).filter(name => name.endsWith('.reply')));
      expect(replyFiles).toEqual([]);
      await waitForState(id, 'waiting_scan', '--profile', 'work');
      expect(readFileSync(join(home, 'challenge-count'), 'utf8')).toBe('1');
      expect(existsSync(urlFile)).toBe(false);
      expect(existsSync(join(home, 'terminal-launch'))).toBe(false);
      expect((await qr('--cancel', id, '--profile', 'work')).code).toBe(0);
    }, 12_000);

    qrTest('starts a direct QR after expiry and never shows it again after phone approval', async () => {
      const expired = await cli(['auth', 'qr', '--here'], 'expired', 8_000, windowsTerminal);
      expectChatQr(directQr(expired), 'https://example.test/scan/fixture');
      const first = JSON.parse((await qr('--status')).out).data.sessionId;
      await waitForState(first, 'expired');
      const fresh = await cli(['auth', 'qr', '--here', '--ascii'], 'scanned', 8_000, compactWindowsTerminal);
      expectChatQr(directQr(fresh));
      const second = JSON.parse((await qr('--status')).out).data.sessionId;
      expect(second).not.toBe(first);
      await waitForState(second, 'awaiting_confirmation');
      const after = await cli(['auth', 'qr', '--here'], 'no-scan', 8_000, windowsTerminal);
      expect(after.out).toContain('awaiting_confirmation');
      expect(after.out + after.err).not.toMatch(/[█▀▄]|https?:|sessionId|fixture-/);
      expect(existsSync(config)).toBe(false);
      expect(readFileSync(join(home, 'challenge-count'), 'utf8')).toBe('11');
      expect((await qr('--cancel', second)).code).toBe(0);
    }, 15_000);

    qrTest.each([['--browser'], ['--status'], ['--no-wait'], ['--output', 'qr.png'], ['--json'], ['--dry-run']])(
      'does not start a QR for conflicting --here options (case %#)', async flags => {
        const result = await cli(['auth', 'qr', '--here', ...flags], 'no-scan', 8_000, windowsTerminal);
        expect(result.code).toBe(2);
        expect(result.out + result.err).toContain(flags.includes('--dry-run') ? '--dry-run' : '--here');
        expect(existsSync(join(home, 'challenge-count'))).toBe(false);
      });

    qrTest('does not let a stale connected receipt block --here after external file credential removal', async () => {
      const first = await background('no-loopback');
      await waitForState(first.sessionId, 'awaiting_confirmation');
      expect((await qr('--confirm', first.sessionId)).code).toBe(0);
      const existing = await cli(['auth', 'qr', '--here'], 'no-scan', 8_000, windowsTerminal);
      expect(existing.out).toContain('connected:');
      writeFileSync(config, '{}');
      await waitForState(first.sessionId, 'changed');
      const fresh = await cli(['auth', 'qr', '--here'], 'linked', 8_000, windowsTerminal);
      expectChatQr(directQr(fresh), 'https://example.test/scan/fixture');
      const current = JSON.parse((await qr('--status')).out).data;
      expect(current.sessionId).not.toBe(first.sessionId);
      expect(current.state).toBe('waiting_scan');
      expect(readFileSync(join(home, 'challenge-count'), 'utf8')).toBe('11');
      expect((await qr('--cancel', current.sessionId)).code).toBe(0);
    }, 12_000);

    qrTest('honors an explicit local PNG request on Windows Terminal', async () => {
      const data = localPreview(await cli(['auth', 'login', '--agent', '--json'], 'linked', 8_000, windowsImage));
      expect((await qr('--cancel', data.sessionId)).code).toBe(0);
      expect(existsSync(data.file_path)).toBe(false);
    });

    qrTest('returns stateless inline text for JSON login on Windows Terminal instead of an unscannable PNG label', async () => {
      const data = privateStart(await cli(['auth', 'login', '--agent', '--json'], 'linked', 8_000, windowsTerminal));
      expect(data.presentation.kind).toBe('inline_text');
      expect(data.file_path).toBeUndefined();
      expectChatQr(data.qrText);
      expect(fixtureProcesses()).toEqual([]);
      expect((await qr('--cancel', data.sessionId)).code).toBe(0);
    });

    qrTest('completes a full stateless text QR login with zero background workers running', async () => {
      const payload = 'https://example.test/q/' + 's'.repeat(60);
      const start = await cli(['auth', 'login', '--agent', '--format', 'markdown'], 'scanned', 8_000,
        { ...windowsTerminal, QR_TEST_CONTENT: payload });
      expect(start.code).toBe(0);
      expectChatQr(start.out.match(/^```text\n([^`]+)\n```$/m)![1], payload);
      const id = start.out.match(/sessionId=([a-f0-9-]{36})/)![1];
      // Stateless text QR must not leave any detached worker process behind
      // so sandboxed shells (bwrap / Windows Job Objects) cannot kill sign-in.
      expect(fixtureProcesses()).toEqual([]);
      const sessionsRoot = join(home, '.switchbot', 'qr-sessions');
      const statusText = readdirSync(sessionsRoot)
        .filter(name => !name.endsWith('.lock'))
        .map(dir => readFileSync(join(sessionsRoot, dir, 'status.json'), 'utf8'))
        .join('\n');
      expect(statusText).not.toMatch(/fixture-private-qr-token|example\.test|fixture-scan-code/);

      const pending = await waitForState(id, 'awaiting_confirmation');
      expect(pending.approvalMethod).toBe('app');
      expect(pending.nextAction).toBe('request_save_consent');
      expect((await qr('--show', id, '--ascii')).code).toBe(1);
      expect(existsSync(config)).toBe(false);

      const done = await qr('--confirm', id);
      expect(done.code).toBe(0);
      expect(JSON.parse(done.out).data).toMatchObject({ state: 'connected', target: 'config', nextAction: 'revalidate_original_task' });
      expect(JSON.parse(readFileSync(config, 'utf8')).token).toBe('53424f54');
      const leftovers = readdirSync(sessionsRoot).flatMap(entry =>
        entry.endsWith('.lock') ? [entry] : readdirSync(join(sessionsRoot, entry)).filter(f => f.endsWith('.session')));
      expect(leftovers).toEqual([]);
      expect(fixtureProcesses()).toEqual([]);
    }, 12_000);

    qrTest('detects a terminated background QR worker immediately and recovers without waiting for lock expiry', async () => {
      const png = join(home, 'worker-killed.png');
      const start = await background('linked', '--output', png);
      const id = start.sessionId;
      const live = fixtureProcesses();
      expect(live.length).toBeGreaterThan(0);
      for (const pid of live) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* Already exited. */ }
      }
      await vi.waitFor(() => {
        for (const pid of live) {
          expect(() => process.kill(pid, 0)).toThrow();
        }
      }, { timeout: 2_000 });
      const status = await qr('--status', id);
      expect(status.code).toBe(1);
      expect(JSON.parse(status.out).error).toMatchObject({
        kind: 'runtime',
        message: expect.stringMatching(/ended unexpectedly.*auth qr --ascii/i),
        recovery: { reason: 'AUTH_DISPLAY_UNAVAILABLE', action: 'use_private_terminal' },
      });

      // Cancelling a dead worker clears its stale lock instead of throwing.
      const cancelled = await qr('--cancel', id);
      expect(cancelled.code).toBe(0);
      expect(JSON.parse(cancelled.out).data).toMatchObject({ state: 'cancelled', sessionId: id });

      // Starting a fresh stateless text QR after a killed worker must also succeed immediately.
      const png2 = join(home, 'worker-killed-2.png');
      await background('linked', '--output', png2);
      const live2 = fixtureProcesses();
      expect(live2.length).toBeGreaterThan(0);
      for (const pid of live2) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* Already exited. */ }
      }
      await vi.waitFor(() => {
        for (const pid of live2) {
          expect(() => process.kill(pid, 0)).toThrow();
        }
      }, { timeout: 2_000 });
      const recovered = await cli(['auth', 'login', '--agent', '--format', 'markdown'], 'linked', 8_000, windowsTerminal);
      expect(recovered.code).toBe(0);
      expectChatQr(recovered.out.match(/^```text\n([^`]+)\n```$/m)![1]);
      const newId = recovered.out.match(/sessionId=([a-f0-9-]{36})/)![1];
      expect((await qr('--cancel', newId)).code).toBe(0);

      // auth qr --here also recovers cleanly after a killed worker instead of throwing.
      const png3 = join(home, 'worker-killed-3.png');
      await background('linked', '--output', png3);
      const live3 = fixtureProcesses();
      expect(live3.length).toBeGreaterThan(0);
      for (const pid of live3) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* Already exited. */ }
      }
      await vi.waitFor(() => {
        for (const pid of live3) {
          expect(() => process.kill(pid, 0)).toThrow();
        }
      }, { timeout: 2_000 });
      const hereRecovered = await cli(['auth', 'qr', '--here'], 'linked', 8_000, windowsTerminal);
      expectChatQr(directQr(hereRecovered));
      const hereId = JSON.parse((await qr('--status')).out).data.sessionId;
      expect((await qr('--cancel', hereId)).code).toBe(0);
    }, 20_000);

    qrTest('serializes stateless text QR across --config and --profile spellings and retires when credentials change', async () => {
      const defaultFile = join(home, '.switchbot', 'config.json');
      const start = await cli(['--config', defaultFile, 'auth', 'login', '--agent', '--format', 'markdown'], 'linked', 8_000, windowsTerminal);
      expect(start.code).toBe(0);
      const id = start.out.match(/sessionId=([a-f0-9-]{36})/)![1];

      // A colliding --profile default start must be rejected instead of silently retiring the active --config session.
      const conflict = await cli(['--profile', 'default', 'auth', 'login', '--agent', '--format', 'markdown'], 'linked', 8_000, windowsTerminal);
      expect(conflict.code).toBe(1);
      expect(conflict.out + conflict.err).toMatch(/already active/i);
      expect(JSON.parse((await cli(['--config', defaultFile, 'auth', 'qr', '--status', id, '--json'])).out).data.state).toBe('waiting_scan');

      // Modifying the shared credential file externally retires the stateless session for both stateless and worker logins.
      mkdirSync(join(home, '.switchbot'), { recursive: true });
      writeFileSync(defaultFile, JSON.stringify({ token: 'external-token', secret: 'external-secret' }));
      const png = join(home, 'after-external-change.png');
      const next = await cli(['--profile', 'default', 'auth', 'login', '--agent', '--json', '--output', png], 'linked', 8_000, localCodex);
      expect(next.code).toBe(0);
      const nextId = JSON.parse(next.out).data.sessionId;
      expect((await cli(['--profile', 'default', 'auth', 'qr', '--cancel', nextId, '--json'])).code).toBe(0);
    }, 15_000);

    qrTest.each(['status-ebusy-once', 'status-ebusy-always'] as const)(
      'preserves connected outcome when status.json rename fails after saving credentials (%s)', async faultMode => {
        const start = await cli(['auth', 'login', '--agent', '--format', 'markdown'], 'scanned', 8_000, windowsTerminal);
        expect(start.code).toBe(0);
        const id = start.out.match(/sessionId=([a-f0-9-]{36})/)![1];
        await waitForState(id, 'awaiting_confirmation');

        const done = await cli(['auth', 'qr', '--confirm', id, '--json'], faultMode, 8_000, windowsTerminal);
        expect(done.code).toBe(0);
        expect(JSON.parse(done.out).data).toMatchObject({ state: 'connected', target: 'config', backend: 'file' });
        expect(JSON.parse(readFileSync(config, 'utf8')).token).toBe('53424f54');

        const status = JSON.parse((await qr('--status')).out).data;
        expect(status.state).not.toBe('failed');
        if (faultMode === 'status-ebusy-once') expect(status.state).toBe('connected');
      }, 15_000);

    qrTest('keeps offline/dry-run status read-only and prevents concurrent --status from overwriting connected', async () => {
      // 1. Offline/dry-run status must never delete .session or mutate status.json.
      const start = await cli(['auth', 'login', '--agent', '--format', 'markdown'], 'linked', 8_000, windowsTerminal);
      expect(start.code).toBe(0);
      const id = start.out.match(/sessionId=([a-f0-9-]{36})/)![1];
      const sessionsRoot = join(home, '.switchbot', 'qr-sessions');
      const findSessionFiles = () => readdirSync(sessionsRoot)
        .filter(e => !e.endsWith('.lock'))
        .flatMap(d => readdirSync(join(sessionsRoot, d)).filter(f => f.endsWith('.session')));
      expect(findSessionFiles()).toEqual([`${id}.session`]);

      writeFileSync(config, JSON.stringify({ token: 'temp', secret: 'temp' }));
      const dryBootstrap = await cli(['--dry-run', 'agent-bootstrap', '--sections', 'identity'], 'no-scan', 8_000, windowsTerminal);
      expect(dryBootstrap.code).toBe(0);
      expect(findSessionFiles()).toEqual([`${id}.session`]);
      const offlineBootstrap = await cli(['agent-bootstrap', '--sections', 'auth'], 'no-scan', 8_000, windowsTerminal);
      expect(offlineBootstrap.code).toBe(0);
      expect(JSON.parse(offlineBootstrap.out).data.auth.qrSessionState).toBe('changed');
      expect(findSessionFiles()).toEqual([`${id}.session`]);
      rmSync(config, { force: true });
      expect((await qr('--cancel', id)).code).toBe(0);

      // 2. Concurrent --status and --confirm must never overwrite connected with expired.
      const start2 = await cli(['auth', 'login', '--agent', '--format', 'markdown'], 'scanned', 8_000, windowsTerminal);
      expect(start2.code).toBe(0);
      const id2 = start2.out.match(/sessionId=([a-f0-9-]{36})/)![1];
      await waitForState(id2, 'awaiting_confirmation');
      const [statusRes, confirmRes] = await Promise.all([
        qr('--status', id2),
        qr('--confirm', id2),
      ]);
      expect(confirmRes.code).toBe(0);
      expect(JSON.parse(confirmRes.out).data.state).toBe('connected');
      expect(statusRes.code).toBe(0);
      expect(['awaiting_confirmation', 'connecting', 'connected']).toContain(JSON.parse(statusRes.out).data.state);
      expect(JSON.parse((await qr('--status', id2)).out).data.state).toBe('connected');
    }, 15_000);

    qrTest('rejects premature --confirm during waiting_scan and waiting_app on stateless text QR until --status observes approval', async () => {
      const existing = JSON.stringify({ token: 'keep-old', secret: 'keep-secret' });
      writeFileSync(config, existing);

      // Default mock mode '' returns status=3 (approved) immediately on the first poll,
      // proving premature --confirm neither polls nor saves credentials.
      const start = await cli(['auth', 'qr', '--no-wait', '--json'], '', 8_000, windowsTerminal);
      const { sessionId: id } = privateStart(start);

      const early = await qr('--confirm', id);
      expect(early.code).toBe(1);
      expect(early.out).toMatch(/No sign-in is awaiting confirmation/i);
      expect(readFileSync(config, 'utf8')).toBe(existing);

      const pending = await waitForState(id, 'awaiting_confirmation');
      expect(pending.nextAction).toBe('request_save_consent');
      expect(readFileSync(config, 'utf8')).toBe(existing);

      const done = await qr('--confirm', id);
      expect(done.code).toBe(0);
      expect(JSON.parse(done.out).data.state).toBe('connected');
      expect(JSON.parse(readFileSync(config, 'utf8')).token).toBe('53424f54');
    }, 12_000);

    qrTest.each([
      ['scanned', 'waiting_app'], ['', 'awaiting_confirmation'], ['cancelled', 'cancelled'],
    ])('reports the first phone update directly in --here (%s -> %s)', async ([mode, state]) => {
      const start = await cli(['auth', 'login', '--agent', '--format', 'markdown'], mode, 8_000, windowsTerminal);
      const id = start.out.match(/sessionId=([a-f0-9-]{36})/)![1];
      const here = await cli(['auth', 'qr', '--here'], mode, 8_000, windowsTerminal);
      expect(here.code).toBe(0);
      expect(here.out).toContain(state + ':');
      expect(here.out + here.err).not.toMatch(/[█▀▄]|https?:|sessionId|fixture-/);
      expect(readFileSync(join(home, 'mock-server-polls'), 'utf8')).toBe('1');
      expect(readFileSync(join(home, 'challenge-count'), 'utf8')).toBe('1');
      expect(existsSync(config)).toBe(false);
      if (state !== 'cancelled') expect((await qr('--cancel', id)).code).toBe(0);
    });

    qrTest.each(['cancelled', 'approved'] as const)(
      'refreshes stateless waiting_app in auth qr --here when phone %s instead of repeating stale waiting_app', async outcome => {
        const start = await cli(['auth', 'login', '--agent', '--format', 'markdown'], 'scanned', 8_000, windowsTerminal);
        expect(start.code).toBe(0);
        const id = start.out.match(/sessionId=([a-f0-9-]{36})/)![1];
        const appStatus = JSON.parse((await qr('--status', id)).out).data;
        expect(appStatus.state).toBe('waiting_app');

        const nextMode = outcome === 'cancelled' ? 'cancelled' : 'scanned';
        const here = await cli(['auth', 'qr', '--here'], nextMode, 8_000, windowsTerminal);
        expect(here.code).toBe(0);
        expect(here.out).not.toMatch(/[█▀▄]/);
        expect(existsSync(config)).toBe(false);
        if (outcome === 'cancelled') {
          expect(here.out).toContain('cancelled:');
        } else {
          expect(here.out).toContain('awaiting_confirmation:');
          expect((await qr('--cancel', id)).code).toBe(0);
        }
      }, 12_000);

    qrTest('reports expected presentation.kind for legacy auth qr --no-wait --json across plain shell, Claude, Gemini, and Codex', async () => {
      // 1. Ordinary shell (no agent env): inline_png with base64 qrPng.
      const plain = await cli(['auth', 'qr', '--no-wait', '--json'], 'linked');
      expect(plain.code).toBe(0);
      const plainData = JSON.parse(plain.out).data;
      expect(plainData.presentation.kind).toBe('inline_png');
      expect(plainData.qrPng).toMatch(/^iVBOR/);
      expect((await qr('--cancel', plainData.sessionId)).code).toBe(0);

      // 2. Claude Code, Gemini CLI, and Windows/WSL Codex: inline_text with qrText.
      for (const env of [
        { CLAUDECODE: '1' },
        { GEMINI_CLI: '1' },
        windowsTerminal,
      ]) {
        const res = await cli(['auth', 'qr', '--no-wait', '--json'], 'linked', 8_000, env);
        const data = privateStart(res);
        expect(data.presentation.kind).toBe('inline_text');
        expect(data.qrPng).toBeUndefined();
        expectChatQr(data.qrText);
        expect((await qr('--cancel', data.sessionId)).code).toBe(0);
      }

      // 3. Explicit --output <file.png> inside Claude Code still writes private_png.
      const png = join(home, 'claude-explicit.png');
      const explicit = await cli(['auth', 'qr', '--no-wait', '--json', '--output', png], 'linked', 8_000, { CLAUDECODE: '1' });
      expect(explicit.code).toBe(0);
      const explicitData = JSON.parse(explicit.out).data;
      expect(explicitData.presentation.kind).toBe('private_png');
      expect(existsSync(png)).toBe(true);
      expect((await qr('--cancel', explicitData.sessionId)).code).toBe(0);

      // 4. Graphics-capable Codex: local_png with file_path.
      const gfx = localPreview(await cli(['auth', 'qr', '--no-wait', '--json'], 'linked', 8_000, imageTerminal));
      expect((await qr('--cancel', gfx.sessionId)).code).toBe(0);
    }, 20_000);
  });

  describe.skipIf(process.platform !== 'linux')('Codex current terminal', () => {
    // The shell owns the foreground PTY. Capture CLI output separately just as
    // an agent does, so we can verify stdout preserves qrText without drawing over a TUI.
    async function captured(flags: string[], options: {
      size?: string; detached?: boolean; toolPty?: boolean; env?: NodeJS.ProcessEnv;
      profile?: boolean; mode?: string;
    } = {}) {
      const payload = 'https://example.test/scan/fixture' + 'x'.repeat(52);
      const target = options.profile ? '--profile work' : '--config "$CONFIG"';
      const redirect = options.toolPty ? '' : ' >"$HOME/result" 2>"$HOME/errors"';
      const child = spawn('/usr/bin/script', ['-qefc',
        `stty ${options.size ?? 'cols 80 rows 24'}; ${options.detached ? 'setsid ' : ''}"$NODE" --input-type=module --eval "$SETUP" -- ${target} auth ${flags.join(' ')}${redirect}; exit $?`,
        '/dev/null',
      ], { env: {
        ...process.env, ...processOptions(options.mode ?? 'preview-denied').env, ...localCodex, ...options.env,
        CONFIG: config, NODE: process.execPath, SETUP: setup, QR_TEST_PRELOAD: boundaries, QR_TEST_CONTENT: payload,
      } });
      children.push(child);
      let screen = '';
      child.stdout.setEncoding('utf8').on('data', chunk => { screen += chunk; });
      expect((await once(child, 'close'))[0]).toBe(0);
      const out = options.toolPty ? screen.replaceAll('\r', '') : readFileSync(join(home, 'result'), 'utf8');
      const err = options.toolPty ? '' : readFileSync(join(home, 'errors'), 'utf8');
      expect(existsSync(join(home, 'terminal-launch'))).toBe(false);
      expect(existsSync(urlFile)).toBe(false);
      expect(readFileSync(join(home, 'challenge-count'), 'utf8')).toBe('1');
      return { out, err, screen: screen.replaceAll('\r', ''), payload };
    }

    qrTest.each([['qr', '--no-wait', '--json'], ['login', '--agent', '--json'], ['login', '--agent', '--format', 'markdown']])(
      'preserves qrText in captured tool output instead of writing raw ANSI over a host TUI (case %#)', async flags => {
        const { out, err, screen, payload } = await captured(flags);
        expect(screen).not.toMatch(/[█▀▄]/);
        expect(err).toBe('');
        const data = flags.includes('--json') ? privateStart({ code: 0, out, err }) : undefined;
        if (data) {
          expect(data).toMatchObject({ presentation: { kind: 'inline_text' }, nextAction: 'present_qr' });
          expectChatQr(data.qrText, payload);
        } else {
          expectChatQr(out.match(/^```text\n([^`]+)\n```$/m)![1], payload);
        }
        const id = data?.sessionId ?? out.match(/sessionId=([a-f0-9-]{36})/)![1];
        expect(out).toMatch(/End this turn without polling/);
        expect((await waitForState(id, 'waiting_scan')).nextAction).toBe('wait_for_scan');
        expect((await qr('--cancel', id)).code).toBe(0);
        expect(existsSync(config)).toBe(false);
      }, 10_000);

    qrTest.each(['profile', 'config'])('requires save consent for --ascii in a Codex tool PTY with --%s', async target => {
      const profile = target === 'profile';
      const flags = profile ? ['--profile', 'work'] : [];
      const command = profile ? 'switchbot --profile work' : 'switchbot --config "$SWITCHBOT_CONFIG"';
      const file = profile ? join(home, '.switchbot', 'profiles', 'work.json') : config;
      if (profile) mkdirSync(join(home, '.switchbot', 'profiles'), { recursive: true });
      const original = JSON.stringify({ token: 'original', secret: 'secret' });
      writeFileSync(file, original);
      const { out, payload } = await captured(['qr', '--ascii'], {
        profile, mode: 'scanned', toolPty: true, env: windowsTerminal,
      });
      expectChatQr(out.match(/^```text\n([^`]+)\n```$/m)![1], payload);
      expect(out).toContain(`${command} auth qr --show <sessionId> --ascii`);
      expect(out).toContain(`${command} auth qr --status <sessionId> --json`);
      expect(out).not.toContain(home);
      const id = out.match(/sessionId=([a-f0-9-]{36})/)![1];
      const pending = await waitForState(id, 'awaiting_confirmation', ...flags);
      expect(pending.agentInstructions).toContain(`${command} auth qr --confirm <sessionId> --json`);
      expect(pending.agentInstructions).toContain(`${command} auth qr --cancel <sessionId> --json`);
      expect(readFileSync(file, 'utf8')).toBe(original);
      expect((await qr(...flags, '--cancel', id)).code).toBe(0);
    }, 12_000);

    qrTest('does not mistake a nested tool PTY for a user-visible terminal', async () => {
      const { out, payload } = await captured(['login', '--agent', '--format', 'markdown'], { toolPty: true });
      expect(out).not.toMatch(/\x1b|scan the QR in the current terminal/);
      expectChatQr(out.match(/^```text\n([^`]+)\n```$/m)![1], payload);
      const id = out.match(/sessionId=([a-f0-9-]{36})/)![1];
      expect((await qr('--cancel', id)).code).toBe(0);
    }, 10_000);
  });

  qrTest('delivers a private PNG for a blocked Codex device request and reuses it only on explicit browser fallback', async () => {
    const result = await cli(['devices', 'list', '--json'], 'no-scan', 8_000, codexPngTerminal);
    const { recovery, hint } = JSON.parse(result.out).error;
    expect(hint).toMatch(/--agent --json.*file_path/);
    expect(recovery.agentCommand).not.toContain('--browser');
    expect(existsSync(join(home, 'scan-requested'))).toBe(false);
    const start = await cli(recovery.agentCommand, 'linked', 8_000, codexPngTerminal);
    expect(start.err).toBe('');
    const data = localPreview(start);
    expect(data).toMatchObject({ target: 'config', replacing: false, expiresAt: expect.any(String) });
    const id = data.sessionId;
    await waitForState(id, 'waiting_scan');
    expect((await qr('--show', id, '--browser')).code).toBe(0);
    const page = await (await fetch(await privatePage())).text();
    const original = await QRCode.toBuffer('https://example.test/scan/fixture', { margin: 4, width: 600 });
    expect(page).toContain('data:image/png;base64,' + original.toString('base64'));
    expect(readFileSync(join(home, 'challenge-count'), 'utf8')).toBe('1');
    expect((await qr('--cancel', id)).code).toBe(0);
    expect(existsSync(config)).toBe(false);
  }, 12_000);

  qrTest('supports explicit Markdown without Codex and warns before replacing an existing profile', async () => {
    writeFileSync(config, JSON.stringify({ token: 'old', secret: 'secret' }));
    const start = await cli(['auth', 'login', '--agent', '--format=markdown'], 'linked');
    expect(start.code).toBe(0);
    expect(start.out).toMatch(/verbatim.*code block/i);
    expect(start.out).toContain('Replace credentials for the selected config file only after explicit consent');
    expectChatQr(start.out.match(/^```text\n([^`]+)\n```$/m)![1]);
    expect(existsSync(urlFile)).toBe(false);
    const id = start.out.match(/sessionId=([a-f0-9-]{36})/)![1];
    expect((await qr('--cancel', id)).code).toBe(0);
    expect(JSON.parse(readFileSync(config, 'utf8')).token).toBe('old');
  });
  qrTest('keeps Codex JSON sign-in scannable without browser access and waits for explicit save consent', async () => {
    const data = localPreview(await cli(['auth', 'login', '--agent', '--json'], 'no-loopback', 8_000, codexPngTerminal));
    const approval = await waitForState(data.sessionId, 'awaiting_confirmation');
    expect(approval.nextAction).toBe('request_save_consent');
    expect(existsSync(config)).toBe(false);
    expect((await qr('--show', data.sessionId, '--browser')).code).toBe(1);
    expect(JSON.parse((await qr('--confirm', data.sessionId)).out).data.state).toBe('connected');
  }, 10_000);

  qrTest('waits for an explicitly requested private QR page without sending sign-in material to chat', async () => {
    const result = await cli(['devices', 'list', '--json'], 'no-scan', 8_000, localCodex);
    const { recovery } = JSON.parse(result.out).error;
    expect(recovery).toMatchObject({
      action: 'start_private_qr', requiresExplicitStart: false, requiresPrivateChat: true,
      requiresSaveConsent: true, browserCommand: ['auth', 'login', '--agent', '--json', '--browser'],
    });
    expect(existsSync(urlFile)).toBe(false);
    const start = await cli(recovery.browserCommand, 'viewer', 8_000, localCodex);
    expect(start.code).toBe(0);
    expect(start.out + start.err).not.toMatch(/127\.0\.0\.1|sp\.oauth|qrPng|qrText|[█▀▄]|verificationUrl|iVBOR|fixture-private/);
    const { data } = JSON.parse(start.out);
    expect(data).toMatchObject({
      state: 'waiting_scan', display: 'page_requested', presentation: { kind: 'private_browser' },
      nextAction: 'wait_for_scan', agentInstructions: expect.stringMatching(/local browser.*End this turn without polling.*--status/),
    });
    const url = await privatePage();
    const page = await fetch(url);
    expect(page.headers.get('cache-control')).toBe('no-store');
    const html = await page.text();
    expect(html).toContain('data:image/png;base64,iVBOR');
    expect(html).toContain('https://sp.oauth.switchbot.net/login');
    expect(JSON.parse((await qr('--status', data.sessionId)).out).data.display).toBe('page_requested');
    const summary = await cli(['agent-bootstrap', '--sections', 'auth']);
    expect(JSON.parse(summary.out).data.auth.redisplayModes).toEqual(['browser']);
    const hidden = await cli(['auth', 'qr', '--here'], 'no-scan', 8_000, localCodex);
    expect(hidden.code).toBe(1);
    expect(hidden.out + hidden.err).not.toMatch(/[█▀▄]|qrText|https?:|fixture-/);
    expect((await fetch(`${url}/confirm`, { method: 'POST', headers: { Origin: new URL(url).origin } })).status).toBe(404);
    expect(existsSync(config)).toBe(false);
    expect(readFileSync(join(home, 'challenge-count'), 'utf8')).toBe('1');
    expect((await qr('--cancel', data.sessionId)).code).toBe(0);
  }, 10_000);

  qrTest.each(['no-loopback', 'open-throw', 'agent-open-exit', 'linked'])('releases a failed or unvisited private browser without leaking the QR (%s)', async mode => {
    const failed = await cli(['auth', 'login', '--agent', '--json', '--browser'], mode, 10_000, localCodex);
    expect(failed.code).toBe(1);
    expect(JSON.parse(failed.out).error.recovery.action).toBe('use_private_terminal');
    expect(JSON.parse(failed.out).error.message).toContain('auth qr --ascii');
    expect(failed.out + failed.err).not.toMatch(/127\.0\.0\.1|sp\.oauth|qrPng|iVBOR/);
    expect(existsSync(config)).toBe(false);
    if (mode === 'linked') {
      // The opener was invoked but never visited the page. Its stale URL must
      // no longer serve a QR, and must not count as a visit by the next login.
      await expect(fetch(await privatePage())).rejects.toThrow();
      rmSync(urlFile);
    }
    const next = await background('linked');
    expect((await qr('--cancel', next.sessionId)).code).toBe(0);
  }, 10_000);


  qrTest('reports late failure of an explicit browser redisplay without losing session control', async () => {
    const png = join(home, 'private.png');
    const { sessionId } = await background('agent-open-exit', '--output', png);
    await qr('--show', sessionId, '--browser');
    await vi.waitFor(async () => {
      const status = await qr('--status', sessionId);
      expect(JSON.parse(status.out).data).toMatchObject({
        display: 'unavailable', nextAction: 'check_display', agentInstructions: expect.stringContaining('--show <sessionId> --ascii'),
      });
    }, { timeout: 4_000 });
    const here = await cli(['auth', 'qr', '--here'], 'no-scan', 8_000, windowsTerminal);
    expectChatQr(directQr(here), 'https://example.test/scan/fixture');
    expect((await waitForState(sessionId, 'waiting_scan')).nextAction).toBe('wait_for_scan');
    expect(readFileSync(join(home, 'challenge-count'), 'utf8')).toBe('1');
    expect((await qr('--cancel', sessionId)).code).toBe(0);
    expect(existsSync(png)).toBe(false);
    expect(existsSync(config)).toBe(false);
  }, 8_000);

  qrTest('guides a fresh text-only Codex agent back to the same QR after explicit PNG export', async () => {
    const env = { ...localCodex, TERM: 'dumb', DISPLAY: '', CODEX_CI: '1' };
    const png = join(home, 'export.png');
    const run = (...args: string[]) => cli(['auth', ...args], 'linked', 8_000, env);
    const start = await run('login', '--agent', '--json', '--output', png);
    const { data } = JSON.parse(start.out);
    try {
      expect(data.presentation.kind).toBe('private_png');
      expect(existsSync(png)).toBe(true);
      expect(start.out).not.toMatch(/qrText|qrPng|QR image inline/);
      expect(data.agentInstructions).toContain('--show <sessionId> --ascii');
      const status = JSON.parse((await run('qr', '--status', data.sessionId, '--json')).out).data;
      expect(status.agentInstructions).not.toContain('Use the original private QR image');
      expect(status.agentInstructions).toContain('--show <sessionId> --ascii');
      const replay = await run('qr', '--show', data.sessionId, '--ascii');
      expectChatQr(replay.out.match(/^```text\n([^`]+)\n```$/m)![1]);
      expect(readFileSync(join(home, 'challenge-count'), 'utf8')).toBe('1');
      const help = await run('login', '--help');
      expect(help.out).not.toContain('QR image inline');
      expect(help.out).toContain('Do not add --output');
    } finally {
      await qr('--cancel', data.sessionId);
    }
  }, 12_000);

  qrTest('starts agent login silently and returns a private PNG before approval', async () => {
    const png = join(home, 'agent.png');
    const start = await cli(['auth', 'login', '--agent', '--json', '--output', png], 'linked', 8_000, codexPngTerminal);
    expect(start.code).toBe(0);
    expect(start.err).toBe('');
    const { data } = JSON.parse(start.out);
    expect(data).toMatchObject({ state: 'waiting_scan', sessionId: expect.any(String) });
    expect(data.presentation.kind).toBe('private_png');
    expect(data.agentInstructions).toMatch(/QR image inline.*expiresAt.*End this turn without polling.*--status.*--cancel/);
    expect(start.out).not.toMatch(/qrPng|loggedIn|fixture-private/);
    expect(readFileSync(png).subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    const direct = await cli(['auth', 'qr', '--here'], 'no-scan', 8_000, windowsTerminal);
    expectChatQr(directQr(direct), 'https://example.test/scan/fixture');
    const shown = await qr('--show', data.sessionId, '--ascii');
    expect(shown.code).toBe(0);
    expectChatQr(JSON.parse(shown.out).data.qrText);
    expect(readFileSync(join(home, 'challenge-count'), 'utf8')).toBe('1');
    oauthCallback(data.verificationUrl);
    expect(existsSync(urlFile)).toBe(false);
    expect(existsSync(config)).toBe(false);
    expect((await qr('--cancel', data.sessionId)).code).toBe(0);
  });

  qrTest.each(['linked', 'no-loopback'])('describes QR and optional same-machine fallback (%s)', async mode => {
    const response = await cli(['auth', 'login', '--agent', '--json'], mode);
    expect(response.code).toBe(0);
    const { data } = JSON.parse(response.out);
    expect(data).toMatchObject({
      state: 'waiting_scan', nextAction: 'present_qr', qrPng: expect.any(String),
      agentInstructions: expect.stringMatching(/QR image inline.*link unchanged.*End this turn/),
      presentation: { kind: 'inline_png', linkAvailable: mode === 'linked',
        browserLinkScope: mode === 'linked' ? 'same_machine' : 'unavailable' },
    });
    expect(!!data.verificationUrl).toBe(mode === 'linked');
    const status = await qr('--status', data.sessionId);
    expect(status.out).not.toMatch(/qrPng|verificationUrl|sp\.oauth/);
    expect(JSON.parse(status.out).data.nextAction).toBeDefined();
    expect(JSON.parse((await qr('--cancel', data.sessionId)).out).data.nextAction).toBe('stop');
  });

  qrTest('guides a new Codex device task after logout without reviving the old login', async () => {
    const target = ['--profile', 'work'];
    const codex = (...args: string[]) => cli([...target, ...args], 'no-scan', 8_000, codexPngTerminal);
    const bootstrap = async () => JSON.parse((await codex('agent-bootstrap', '--sections', 'auth')).out).data.auth;
    const previous = await background('no-loopback', ...target);
    await waitForState(previous.sessionId, 'awaiting_confirmation', ...target);
    expect((await qr('--confirm', previous.sessionId, ...target)).code).toBe(0);
    expect((await codex('auth', 'keychain', 'delete', '--yes')).code).toBe(0);

    const old = await waitForState(previous.sessionId, 'changed', ...target);
    expect(old.nextAction).toBe('check_credentials');
    const auth = await bootstrap();
    expect(auth).toMatchObject({
      credentialState: 'missing', qrSessionState: 'changed', nextAction: 'start_private_qr',
      requiresDeviceRequest: true, requiresPrivateChat: true, requiresSaveConsent: true,
    });
    expect(JSON.stringify(auth)).not.toContain(previous.sessionId);
    for (const args of [['config', 'show'], ['auth', 'keychain', 'get'], ['auth', 'qr', '--status']]) {
      const result = await codex(...args, '--json');
      expect(JSON.parse(result.out).data.agentInstructions).toContain('switchbot --profile work agent-bootstrap --sections auth');
    }
    const request = await codex('--no-cache', 'devices', 'list', '--json');
    const { hint, recovery } = JSON.parse(request.out).error;
    expect(recovery.action).toBe(auth.nextAction);
    expect(hint).toBe(auth.agentInstructions);
    expect(hint).toContain('switchbot --profile work ' + recovery.agentCommand.join(' '));
    expect(hint).not.toMatch(/auth qr|config set-token|SWITCHBOT_TOKEN|--browser/);
    expect(readFileSync(join(home, 'challenge-count'), 'utf8')).toBe('1');

    const fresh = await cli([...target, ...recovery.agentCommand], 'linked', 8_000, codexPngTerminal);
    const { sessionId: id } = localPreview(fresh);
    expect(JSON.parse(fresh.out).data.hint).toContain('switchbot --profile work auth qr --show <sessionId> --ascii');
    expect(id).not.toBe(previous.sessionId);
    expect((await bootstrap()).nextAction).toBe('check_session');
    expect((await qr('--confirm', previous.sessionId, ...target)).code).toBe(1);
    expect((await qr('--cancel', id, ...target)).code).toBe(0);
    expect((await bootstrap()).credentialState).toBe('missing');
    expect(existsSync(urlFile)).toBe(false);
    expect(existsSync(join(home, 'terminal-launch'))).toBe(false);
  }, 20_000);

  qrTest('discovers QR login and local credential state without creating a session', async () => {
    const args = ['agent-bootstrap', '--compact', '--sections', 'auth,quickReference'];
    const bootstrap = async () => {
      const result = await cli(args, 'no-scan');
      expect(result.code).toBe(0);
      expect(result.out).not.toMatch(/private-field|qrPng|verificationUrl|"sessionId"/);
      return JSON.parse(result.out).data;
    };
    const initial = await bootstrap();
    expect(initial.quickReference.auth).toContain('auth login --agent --json');
    expect(initial.auth).toMatchObject({ supportsRedisplay: false, redisplayModes: [], requiresSaveConsent: true });
    expect(initial.auth).toMatchObject({
      credentialState: 'missing', verification: 'not_checked', qrSessionState: 'idle',
      preferredMethod: 'qr', nextAction: 'start_private_qr', requiresPrivateChat: true,
      agentInstructions: expect.stringContaining('Never start on discovery alone'),
    });
    for (const [raw, state] of [
      ['{"secret":"private-field"}', 'partial'],
      ['{"token":"private-field","secret":"private-field"}', 'present'],
      ['{invalid', 'unknown'],
    ]) {
      writeFileSync(config, raw);
      const { auth } = await bootstrap();
      expect(auth.credentialState).toBe(state);
      expect(auth.agentInstructions).toBeUndefined();
    }
    expect(existsSync(join(home, 'scan-requested'))).toBe(false);
    expect(existsSync(urlFile)).toBe(false);
  });

  qrTest.each(['login', 'qr'])('teaches private agent delivery through auth %s JSON help', async cmd => {
    const help = await cli(['auth', cmd, '--help', '--json']);
    expect(help.code).toBe(0);
    expect(JSON.parse(help.out).data.agentFlow).toMatchObject({
      redisplay: expect.stringContaining('--show <sessionId> --browser'),
      deviceRequest: expect.stringContaining('without asking first'),
      requiresPrivateChat: true, requiresSaveConsent: true,
      start: ['auth', 'login', '--agent', '--json'], endTurnAfterPresentation: true,
      presentation: expect.stringMatching(/QR.*link.*same machine/),
      confirm: expect.stringMatching(/awaiting_confirmation.*consent.*--confirm/),
    });
  });

  qrTest('offers QR recovery only for missing or rejected credentials, never for malformed storage', async () => {
    const devices = () => cli(['devices', 'list', '--json'], 'no-scan');
    const missing = await devices();
    expect(missing.code).toBe(1);
    expect(JSON.parse(missing.out).error).toMatchObject({
      kind: 'runtime', code: 1,
      recovery: { reason: 'AUTH_REQUIRED', action: 'start_private_qr', preferredMethod: 'qr', requiresExplicitStart: false },
    });
    writeFileSync(config, 'broken');
    const broken = await devices();
    expect(JSON.parse(broken.out).error.recovery.reason).toBe('AUTH_STORAGE_UNAVAILABLE');
    expect(broken.out).not.toMatch(/auth qr|auth login|agentCommand/);
    writeFileSync(config, JSON.stringify({ token: 'invalid', secret: 'invalid' }));
    const rejected = JSON.parse((await devices()).out).error;
    expect(rejected.recovery).toMatchObject({ reason: 'AUTH_INVALID', action: 'offer_sign_in', requiresExplicitStart: true });
    expect(rejected.hint).toContain('Wait for an explicit request');
    expect(existsSync(join(home, 'scan-requested'))).toBe(false);
  });

  qrTest.each(['offline', 'account-down'])('reports sanitized challenge failures through the worker (%s)', async mode => {
    const response = await cli(['auth', 'login', '--json', '--agent'], mode);
    expect(response.code).toBe(1);
    expect(response.out + response.err).not.toContain('fixture-private');
    expect(JSON.parse(response.out).error.message).toContain('auth login --method browser');
    expect(JSON.parse(response.out).error.recovery).toMatchObject({
      reason: mode === 'offline' ? 'AUTH_NETWORK_ERROR' : 'AUTH_UPSTREAM_ERROR',
      stage: 'challenge', action: mode === 'offline' ? 'check_network' : 'check_service',
    });
  });

  qrTest('redisplays the very same private code on request without a second challenge or save', async () => {
    const start = await background('linked');
    const show = () => qr('--show', start.sessionId, '--browser');
    const result = await show();
    expect(result.code).toBe(0);
    expect(result.out + result.err).not.toMatch(/qrPng|verificationUrl|127\.0\.0\.1|sp\.oauth|iVBOR/);
    expect(JSON.parse(result.out).data).toMatchObject({ state: 'waiting_scan', display: 'open_requested' });
    await vi.waitFor(() => expect(existsSync(urlFile)).toBe(true));
    const url = readFileSync(urlFile, 'utf8');
    const response = await fetch(url);
    const html = await response.text();
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(html).toContain('data:image/png;base64,' + start.qrPng);
    expect(html).toContain(start.verificationUrl.replaceAll('&', '&amp;'));
    expect(JSON.parse((await qr('--status', start.sessionId)).out).data.display).toBe('page_requested');
    expect(readFileSync(join(home, 'challenge-count'), 'utf8')).toBe('1');
    await fetch(oauthCallback(start.verificationUrl));
    const approved = await waitForState(start.sessionId, 'awaiting_confirmation');
    expect(approved.nextAction).toBe('request_save_consent');
    const refused = await show();
    expect(refused.code).toBe(1);
    expect(refused.out).toContain('unscanned');
    expect(await (await fetch(url)).text()).not.toMatch(/data:image\/png|<form/);
    expect((await fetch(url + '/confirm', { method: 'POST', headers: { origin: new URL(url).origin } })).status).toBe(404);
    expect(existsSync(config)).toBe(false);
    const done = await qr('--confirm', start.sessionId);
    expect(JSON.parse(done.out).data).toMatchObject({ state: 'connected', nextAction: 'revalidate_original_task' });
  }, 15_000);

  qrTest('retires the live viewer and file when the destination changes', async () => {
    const png = join(home, 'login.png');
    const { sessionId } = await background('linked', '--output', png);
    expect((await qr('--show', sessionId, '--browser')).code).toBe(0);
    const url = await privatePage();
    expect((await fetch(url)).status).toBe(200);
    writeFileSync(config, JSON.stringify({ token: 'rotated', secret: 'other' }));
    await vi.waitFor(() => expect(existsSync(png)).toBe(false), { timeout: 2500 });
    expect((await (await fetch(url + '/status')).json()).state).toBe('changed');
    expect(await (await fetch(url)).text()).not.toContain('data:image/png');
    expect(await waitForState(sessionId, 'changed')).toMatchObject({ nextAction: 'check_credentials' });
    expect((await qr('--show', sessionId, '--browser')).code).toBe(1);
    expect((await qr('--confirm', sessionId)).code).toBe(1);
    expect(JSON.parse(readFileSync(config, 'utf8')).token).toBe('rotated');
  }, 10_000);

  qrTest('revokes an MCP agent QR session when credentials change externally', async () => {
    const client = await localClient(['--agent-qr'], 'linked');
    const started = await loginAction(client, 'start');
    const id = started.structuredContent!.sessionId as string;
    expect(started.structuredContent).toMatchObject({ state: 'waiting_scan' });

    writeFileSync(config, JSON.stringify({ token: 'replaced', secret: 'secret' }));
    await vi.waitFor(async () => {
      expect((await loginAction(client, 'status', id)).structuredContent).toMatchObject({ state: 'changed' });
    }, { timeout: 2_500 });
    expect((await loginAction(client, 'show', id)).isError).toBe(true);
  }, 12_000);

  qrTest('rejects unavailable redisplay without cancelling', async () => {
    // Keep the challenge unscanned across both commands, independent of CLI startup time.
    const start = await background('unscanned-no-loopback');
    const missingFlag = await qr('--show', start.sessionId);
    expect(missingFlag.code).toBe(2);
    expect(missingFlag.out).toContain('--show <sessionId> --browser');
    const result = await qr('--show', start.sessionId, '--browser');
    expect(result.code).toBe(1);
    expect(result.out).toContain('auth qr --status');
    expect(result.out + result.err).not.toMatch(/127\.0\.0\.1|rotated|qrPng|qrText|[█▀▄]/);
    expect(existsSync(urlFile)).toBe(false);
    expect((await waitForState(start.sessionId, 'waiting_scan')).display).toBe('unavailable');
    const standard = await qr('--show', start.sessionId, '--ascii');
    expect(standard.code).toBe(0);
    expectChatQr(JSON.parse(standard.out).data.qrText);
    expect(readFileSync(join(home, 'challenge-count'), 'utf8')).toBe('1');
    expect((await qr('--cancel', start.sessionId)).code).toBe(0);
  }, 9_000);

  qrTest('emits only opt-in phase durations across login and confirmation', async () => {
    const start = await cli(['auth', 'login', '--agent', '--json', '--timings'], 'linked');
    expect(start.code).toBe(0);
    const { data } = JSON.parse(start.out);
    for (const field of ['startupMs', 'workerStartMs', 'credentialCheckMs', 'challengeRequestMs',
      'qrRenderMs', 'oauthPrepareMs', 'presentationReadyMs']) {
      expect(data.timings[field]).toBeGreaterThanOrEqual(0);
    }
    await fetch(oauthCallback(data.verificationUrl));
    await waitForState(data.sessionId, 'awaiting_confirmation');
    const done = JSON.parse((await qr('--confirm', data.sessionId, '--timings')).out).data;
    expect(done.timings.approvalWaitMs).toBeGreaterThanOrEqual(0);
    expect(done.timings.confirmationWaitMs).toBeGreaterThanOrEqual(0);
    expect(done.timings.exchangeMs).toBeGreaterThanOrEqual(0);
    expect(done.timings.credentialVerifyMs).toBeGreaterThanOrEqual(0);
    expect(done.timings.credentialSaveMs).toBeGreaterThanOrEqual(0);
    expect(Object.values(done.timings).every(v => typeof v === 'number' && Number.isFinite(v))).toBe(true);
    expect(JSON.parse((await qr('--status', data.sessionId)).out).data.timings).toBeUndefined();
  }, 10_000);

  qrTest('ends a retired QR when the service goes back to waiting for a scan', async () => {
    const file = join(home, 'retired.png');
    const { sessionId } = await background('scan-back', '--output', file);
    await waitForState(sessionId, 'waiting_app');
    expect(existsSync(file)).toBe(false);
    writeFileSync(join(home, 'resume-scan'), '');
    expect(await waitForState(sessionId, 'expired')).toMatchObject({ nextAction: 'offer_refresh' });
    expect(readFileSync(join(home, 'challenge-count'), 'utf8')).toBe('1');
  }, 9_000);

  qrTest('retires the private file at App approval before waiting for save consent', async () => {
    const png = join(home, 'private.png');
    const start = await background('linked', '--output', png);
    await fetch(oauthCallback(start.verificationUrl));
    await waitForState(start.sessionId, 'awaiting_confirmation');
    expect(existsSync(png)).toBe(false);
    expect(existsSync(config)).toBe(false);
    expect((await qr('--cancel', start.sessionId)).code).toBe(0);
  });

  qrTest('avoids native reads on status and redundant credential lookups on agent startup', async () => {
    const status = await cli(['--profile', 'work', 'auth', 'qr', '--status', '--json'], 'partial-native');
    expect(status.code).toBe(0);
    const accesses = join(home, 'native-access');
    expect(existsSync(accesses)).toBe(false);
    const start = await background('partial-native', '--profile', 'work');
    // Only the worker needs a strict snapshot of the two native fields.
    expect(readFileSync(accesses, 'utf8').length).toBe(2);
    expect((await qr('--profile', 'work', '--cancel', start.sessionId)).code).toBe(0);
    if (process.platform === 'win32') {
      const flags = readFileSync(join(home, 'window-flags'), 'utf8').trim().split('\n');
      expect(flags).toEqual(expect.arrayContaining(['worker:true', 'where:true', 'powershell.exe:true']));
      expect(flags.every(flag => flag.endsWith(':true'))).toBe(true);
    }
  });

  qrTest('checks native credential hints without reading secrets and honors file fallback', async () => {
    const args = ['--profile', 'work', 'agent-bootstrap', '--sections', 'auth'];
    const summary = async () => JSON.parse((await cli(args, 'partial-native')).out).data.auth;
    expect((await summary()).credentialState).toBe('unknown');
    expect(existsSync(join(home, 'native-access'))).toBe(false);
    const dir = join(home, '.switchbot', 'profiles');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'work.json'), JSON.stringify({ token: 'file-token', secret: 'file-secret' }));
    expect(await summary()).toMatchObject({ credentialState: 'present', verification: 'not_checked' });
    expect(existsSync(join(home, 'native-access'))).toBe(false);
  });

  qrTest.each([
    { $switchbotProfile: 'metadata/v1', label: 'work' },
    { label: 'work', limits: { dailyCap: 100 } },
  ])('recognizes metadata-only profiles as missing across CLI, bootstrap and MCP (case %#)', async metadata => {
    writeFileSync(config, JSON.stringify(metadata));
    const result = await cli(['devices', 'list', '--json'], 'no-scan');
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out).error.recovery.reason).toBe('AUTH_REQUIRED');
    const summary = await cli(['agent-bootstrap', '--sections', 'auth']);
    expect(JSON.parse(summary.out).data.auth).toMatchObject({ credentialState: 'missing', nextAction: 'start_private_qr' });
    const client = await localClient(['--agent-qr'], 'no-scan');
    const response = await client.callTool({ name: 'list_devices', arguments: {} });
    expect(response.structuredContent).toMatchObject({ error: { context: { recovery: { reason: 'AUTH_REQUIRED' } } } });
  }, 10_000);

  qrTest.each(['unreadable-native', 'partial-native', 'empty-native'])('only offers sign-in on confirmed native absence (%s)', async kind => {
    const mode = kind === 'empty-native' ? 'partial-native' : kind;
    const profile = ['--profile', 'work'];
    if (kind === 'partial-native') writeFileSync(join(home, 'work-token'), 'private-field');
    const recovery = kind === 'empty-native'
      ? { reason: 'AUTH_REQUIRED', action: 'offer_sign_in' }
      : { reason: 'AUTH_STORAGE_UNAVAILABLE', action: 'check_credentials' };
    const result = await cli([...profile, 'devices', 'list', '--json'], mode);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out).error.recovery).toMatchObject(kind === 'empty-native'
      ? { reason: 'AUTH_REQUIRED', action: 'start_private_qr' } : recovery);
    const client = await localClient(['--agent-qr', ...profile], mode);
    const response = await client.callTool({ name: 'list_devices', arguments: {} });
    expect(response.structuredContent).toMatchObject({ error: { context: { recovery } } });
    expect(result.out + JSON.stringify(response)).not.toContain('private-field');
    expect(existsSync(join(home, 'challenge-count'))).toBe(false);
  }, 12_000);

  qrTest('reports a rejected native save after verified rollback as a storage problem', async () => {
    const client = await localClient(['--agent-qr', '--profile', 'work'], 'write-denied');
    const start = await loginAction(client, 'start');
    const id = start.structuredContent!.sessionId as string;
    await vi.waitFor(async () => {
      expect((await loginAction(client, 'status', id)).structuredContent?.state).toBe('awaiting_confirmation');
    }, { timeout: 5_000 });
    const response = await loginAction(client, 'confirm', id);
    expect(response.structuredContent).toMatchObject({
      state: 'failed', nextAction: 'check_credentials', message: expect.stringMatching(/credential store/i),
      recovery: { reason: 'AUTH_STORAGE_UNAVAILABLE', action: 'check_credentials' },
    });
    expect(existsSync(join(home, 'work-token'))).toBe(false);
    expect(existsSync(join(home, 'work-secret'))).toBe(false);
  }, 15_000);

  qrTest.each(['exchange', 'verify'])('preserves a sanitized network failure through %s', async stage => {
    const { sessionId } = await background(stage + '-offline');
    await waitForState(sessionId, 'awaiting_confirmation');
    const result = await qr('--confirm', sessionId);
    expect(result.code).toBe(1);
    expect(result.out).not.toContain('fixture-private');
    expect(JSON.parse(result.out).error.recovery).toMatchObject({ stage, reason: 'AUTH_NETWORK_ERROR', action: 'check_network' });
    expect(existsSync(config)).toBe(false);
  }, 10_000);

  qrTest('keeps a poll network error distinct from invalid credentials in the receipt', async () => {
    const start = await background('poll-offline');
    const failed = await waitForState(start.sessionId, 'failed');
    expect(failed.recovery).toMatchObject({ stage: 'poll', reason: 'AUTH_NETWORK_ERROR', action: 'check_network' });
    expect(failed.nextAction).toBe('check_network');
    const summary = await cli(['agent-bootstrap', '--sections', 'auth']);
    expect(JSON.parse(summary.out).data.auth).toMatchObject({ qrSessionState: 'failed', nextAction: 'check_network' });
    expect(summary.out).not.toContain(start.sessionId);
  });

  qrTest.each([['login', '--json'], ['qr', '--json'], ['qr', '--no-wait']])(
    'requires explicit background JSON mode for timings (case %#)', async args => {
      const result = await cli(['auth', ...args, '--timings'], 'no-scan');
      expect(result.code).toBe(2);
      expect(result.out + result.err).toContain('--timings');
      expect(existsSync(join(home, 'scan-requested'))).toBe(false);
    });

  qrTest('omits private data from failing QR assertions, diffs and parser diagnostics', async () => {
    const markers = ['iVBOR-private-image', 'https://private.example/login', 'private-grant', 'private-session', home];
    const output = markers.join(' ');
    for (const fail of [
      () => { expect(output).not.toContain(home); },
      () => { expect({ content: output }).toEqual({ content: '' }); },
      () => { JSON.parse(output); },
    ]) {
      const error = await runPrivate(fail).then(() => null, reason => reason);
      expect(error instanceof Error).toBe(true);
      expect(/^QR fixture (AssertionError|SyntaxError) at scan-login\.test\.ts:\d+:\d+/.test(error.message)).toBe(true);
      const diagnostic = JSON.stringify(error, Object.getOwnPropertyNames(error));
      expect(markers.some(value => diagnostic.includes(JSON.stringify(value).slice(1, -1)))).toBe(false);
    }
  });

  qrTest('terminates a stalled CLI command with a bounded, redacted phase diagnostic', async () => {
    await expect(cli(['auth', 'qr', '--status', 'private-fixture-session'], 'hang-cli', 500)).rejects.toThrow(/auth qr --status.*timed out after 500ms/);
    expect(trace.at(-1)?.state).toBe('timed_out');
    expect(children.at(-1)?.signalCode).not.toBeNull();
    expect(JSON.stringify(trace)).not.toContain('private-fixture-session');
    expect(JSON.stringify(trace)).not.toContain(home);
  });

  qrTest.each(['confirm', 'cancel'] as const)('handles a lost filesystem %s notification without leaving a worker running', async action => {
    const start = await background('drop-control-events');
    await waitForState(start.sessionId, 'awaiting_confirmation');
    const result = await qr(`--${action}`, start.sessionId);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out).data.state).toBe(action === 'confirm' ? 'connected' : 'cancelled');
    expect(existsSync(config)).toBe(action === 'confirm');
    await vi.waitFor(() => expect(fixtureProcesses()).toEqual([]), { timeout: 3_000 });
  }, 15_000);

  qrTest('rejects a pending native QR save after install commits the same profile', async () => {
    const start = await background('keychain', '--profile', 'work');
    await vi.waitFor(async () => {
      const result = await qr('--profile', 'work', '--status', start.sessionId);
      expect(JSON.parse(result.out).data.state).toBe('awaiting_confirmation');
    }, { timeout: 6_000 });
    const input = join(home, 'install-input.txt');
    writeFileSync(input, 'installed-token\ninstalled-secret\n');
    const install = await cli(['--profile', 'work', '--json', 'install', '--agent', 'none', '--token-file', input, '--skip', 'scaffold-policy,symlink-skill'], 'keychain');
    expect(install.code).toBe(0);
    const confirm = await qr('--profile', 'work', '--confirm', start.sessionId);
    expect(confirm.code).toBe(1);
    expect(JSON.parse(confirm.out).error.state).toBe('failed');
    expect(readFileSync(join(home, 'work-token'), 'utf8')).toBe('installed-token');
    expect(readFileSync(join(home, 'work-secret'), 'utf8')).toBe('installed-secret');
  }, 15_000);

  qrTest('distinguishes a required but empty keychain from actual replacement', async () => {
    const state = join(home, '.switchbot', 'cache', createHash('sha256').update('work').digest('hex'));
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, '.credential-revision'), 'keychain:12345678-1234-4123-8123-123456789abc');
    const start = await background('partial-native', '--profile', 'work');
    expect(start.replacing).toBe(false);
    expect(start.message).toContain('save credentials');
    expect((await qr('--profile', 'work', '--cancel', start.sessionId)).code).toBe(0);
  });

  qrTest('uses the same empty-keychain consent in private MCP as in CLI', async () => {
    const state = join(home, '.switchbot', 'cache', createHash('sha256').update('work').digest('hex'));
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, '.credential-revision'), 'keychain:12345678-1234-4123-8123-123456789abc');
    const client = await localClient(['--agent-qr', '--profile', 'work'], 'partial-native');
    const result = await loginAction(client, 'start');
    expect(result.structuredContent).toMatchObject({ replacing: false, state: 'waiting_scan' });
    expect(JSON.stringify(result.content)).toContain('save credentials');
    await loginAction(client, 'cancel', result.structuredContent!.sessionId as string);
  });

  qrTest('warns before switching from a working file to an empty native store', async () => {
    const dir = join(home, '.switchbot', 'profiles');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'work.json'), JSON.stringify({ token: 'file-token', secret: 'file-secret' }));
    const start = await background('partial-native', '--profile', 'work');
    expect(start.replacing).toBe(true);
    expect(start.message).toMatch(/switch.*file.*keychain/i);
    expect((await qr('--profile', 'work', '--cancel', start.sessionId)).code).toBe(0);
  });

  qrTest('treats one native field as replacement and rejects a changed field on confirmation', async () => {
    writeFileSync(join(home, 'work-token'), 'partial-token');
    const start = await background('partial-native', '--profile', 'work');
    expect(start.replacing).toBe(true);
    expect(start.message).toMatch(/incomplete/i);
    writeFileSync(join(home, 'work-secret'), 'external-secret');
    await vi.waitFor(async () => {
      expect(JSON.parse((await qr('--profile', 'work', '--status', start.sessionId)).out).data.state).toBe('awaiting_confirmation');
    }, { timeout: 6_000 });
    const confirm = await qr('--profile', 'work', '--confirm', start.sessionId);
    expect(confirm.code).toBe(1);
    expect(JSON.parse(confirm.out).error.state).toBe('failed');
    expect(readFileSync(join(home, 'work-token'), 'utf8')).toBe('partial-token');
    expect(readFileSync(join(home, 'work-secret'), 'utf8')).toBe('external-secret');
  }, 12_000);

  qrTest('refuses to start QR authorization when the native destination cannot be read', async () => {
    const result = await cli(['--profile', 'work', '--json', 'auth', 'qr', '--no-wait'], 'unreadable-native');
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out).error).toMatchObject({
      kind: 'runtime', message: expect.stringMatching(/credential destination/i),
      recovery: { reason: 'AUTH_STORAGE_UNAVAILABLE' },
    });
    expect(result.out).not.toContain(home);
    expect(existsSync(join(home, 'work-token'))).toBe(false);
  });

  qrTest('keeps the image private, waits for explicit confirmation, and invalidates a replaced login', async () => {
    const png = join(home, 'sign in.png');
    expect(JSON.parse((await qr('--status')).out).data.state).toBe('idle');
    const missing = await cli(['devices', 'list', '--json'], 'no-scan');
    const { recovery, hint } = JSON.parse(missing.out).error;
    expect(hint).toMatch(/without asking first.*auth login --agent --json/);
    expect(recovery.requiresSaveConsent).toBe(true);
    expect(existsSync(join(home, 'challenge-count'))).toBe(false);
    const started = await cli([...recovery.agentCommand, '--output', png], 'scanned');
    const { sessionId, verificationUrl, qrPng, target } = privateStart(started);
    expect(qrPng).toBeUndefined();
    expect(target).toBe('config');
    expect(readFileSync(png).subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    if (process.platform !== 'win32') expect(statSync(png).mode & 0o777).toBe(0o600);
    oauthCallback(verificationUrl);
    const duplicate = await qr('--no-wait');
    expect(duplicate.code).toBe(1);
    expect(JSON.parse(duplicate.out).error.recovery).toMatchObject({ reason: 'AUTH_SESSION_ACTIVE', action: 'check_session' });
    expect(JSON.parse(duplicate.out).error.message).toMatch(/already active/);
    expect(await waitForState(sessionId, 'awaiting_confirmation')).toMatchObject({
      approvalMethod: 'app', agentInstructions: expect.stringMatching(/signed in personally.*explicit consent.*--confirm.*--cancel/),
    });
    expect(existsSync(config)).toBe(false);
    const wrong = await qr('--profile', 'other', '--confirm', sessionId);
    expect(wrong.code).toBe(1);
    expect(existsSync(config)).toBe(false);
    const done = await qr('--confirm', sessionId);
    expect(done.code).toBe(0);
    expect(JSON.parse(done.out).data).toMatchObject({
      state: 'connected', target: 'config',
      agentInstructions: expect.stringMatching(/--no-cache devices list --json.*policy.*Never replay/),
    });
    expect(existsSync(png)).toBe(false);
    expect(JSON.parse(readFileSync(config, 'utf8')).token).toBe('53424f54');
    expect((await qr('--confirm', sessionId)).code).toBe(1);
    const devices = await cli(['--no-cache', 'devices', 'list', '--json']);
    expect(JSON.parse(devices.out).data.deviceList[0].deviceId).toBe('SCANNED-DEVICE');
    expect((await cli(['config', 'set-token', 'new-token', 'new-secret'])).code).toBe(0);
    expect(JSON.parse((await qr('--status')).out).data.state).toBe('changed');
    const summary = await cli(['agent-bootstrap', '--compact', '--sections', 'auth']);
    expect(JSON.parse(summary.out).data.auth).toMatchObject({ qrSessionState: 'changed', nextAction: 'check_credentials' });
    expect(summary.out).not.toContain(sessionId);
  // This scenario starts at least eleven real CLI processes. Keep each phase
  // bounded and observable above; allow 30s total under shared Windows CI load.
  }, 30_000);

  qrTest('provides an inline PNG and a live official link but never writes on the callback alone', async () => {
    const previous = JSON.stringify({ token: 'old', secret: 'old' });
    writeFileSync(config, previous);
    const start = await background('linked');
    expect(start.replacing).toBe(true);
    expect(start.message).toMatch(/replace existing credentials.*selected config file/);
    expect(Buffer.from(start.qrPng, 'base64').subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    expect((await qr('--confirm', start.sessionId)).code).toBe(1);
    const response = await fetch(oauthCallback(start.verificationUrl));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('Return to your agent');
    const pending = await waitForState(start.sessionId, 'awaiting_confirmation');
    expect(pending.approvalMethod).toBe('browser');
    expect(readFileSync(config, 'utf8')).toBe(previous);
    const done = await qr('--confirm', start.sessionId);
    expect(done.code).toBe(0);
    expect(JSON.parse(done.out).data.state).toBe('connected');
    expect(JSON.parse(readFileSync(config, 'utf8')).token).toBe('53424f54');
  }, 12_000);

  qrTest('can cancel without loopback and does not remove a user replacement image', async () => {
    const png = join(home, 'login.png');
    const start = await background('no-loopback', '--output', png, '--profile=work');
    expect(start.profile).toBe('work');
    expect(start.verificationUrl).toBeUndefined();
    expect(start.message).toMatch(/unavailable/);
    writeFileSync(png, 'new content');
    const result = await qr('--cancel', start.sessionId, '--profile', 'work');
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out).data.state).toBe('cancelled');
    expect(readFileSync(png, 'utf8')).toBe('new content');
    expect(existsSync(join(home, '.switchbot', 'profiles', 'work.json'))).toBe(false);
  }, 8_000);

  qrTest('expires an output-only session, removes the PNG and refuses late confirmation', async () => {
    const png = join(home, 'expire.png');
    const result = await cli(['--json', 'auth', 'qr', '--output', png], 'expired');
    expect(result.code).toBe(0);
    const { sessionId } = JSON.parse(result.out).data;
    await waitForState(sessionId, 'expired');
    expect(existsSync(png)).toBe(false);
    expect((await qr('--confirm', sessionId)).code).toBe(1);
    expect(existsSync(config)).toBe(false);
  }, 10_000);

  qrTest('does not overwrite a subsequent account change or emit credentials in the receipt', async () => {
    const start = await background('scanned');
    await waitForState(start.sessionId, 'awaiting_confirmation');
    expect((await cli(['config', 'set-token', 'other-token', 'other-secret'])).code).toBe(0);
    const result = await qr('--confirm', start.sessionId);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out).error.state).toBe('failed');
    expect(result.out).not.toMatch(/other-token|other-secret|fixture-|53424f54|53454352/);
    expect(JSON.parse(readFileSync(config, 'utf8')).token).toBe('other-token');
  }, 10_000);

  qrTest('distinguishes a completed save awaiting cache refresh from a rejected login', async () => {
    const start = await background('sync-error');
    await waitForState(start.sessionId, 'awaiting_confirmation');
    const result = await qr('--confirm', start.sessionId);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out).error).toMatchObject({ state: 'saved_unsynced', message: expect.stringContaining('cache clear') });
    expect(JSON.parse(readFileSync(config, 'utf8')).token).toBe('53424f54');
    await waitForState(start.sessionId, 'saved_unsynced');
  }, 10_000);

  qrTest('rejects a plain pipe without an explicit JSON presentation', async () => {
    const result = await cli(['auth', 'qr', '--no-wait']);
    expect(result.code).toBe(2);
    expect(result.out + result.err).not.toMatch(/iVBOR|sp\.oauth|127\.0\.0\.1/);
    expect(existsSync(urlFile)).toBe(false);
  });

  qrTest('never overwrites an existing output and does not disclose its path', async () => {
    const png = join(home, 'private.png');
    writeFileSync(png, 'original');
    const result = await qr('--no-wait', '--output', png);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out).error.message).toContain('new .png');
    expect(result.out + result.err).not.toContain(home);
    expect(readFileSync(png, 'utf8')).toBe('original');
    expect(existsSync(config)).toBe(false);
  }, 8_000);

  qrTest.each([
    ['--no-wait', '--ascii'], ['--browser', '--output', 'code.png'], ['--status', '--no-wait'],
    ['--output', 'file.json'], ['--confirm', 'not-an-id'], ['--status', '--cancel', 'bad-id'],
  ])('rejects incompatible or unsafe options (case %#)', async args => {
    const result = await qr(...args);
    expect(result.code).toBe(2);
    expect(JSON.parse(result.out).error.kind).toBe('usage');
    expect(existsSync(urlFile)).toBe(false);
  });

  qrTest('tells image-capable MCP clients when to display sign-in and when not to start', async () => {
    const client = await localClient(['--agent-qr']);
    const login = (await client.listTools()).tools.find(tool => tool.name === 'auth_login');
    for (const guidance of [client.getInstructions(), login?.description]) {
      expect(guidance).toMatch(/explicit sign-in request.*show.*QR.*link directly/i);
      expect(guidance).toMatch(/private chat history is (?:OK|allowed)/i);
      expect(guidance).toMatch(/never start.*group.*public.*shared/i);
      expect(guidance).toMatch(/confirm.*sav/i);
      expect(guidance).toMatch(/prior permission.*device request/i);
      expect(guidance).toContain('action=show');
      expect(guidance).toContain('revalidate the original request');
    }
    expect((await loginAction(client, 'status')).structuredContent).toMatchObject({ state: 'idle' });
    expect(existsSync(urlFile)).toBe(false);
  });

  qrTest('shows the replacement warning with the QR even without a callback, and keeps old credentials on refusal', async () => {
    const previous = JSON.stringify({ token: 'original-token', secret: 'original-secret' });
    writeFileSync(config, previous);
    const client = await localClient(['--agent-qr'], 'callback-busy');
    const start = await loginAction(client, 'start');
    const id = start.structuredContent!.sessionId as string;
    expect(start.structuredContent).toMatchObject({ replacing: true, target: 'config' });
    expect(start.content).toEqual([
      expect.objectContaining({ type: 'image', mimeType: 'image/png', data: expect.stringMatching(/^iVBOR/) }),
      expect.objectContaining({ type: 'text', text: expect.stringMatching(/unavailable.*replace existing credentials.*selected config file/i) }),
    ]);
    expect(JSON.stringify(start.content)).not.toContain(id);
    expect(JSON.stringify(start)).not.toContain(home);
    expect(JSON.stringify(start)).not.toMatch(/original-token|original-secret|sp\.oauth|127\.0\.0\.1/);
    const status = await vi.waitFor(async () => {
      const result = await loginAction(client, 'status', id);
      expect(result.structuredContent).toMatchObject({ state: 'awaiting_confirmation', approvalMethod: 'app' });
      return result;
    }, { timeout: 4_000, interval: 100 });
    expect(JSON.stringify(status.content)).toMatch(/replace existing credentials.*selected config file/);
    expect(JSON.stringify(status)).not.toMatch(/iVBOR|sp\.oauth/);
    expect((await loginAction(client, 'cancel', id)).structuredContent).toMatchObject({ state: 'cancelled' });
    expect(readFileSync(config, 'utf8')).toBe(previous);
  }, 8_000);

  qrTest('uses SwitchBot for both the agent QR and app exchange despite a legacy IFTTT override', async () => {
    const client = await localClient(['--agent-qr'], 'legacy-service');
    const start = await loginAction(client, 'start');
    expect(start.structuredContent).toMatchObject({ state: 'waiting_scan', sessionId: expect.any(String) });
    const { sessionId, verificationUrl } = start.structuredContent as { sessionId: string; verificationUrl: string };
    oauthCallback(verificationUrl); // Check the companion link without following it.
    await vi.waitFor(async () => {
      const status = await loginAction(client, 'status', sessionId);
      expect(status.structuredContent).toMatchObject({ state: 'awaiting_confirmation', approvalMethod: 'app' });
    }, { timeout: 4_000, interval: 100 });
    const result = await loginAction(client, 'confirm', sessionId);
    expect(result.structuredContent).toMatchObject({ state: 'connected', target: 'config' });
    expect(JSON.parse(readFileSync(config, 'utf8')).token).toBe('53424f54');
  }, 8_000);

  qrTest('gives private MCP an actionable missing-credentials hint without starting login', async () => {
    const client = await localClient(['--agent-qr'], 'no-scan');
    const missing = await client.callTool({ name: 'list_devices', arguments: {} });
    expect(missing.structuredContent).toMatchObject({ error: {
      hint: expect.stringMatching(/auth qr|auth login --agent --format markdown/),
      context: { recovery: { reason: 'AUTH_REQUIRED', action: 'offer_sign_in', preferredMethod: 'qr' } },
    } });
    expect(JSON.stringify(missing)).not.toContain(home);
    writeFileSync(config, '{invalid');
    const broken = await client.callTool({ name: 'list_devices', arguments: {} });
    expect(broken.structuredContent).toMatchObject({ error: { context: {
      recovery: { reason: 'AUTH_STORAGE_UNAVAILABLE', action: 'check_credentials' },
    } } });
    expect(existsSync(join(home, 'scan-requested'))).toBe(false);
  });

  qrTest('serializes a profile with an explicit file alias without transferring session control', async () => {
    const client = await localClient(['--agent-qr', '--profile', 'work'], 'linked');
    const first = await loginAction(client, 'start');
    const id = first.structuredContent!.sessionId as string;
    const alias = ['--config', join(home, '.switchbot', 'profiles', 'work.json')];
    const duplicate = await qr(...alias, '--no-wait');
    expect(duplicate.code).toBe(1);
    expect(JSON.parse(duplicate.out).error.recovery.reason).toBe('AUTH_SESSION_ACTIVE');
    expect((await qr(...alias, '--cancel', id)).code).toBe(1);
    expect(readFileSync(join(home, 'challenge-count'), 'utf8')).toBe('1');
    await loginAction(client, 'cancel', id);
    const second = await background('linked', ...alias);
    expect((await loginAction(client, 'start')).isError).toBe(true);
    expect((await qr('--profile', 'work', '--cancel', second.sessionId)).code).toBe(1);
    expect((await qr(...alias, '--cancel', second.sessionId)).code).toBe(0);
  }, 12_000);

  qrTest('shares the destination lock with MCP without sharing control or private material', async () => {
    const client = await localClient(['--agent-qr'], 'linked');
    const other = await localClient(['--agent-qr'], 'linked');
    const first = await loginAction(client, 'start');
    const id = first.structuredContent!.sessionId as string;
    const status = await qr('--status');
    expect(JSON.parse(status.out).data).toMatchObject({ state: 'waiting_scan', owner: 'mcp', nextAction: 'return_to_owner' });
    expect(status.out).not.toMatch(/sessionId|qrPng|verificationUrl/);
    const here = await cli(['auth', 'qr', '--here'], 'no-scan', 8_000, localCodex);
    expect(here.code).toBe(1);
    expect(here.out + here.err).not.toMatch(/sessionId|qrPng|qrText|[█▀▄]|verificationUrl/);
    const duplicate = await qr('--no-wait');
    expect(duplicate.code).toBe(1);
    expect(JSON.parse(duplicate.out).error.recovery.reason).toBe('AUTH_SESSION_ACTIVE');
    expect((await loginAction(other, 'start')).isError).toBe(true);
    expect((await loginAction(other, 'show', id)).isError).toBe(true);
    for (const args of [['--show', id, '--browser'], ['--cancel', id], ['--confirm', id]]) {
      expect((await qr(...args)).code).toBe(1);
    }
    expect(readFileSync(join(home, 'challenge-count'), 'utf8')).toBe('1');
    await loginAction(client, 'cancel', id);
    const second = await background('linked');
    const external = await loginAction(other, 'status');
    expect(external.structuredContent).toMatchObject({ state: 'waiting_scan', owner: 'cli', nextAction: 'return_to_owner' });
    expect(JSON.stringify(external)).not.toMatch(/sessionId|qrPng|verificationUrl|fixture-|iVBOR/);
    const blocked = await loginAction(client, 'start');
    expect(blocked.isError).toBe(true);
    expect(JSON.stringify(blocked)).not.toContain(second.sessionId);
    expect((await qr('--cancel', second.sessionId)).code).toBe(0);
    expect(readFileSync(join(home, 'challenge-count'), 'utf8')).toBe('11');
  }, 18_000);

  qrTest('exposes recovery for private MCP start and poll failures without leaking HTTP data', async () => {
    const offline = await localClient(['--agent-qr'], 'offline');
    const failure = await loginAction(offline, 'start');
    expect(failure.isError).toBe(true);
    expect(failure.structuredContent).toMatchObject({
      error: { context: { recovery: { reason: 'AUTH_NETWORK_ERROR', stage: 'challenge', action: 'check_network' } } },
    });
    const client = await localClient(['--agent-qr'], 'poll-offline');
    const start = await loginAction(client, 'start');
    const result = await vi.waitFor(async () => {
      const status = await loginAction(client, 'status', start.structuredContent!.sessionId as string);
      expect(status.structuredContent?.state).toBe('failed');
      return status;
    }, { timeout: 4000 });
    expect(result.structuredContent).toMatchObject({
      nextAction: 'check_network', recovery: { reason: 'AUTH_NETWORK_ERROR', stage: 'poll' },
    });
    expect(JSON.stringify([failure, result])).not.toMatch(/fixture-|qrPng|verificationUrl/);
  }, 9000);

  if (process.platform === 'linux') qrTest.each(['missing', 'service-down', 'keychain'])(
    'distinguishes Linux helper discovery from service availability (%s)', async mode => {
      const result = await cli(['--profile', 'work', 'agent-bootstrap', '--sections', 'credentialsBackend'], mode);
      const backend = JSON.parse(result.out).data.credentialsBackend;
      expect(backend).toMatchObject(mode === 'missing' ? { name: 'file', writable: true }
        : { name: 'secret-service', writable: false, verification: 'not_checked' });
      expect(existsSync(join(home, 'secret-tool-call'))).toBe(false);
      const describe = await cli(['--profile', 'work', 'auth', 'keychain', 'describe', '--json'], mode);
      expect(describe.code).toBe(0);
      expect(describe.out).toContain(mode === 'keychain' ? 'secret-service' : 'file');
      expect(existsSync(join(home, 'secret-tool-call'))).toBe(mode !== 'missing');
      const run = (...args: string[]) => cli(['--profile', 'work', 'auth', 'qr', '--json', ...args], mode, 8_000, windowsTerminal);
      const { sessionId } = privateStart(await run('--no-wait'));
      expect(JSON.parse((await run('--status', sessionId)).out).data.state).toBe('awaiting_confirmation');
      const saved = JSON.parse((await run('--confirm', sessionId)).out).data;
      expect(saved).toMatchObject({ state: 'connected', backend: mode === 'keychain' ? 'secret-service' : 'file' });
      expect(existsSync(join(home, '.switchbot', 'profiles', 'work.json'))).toBe(mode !== 'keychain');
    }, 15_000);

  qrTest.each(['profile', 'config'])('reports the new MCP owner after a live %s text target changes', async kind => {
    const profile = ['--profile', 'work'];
    const target = join(home, '.switchbot', 'profiles', 'work.json');
    const file = ['--config', target];
    const [origin, alias] = kind === 'profile' ? [profile, file] : [file, profile];
    // Keep the original receipt well inside its deadline throughout the handoff.
    const terminal = { ...windowsTerminal, QR_TEST_CLOCK_OFFSET: '60000' };
    const text = (...args: string[]) => cli([...origin, 'auth', 'qr', '--json', ...args], 'scanned', 8_000, terminal);
    const old = privateStart(await text('--no-wait'));
    expect(old.presentation.kind).toBe('inline_text');
    expect(JSON.parse((await text('--status', old.sessionId)).out).data.state).toBe('waiting_app');
    const observer = await localClient(['--agent-qr', ...origin], 'linked');
    expect((await loginAction(observer, 'status')).structuredContent).toMatchObject({
      state: 'waiting_app', owner: 'cli', nextAction: 'return_to_owner',
    });

    mkdirSync(join(home, '.switchbot', 'profiles'), { recursive: true });
    const replacement = JSON.stringify({ token: 'fixture-other', secret: 'fixture-secret' });
    writeFileSync(target, replacement);
    const invalidated = await loginAction(observer, 'status');
    const owner = await localClient(['--agent-qr', ...alias], 'linked');
    const active = await loginAction(owner, 'start');
    const id = active.structuredContent!.sessionId as string;
    expect(active.structuredContent).toMatchObject({ state: 'waiting_scan', nextAction: 'present_qr' });
    const external = await loginAction(observer, 'status');
    expect(external.structuredContent).toMatchObject({ state: 'waiting_scan', owner: 'mcp', nextAction: 'return_to_owner' });
    expect(invalidated.structuredContent?.state).toBe('idle');
    const output = JSON.stringify(external);
    expect(output).not.toMatch(/sessionId|qrPng|qrText|verificationUrl|https?:|fixture-|iVBOR/);
    expect(output).not.toContain(id);
    expect(output).not.toContain(old.sessionId);
    for (const action of ['status', 'show', 'confirm', 'cancel'] as const) {
      expect((await loginAction(observer, action, id)).isError).toBe(true);
    }
    expect(JSON.parse((await qr(...origin, '--status', old.sessionId)).out).data)
      .toMatchObject({ state: 'expired', sessionId: old.sessionId });
    expect((await loginAction(owner, 'status')).structuredContent).toMatchObject({ sessionId: id, state: 'waiting_scan' });
    expect((await loginAction(owner, 'cancel', id)).structuredContent?.state).toBe('cancelled');
    expect((await loginAction(observer, 'status')).structuredContent?.state).toBe('idle');
    expect(readFileSync(target, 'utf8')).toBe(replacement);
    expect(readFileSync(join(home, 'challenge-count'), 'utf8')).toBe('11');
  }, 15_000);

  qrTest.each(['profile', 'config'])('finds the alias worker after an unobserved %s text expiry', async kind => {
    const profile = ['--profile', 'work'];
    const file = ['--config', join(home, '.switchbot', 'profiles', 'work.json')];
    const [origin, alias] = kind === 'profile' ? [profile, file] : [file, profile];
    // Only the first process runs in the past. No status call retires its receipt.
    const old = privateStart(await cli([...origin, 'auth', 'qr', '--no-wait', '--json'], 'linked', 8_000,
      { ...windowsTerminal, QR_TEST_CLOCK_OFFSET: '-60000' }));
    expect(old.presentation.kind).toBe('inline_text');
    const active = await background('linked', ...alias);
    const status = await qr(...origin, '--status');
    const summary = await cli([...origin, 'agent-bootstrap', '--sections', 'auth']);
    const client = await localClient(['--agent-qr', ...origin], 'linked');
    const external = await loginAction(client, 'status');
    const expected = { state: 'waiting_scan', owner: 'cli', nextAction: 'return_to_owner' };
    expect(JSON.parse(status.out).data).toMatchObject(expected);
    expect(external.structuredContent).toMatchObject(expected);
    expect(JSON.parse(summary.out).data.auth).toMatchObject({
      qrSessionState: 'waiting_scan', nextAction: 'return_to_owner', redisplayModes: [],
    });
    const publicOutput = status.out + summary.out + JSON.stringify(external);
    expect(publicOutput).not.toMatch(/sessionId|qrPng|qrText|verificationUrl|fixture-|iVBOR|start_private_qr/);
    expect(publicOutput).not.toContain(active.sessionId);
    expect(publicOutput).not.toContain(old.sessionId);
    expect(JSON.parse((await qr(...origin, '--status', old.sessionId)).out).data)
      .toMatchObject({ state: 'expired', sessionId: old.sessionId });
    for (const action of ['--status', '--confirm', '--cancel']) {
      expect((await qr(...origin, action, active.sessionId)).code).toBe(1);
    }
    expect(JSON.parse((await qr('--profile', 'other', '--status')).out).data.state).toBe('idle');
    expect(readFileSync(join(home, 'challenge-count'), 'utf8')).toBe('11');
    expect((await qr(...alias, '--cancel', active.sessionId)).code).toBe(0);
  }, 15_000);

  it('requires both browser capability and an explicit request in the guide redisplay instructions', () => {
    const guide = readFileSync(join(process.cwd(), 'docs/agent-guide.md'), 'utf8');
    const paragraph = guide.split('\n\n').find(part => part.startsWith('For an explicit redisplay request'));
    const instructions = paragraph?.replace(/\s+/g, ' ');
    expect(instructions).toMatch(/stateless text QR supports only `--ascii`/i);
    expect(instructions).toMatch(/Only if the user requests a browser and `data.auth.redisplayModes` includes `browser`, run `switchbot auth qr --show <sessionId> --browser`/);
  });

  qrTest.each(['profile', 'config'])('returns to the original %s for the same physical target', async kind => {
    const profile = ['--profile', 'work'];
    const file = ['--config', join(home, '.switchbot', 'profiles', 'work.json')];
    const [origin, alias] = kind === 'profile' ? [profile, file] : [file, profile];
    const start = privateStart(await cli([...origin, 'auth', 'qr', '--no-wait', '--json'], 'linked', 8_000, windowsTerminal));
    const status = await qr(...alias, '--status');
    expect(JSON.parse(status.out).data).toMatchObject({ state: 'waiting_scan', owner: 'cli', nextAction: 'return_to_owner' });
    const summary = await cli([...alias, 'agent-bootstrap', '--sections', 'auth']);
    expect(JSON.parse(summary.out).data.auth).toMatchObject({ qrSessionState: 'waiting_scan', nextAction: 'return_to_owner' });
    expect(status.out + summary.out).not.toMatch(/sessionId|qrPng|qrText|verificationUrl|fixture-/);
    expect((await qr(...alias, '--cancel', start.sessionId)).code).toBe(1);
    expect(JSON.parse((await qr('--profile', 'other', '--status')).out).data.state).toBe('idle');
    expect((await qr(...origin, '--cancel', start.sessionId)).code).toBe(0);
    const next = await background('linked', ...alias);
    expect(JSON.parse((await qr(...origin, '--status')).out).data.nextAction).toBe('return_to_owner');
    expect((await qr(...alias, '--cancel', next.sessionId)).code).toBe(0);
  }, 15_000);

  qrTest.each(['cancelled', 'expired', 'connected'])('prefers active external login over local %s without an ID', async state => {
    const owner = await localClient(['--agent-qr'], state === 'expired' ? 'expired' : 'linked');
    const other = await localClient(['--agent-qr'], 'linked');
    const first = await loginAction(owner, 'start');
    const id = first.structuredContent!.sessionId as string;
    if (state === 'cancelled') await loginAction(owner, 'cancel', id);
    if (state === 'connected') {
      await fetch(oauthCallback(first.structuredContent!.verificationUrl as string));
      await loginAction(owner, 'confirm', id);
    }
    await vi.waitFor(async () => {
      expect((await loginAction(owner, 'status', id)).structuredContent?.state).toBe(state);
    }, { timeout: 4_000 });
    const active = await background('linked');
    for (const client of [owner, other]) {
      const response = await loginAction(client, 'status');
      expect(response.structuredContent).toMatchObject({ state: 'waiting_scan', owner: 'cli', nextAction: 'return_to_owner' });
      expect(JSON.stringify(response)).not.toMatch(/sessionId|qrPng|qrText|verificationUrl|iVBOR/);
    }
    expect((await loginAction(owner, 'status', id)).structuredContent?.state).toBe(state);
    expect((await qr('--cancel', active.sessionId)).code).toBe(0);
  }, 15_000);

  qrTest('advertises redisplay modes for the active CLI session', async () => {
    const bootstrap = async () => JSON.parse((await cli(['agent-bootstrap', '--sections', 'auth,quickReference'])).out).data;
    const text = privateStart(await cli(['auth', 'qr', '--no-wait', '--json'], 'linked', 8_000, windowsTerminal));
    const summary = await bootstrap();
    expect(summary.auth).toMatchObject({ supportsRedisplay: true, redisplayModes: ['ascii'] });
    expect(summary.quickReference.auth.join(' ')).not.toContain('--show <sessionId> --browser');
    const denied = await qr('--show', text.sessionId, '--browser');
    expect(denied.code).toBe(1);
    expect(denied.out).toContain('--ascii');
    expect(JSON.parse((await qr('--show', text.sessionId, '--ascii')).out).data.qrText).toBe(text.qrText);
    await qr('--cancel', text.sessionId);
    const image = await background('linked');
    expect((await bootstrap()).auth.redisplayModes).toEqual(['ascii', 'browser']);
    expect((await qr('--show', image.sessionId, '--ascii')).code).toBe(0);
    expect((await qr('--show', image.sessionId, '--browser')).code).toBe(0);
    await qr('--cancel', image.sessionId);
  }, 15_000);

  qrTest('replays an inline MCP QR only for its owner until approval', async () => {
    const client = await localClient(['--agent-qr'], 'linked');
    const first = await loginAction(client, 'start');
    const id = first.structuredContent!.sessionId as string;
    expect(first.structuredContent).toMatchObject({
      nextAction: 'present_qr', presentation: { kind: 'inline_png', linkAvailable: true, browserLinkScope: 'same_machine' },
    });
    expect((await loginAction(client, 'show')).isError).toBe(true);
    expect((await loginAction(client, 'show', '12345678-1234-4123-8123-123456789abc')).isError).toBe(true);
    expect(first.content.map(block => block.type)).toEqual(['image', 'text']);
    for (const action of ['status', 'start'] as const) {
      const waiting = await loginAction(client, action);
      expect(waiting.structuredContent?.nextAction).toBe('wait_for_scan');
      expect(waiting.content.map(block => block.type)).toEqual(['text']);
    }
    const replay = await loginAction(client, 'show', id);
    expect(replay.structuredContent?.nextAction).toBe('present_qr');
    expect(replay.content.map(block => block.type)).toEqual(['image', 'text']);
    expect(replay.content[0]).toEqual(first.content[0]);
    expect(replay.structuredContent!.verificationUrl).toBe(first.structuredContent!.verificationUrl);
    expect(readFileSync(join(home, 'challenge-count'), 'utf8')).toBe('1');
    expect(existsSync(urlFile)).toBe(false);
    await fetch(oauthCallback(first.structuredContent!.verificationUrl as string));
    const pending = await loginAction(client, 'status', id);
    expect(pending.structuredContent).toMatchObject({ nextAction: 'request_save_consent' });
    expect((await loginAction(client, 'show', id)).isError).toBe(true);
    expect((await loginAction(client, 'cancel', id)).structuredContent).toMatchObject({ nextAction: 'stop' });
  });

  qrTest('allows a trusted MCP to show the presentation once, approve, then list devices', async () => {
    const client = await localClient(['--agent-qr', '--profile', 'work'], 'linked');
    const initial = await loginAction(client, 'start');
    expect(initial.isError).not.toBe(true);
    const { sessionId, verificationUrl } = initial.structuredContent as { sessionId: string; verificationUrl: string };
    expect(initial.content).toEqual([
      expect.objectContaining({ type: 'image', mimeType: 'image/png', data: expect.stringMatching(/^iVBOR/) }),
      expect.objectContaining({ type: 'text', text: expect.stringContaining(`<${verificationUrl}>`) }),
    ]);
    expect(initial.content[1]).toMatchObject({ text: expect.stringContaining('save credentials for profile "work"') });
    expect(initial.content[1]).toMatchObject({ text: expect.stringContaining(initial.structuredContent!.expiresAt as string) });
    expect(JSON.stringify(initial.content)).not.toContain(sessionId);
    expect(JSON.stringify(initial)).not.toMatch(/fixture-|qrPng|example\.test/);
    expect(existsSync(urlFile)).toBe(false);
    expect(JSON.stringify(await loginAction(client, 'start'))).not.toMatch(/sp\.oauth|iVBOR/);
    expect((await loginAction(client, 'confirm', sessionId)).isError).toBe(true);
    expect((await fetch(oauthCallback(verificationUrl))).status).toBe(200);
    const status = await loginAction(client, 'status', sessionId);
    expect(status.structuredContent).toMatchObject({ state: 'awaiting_confirmation', approvalMethod: 'browser' });
    expect(JSON.stringify(status)).not.toMatch(/sp\.oauth|iVBOR|fixture-/);
    expect((await loginAction(client, 'confirm')).isError).toBe(true);
    expect((await loginAction(client, 'confirm', '12345678-1234-4123-8123-123456789abc')).isError).toBe(true);
    expect(existsSync(join(home, '.switchbot', 'profiles', 'work.json'))).toBe(false);
    const result = await loginAction(client, 'confirm', sessionId);
    expect(result.structuredContent).toMatchObject({ state: 'connected', profile: 'work' });
    const devices = await client.callTool({ name: 'list_devices', arguments: {} });
    expect(devices.structuredContent).toMatchObject({ deviceList: [{ deviceId: 'SCANNED-DEVICE' }] });
  }, 10_000);

  qrTest('cancels only the selected MCP login and rejects stale requests', async () => {
    const client = await localClient(['--agent-qr'], 'callback-busy');
    const first = await loginAction(client, 'start');
    expect(first.structuredContent).not.toHaveProperty('verificationUrl');
    const id = first.structuredContent!.sessionId as string;
    expect((await loginAction(client, 'cancel', id)).structuredContent).toMatchObject({ state: 'cancelled' });
    const next = await loginAction(client, 'start');
    expect((await loginAction(client, 'cancel', id)).isError).toBe(true);
    expect((await loginAction(client, 'status')).structuredContent).toMatchObject({ sessionId: next.structuredContent!.sessionId });
    expect(existsSync(config)).toBe(false);
  });

  qrTest.each([['--agent-qr'], ['--agent-qr', '--local-auth', '--tools', 'readonly'], ['--agent-qr', '--local-auth', '--port', '9999']])(
    'rejects inline MCP login outside trusted writable stdio (case %#)', async args => {
      const result = await cli(['--json', 'mcp', 'serve', ...args]);
      expect(result.code).toBe(2);
      expect(JSON.parse(result.out).error.kind).toBe('usage');
    },
  );
});

describe('direct SwitchBot scan login', () => {
  qrTest('requires private human confirmation before authorizing the CLI to list devices', async () => {
    const login = cli(['--json', 'auth', 'qr'], 'scanned');
    const page = await privatePage();
    const qr = await fetch(page);
    expect(qr.headers.get('Cache-Control')).toBe('no-store');
    expect(qr.headers.get('X-Frame-Options')).toBe('DENY');
    expect(qr.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
    const html = await qr.text();
    expect(html).toContain('data:image/png;base64,');
    expect(html).toContain('Service: SwitchBot');
    expect(html).not.toContain('fixture-private-qr-token');
    const progress = await fetch(`${page}/status`);
    expect(progress.headers.get('Cache-Control')).toBe('no-store');
    expect(await progress.json()).toEqual({ state: 'waiting_scan', message: expect.stringContaining('SwitchBot App') });
    expect((await fetch(`${page}/confirm`, { method: 'POST', headers: { Origin: new URL(page).origin } })).status).toBe(409);
    await vi.waitFor(async () => {
      const scanned = await (await fetch(page)).text();
      expect(scanned).toContain('Confirm the sign-in in the SwitchBot App');
      expect(scanned).not.toContain('data:image/png');
    }, { timeout: 4_000 });
    expect((await fetch(`${page}/confirm`, { method: 'POST' })).status).toBe(403);
    expect(existsSync(config)).toBe(false);
    expect((await confirm(page)).status).toBe(200);
    const result = await login;
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out).data).toMatchObject({ state: 'connected', target: 'config' });
    expect(JSON.parse(result.out).data).not.toHaveProperty('profile');
    expect(result.out).not.toContain(config);
    expect(result.out).not.toContain(page);
    const devices = await cli(['--json', 'devices', 'list']);
    expect(devices.code).toBe(0);
    expect(JSON.parse(devices.out).data.deviceList[0].deviceId).toBe('SCANNED-DEVICE');
  }, 12_000);

  qrTest('supports the official link on the private page without sending it over ordinary MCP', async () => {
    const client = await localClient([], 'linked');
    const started = await loginAction(client, 'start');
    expect(JSON.stringify(started)).not.toMatch(/sp\.oauth|iVBOR|127\.0\.0\.1/);
    const page = await privatePage();
    const html = await (await fetch(page)).text();
    const anchor = html.match(/<a [^>]*id="browser-login"[^>]*>/)![0];
    expect(anchor).toContain('rel="noopener noreferrer"');
    const link = anchor.match(/href="([^"]+)"/)![1].replaceAll('&amp;', '&');
    const result = await fetch(oauthCallback(link));
    expect(await result.text()).toContain('original private sign-in page');
    expect(existsSync(config)).toBe(false);
    const waiting = await loginAction(client, 'status');
    expect(waiting.structuredContent).toMatchObject({ state: 'awaiting_confirmation', approvalMethod: 'browser' });
    expect(JSON.stringify(waiting)).not.toMatch(/sp\.oauth|iVBOR|fixture-|127\.0\.0\.1/);
    expect((await confirm(page)).status).toBe(200);
    expect((await loginAction(client, 'status')).structuredContent).toMatchObject({ state: 'connected' });
  }, 10_000);

  qrTest('keeps the private page scannable without an OAuth callback port', async () => {
    const login = cli(['--json', 'auth', 'qr', '--browser'], 'callback-busy');
    const page = await privatePage();
    const html = await (await fetch(page)).text();
    expect(html).toContain('data:image/png');
    expect(html).not.toContain('id="browser-login"');
    expect((await confirm(page)).status).toBe(200);
    expect((await login).code).toBe(0);
  }, 10_000);

  qrTest('connects a fresh stdio MCP server and lists devices without reconnecting', async () => {
    const client = await localClient(['--config', config, '--profile', 'work']);
    const { tools } = await client.listTools();
    expect(tools.find(tool => tool.name === 'auth_login')).toMatchObject({
      _meta: { agentSafetyTier: 'destructive' },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
      inputSchema: { properties: { action: { description: expect.stringContaining('status') } } },
    });
    expect((await loginAction(client, 'status')).structuredContent).toMatchObject({ state: 'idle' });
    const [start, duplicate] = await Promise.all([loginAction(client, 'start'), loginAction(client, 'start')]);
    expect(duplicate.structuredContent).toEqual(start.structuredContent);
    expect(start.isError).not.toBe(true);
    expect(start.structuredContent).toMatchObject({
      state: 'waiting_scan', target: 'config', message: expect.stringContaining('switchbot auth qr --ascii --config'),
    });
    const page = await privatePage();
    expect(JSON.stringify(start)).not.toMatch(/base64|127\.0\.0\.1|fixture-private-qr-token|--profile work/);
    expect(JSON.stringify(start)).not.toContain(home);
    expect((await confirm(page, html => {
      expect(html).toContain(config);
      expect(html).toContain('Config file');
      expect(html).not.toContain('Profile:');
    })).status).toBe(200);
    const status = await loginAction(client, 'status');
    expect(status.structuredContent).toMatchObject({ state: 'connected', target: 'config' });
    expect(status.structuredContent).not.toHaveProperty('profile');
    expect(JSON.stringify(status)).not.toContain(home);
    expect(existsSync(join(home, '.switchbot', 'profiles', 'work.json'))).toBe(false);
    const devices = await client.callTool({ name: 'list_devices', arguments: {} });
    expect(devices.isError).not.toBe(true);
    expect(devices.structuredContent).toMatchObject({ deviceList: [{ deviceId: 'SCANNED-DEVICE' }] });
    const replace = await cli(['config', 'set-token', 'new-token', 'new-secret']);
    expect(replace.code).toBe(0);
    expect((await loginAction(client, 'status')).structuredContent).toMatchObject({ state: 'changed' });
  }, 12_000);

  qrTest.each(['profile replacement', 'config reset'])('invalidates a connected --config login on %s', async change => {
    const replace = change === 'profile replacement';
    const file = replace ? join(home, '.switchbot', 'profiles', 'work.json') : config;
    const client = await localClient(['--config', file]);
    await loginAction(client, 'start');
    expect((await confirm(await privatePage())).status).toBe(200);
    expect((await loginAction(client, 'status')).structuredContent).toMatchObject({ state: 'connected', target: 'config' });

    const result = await cli(replace
      ? ['--profile', 'work', 'config', 'set-token', 'new-token', 'new-secret']
      : ['--config', file, 'reset', '--yes']);
    expect(result.code).toBe(0);
    if (replace) expect(JSON.parse(readFileSync(file, 'utf8')).token).toBe('new-token');
    else expect(existsSync(file)).toBe(false);
    const status = await loginAction(client, 'status');
    expect(status.structuredContent).toMatchObject({ state: 'changed', target: 'config' });
    expect(JSON.stringify(status)).not.toContain(home);
  }, 12_000);

  qrTest('invalidates only the affected profile and keeps stdio usable after credential deletion', async () => {
    const client = await localClient(['--profile', 'work']);
    await loginAction(client, 'start');
    expect((await confirm(await privatePage())).status).toBe(200);
    const other = await cli(['--profile', 'home', 'config', 'set-token', 'other-token', 'other-secret']);
    expect(other.code).toBe(0);
    expect((await loginAction(client, 'status')).structuredContent).toMatchObject({ state: 'connected', profile: 'work' });
    const remove = await cli(['--profile', 'work', 'auth', 'keychain', 'delete', '--yes']);
    expect(remove.code).toBe(0);
    const status = await loginAction(client, 'status');
    expect(status.structuredContent).toMatchObject({ state: 'changed', profile: 'work' });
    expect(status.structuredContent).not.toHaveProperty('backend');
    expect(await client.callTool({ name: 'list_devices', arguments: {} })).toMatchObject({
      isError: true, structuredContent: { error: { kind: 'runtime' } },
    });
    expect((await loginAction(client, 'start')).structuredContent).toMatchObject({ state: 'waiting_scan' });
  }, 12_000);

  qrTest('refuses a confirmation if another login replaced the same account while waiting', async () => {
    const login = cli(['--json', 'auth', 'qr']);
    const page = await privatePage();
    const replace = await cli(['config', 'set-token', 'new-token', 'new-secret']);
    expect(replace.code).toBe(0);
    expect((await confirm(page)).status).toBe(502);
    expect(JSON.parse((await login).out).error.message).toMatch(/credentials changed/i);
    expect(JSON.parse(readFileSync(config, 'utf8')).token).toBe('new-token');
  }, 10_000);

  qrTest('confirms the escaped config path privately without reporting the overridden profile', async () => {
    const file = join(home, 'lab&work.json');
    const login = cli(['--json', 'auth', 'qr', '--browser', '--profile=work', '--config', file]);
    const page = await privatePage();
    const response = await confirm(page, html => {
      expect(html).toContain('lab&amp;work.json');
      expect(html).not.toContain('Profile:');
    });
    expect(response.status).toBe(200);
    const result = await login;
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out).data).toMatchObject({ state: 'connected', target: 'config' });
    expect(result.out + result.err).not.toContain(home);
    expect(JSON.parse(readFileSync(file, 'utf8')).token).toBe('53424f54');
    expect(existsSync(join(home, '.switchbot', 'profiles', 'work.json'))).toBe(false);
  }, 10_000);

  qrTest('reports a saved QR login rather than a rejected login on sync failure', async () => {
    const login = cli(['--json', 'auth', 'qr'], 'sync-error');
    await confirm(await privatePage());
    const result = await login;
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out).error).toMatchObject({
      state: 'saved_unsynced', message: expect.stringMatching(/Credentials saved.*cache clear/i),
    });
    expect(result.out + result.err).not.toContain(home);
    expect(JSON.parse(readFileSync(config, 'utf8')).token).toBe('53424f54');
  }, 10_000);

  qrTest('refuses to overwrite external edits on the private page', async () => {
    const login = cli(['--json', 'auth', 'qr', '--browser']);
    const page = await privatePage();
    const replacement = JSON.stringify({ token: 'external-token', secret: 'external-secret' });
    writeFileSync(config, replacement);
    expect((await confirm(page)).status).toBe(502);
    const result = await login;
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out).error.message).toMatch(/credentials changed/i);
    expect(readFileSync(config, 'utf8')).toBe(replacement);
  }, 10_000);

  qrTest.each([['login'], ['keychain', 'migrate']])('reports a pending credential change as one runtime error for auth (case %#)', async args => {
    const dir = join(home, '.switchbot');
    mkdirSync(dir);
    const previous = JSON.stringify({ token: 'previous-token', secret: 'previous-secret' });
    writeFileSync(join(dir, 'config.json'), previous);
    writeFileSync(join(dir, '.credential-pending'), '12345678-1234-4123-8123-123456789abc');
    const result = await cli(['--profile', 'default', 'auth', ...args, '--json']);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out)).toEqual({
      schemaVersion: expect.any(String),
      error: expect.objectContaining({
        kind: 'runtime', code: 1, message: expect.stringMatching(/credential change is in progress.*cache clear/i),
      }),
    });
    expect(result.err).toBe('');
    expect(result.out).not.toMatch(/previous-token|previous-secret/);
    expect(existsSync(urlFile)).toBe(false);
    expect(readFileSync(join(dir, 'config.json'), 'utf8')).toBe(previous);
  });

  qrTest('reports a durable save separately from a revision failure and blocks stale MCP tools', async () => {
    const client = await localClient([], 'sync-error');
    await loginAction(client, 'start');
    const response = await confirm(await privatePage());
    expect(await response.text()).toContain('Credentials saved');
    const result = await loginAction(client, 'status');
    expect(result.structuredContent).toMatchObject({
      state: 'saved_unsynced', message: expect.stringMatching(/credentials saved.*cache clear/i),
    });
    expect(JSON.stringify(result)).not.toContain(home);
    expect(JSON.parse(readFileSync(config, 'utf8')).token).toBe('53424f54');
    expect(await client.callTool({ name: 'list_devices', arguments: {} })).toMatchObject({
      isError: true, structuredContent: { error: { message: expect.stringMatching(/cache clear/i) } },
    });
  }, 10_000);

  qrTest.each([
    { args: ['auth', 'qr', '--browser', '--config='], reason: 'non-empty' },
    { args: ['auth', 'qr', '--config', '  '], reason: 'non-empty' },
    { args: ['mcp', 'serve', '--local-auth', '--config='], reason: 'non-empty' },
    { args: ['--config=first', 'auth', 'qr', '--config', 'second'], reason: 'only one --config' },
    { args: ['--profile', 'a', 'auth', 'qr', '--profile=b'], reason: 'only one --profile' },
    { args: ['--profile=a', 'mcp', 'serve', '--local-auth', '--profile', 'a'], reason: 'only one --profile' },
    { args: ['auth', 'qr', '--profile=devices'], reason: 'subcommand name' },
  ])('rejects invalid targets before starting (case %#)', async ({ args, reason }) => {
    const result = await cli(['--json', ...args]);
    expect(result.code).toBe(2);
    expect(JSON.parse(result.out).error).toMatchObject({ kind: 'usage', message: expect.stringContaining(reason) });
    expect(existsSync(urlFile)).toBe(false);
    expect(existsSync(join(home, '.switchbot', 'config.json'))).toBe(false);
  });

  qrTest.each([
    { args: ['auth', 'qr', '--json', '--config', '/private/devices.json'], reason: 'reserved' },
    { args: ['auth', 'login', '--json', '--config=/private/.credential-pending'], reason: 'reserved' },
    { args: ['--config=/private/one.json', 'mcp', 'serve', '--json', '--config', '/private/two.json'], reason: 'only one --config' },
    { args: ['devices', 'list', '--json', '--config', '--config=/private/three.json'], reason: 'looks like another option' },
    { args: ['auth', 'qr', '--json', '--profile', '/private/not-a-profile'], reason: 'Invalid profile name' },
  ])('reports the usage error without the private target (case %#)', async ({ args, reason }) => {
    const result = await cli(args);
    expect(result.code).toBe(2);
    expect(JSON.parse(result.out).error).toMatchObject({ kind: 'usage', code: 2, message: expect.stringContaining(reason) });
    expect(result.out + result.err).not.toContain('/private/');
    expect(existsSync(urlFile)).toBe(false);
  });

  qrTest.each(['devices.json', 'status.json', '.credential-revision', 'device-meta.json'])('rejects reserved --config name %s without touching its contents', async file => {
    const target = join(home, file);
    writeFileSync(target, 'unrelated data');
    const result = await cli(['auth', 'qr', '--config', target]);
    expect(result.code).toBe(2);
    expect(result.err).toContain('reserved');
    expect(result.err).not.toContain(home);
    expect(readFileSync(target, 'utf8')).toBe('unrelated data');
    expect(existsSync(urlFile)).toBe(false);
  });

  qrTest('refuses to replace credentials hidden by environment overrides', async () => {
    const result = await cli(['--json', 'auth', 'qr'], 'env');
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out).error.message).toContain('SWITCHBOT_TOKEN and SWITCHBOT_SECRET');
    expect(result.out + result.err).not.toMatch(/env-token|env-secret/);
    expect(existsSync(urlFile)).toBe(false);
    expect(existsSync(config)).toBe(false);
  });

  qrTest('blocks QR login before requesting a code for a keychain-only profile but permits an explicit config file', async () => {
    const root = join(home, '.switchbot');
    const state = join(root, 'cache', createHash('sha256').update('work').digest('hex'));
    mkdirSync(state, { recursive: true });
    mkdirSync(join(root, 'profiles'));
    const file = join(root, 'profiles', 'work.json');
    const marker = join(state, '.credential-revision');
    const previous = JSON.stringify({ token: 'stale-token', secret: 'stale-secret' });
    const revision = 'keychain:12345678-1234-4123-8123-123456789abc';
    writeFileSync(file, previous);
    writeFileSync(marker, revision);

    const args = ['--profile', 'work', 'auth', 'qr', '--browser', '--json'];
    const blocked = await cli(args, 'no-scan');
    expect(blocked.code).toBe(1);
    expect(JSON.parse(blocked.out).error).toMatchObject({ kind: 'runtime', message: expect.stringMatching(/keychain/i) });
    expect(blocked.out + blocked.err).not.toMatch(/stale-token|stale-secret/);
    expect(existsSync(join(home, 'scan-requested'))).toBe(false);
    expect(existsSync(urlFile)).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe(previous);
    expect(readFileSync(marker, 'utf8')).toBe(revision);

    const login = cli([...args, '--config', config]);
    expect((await confirm(await privatePage())).status).toBe(200);
    const result = await login;
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out).data).toMatchObject({ state: 'connected', target: 'config' });
    expect(JSON.parse(readFileSync(config, 'utf8'))).toMatchObject({ token: '53424f54', secret: '53454352' });
    expect(readFileSync(file, 'utf8')).toBe(previous);
    expect(readFileSync(marker, 'utf8')).toBe(revision);
  }, 10_000);

  qrTest('does not start a login from a dry-run session', async () => {
    const client = await localClient(['--dry-run']);
    const result = await loginAction(client, 'start');
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ error: { message: expect.stringContaining('--dry-run') } });
    expect(existsSync(urlFile)).toBe(false);
    expect(existsSync(config)).toBe(false);
  });

  qrTest('allows cancelling from the private page without saving', async () => {
    const login = cli(['--json', 'auth', 'qr']);
    const page = await privatePage();
    const cancel = await fetch(`${page}/cancel`, { method: 'POST', headers: { Origin: new URL(page).origin } });
    expect(await cancel.text()).toMatch(/cancelled/i);
    const result = await login;
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out).error.message).toMatch(/cancelled/i);
    expect(existsSync(config)).toBe(false);
  });

  qrTest.each(['expired', 'cancelled', 'verification'])('keeps the old account when QR login ends with %s', async (mode) => {
    const original = JSON.stringify({ token: 'old-token', secret: 'old-secret' });
    writeFileSync(config, original);
    const login = cli(['--json', 'auth', 'qr'], mode);
    if (mode === 'verification') expect((await confirm(await privatePage())).status).toBe(502);
    const result = await login;
    expect(result.code).toBe(1);
    expect(result.out).toMatch(/expired|cancelled|verification failed/i);
    expect(readFileSync(config, 'utf8')).toBe(original);
  }, 10_000);

  qrTest.each([{ mode: 'a pipe', flags: [] }, { mode: 'JSON output', flags: ['--json'] }])('rejects terminal QR output with $mode', async ({ flags }) => {
    const result = await cli([...flags, 'auth', 'qr', '--ascii']);
    expect(result.code).toBe(2);
    expect(result.out + result.err).toContain('--ascii requires an interactive terminal');
    expect(existsSync(urlFile)).toBe(false);
    expect(existsSync(config)).toBe(false);
  });

  qrTest('rejects --browser with --ascii before launching anything', async () => {
    const result = await cli(['--json', 'auth', 'qr', '--browser', '--ascii']);
    expect(result.code).toBe(2);
    expect(JSON.parse(result.out).error).toMatchObject({ kind: 'usage', message: expect.stringContaining('--browser') });
    expect(existsSync(urlFile)).toBe(false);
  });

  qrTest.each(['open-throw', 'open-error', 'open-exit', 'expired'])('offers private alternatives when the browser does not open: %s', async mode => {
    const result = await cli(['--json', 'auth', 'qr', '--browser'], mode);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out).error).toMatchObject({
      kind: 'runtime', message: expect.stringContaining('switchbot auth qr --ascii --config "$SWITCHBOT_CONFIG"'),
    });
    expect(result.out + result.err).not.toMatch(/--no-open|127\.0\.0\.1|fixture-private-qr-token|base64|[▀▄█]/);
    expect(existsSync(config)).toBe(false);
  });

  qrTest('offers terminal recovery in MCP without disclosing the failed launch URL', async () => {
    const client = await localClient(['--profile', 'work'], 'open-throw');
    const result = await loginAction(client, 'start');
    expect(result.structuredContent).toMatchObject({
      state: 'failed', message: expect.stringContaining('switchbot auth qr --ascii --profile work'),
    });
    expect(JSON.stringify(result)).not.toMatch(/--no-open|127\.0\.0\.1|fixture-private-qr-token|base64/);
  });

  qrTest('keeps piped commands in private browser mode', async () => {
    const login = cli(['auth', 'qr']);
    expect((await confirm(await privatePage())).status).toBe(200);
    const result = await login;
    expect(result.code).toBe(0);
    expect(result.out).toContain('Credentials saved to the specified --config file');
    expect(result.out).not.toContain('profile');
    expect(result.out + result.err).not.toMatch(/127\.0\.0\.1|fixture-private-qr-token|base64|[▀▄█]/);
  }, 10_000);

  qrTest('rejects private QR tools on HTTP and read-only MCP servers', async () => {
    const http = await cli(['--json', 'mcp', 'serve', '--port', '9999', '--local-auth']);
    expect(http.code).toBe(2);
    expect(JSON.parse(http.out).error).toMatchObject({ kind: 'usage', code: 2 });
    expect(http.out).toContain('only available over local stdio');
    const readonly = await cli(['--json', 'mcp', 'serve', '--tools', 'readonly', '--local-auth']);
    expect(readonly.code).toBe(2);
    expect(JSON.parse(readonly.out).error).toMatchObject({ kind: 'usage', code: 2 });
    expect(readonly.out).toContain('cannot be used with the readonly tool profile');
  }, 10_000);

  qrTest.each(['tools', 'list-tools'])('advertises login only with --local-auth in mcp %s', async command => {
    const args = ['--json', 'mcp', command, '--tools', 'default'];
    const standard = await cli(args);
    expect(JSON.parse(standard.out).data.tools.map((tool: { name: string }) => tool.name)).not.toContain('auth_login');
    const enabled = await cli([...args, '--local-auth']);
    expect(JSON.parse(enabled.out).data.tools).toContainEqual(expect.objectContaining({
      name: 'auth_login',
      inputSchema: expect.objectContaining({ properties: expect.objectContaining({
        action: expect.objectContaining({ enum: ['start', 'status', 'cancel'] }),
      }) }),
    }));
    const agent = await cli([...args, '--local-auth', '--agent-qr']);
    expect(agent.code).toBe(0);
    expect(JSON.parse(agent.out).data.tools).toContainEqual(expect.objectContaining({
      name: 'auth_login',
      inputSchema: expect.objectContaining({
        required: ['action'],
        properties: expect.objectContaining({
          action: expect.objectContaining({ enum: ['start', 'status', 'confirm', 'cancel', 'show'] }),
          sessionId: expect.objectContaining({ type: 'string', format: 'uuid' }),
        }),
      }),
    }));
    const untrusted = await cli([...args, '--agent-qr']);
    expect(untrusted.code).toBe(2);
    expect(JSON.parse(untrusted.out).error).toMatchObject({
      kind: 'usage', message: expect.stringContaining('--agent-qr requires --local-auth'),
    });
    const readonly = await cli(['--json', 'mcp', command, '--tools', 'readonly', '--local-auth']);
    expect(readonly.code).toBe(2);
    expect(JSON.parse(readonly.out).error.kind).toBe('usage');
  }, 10_000);

  qrTest('rejects the removed QR --no-open option before starting a session', async () => {
    const result = await cli(['--json', 'auth', 'qr', '--no-open']);
    expect(result.code).toBe(2);
    expect(JSON.parse(result.out).error).toMatchObject({ kind: 'usage', message: expect.stringMatching(/unknown option.*--no-open/i) });
    expect(result.out + result.err).not.toContain('127.0.0.1');
    expect(existsSync(urlFile)).toBe(false);
  });

  describe.runIf(process.platform === 'linux' && existsSync('/usr/bin/script'))('interactive terminal', () => {
    const workFile = () => join(home, '.switchbot', 'profiles', 'work.json');

    qrTest.each(['QR login', 'second set-token', 'external edit'])('interactive set-token preserves a concurrent %s', async writer => {
      const explicit = writer === 'QR login';
      const file = explicit ? config : workFile();
      if (!explicit) {
        mkdirSync(join(home, '.switchbot', 'profiles'), { recursive: true });
        writeFileSync(file, JSON.stringify({ token: 'first', secret: 'original', label: 'Office' }));
      }
      const tty = terminal('', explicit ? 'config' : 'unreadable-native', explicit ? '' : 'work', 'before', '', 'config set-token');
      await vi.waitFor(() => expect(tty.output()).toContain('Token: '), { timeout: 5_000 });
      if (explicit) {
        expect(await terminal('', 'config', '').done).toBe(0);
      } else if (writer === 'second set-token') {
        const result = await cli(['--profile', 'work', '--json', 'config', 'set-token', 'second', 'new-secret'], 'unreadable-native');
        expect(result.code).toBe(0);
        expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ token: 'second', secret: 'new-secret', label: 'Office' });
      } else {
        writeFileSync(file, JSON.stringify({ token: 'first', secret: 'original', label: 'New office' }));
      }
      const updated = readFileSync(file, 'utf8');
      await tty.answer('stale-token', /Token: /);
      await tty.answer('stale-secret', /Secret: /);
      expect(await tty.done).toBe(1);
      expect(tty.output()).toContain('Credentials changed');
      expect(tty.output()).not.toContain('Credentials saved');
      expect(readFileSync(file, 'utf8')).toBe(updated);
    }, 14_000);

    qrTest.each(['save', 'replace'])('scopes private PNG commands and warns before %s without --json', async operation => {
      const original = JSON.stringify({ token: 'original', secret: 'original-secret' });
      if (operation === 'replace') {
        mkdirSync(join(home, '.switchbot', 'profiles'), { recursive: true });
        writeFileSync(workFile(), original);
      }
      const tty = terminal('', 'linked', 'work', 'before', '--output "$HOME/private.png"');
      expect(await tty.done).toBe(0);
      expect(tty.output()).toContain('https://sp.oauth.switchbot.net/login?');
      const id = tty.output().match(/switchbot --profile work auth qr --cancel ([a-f0-9-]{36})/)?.[1];
      expect(id).toBeTruthy();
      expect(tty.output()).toContain(`switchbot --profile work auth qr --status ${id}`);
      expect(tty.output()).toContain(`Only after signing in yourself, ${operation} credentials: switchbot --profile work auth qr --confirm ${id}`);
      const file = join(home, 'private.png');
      expect(readFileSync(file).subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
      const result = await cli(['--profile', 'work', 'auth', 'qr', '--cancel', id!]);
      expect(result.code).toBe(0);
      expect(result.out).toContain('cancelled');
      expect(existsSync(file)).toBe(false);
      if (operation === 'replace') expect(readFileSync(workFile(), 'utf8')).toBe(original);
      else expect(existsSync(workFile())).toBe(false);
    }, 10_000);

    qrTest.each(['open-throw', 'open-error', 'open-exit'])('keeps the private page usable after %s and saves to the named profile', async mode => {
      const tty = terminal('--browser', mode);
      const page = await tty.link();
      expect(tty.output()).toContain('Open this address privately on the same machine:');
      expect(tty.output()).not.toMatch(/[▀▄█]|--no-open/);
      expect(existsSync(workFile())).toBe(false);
      expect((await confirm(page)).status).toBe(200);
      expect(await tty.done).toBe(0);
      expect(tty.output()).toContain('connected for profile "work"');
      expect(existsSync(urlFile)).toBe(false);
      expect(JSON.parse(readFileSync(workFile(), 'utf8')).token).toBe('53424f54');
      expect(existsSync(join(home, '.switchbot', 'config.json'))).toBe(false);
    }, 10_000);

    qrTest('offers the same unvisited page if the launcher silently succeeds', async () => {
      const tty = terminal('--browser', 'linked');
      const page = await privatePage();
      expect(await tty.link(8_000)).toBe(page);
      expect(await (await fetch(page)).text()).toContain('SwitchBot sign-in QR code');
      const cancel = await fetch(`${page}/cancel`, { method: 'POST', headers: { Origin: new URL(page).origin } });
      expect(cancel.status).toBe(200);
      expect(await tty.done).toBe(1);
      expect(tty.output()).toContain('cancelled');
      expect(existsSync(workFile())).toBe(false);
    }, 10_000);

    qrTest.each(['--json', '</dev/null', '2>"$HOME/stderr.log"'])('keeps launch failures private (case %#)', async flags => {
      const tty = terminal('--browser', 'open-throw', 'work', 'before', flags);
      expect(await tty.done).toBe(1);
      const log = join(home, 'stderr.log');
      const output = tty.output() + (existsSync(log) ? readFileSync(log, 'utf8') : '');
      expect(output).toContain('switchbot auth qr --ascii --profile work');
      expect(output).not.toMatch(/127\.0\.0\.1|--no-open/);
      expect(existsSync(workFile())).toBe(false);
    });

    const defaultFile = () => join(home, '.switchbot', 'config.json');
    const previous = JSON.stringify({ token: 'previous-token', secret: 'previous-secret' });

    qrTest('allows only the initiating local MCP connection to cancel before terminal fallback', async () => {
      const owner = await localClient(['--profile', 'work'], 'linked');
      const other = await localClient(['--profile', 'work'], 'linked');
      const start = await loginAction(owner, 'start');
      expect(start.structuredContent).toMatchObject({ state: 'waiting_scan', message: expect.stringContaining('action=cancel') });
      expect((await loginAction(other, 'cancel')).isError).toBe(true);
      expect((await loginAction(owner, 'status')).structuredContent?.state).toBe('waiting_scan');
      expect((await loginAction(owner, 'cancel')).structuredContent?.state).toBe('cancelled');
      expect(existsSync(workFile())).toBe(false);
      const fallback = terminal('--ascii');
      expect(await fallback.done).toBe(0);
      expect(fallback.output()).toContain('connected for profile "work"');
    }, 12_000);

    qrTest('refuses a typed profile already owned by another login', async () => {
      const owner = await localClient(['--agent-qr', '--profile', 'work'], 'linked');
      const start = await loginAction(owner, 'start');
      const tty = terminal('', '', '');
      await tty.answer('work', /type a profile name/);
      expect(await tty.done).toBe(1);
      expect(tty.output()).toContain('already active');
      expect(existsSync(workFile())).toBe(false);
      expect((await loginAction(owner, 'cancel', start.structuredContent!.sessionId as string)).structuredContent?.state).toBe('cancelled');
    }, 10_000);

    qrTest('moves the terminal claim to a typed profile before asking for consent', async () => {
      const tty = terminal('', '', '');
      await tty.answer('work', /type a profile name/);
      await vi.waitFor(() => expect(tty.output()).toContain('Profile: work'), { timeout: 5_000 });
      const status = async (profile: string) => JSON.parse((await cli(['--profile', profile, 'auth', 'qr', '--status', '--json'])).out).data;
      expect(await status('work')).toMatchObject({ owner: 'terminal', state: 'awaiting_confirmation' });
      expect(await status('default')).toMatchObject({ state: 'idle' });
      const duplicate = await cli(['--profile', 'work', 'auth', 'qr', '--no-wait', '--json'], 'linked');
      expect(JSON.parse(duplicate.out).error.recovery.reason).toBe('AUTH_SESSION_ACTIVE');
      await tty.answer('n', /Profile: work/);
      expect(await tty.done).toBe(1);
      expect(await status('work')).toMatchObject({ state: 'idle' });
      expect(existsSync(workFile())).toBe(false);
    }, 15_000);

    qrTest('defaults interactive auth login to a QR and waits for consent even with a profile', async () => {
      const tty = terminal('', '', 'work', 'before', '', 'auth login');
      await tty.answer('');
      expect(tty.output()).toContain('Scan with the SwitchBot App');
      expect(existsSync(urlFile)).toBe(false);
      expect(await tty.done).toBe(0);
      expect(tty.output()).toContain('connected for profile "work"');
      expect(existsSync(workFile())).toBe(true);
    }, 10_000);

    qrTest.each(['--method browser', '--timeout 30'])('uses the browser route for explicit interactive login %s', async flags => {
      const tty = terminal('', 'callback-busy', 'work', 'before', flags, 'auth login');
      expect(await tty.done).toBe(1);
      expect(tty.output()).toContain('Could not bind OAuth callback port');
      expect(existsSync(join(home, 'challenge-count'))).toBe(false);
    });

    qrTest('declines interactive auth login without replacing existing credentials', async () => {
      mkdirSync(join(home, '.switchbot', 'profiles'), { recursive: true });
      writeFileSync(workFile(), previous);
      const tty = terminal('', '', 'work', 'before', '', 'auth login');
      await tty.answer('n');
      expect(await tty.done).toBe(1);
      expect(readFileSync(workFile(), 'utf8')).toBe(previous);
    }, 9_000);

    qrTest('identifies the explicit config rather than an overridden profile in login consent', async () => {
      const tty = terminal('', 'config', 'work', 'before', '', 'auth login');
      await tty.answer('');
      expect(await tty.done).toBe(0);
      expect(tty.output()).toContain('File (--config)');
      expect(tty.output()).not.toContain('Profile: work');
      expect(existsSync(config)).toBe(true);
      expect(existsSync(workFile())).toBe(false);
    }, 10_000);

    qrTest('accepts Enter during the 10-second profile choice on first login', async () => {
      const tty = terminal('', '', '');
      await tty.answer('', /type a profile name/);
      expect(await tty.done).toBe(0);
      expect(tty.output()).toContain('Selecting default in 10s');
      expect(tty.output()).toContain('connected for profile "default"');
      expect(JSON.parse(readFileSync(defaultFile(), 'utf8')).token).toBe('53424f54');
    }, 8_000);

    qrTest('selects default after ten seconds but does not authorize until Enter', async () => {
      const tty = terminal('', '', '');
      await vi.waitFor(() => expect(tty.output()).toContain('Press Enter to authorize OpenAPI access:'), { timeout: 14_000 });
      expect(tty.output()).toContain('Selecting default in 9s');
      expect(tty.output()).toContain('Profile: default');
      expect(existsSync(defaultFile())).toBe(false);
      await tty.answer('');
      expect(await tty.done).toBe(0);
      expect(tty.output()).toContain('connected for profile "default"');
    }, 18_000);

    qrTest.each(['work', 'YES', 'no', 'NO'])('uses the typed profile %s only after separate confirmation', async name => {
      const tty = terminal('', '', '');
      await tty.answer(name, /type a profile name/);
      await tty.answer('', new RegExp('Profile: ' + name));
      expect(await tty.done).toBe(0);
      expect(tty.output()).toContain(`connected for profile "${name}"`);
      expect(JSON.parse(readFileSync(join(home, '.switchbot', 'profiles', `${name}.json`), 'utf8')).token).toBe('53424f54');
      expect(existsSync(defaultFile())).toBe(false);
    }, 8_000);

    qrTest.each(['   ', ' work', 'work '])('rejects a nonempty invalid profile %j without authorizing', async name => {
      const tty = terminal('', '', '');
      await tty.answer(name, /type a profile name/);
      expect(await tty.done).toBe(1);
      expect(tty.output()).toContain('Invalid profile name');
      expect(existsSync(defaultFile())).toBe(false);
      expect(existsSync(workFile())).toBe(false);
    }, 8_000);

    qrTest('does not treat whitespace as consent to authorize a selected profile', async () => {
      const tty = terminal('', '', '');
      await tty.answer('work', /type a profile name/);
      await tty.answer('   ', /Profile: work/);
      expect(await tty.done).toBe(1);
      expect(tty.output()).toContain('cancelled');
      expect(existsSync(workFile())).toBe(false);
      expect(existsSync(defaultFile())).toBe(false);
    }, 8_000);

    qrTest('rejects a typed subcommand name rather than creating an inaccessible profile', async () => {
      const tty = terminal('', '', '');
      await tty.answer('devices', /type a profile name/);
      expect(await tty.done).toBe(1);
      expect(tty.output()).toContain('subcommand name');
      expect(existsSync(join(home, '.switchbot', 'profiles', 'devices.json'))).toBe(false);
      expect(existsSync(defaultFile())).toBe(false);
    }, 8_000);

    qrTest('rejects a profile path instead of saving to default', async () => {
      const tty = terminal('', '', '');
      await tty.answer('../work', /type a profile name/);
      expect(await tty.done).toBe(1);
      expect(tty.output()).toContain('Invalid profile name');
      expect(existsSync(defaultFile())).toBe(false);
      expect(existsSync(join(home, '.switchbot', 'work.json'))).toBe(false);
    }, 8_000);

    qrTest.each(['new', 'existing'])('protects a %s --config file changed externally during sign-in', async state => {
      if (state === 'existing') writeFileSync(config, JSON.stringify({ token: 'first', secret: 'original' }));
      const tty = terminal('', 'config', '');
      await vi.waitFor(() => expect(tty.output()).toContain('Scan with the SwitchBot App'), { timeout: 5_000 });
      writeFileSync(config, previous);
      expect(await tty.done).toBe(1);
      expect(tty.output()).toContain('Credentials changed');
      expect(readFileSync(config, 'utf8')).toBe(previous);
    }, 8_000);

    qrTest.each(['token', 'secret'])('protects a primed file profile when its %s changes outside the CLI', async field => {
      mkdirSync(join(home, '.switchbot', 'profiles'), { recursive: true });
      writeFileSync(workFile(), previous);
      const tty = terminal('', 'linked');
      const callback = oauthCallback((await tty.oauthLink()).href);
      expect(tty.output()).toContain('Profile: work  ·  Sign-in will replace');
      const edited = JSON.stringify({ ...JSON.parse(previous), [field]: `external-${field}` });
      writeFileSync(workFile(), edited);
      expect((await fetch(callback)).status).toBe(200);
      expect(await tty.done).toBe(1);
      expect(tty.output()).toContain('Credentials changed');
      expect(tty.output()).not.toMatch(/previous-token|previous-secret|external-token|external-secret/);
      expect(readFileSync(workFile(), 'utf8')).toBe(edited);
    }, 8_000);

    qrTest('cancels the profile countdown on Ctrl+C without writing', async () => {
      const tty = terminal('', '', '');
      await vi.waitFor(() => expect(tty.output()).toContain('Selecting default in 10s'), { timeout: 5_000 });
      tty.interrupt();
      expect(await tty.done).toBe(1);
      expect(tty.output()).toContain('cancelled');
      expect(existsSync(defaultFile())).toBe(false);
    }, 8_000);

    qrTest('cancels replacement after ten seconds and keeps the current account', async () => {
      mkdirSync(join(home, '.switchbot'));
      writeFileSync(defaultFile(), previous);
      const tty = terminal('', '', '');
      expect(await tty.done).toBe(1);
      expect(tty.output()).toContain('Replace existing credentials');
      expect(tty.output()).toContain('Cancelling in 10s');
      expect(tty.output()).toContain('timed out');
      expect(readFileSync(defaultFile(), 'utf8')).toBe(previous);
    }, 16_000);

    qrTest.each(['', 'y', 'YES'])('replaces the implicit default with one affirmative reply %j', async reply => {
      mkdirSync(join(home, '.switchbot'));
      writeFileSync(defaultFile(), previous);
      const tty = terminal('', '', '');
      await tty.answer(reply, /Replace existing credentials.*Enter = YES/);
      expect(await tty.done).toBe(0);
      expect(tty.output()).toContain('connected for profile "default"');
      expect(JSON.parse(readFileSync(defaultFile(), 'utf8')).token).toBe('53424f54');
    }, 8_000);

    qrTest.each(['work', 'YES', 'no'])('switches away from existing default credentials to %s only after another confirmation', async name => {
      mkdirSync(join(home, '.switchbot'));
      writeFileSync(defaultFile(), previous);
      const tty = terminal('', '', '');
      await tty.answer(`profile ${name}`, /Replace existing credentials/);
      expect(tty.output()).toContain('To choose another profile, type "profile <name>"');
      await tty.answer('', new RegExp(`Profile: ${name}[\\s\\S]*Press Enter to authorize OpenAPI access:`));
      expect(await tty.done).toBe(0);
      expect(tty.output()).toContain(`connected for profile "${name}"`);
      expect(JSON.parse(readFileSync(join(home, '.switchbot', 'profiles', `${name}.json`), 'utf8')).token).toBe('53424f54');
      expect(readFileSync(defaultFile(), 'utf8')).toBe(previous);
    }, 8_000);

    qrTest('does not apply a pasted YES to the replacement prompt for a different profile', async () => {
      mkdirSync(join(home, '.switchbot', 'profiles'), { recursive: true });
      writeFileSync(defaultFile(), previous);
      writeFileSync(workFile(), previous);
      const tty = terminal('', '', '');
      await tty.answer('profile work\nYES', /Replace existing credentials/);
      await tty.answer('n', /Profile: work[\s\S]*Replace existing credentials.*Enter = YES/);
      expect(await tty.done).toBe(1);
      expect(tty.output()).toContain('cancelled');
      expect(readFileSync(workFile(), 'utf8')).toBe(previous);
      expect(readFileSync(defaultFile(), 'utf8')).toBe(previous);
    }, 8_000);

    qrTest.each(['profile ', 'profile  work', 'profile work '])('rejects an empty or padded alternate profile %j', async value => {
      mkdirSync(join(home, '.switchbot'));
      writeFileSync(defaultFile(), previous);
      const tty = terminal('', '', '');
      await tty.answer(value, /Replace existing credentials/);
      expect(await tty.done).toBe(1);
      expect(tty.output()).toContain('Invalid profile name');
      expect(readFileSync(defaultFile(), 'utf8')).toBe(previous);
      expect(existsSync(workFile())).toBe(false);
    }, 8_000);

    qrTest('requires explicit replacement consent for a typed existing profile', async () => {
      mkdirSync(join(home, '.switchbot', 'profiles'), { recursive: true });
      writeFileSync(workFile(), previous);
      const tty = terminal('', '', '');
      await tty.answer('work', /type a profile name/);
      await tty.answer('YES', /Replace existing credentials/);
      expect(await tty.done).toBe(0);
      expect(JSON.parse(readFileSync(workFile(), 'utf8')).token).toBe('53424f54');
      expect(existsSync(defaultFile())).toBe(false);
    }, 8_000);

    qrTest('still requires Enter for an implicit keychain account', async () => {
      const tty = terminal('', 'keychain', '');
      await tty.answer('', /Replace existing credentials.*Enter = YES/);
      expect(await tty.done).toBe(0);
      expect(tty.output()).not.toMatch(/saved-keychain-value|credentials automatically/);
      expect(tty.output()).toContain('connected for profile "default"');
      expect(readFileSync(join(home, 'default-token'), 'utf8')).toBe('53424f54');
    }, 8_000);

    qrTest.each(['before', 'after', 'equals'] as const)('saves only to the explicit --config file without prompting (%s)', async placement => {
      const combined = placement === 'before';
      if (combined) {
        mkdirSync(join(home, '.switchbot', 'profiles'), { recursive: true });
        writeFileSync(workFile(), previous);
      }
      if (placement !== 'after') writeFileSync(config, previous);
      const tty = terminal(placement === 'equals' ? '--ascii' : '', 'config', combined ? 'work' : '', placement);
      expect(await tty.done).toBe(0);
      expect(tty.output()).toContain(`File (--config)  ·  Sign-in will ${placement === 'after' ? 'save' : 'replace'} OpenAPI credentials automatically`);
      expect(tty.output()).toContain('Credentials saved to the specified --config file');
      expect(tty.output()).not.toMatch(/Press Enter|Replace existing credentials|Selecting default|Profile:|previous-token/);
      expect(JSON.parse(readFileSync(config, 'utf8'))).toMatchObject({ token: '53424f54', secret: '53454352' });
      expect(existsSync(defaultFile())).toBe(false);
      if (combined) expect(readFileSync(workFile(), 'utf8')).toBe(previous);
    }, 8_000);

    qrTest.each(['n', 'no', 'Ctrl+C', '   ', ' yes ', 'work'])('ignores Enter before the prompt and keeps existing credentials on %j', async action => {
      mkdirSync(join(home, '.switchbot'));
      writeFileSync(defaultFile(), previous);
      const tty = terminal('', 'scanned', '');
      await tty.answer('', /Scan with the SwitchBot App/);
      await vi.waitFor(() => expect(tty.output()).toContain('Replace existing credentials'), { timeout: 5_000 });
      if (action === 'Ctrl+C') tty.interrupt();
      else await tty.answer(action);
      expect(await tty.done).toBe(1);
      expect(tty.output()).toContain('cancelled');
      expect(readFileSync(defaultFile(), 'utf8')).toBe(previous);
    }, 8_000);

    qrTest.each(['after', 'equals'] as const)('saves to explicit default without another prompt (%s)', async placement => {
      mkdirSync(join(home, '.switchbot'));
      writeFileSync(defaultFile(), previous);
      const tty = terminal('', 'scanned', 'default', placement);
      await vi.waitFor(() => expect(tty.output()).toContain('Confirm the sign-in in the SwitchBot App'), { timeout: 5_000 });
      expect(tty.output()).toContain('Profile: default  ·  Sign-in will replace OpenAPI credentials automatically');
      expect(readFileSync(defaultFile(), 'utf8')).toBe(previous);
      expect(await tty.done).toBe(0);
      expect(tty.output()).not.toMatch(/Press Enter|Replace existing credentials|Selecting default|Cancelling in/);
      expect(tty.output()).toContain('connected for profile "default"');
      expect(JSON.parse(readFileSync(defaultFile(), 'utf8')).token).toBe('53424f54');
      expect(existsSync(workFile())).toBe(false);
    }, 8_000);

    qrTest.each(['cancelled', 'verification'])('keeps an explicit profile intact on %s failure', async mode => {
      mkdirSync(join(home, '.switchbot', 'profiles'), { recursive: true });
      writeFileSync(workFile(), previous);
      const tty = terminal('--ascii', mode, 'work', 'after');
      expect(await tty.done).toBe(1);
      expect(tty.output()).toContain(mode === 'cancelled' ? 'cancelled' : 'verification failed');
      expect(readFileSync(workFile(), 'utf8')).toBe(previous);
    }, 8_000);

    qrTest('saves a new named profile supplied before auth qr without a terminal prompt', async () => {
      const tty = terminal('', 'scanned');
      await vi.waitFor(() => expect(tty.output()).toContain('Scan with the SwitchBot App'), { timeout: 5_000 });
      expect(existsSync(urlFile)).toBe(false);
      expect(await tty.done).toBe(0);
      expect(tty.output()).toContain('Profile: work  ·  Sign-in will save OpenAPI credentials automatically');
      expect(tty.output()).not.toMatch(/type a profile name|Press Enter|Replace existing credentials/);
      expect(tty.output()).toMatch(/[▀▄█][\s\S]*Scan with the SwitchBot App[\s\S]*Confirm the sign-in in the SwitchBot App/);
      expect(tty.output()).toContain('connected for profile "work"');
      expect(tty.output()).not.toMatch(/fixture-private|fixture-scan|example\.test|53424f54|53454352/);
      expect(tty.output().split('\x1b[?1049l').at(-1)).not.toMatch(/127\.0\.0\.1|state=|sp\.oauth/);
      expect(JSON.parse(readFileSync(workFile(), 'utf8')).secret).toBe('53454352');
    }, 10_000);

    qrTest('updates the clock below the QR and completes via the displayed SwitchBot OAuth URL', async () => {
      const tty = terminal('', 'linked');
      const url = await tty.oauthLink();
      const initial = tty.output();
      const visible = initial.replace(/\x1b]8;;[^\x1b]*\x1b\\|\x1b\[[\d;?]*[a-zA-Z]/g, '');
      expect(visible).toMatch(/[▀▄█][\s\S]*Expires in 00:30  ·  Ctrl\+C to cancel  ·  Scan with the SwitchBot App or open:\r?\nhttps:\/\/sp\.oauth\.switchbot\.net\/login\?/);
      expect(visible).not.toMatch(/http:\/\/127\.0\.0\.1|fixture-private|fixture-scan/);
      expect(url.searchParams.get('client_id')).toBe(OAUTH_CLIENT_ID);
      expect(url.searchParams.get('response_type')).toBe('code');
      expect(url.searchParams.get('scope')).toBe(OAUTH_SCOPE);
      const state = url.searchParams.get('state')!;
      expect(state).toMatch(/^[a-f0-9]{64}$/);
      const callback = new URL(url.searchParams.get('redirect_uri')!);
      expect(callback.href).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
      expect(existsSync(urlFile)).toBe(false);
      const row = visible.split('Expires in')[0].split('\n').length;
      await vi.waitFor(() => expect(tty.output()).toContain(`\x1b[${row};1HExpires in 00:29`), { timeout: 2_000 });
      expect(tty.output().slice(initial.length)).not.toMatch(/[▀▄█]/);
      callback.searchParams.set('state', state);
      callback.searchParams.set('code', 'fixture-browser-code');
      expect((await fetch(callback)).status).toBe(200);
      expect(await tty.done).toBe(0);
      expect(tty.output()).not.toMatch(/Press Enter|Replace existing credentials/);
      expect(tty.output()).toContain('connected for profile "work"');
      expect(tty.output()).not.toContain('fixture-browser-code');
      expect(JSON.parse(readFileSync(workFile(), 'utf8')).token).toBe('53424f54');
    }, 10_000);

    qrTest('rejects an invalid OAuth state without preventing terminal QR sign-in', async () => {
      const tty = terminal('--ascii', 'scanned');
      const url = await tty.oauthLink();
      const callback = new URL(url.searchParams.get('redirect_uri')!);
      callback.search = '?state=wrong&code=fixture-browser-code';
      expect((await fetch(callback)).status).toBe(400);
      await vi.waitFor(() => expect(tty.output()).toMatch(/Link unavailable.*invalid callback.*Continue with QR.*Ctrl\+C to cancel.*switchbot auth qr --browser --profile work/));
      expect(tty.output()).not.toMatch(/auth login --no-open|port 53245|fixture-browser-code/);
      expect(existsSync(workFile())).toBe(false);
      expect(await tty.done).toBe(0);
      expect(tty.output()).toContain('connected for profile "work"');
    }, 8_000);

    qrTest('keeps scanning and counting down when the OAuth callback cannot bind', async () => {
      const tty = terminal('--ascii', 'no-loopback');
      expect(await tty.done).toBe(0);
      expect(tty.output()).toContain('Expires in 00:30');
      expect(tty.output()).toMatch(/Link unavailable.*port 53245.*Continue with QR.*Ctrl\+C to cancel.*switchbot auth qr --browser --profile work/);
      expect(tty.output()).not.toMatch(/127\.0\.0\.1|auth login --no-open|invalid callback/);
      expect(tty.output()).toContain('connected for profile "work"');
    }, 8_000);

    qrTest('preserves the private config target when the OAuth callback port is busy', async () => {
      const tty = terminal('--ascii', 'callback-busy', 'work', 'after', '--config="$HOME/config.json"');
      expect(await tty.done).toBe(0);
      expect(tty.output()).toMatch(/[▀▄█][\s\S]*port 53245.*Continue with QR.*Ctrl\+C to cancel.*Set SWITCHBOT_CONFIG.*switchbot auth qr --browser --config "\$SWITCHBOT_CONFIG"/);
      expect(tty.output()).not.toMatch(/auth login --no-open|--profile work|127\.0\.0\.1/);
      expect(tty.output()).not.toContain(home);
      expect(JSON.parse(readFileSync(config, 'utf8')).token).toBe('53424f54');
      expect(existsSync(workFile())).toBe(false);
    }, 8_000);

    qrTest('opens a browser only on explicit request in a capable terminal', async () => {
      const tty = terminal('--browser');
      expect((await confirm(await privatePage())).status).toBe(200);
      expect(await tty.done).toBe(0);
      expect(tty.output()).toMatch(/cancel with Ctrl\+C.*switchbot auth qr --ascii --profile work/);
      expect(tty.output()).toContain('connected for profile "work"');
      expect(tty.output()).not.toMatch(/[▀▄█]|127\.0\.0\.1/);
    }, 10_000);

    qrTest.each(['small', 'dumb'])('gives actionable guidance instead of jumping from a %s terminal', async mode => {
      const tty = terminal('', mode);
      expect(await tty.done).toBe(mode === 'small' ? 1 : 2);
      expect(tty.output()).toContain('switchbot auth qr --browser --profile work');
      expect(tty.output()).not.toMatch(/--no-open|[▀▄█]|127\.0\.0\.1/);
      expect(existsSync(urlFile)).toBe(false);
      expect(existsSync(workFile())).toBe(false);
    });

    qrTest.each(['declined', 'expired', 'interrupt-verify'])('does not save when %s', async mode => {
      const tty = terminal('--ascii', mode, mode === 'declined' ? '' : 'work');
      if (mode === 'expired') {
        await tty.oauthLink();
        expect(tty.output()).toContain('Expires in 00:01');
      } else if (mode === 'declined') {
        await tty.answer('work', /type a profile name/);
        await tty.answer('no', /Profile: work/);
      }
      expect(await tty.done).toBe(1);
      expect(tty.output()).toContain(mode === 'expired' ? 'expired' : 'cancelled');
      expect(existsSync(workFile())).toBe(false);
      expect(existsSync(defaultFile())).toBe(false);
    }, 10_000);

    qrTest('prevents a second CLI from changing the same profile between native writes', async () => {
      const tty = terminal('', 'hold-write');
      const firstToken = join(home, 'work-token');
      await vi.waitFor(() => expect(existsSync(firstToken)).toBe(true), { timeout: 5_000 });
      const change = (name: string) => cli(['--profile', name, 'config', 'set-token', 'other', 'secret']);
      try {
        const [same, independent] = await Promise.all([change('work'), change('elsewhere')]);
        expect(same.code).toBe(1);
        expect(same.err).toContain('credential change is in progress');
        expect(existsSync(workFile())).toBe(false);
        expect(independent.code).toBe(0);
      } finally {
        writeFileSync(join(home, 'release'), '');
      }
      expect(await tty.done).toBe(0);
      expect(readFileSync(firstToken, 'utf8')).toBe('53424f54');
      expect(readFileSync(join(home, 'work-secret'), 'utf8')).toBe('53454352');
      expect((await change('work')).code).toBe(0);
    }, 14_000);

    qrTest.each([
      ['--config="  "', 'non-empty'],
      ['--profile=home', 'only one --profile'],
      ['--config="$HOME/one.json" --config "$HOME/two.json"', 'only one --config'],
      ['--json --config="$HOME/devices.json"', 'reserved'],
    ])('rejects ambiguous terminal targets (case %#)', async ([flags, reason]) => {
      mkdirSync(join(home, '.switchbot', 'profiles'), { recursive: true });
      writeFileSync(workFile(), previous);
      const tty = terminal('', '', 'work', 'after', flags);
      expect(await tty.done).toBe(2);
      expect(tty.output()).toContain(reason);
      expect(tty.output()).not.toContain(home);
      expect(tty.output()).not.toContain('Scan with the SwitchBot App');
      expect(readFileSync(workFile(), 'utf8')).toBe(previous);
    });

    qrTest('reports the real commit when interrupted inside the native keychain write', async () => {
      const tty = terminal('--ascii', 'interrupt-write');
      expect(await tty.done).toBe(0);
      expect(tty.output()).toContain('connected for profile "work"');
      expect(tty.output()).not.toContain('cancelled');
      expect(readFileSync(join(home, 'work-token'), 'utf8')).toBe('53424f54');
      expect(readFileSync(join(home, 'work-secret'), 'utf8')).toBe('53454352');
    }, 10_000);
  });
});
