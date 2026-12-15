import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getActiveProfile } from '../../src/lib/request-context.js';
import { getPrimedCredentials, __resetPrimedCredentials } from '../../src/credentials/prime.js';
import { CredentialChangePendingError } from '../../src/credentials/scope.js';
import { runCli } from '../helpers/cli.js';
import { registerCodexCommand, compareVersions } from '../../src/commands/codex.js';
import { VERSION } from '../../src/version.js';

const spawnSyncRepairMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ spawnSync: spawnSyncRepairMock }));

const runDoctorChecksMock = vi.hoisted(() => vi.fn());
vi.mock('../../src/commands/doctor.js', async (importOriginal) => {
  const actual = await importOriginal() as Record<string, unknown>;
  return { ...actual, runDoctorChecks: runDoctorChecksMock };
});

const checkCodexCliMock = vi.hoisted(() => vi.fn());
const checkCodexPluginNpmMock = vi.hoisted(() => vi.fn());
const checkCodexPluginRegisteredMock = vi.hoisted(() => vi.fn());
const registerCodexPluginMock = vi.hoisted(() => vi.fn());
vi.mock('../../src/install/codex-checks.js', async (importOriginal) => {
  const actual = await importOriginal() as Record<string, unknown>;
  return {
    ...actual,
    checkCodexCli: checkCodexCliMock,
    checkCodexPluginNpm: checkCodexPluginNpmMock,
    checkCodexPluginRegistered: checkCodexPluginRegisteredMock,
    registerCodexPlugin: registerCodexPluginMock,
    registerCodexPluginGit: registerCodexPluginMock,
    registerCodexPluginAuto: registerCodexPluginMock,
  };
});

const terminalLogin = vi.hoisted(() => vi.fn());
vi.mock('../../src/auth/terminal-scan-login.js', () => ({ runTerminalScanLogin: terminalLogin }));
const readStore = vi.hoisted(() => vi.fn());
vi.mock('../../src/credentials/keychain.js', async (importOriginal) => ({
  ...await importOriginal<Record<string, unknown>>(),
  selectCredentialStore: async () => ({
    name: 'keychain', get: readStore,
    read: async (profile: string) => await readStore(profile) ?? { token: null, secret: null },
  }),
}));

const tryLoadConfigMock = vi.hoisted(() => vi.fn());
vi.mock('../../src/config.js', async (importOriginal) => {
  const actual = await importOriginal() as Record<string, unknown>;
  return { ...actual, tryLoadConfig: tryLoadConfigMock };
});

function mockQrHelp() {
  spawnSyncRepairMock
    .mockReturnValueOnce({ status: 0, stdout: JSON.stringify({ data: { name: 'auth', subcommands: [{ name: 'login' }, { name: 'qr' }] } }) })
    .mockReturnValueOnce({ status: 0, stdout: JSON.stringify({ data: {
      name: 'qr',
      options: ['--no-wait', '--status [sessionId]', '--confirm <sessionId>', '--cancel <sessionId>'].map(flags => ({ flags })),
    } }) });
}

function makeBaseChecks() {
  return [
    { name: 'node',        status: 'ok' as const, detail: 'Node 22.x' },
    { name: 'path',        status: 'ok' as const, detail: 'switchbot on PATH' },
    { name: 'credentials', status: 'ok' as const, detail: 'file: ~/.switchbot/config.json' },
    { name: 'mcp',         status: 'ok' as const, detail: '5 tools registered' },
  ];
}

function makeChecks(overrides: Array<{ name: string; status: 'ok' | 'warn' | 'fail'; detail: unknown }> = []) {
  const base = [
    { name: 'node',                    status: 'ok' as const, detail: 'ok' },
    { name: 'path',                    status: 'ok' as const, detail: 'ok' },
    { name: 'credentials',             status: 'ok' as const, detail: 'ok' },
    { name: 'mcp',                     status: 'ok' as const, detail: 'ok' },
    { name: 'codex-cli',               status: 'ok' as const, detail: 'ok' },
    { name: 'codex-plugin-npm',        status: 'ok' as const, detail: 'ok' },
    { name: 'codex-plugin-registered', status: 'ok' as const, detail: 'ok' },
  ];
  for (const override of overrides) {
    const idx = base.findIndex((c) => c.name === override.name);
    if (idx >= 0) base[idx] = override as typeof base[0];
  }
  return base;
}

beforeEach(() => {
  runDoctorChecksMock.mockReset();
  checkCodexCliMock.mockReset();
  checkCodexPluginNpmMock.mockReset();
  checkCodexPluginRegisteredMock.mockReset();
  registerCodexPluginMock.mockReset();
  tryLoadConfigMock.mockReset();
});

describe('compareVersions (unit)', () => {
  it('equal versions return 0', () => {
    expect(compareVersions('3.7.3', '3.7.3')).toBe(0);
  });
  it('older < newer returns -1', () => {
    expect(compareVersions('3.7.0', '3.8.0')).toBe(-1);
  });
  it('newer > older returns 1', () => {
    expect(compareVersions('3.8.0', '3.7.0')).toBe(1);
  });
  it('pre-release stripped: 3.7.3 vs 3.8.0-rc.1 returns -1', () => {
    expect(compareVersions('3.7.3', '3.8.0-rc.1')).toBe(-1);
  });
  it('pre-release stripped: 3.8.0-rc.1 vs 3.7.3 returns 1', () => {
    expect(compareVersions('3.8.0-rc.1', '3.7.3')).toBe(1);
  });
  it('same core version with pre-release returns 0', () => {
    expect(compareVersions('3.8.0', '3.8.0-rc.1')).toBe(0);
  });
});

describe('switchbot codex doctor', () => {
  function setupAllOk() {
    runDoctorChecksMock.mockResolvedValue(makeBaseChecks());
    checkCodexCliMock.mockReturnValue({ name: 'codex-cli', status: 'ok', detail: 'found' });
    checkCodexPluginNpmMock.mockReturnValue({ name: 'codex-plugin-npm', status: 'ok', detail: 'v0.8.2' });
    checkCodexPluginRegisteredMock.mockReturnValue({ name: 'codex-plugin-registered', status: 'ok', detail: 'switchbot@pkg' });
  }

  it('exits 0 and prints 7 ok when all checks pass', async () => {
    setupAllOk();
    const { exitCode, stdout } = await runCli(registerCodexCommand, ['codex', 'doctor']);
    expect(exitCode).toBe(0);
    expect(stdout.join('\n')).toMatch(/7 ok/);
  });

  it('exits 1 when a codex-specific check fails', async () => {
    runDoctorChecksMock.mockResolvedValue(makeBaseChecks());
    checkCodexCliMock.mockReturnValue({ name: 'codex-cli', status: 'fail', detail: { message: 'not found on PATH' } });
    checkCodexPluginNpmMock.mockReturnValue({ name: 'codex-plugin-npm', status: 'ok', detail: 'v0.8.2' });
    checkCodexPluginRegisteredMock.mockReturnValue({ name: 'codex-plugin-registered', status: 'ok', detail: 'x' });
    const { exitCode } = await runCli(registerCodexCommand, ['codex', 'doctor']);
    expect(exitCode).toBe(1);
  });

  it('--json emits ok, overall, summary, checks keys', async () => {
    setupAllOk();
    const { stdout } = await runCli(registerCodexCommand, ['codex', 'doctor', '--json']);
    const parsed = JSON.parse(stdout.join('')) as Record<string, unknown>;
    const data = (parsed.data ?? parsed) as Record<string, unknown>;
    expect(data).toHaveProperty('ok', true);
    expect(data).toHaveProperty('overall', 'ok');
    expect(data).toHaveProperty('summary');
    expect(Array.isArray(data.checks)).toBe(true);
  });

  it('--quiet hides passing checks', async () => {
    runDoctorChecksMock.mockResolvedValue(makeBaseChecks());
    checkCodexCliMock.mockReturnValue({ name: 'codex-cli', status: 'ok', detail: 'found' });
    checkCodexPluginNpmMock.mockReturnValue({ name: 'codex-plugin-npm', status: 'ok', detail: 'x' });
    checkCodexPluginRegisteredMock.mockReturnValue({
      name: 'codex-plugin-registered', status: 'warn', detail: { message: 'not registered' },
    });
    const { stdout } = await runCli(registerCodexCommand, ['codex', 'doctor', '--quiet']);
    const out = stdout.join('\n');
    expect(out).toContain('codex-plugin-registered');
    expect(out).not.toContain('node');
  });

  it('calls runDoctorChecks with exactly 4 base sections and codex checks directly', async () => {
    setupAllOk();
    await runCli(registerCodexCommand, ['codex', 'doctor']);
    const sections: string[] = runDoctorChecksMock.mock.calls[0][0] as string[];
    expect(sections).toHaveLength(4);
    expect(sections).toContain('node');
    expect(sections).toContain('path');
    expect(sections).toContain('credentials');
    expect(sections).toContain('mcp');
    expect(checkCodexCliMock).toHaveBeenCalledOnce();
    expect(checkCodexPluginNpmMock).toHaveBeenCalledOnce();
    expect(checkCodexPluginRegisteredMock).toHaveBeenCalledOnce();
  });
});

describe('Codex QR authentication', () => {
  let home: string;
  const streams = [process.stdin, process.stdout, process.stderr];

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'switchbot-setup-'));
    const homeSpy = vi.spyOn(os, 'homedir').mockReturnValue(home);
    vi.stubEnv('SWITCHBOT_TOKEN', undefined);
    vi.stubEnv('SWITCHBOT_SECRET', undefined);
    vi.stubEnv('TERM', 'xterm');
    const descriptors = streams.map(stream => Object.getOwnPropertyDescriptor(stream, 'isTTY'));
    for (const stream of streams) Object.defineProperty(stream, 'isTTY', { configurable: true, value: true });
    terminalLogin.mockReset();
    readStore.mockReset();
    spawnSyncRepairMock.mockReset();
    tryLoadConfigMock.mockReturnValue(null);
    runDoctorChecksMock.mockResolvedValue(makeBaseChecks());
    checkCodexCliMock.mockReturnValue({ name: 'codex-cli', status: 'ok', detail: 'ok' });
    checkCodexPluginNpmMock.mockReturnValue({ name: 'codex-plugin-npm', status: 'ok', detail: 'ok' });
    checkCodexPluginRegisteredMock.mockReturnValue({ name: 'codex-plugin-registered', status: 'ok', detail: 'ok' });
    registerCodexPluginMock.mockReturnValue({ ok: true, pluginId: 'switchbot@switchbot', packageRoot: null });

    return () => {
      streams.forEach((stream, i) => {
        const descriptor = descriptors[i];
        if (descriptor) Object.defineProperty(stream, 'isTTY', descriptor);
        else Reflect.deleteProperty(stream, 'isTTY');
      });
      __resetPrimedCredentials();
      homeSpy.mockRestore();
      vi.unstubAllEnvs();
      fs.rmSync(home, { recursive: true, force: true });
    };
  });

  function run(command: 'setup' | 'repair', ...args: string[]) {
    const skip = command === 'setup' ? 'check-network,install-switchbot-cli' : 'remove-plugin';
    return runCli(registerCodexCommand, ['codex', command, '--skip', skip, ...args]);
  }

  it.each(['setup', 'repair'] as const)('%s keeps --config authoritative over --profile without printing the path', async command => {
    const configPath = path.join(home, 'private account.json');
    terminalLogin.mockResolvedValue({ state: 'connected', target: 'config' });
    const { exitCode, stdout, stderr } = await run(command, '--profile', 'staging', '--config', configPath);
    expect(exitCode).toBe(0);
    expect(terminalLogin).toHaveBeenCalledWith(expect.objectContaining({ profile: 'staging', configPath }), 'config');
    expect(stdout.join(' ')).toContain('specified --config file');
    expect(stdout.join(' ')).toContain('MCP uses the default profile');
    expect(stdout.join(' ')).toContain('switchbot --config "$SWITCHBOT_CONFIG" devices list');
    expect([...stdout, ...stderr].join(' ')).not.toContain(configPath);
    expect(readStore).not.toHaveBeenCalled();
  });

  it.each(['default', 'work'])('recognizes explicit --profile %s as the chosen QR destination', async profile => {
    terminalLogin.mockResolvedValue({ state: 'connected', target: 'profile', profile });
    readStore.mockResolvedValue({ token: 'test-token', secret: 'test-secret' });
    const { exitCode, stdout } = await run('setup', `--profile=${profile}`);
    expect(exitCode).toBe(0);
    expect(terminalLogin).toHaveBeenCalledWith(expect.objectContaining({ profile }), 'profile');
    expect(stdout.join(' ')).toContain(`Credentials saved to profile "${profile}"`);
  });

  it('keeps the implicit profile picker and reloads the chosen keychain entry before repair verification', async () => {
    const credentials = { token: 'new-token', secret: 'new-secret' };
    terminalLogin.mockResolvedValue({ state: 'connected', target: 'profile', profile: 'studio' });
    readStore.mockImplementation((profile: string) => profile === 'studio' ? credentials : null);
    let verifiedToken: string | undefined;
    runDoctorChecksMock.mockResolvedValueOnce(makeBaseChecks()).mockImplementationOnce(async () => {
      verifiedToken = getPrimedCredentials(getActiveProfile() ?? 'default')?.token;
      return makeBaseChecks();
    });

    const { exitCode, stdout } = await run('repair');
    expect(exitCode).toBe(0);
    expect(terminalLogin).toHaveBeenCalledWith(expect.objectContaining({ profile: 'default', configPath: undefined }), expect.any(Function));
    expect(stdout.join(' ')).toContain('profile "studio"');
    expect(stdout.join(' ')).toContain('switchbot --profile studio devices list');
    expect(verifiedToken).toBe(credentials.token);
    expect(stdout.join(' ')).not.toContain('new-token');
    expect(getActiveProfile()).toBeUndefined();
  });

  it.each([
    { args: ['--yes'], pipe: -1 },
    { args: ['--json'], pipe: -1 },
    { args: ['--format=json'], pipe: -1 },
    { args: [], pipe: 0 },
    { args: [], pipe: 1 },
    { args: [], pipe: 2 },
  ])('does not sign in with $args or a redirected stream ($pipe)', async ({ args, pipe }) => {
    if (pipe >= 0) Object.defineProperty(streams[pipe], 'isTTY', { configurable: true, value: false });
    mockQrHelp();
    const config = path.join(home, 'account.json');
    const { exitCode, stdout, stderr } = await run('setup', '--config', config, ...args);
    expect(exitCode).toBe(1);
    const output = [...stdout, ...stderr].join(' ');
    expect(output).toContain('credentials-missing');
    expect(output).toContain('private terminal');
    expect(output).toContain('official sign-in link below the countdown');
    expect(output).toContain('trusted private chat');
    expect(output).toContain('auth qr --no-wait --json');
    expect(output).toContain('SWITCHBOT_CONFIG');
    expect(output).not.toContain(config);
    expect(terminalLogin).not.toHaveBeenCalled();
    expect(spawnSyncRepairMock.mock.calls.map(([cmd, args]) => [cmd, ...args])).toEqual([
      ['switchbot', 'auth', '--help', '--json'],
      ['switchbot', 'auth', 'qr', '--help', '--json'],
    ]);
  });

  it.each(['setup', 'repair'] as const)('%s recommends scoped browser login when npx shadows a legacy CLI', async command => {
    const installed = path.join(home, 'bin');
    const temporary = path.join(home, '_npx', 'abc', 'node_modules', '.bin');
    vi.stubEnv('PATH', [temporary, installed].join(path.delimiter));
    vi.stubEnv('npm_command', 'exec');
    spawnSyncRepairMock.mockImplementation((_cmd, _args, { env }) => {
      const name = env.PATH === installed ? 'login' : 'qr';
      return { status: 0, stdout: JSON.stringify({ name: 'auth', subcommands: [{ name }] }) };
    });

    const { exitCode, stdout } = await run(command, '--profile', 'work', '--json');
    expect(exitCode).toBe(1);
    const step = command === 'setup' ? 'auth' : 're-auth';
    const outcome = JSON.parse(stdout.join('')).data.outcomes.find((o: { step: string }) => o.step === step);
    const { reason, hint } = JSON.parse(outcome.message);
    expect(reason).toBe('credentials-missing');
    expect(hint).toContain('switchbot --profile work auth login');
    expect(hint).toContain('private terminal');
    expect(hint).not.toMatch(/auth qr|--no-wait/);
    expect(terminalLogin).not.toHaveBeenCalled();
    expect(spawnSyncRepairMock).toHaveBeenCalledOnce();
  });

  it.each([
    { status: 0, stdout: 'private broken output' },
    { status: 1, stdout: '{"subcommands":[{"name":"login"}]}', stderr: 'private diagnostic' },
  ])('recommends an upgrade without guessing or exposing unreadable help (exit $status)', async probe => {
    spawnSyncRepairMock.mockReturnValue(probe);
    const { exitCode, stdout, stderr } = await run('repair', '--yes');
    expect(exitCode).toBe(1);
    const output = [...stdout, ...stderr].join(' ');
    expect(output).toContain('npm install -g @switchbot/openapi-cli@latest');
    expect(output).toContain('switchbot auth --help');
    expect(output).not.toMatch(/auth qr|auth login|--no-wait|private broken output|private diagnostic/);
    expect(terminalLogin).not.toHaveBeenCalled();
  });

  it('requires an upgrade rather than risking a legacy login to the wrong config destination', async () => {
    spawnSyncRepairMock.mockReturnValue({ status: 0, stdout: '{"subcommands":[{"name":"login"}]}' });
    const config = path.join(home, 'private.json');
    const { exitCode, stdout, stderr } = await run('repair', '--config', config, '--profile', 'ignored', '--yes');
    expect(exitCode).toBe(1);
    const output = [...stdout, ...stderr].join(' ');
    expect(output).toContain('npm install -g @switchbot/openapi-cli@latest');
    expect(output).toContain('switchbot --config "$SWITCHBOT_CONFIG" auth --help');
    expect(output).not.toMatch(/auth qr|auth login|--no-wait|--profile ignored/);
    expect(output).not.toContain(config);
    expect(terminalLogin).not.toHaveBeenCalled();
  });

  it('does not start a second login when a credential change is already pending', async () => {
    tryLoadConfigMock.mockImplementation(() => { throw new CredentialChangePendingError(); });
    const { exitCode, stdout } = await run('repair');
    expect(exitCode).toBe(1);
    expect(stdout.join(' ')).toContain('verify the same credential destination');
    expect(terminalLogin).not.toHaveBeenCalled();
  });

  it('reports cancellation without starting a second login or falling back to legacy auth', async () => {
    terminalLogin.mockResolvedValue({ state: 'cancelled', message: 'SwitchBot login was cancelled.' });
    const { exitCode, stdout } = await run('setup');
    expect(exitCode).toBe(1);
    expect(stdout.join(' ')).toContain('SwitchBot login was cancelled.');
    expect(stdout.join(' ')).toContain('see sign-in details above');
    expect(terminalLogin).toHaveBeenCalledOnce();
    expect(spawnSyncRepairMock).not.toHaveBeenCalled();
  });

  it('reports terminal login errors as a failed repair step', async () => {
    terminalLogin.mockRejectedValue(new Error('The terminal is too small for this QR code.'));
    const { exitCode, stdout } = await run('repair');
    expect(exitCode).toBe(1);
    expect(stdout.join(' ')).toContain('too small for this QR code');
    expect(terminalLogin).toHaveBeenCalledOnce();
    expect(spawnSyncRepairMock).not.toHaveBeenCalled();
  });
});

describe('switchbot codex repair', () => {
  beforeEach(() => {
    spawnSyncRepairMock.mockReset();
    runDoctorChecksMock.mockReset();
    checkCodexCliMock.mockReset();
    checkCodexPluginNpmMock.mockReset();
    checkCodexPluginRegisteredMock.mockReset();
    registerCodexPluginMock.mockReset();
    tryLoadConfigMock.mockReset();
  });

  it('--dry-run prints step list without running spawnSync', async () => {
    const { exitCode, stderr } = await runCli(
      registerCodexCommand,
      ['codex', 'repair', '--dry-run'],
    );
    expect(exitCode).toBe(0);
    const out = stderr.join('\n');
    expect(out).toContain('verify-cli');
    expect(out).toContain('re-auth');
    expect(out).toContain('auth qr');
    expect(out).toContain('preflight-plugin');
    expect(out).toContain('remove-plugin');
    expect(out).toContain('register-plugin');
    expect(out).toContain('doctor-verify');
    expect(out).toContain('No changes made');
    expect(spawnSyncRepairMock).not.toHaveBeenCalled();
  });

  it('exits 2 when verify-cli finds a fail-level check', async () => {
    runDoctorChecksMock.mockResolvedValueOnce([
      { name: 'node', status: 'fail', detail: 'Node 16 < required v18' },
      { name: 'path', status: 'ok', detail: 'ok' },
    ]);
    const { exitCode } = await runCli(registerCodexCommand, ['codex', 'repair', '--skip', 're-auth,preflight-plugin,remove-plugin,register-plugin,doctor-verify']);
    expect(exitCode).toBe(2);
  });

  it('--skip re-auth,remove-plugin marks those steps as skipped in --json output', async () => {
    // verify-cli: node+path ok
    runDoctorChecksMock.mockResolvedValueOnce([
      { name: 'node', status: 'ok', detail: 'ok' },
      { name: 'path', status: 'ok', detail: 'ok' },
    ]);
    // preflight-plugin: not registered → register-plugin will run
    checkCodexPluginRegisteredMock.mockReturnValueOnce({ name: 'codex-plugin-registered', status: 'fail', detail: { message: 'not found' } });
    // C4.3: register-plugin now mocks at the registerCodexPlugin boundary, not spawnSync.
    registerCodexPluginMock.mockReturnValueOnce({
      ok: true,
      pluginId: 'switchbot@codex-plugin',
      packageRoot: '/usr/local/lib/node_modules/@switchbot/codex-plugin',
    });
    // doctor-verify: all 7 checks ok (via runAllCodexDoctorChecks which calls runDoctorChecks + 3 codex checks)
    runDoctorChecksMock.mockResolvedValueOnce(makeBaseChecks()); // base 4 for doctor-verify
    checkCodexCliMock.mockReturnValue({ name: 'codex-cli', status: 'ok', detail: 'ok' });
    checkCodexPluginNpmMock.mockReturnValue({ name: 'codex-plugin-npm', status: 'ok', detail: 'ok' });
    checkCodexPluginRegisteredMock.mockReturnValue({ name: 'codex-plugin-registered', status: 'ok', detail: 'ok' });

    const { exitCode, stdout } = await runCli(
      registerCodexCommand,
      ['codex', 'repair', '--json', '--skip', 're-auth,remove-plugin'],
    );
    expect(exitCode).toBe(0);
    const parsed = JSON.parse(stdout.join('')) as { data?: { outcomes: Array<{ step: string; status: string }> }; outcomes?: Array<{ step: string; status: string }> };
    const outcomes = parsed.data?.outcomes ?? parsed.outcomes ?? [];
    const reAuth = outcomes.find((o) => o.step === 're-auth');
    const removePl = outcomes.find((o) => o.step === 'remove-plugin');
    expect(reAuth?.status).toBe('skipped');
    expect(removePl?.status).toBe('skipped');
    // C4.3: confirm we hit the shared helper (and only once for register-plugin)
    expect(registerCodexPluginMock).toHaveBeenCalledOnce();
  });

  it('exits 1 when register-plugin step fails', async () => {
    runDoctorChecksMock.mockResolvedValueOnce([
      { name: 'node', status: 'ok', detail: 'ok' },
      { name: 'path', status: 'ok', detail: 'ok' },
    ]);
    // preflight-plugin: not registered → register-plugin will run
    checkCodexPluginRegisteredMock.mockReturnValueOnce({ name: 'codex-plugin-registered', status: 'fail', detail: { message: 'not found' } });
    // C4.3: register-plugin failure surfaces via the shared helper's normalized error.
    registerCodexPluginMock.mockReturnValueOnce({
      ok: false,
      pluginId: 'switchbot@codex-plugin',
      packageRoot: '/usr/local/lib/node_modules/@switchbot/codex-plugin',
      error: 'exit 1: marketplace error',
      exitCode: 1,
      stderr: 'marketplace error',
    });
    // doctor-verify still runs after register-plugin fails — mock its runDoctorChecks call
    runDoctorChecksMock.mockResolvedValueOnce(makeBaseChecks());
    checkCodexCliMock.mockReturnValue({ name: 'codex-cli', status: 'ok', detail: 'ok' });
    checkCodexPluginNpmMock.mockReturnValue({ name: 'codex-plugin-npm', status: 'ok', detail: 'ok' });
    checkCodexPluginRegisteredMock.mockReturnValue({ name: 'codex-plugin-registered', status: 'ok', detail: 'ok' });

    const { exitCode } = await runCli(
      registerCodexCommand,
      ['codex', 'repair', '--skip', 're-auth,remove-plugin'],
    );
    // register-plugin failed → anyFailed=true → exit 1
    expect(exitCode).toBe(1);
  });

  it('emits a warning when a deprecated step name is passed to --skip', async () => {
    // verify-cli: node+path ok
    runDoctorChecksMock.mockResolvedValueOnce([
      { name: 'node', status: 'ok', detail: 'ok' },
      { name: 'path', status: 'ok', detail: 'ok' },
    ]);
    tryLoadConfigMock.mockReturnValue({ token: 't', secret: 's' });
    registerCodexPluginMock.mockReturnValueOnce({
      ok: true, pluginId: 'switchbot@codex-plugin', packageRoot: '/some/path',
    });
    runDoctorChecksMock.mockResolvedValueOnce(makeBaseChecks());
    checkCodexCliMock.mockReturnValue({ name: 'codex-cli', status: 'ok', detail: 'ok' });
    checkCodexPluginNpmMock.mockReturnValue({ name: 'codex-plugin-npm', status: 'ok', detail: 'ok' });
    checkCodexPluginRegisteredMock.mockReturnValue({ name: 'codex-plugin-registered', status: 'ok', detail: 'ok' });

    const { exitCode, stderr } = await runCli(
      registerCodexCommand,
      ['codex', 'repair', '--skip', 'install-codex-plugin,remove-plugin'],
    );
    expect(exitCode).toBe(0);
    const errOut = stderr.join('\n');
    expect(errOut).toContain('install-codex-plugin');
    expect(errOut).toMatch(/no.*effect|deprecated|no longer/i);
  });

  it('remove-plugin step also removes legacy ID switchbot@switchbot-skill (Fix 4)', async () => {
    // verify-cli passes
    runDoctorChecksMock.mockResolvedValueOnce([
      { name: 'node', status: 'ok', detail: 'ok' },
      { name: 'path', status: 'ok', detail: 'ok' },
    ]);
    // re-auth: credentials present → no spawn
    tryLoadConfigMock.mockReturnValue({ token: 't', secret: 's' });
    // preflight-plugin: not registered → remove-plugin and register-plugin will run
    checkCodexPluginRegisteredMock.mockReturnValueOnce({ name: 'codex-plugin-registered', status: 'fail', detail: { message: 'not found' } });
    // remove-plugin: resolveCodexPackageRoot npm root -g, then remove current id + legacy id
    spawnSyncRepairMock
      .mockReturnValueOnce({ status: 0, stdout: '/usr/local/lib/node_modules\n', stderr: '' }) // npm root -g
      .mockReturnValueOnce({ status: 0, stdout: '', stderr: '' })  // remove current id
      .mockReturnValueOnce({ status: 0, stdout: '', stderr: '' }); // remove legacy id
    // register-plugin: ok
    registerCodexPluginMock.mockReturnValueOnce({ ok: true, pluginId: 'switchbot@codex-plugin', packageRoot: null });
    // doctor-verify
    runDoctorChecksMock.mockResolvedValueOnce(makeBaseChecks());
    checkCodexCliMock.mockReturnValue({ name: 'codex-cli', status: 'ok', detail: 'ok' });
    checkCodexPluginNpmMock.mockReturnValue({ name: 'codex-plugin-npm', status: 'ok', detail: 'ok' });
    checkCodexPluginRegisteredMock.mockReturnValue({ name: 'codex-plugin-registered', status: 'ok', detail: 'ok' });

    const { exitCode } = await runCli(registerCodexCommand, ['codex', 'repair', '--skip', 're-auth']);
    expect(exitCode).toBe(0);
    const removeCalls = spawnSyncRepairMock.mock.calls.filter(
      (call) => (call[1] as string[]).includes('remove'),
    );
    const removedIds = removeCalls.map((call) => (call[1] as string[])[2]);
    expect(removedIds).toContain('switchbot@codex-plugin');
    expect(removedIds).toContain('switchbot@switchbot-skill');
  });

  it('remove-plugin falls back to default ID "switchbot@switchbot" when npm root -g fails', async () => {
    // verify-cli passes
    runDoctorChecksMock.mockResolvedValueOnce([
      { name: 'node', status: 'ok', detail: 'ok' },
      { name: 'path', status: 'ok', detail: 'ok' },
    ]);
    // preflight-plugin: not registered → remove-plugin and register-plugin will run
    checkCodexPluginRegisteredMock.mockReturnValueOnce({ name: 'codex-plugin-registered', status: 'fail', detail: { message: 'not found' } });
    // remove-plugin: npm root -g fails → fallback to 'switchbot@switchbot'
    spawnSyncRepairMock
      .mockReturnValueOnce({ status: 1, stdout: '', stderr: 'npm error' })  // npm root -g fails
      .mockReturnValueOnce({ status: 0, stdout: '', stderr: '' })           // remove switchbot@switchbot
      .mockReturnValueOnce({ status: 0, stdout: '', stderr: '' })           // remove switchbot@codex-plugin
      .mockReturnValueOnce({ status: 0, stdout: '', stderr: '' })           // remove switchbot@switchbot-skill
      .mockReturnValueOnce({ status: 0, stdout: '', stderr: '' });          // extra buffer
    // register-plugin: ok
    registerCodexPluginMock.mockReturnValueOnce({ ok: true, pluginId: 'switchbot@switchbot', packageRoot: null });
    // doctor-verify
    runDoctorChecksMock.mockResolvedValueOnce(makeBaseChecks());
    checkCodexCliMock.mockReturnValue({ name: 'codex-cli', status: 'ok', detail: 'ok' });
    checkCodexPluginNpmMock.mockReturnValue({ name: 'codex-plugin-npm', status: 'ok', detail: 'ok' });
    checkCodexPluginRegisteredMock.mockReturnValue({ name: 'codex-plugin-registered', status: 'ok', detail: 'ok' });

    const { exitCode } = await runCli(registerCodexCommand, ['codex', 'repair', '--skip', 're-auth']);
    expect(exitCode).toBe(0);
    const removeCalls = spawnSyncRepairMock.mock.calls.filter(
      (call) => (call[1] as string[]).includes('remove'),
    );
    const removedIds = removeCalls.map((call) => (call[1] as string[])[2]);
    expect(removedIds).toContain('switchbot@switchbot');
    expect(removedIds).toContain('switchbot@codex-plugin');
    expect(removedIds).toContain('switchbot@switchbot-skill');
  });

  it('preflight-plugin ok → remove-plugin and register-plugin are auto-skipped (idempotent)', async () => {
    runDoctorChecksMock.mockResolvedValueOnce([
      { name: 'node', status: 'ok', detail: 'ok' },
      { name: 'path', status: 'ok', detail: 'ok' },
    ]);
    tryLoadConfigMock.mockReturnValue({ token: 't', secret: 's' });
    // preflight-plugin: already registered → set pluginAlreadyOk
    checkCodexPluginRegisteredMock.mockReturnValueOnce({ name: 'codex-plugin-registered', status: 'ok', detail: { pluginName: 'switchbot@switchbot' } });
    // doctor-verify
    runDoctorChecksMock.mockResolvedValueOnce(makeBaseChecks());
    checkCodexCliMock.mockReturnValue({ name: 'codex-cli', status: 'ok', detail: 'ok' });
    checkCodexPluginNpmMock.mockReturnValue({ name: 'codex-plugin-npm', status: 'ok', detail: 'ok' });
    checkCodexPluginRegisteredMock.mockReturnValue({ name: 'codex-plugin-registered', status: 'ok', detail: 'ok' });

    const { exitCode, stdout } = await runCli(registerCodexCommand, ['codex', 'repair', '--json', '--skip', 're-auth']);
    expect(exitCode).toBe(0);
    const parsed = JSON.parse(stdout.join('')) as { data?: { outcomes: Array<{ step: string; status: string }> } };
    const outcomes = parsed.data!.outcomes;
    expect(outcomes.find((o) => o.step === 'preflight-plugin')?.status).toBe('ok');
    expect(outcomes.find((o) => o.step === 'remove-plugin')?.status).toBe('skipped');
    expect(outcomes.find((o) => o.step === 'register-plugin')?.status).toBe('skipped');
    // registerCodexPluginAuto must NOT be called
    expect(registerCodexPluginMock).not.toHaveBeenCalled();
  });

  it('preflight-plugin fail → remove-plugin and register-plugin run normally', async () => {
    runDoctorChecksMock.mockResolvedValueOnce([
      { name: 'node', status: 'ok', detail: 'ok' },
      { name: 'path', status: 'ok', detail: 'ok' },
    ]);
    tryLoadConfigMock.mockReturnValue({ token: 't', secret: 's' });
    // preflight-plugin: not registered
    checkCodexPluginRegisteredMock.mockReturnValueOnce({ name: 'codex-plugin-registered', status: 'fail', detail: { message: 'switchbot not found' } });
    // remove-plugin: npm root -g + removes
    spawnSyncRepairMock
      .mockReturnValueOnce({ status: 0, stdout: '/usr/local/lib/node_modules\n', stderr: '' })
      .mockReturnValueOnce({ status: 0, stdout: '', stderr: '' })
      .mockReturnValueOnce({ status: 0, stdout: '', stderr: '' });
    // register-plugin: ok
    registerCodexPluginMock.mockReturnValueOnce({ ok: true, pluginId: 'switchbot@switchbot', packageRoot: null });
    // doctor-verify
    runDoctorChecksMock.mockResolvedValueOnce(makeBaseChecks());
    checkCodexCliMock.mockReturnValue({ name: 'codex-cli', status: 'ok', detail: 'ok' });
    checkCodexPluginNpmMock.mockReturnValue({ name: 'codex-plugin-npm', status: 'ok', detail: 'ok' });
    checkCodexPluginRegisteredMock.mockReturnValue({ name: 'codex-plugin-registered', status: 'ok', detail: 'ok' });

    const { exitCode, stdout } = await runCli(registerCodexCommand, ['codex', 'repair', '--json', '--skip', 're-auth']);
    expect(exitCode).toBe(0);
    const parsed = JSON.parse(stdout.join('')) as { data?: { outcomes: Array<{ step: string; status: string }> } };
    const outcomes = parsed.data!.outcomes;
    expect(outcomes.find((o) => o.step === 'preflight-plugin')?.status).toBe('ok');
    expect(outcomes.find((o) => o.step === 'remove-plugin')?.status).toBe('ok');
    expect(outcomes.find((o) => o.step === 'register-plugin')?.status).toBe('ok');
    expect(registerCodexPluginMock).toHaveBeenCalledOnce();
  });
});

// ─── codex setup (C5) ────────────────────────────────────────────────────────

describe('switchbot codex setup', () => {
  beforeEach(() => {
    spawnSyncRepairMock.mockReset();
    runDoctorChecksMock.mockReset();
    checkCodexCliMock.mockReset();
    checkCodexPluginNpmMock.mockReset();
    checkCodexPluginRegisteredMock.mockReset();
    registerCodexPluginMock.mockReset();
    tryLoadConfigMock.mockReset();
    // Default: fast-path bypass for tests that set all other guards to ok.
    // Tests that explicitly test the fast path override this with mockReturnValue('ok').
    checkCodexPluginRegisteredMock.mockReturnValueOnce({ name: 'codex-plugin-registered', status: 'warn', detail: 'not yet' });
  });

  // ── version-aware install-switchbot-cli step ──────────────────────────────

  it('already installed → skips npm install and npm view (default no-upgrade)', async () => {
    checkCodexCliMock.mockReturnValueOnce({
      name: 'codex-cli', status: 'ok', detail: { path: '/usr/local/bin/codex' },
    });
    // npm ping succeeds (check-network step)
    spawnSyncRepairMock.mockReturnValueOnce({ status: 0, stdout: 'Ping success: ...', stderr: '' });
    // npm list -g: installed at VERSION — no --upgrade, so no npm view call follows
    spawnSyncRepairMock.mockReturnValueOnce({
      status: 0,
      stdout: JSON.stringify({ dependencies: { '@switchbot/openapi-cli': { version: VERSION } } }),
      stderr: '',
    });
    registerCodexPluginMock.mockReturnValueOnce({
      ok: true, pluginId: 'switchbot@codex-plugin', packageRoot: null,
    });
    tryLoadConfigMock.mockReturnValue({ token: 't', secret: 's' });
    runDoctorChecksMock.mockResolvedValueOnce(makeBaseChecks());
    checkCodexCliMock.mockReturnValue({ name: 'codex-cli', status: 'ok', detail: 'ok' });
    checkCodexPluginNpmMock.mockReturnValue({ name: 'codex-plugin-npm', status: 'ok', detail: 'ok' });
    checkCodexPluginRegisteredMock.mockReturnValue({ name: 'codex-plugin-registered', status: 'ok', detail: 'ok' });

    const { exitCode, stdout } = await runCli(registerCodexCommand, ['codex', 'setup', '--json']);
    expect(exitCode).toBe(0);
    const parsed = JSON.parse(stdout.join('')) as {
      data?: { outcomes: Array<{ step: string; status: string; message?: string }> };
    };
    const step = parsed.data!.outcomes.find((o) => o.step === 'install-switchbot-cli')!;
    expect(step.status).toBe('ok');
    expect(step.message).toMatch(/already installed/);
    // Without --upgrade no npm view or install calls should be made
    const viewCalls = spawnSyncRepairMock.mock.calls.filter(
      (c) => (c[1] as string[]).includes('view'),
    );
    expect(viewCalls).toHaveLength(0);
    const installCalls = spawnSyncRepairMock.mock.calls.filter(
      (c) => (c[1] as string[]).includes('install'),
    );
    expect(installCalls).toHaveLength(0);
  });

  it('--upgrade: outdated version (npm view detects newer) → auto-upgrades and reports versions', async () => {
    checkCodexCliMock.mockReturnValueOnce({
      name: 'codex-cli', status: 'ok', detail: { path: '/usr/local/bin/codex' },
    });
    // npm ping succeeds (check-network step)
    spawnSyncRepairMock.mockReturnValueOnce({ status: 0, stdout: 'Ping success: ...', stderr: '' });
    // npm list -g: installed at 1.0.0 (checked first before npm view)
    spawnSyncRepairMock.mockReturnValueOnce({
      status: 0,
      stdout: JSON.stringify({ dependencies: { '@switchbot/openapi-cli': { version: '1.0.0' } } }),
      stderr: '',
    });
    // npm view: latest is 99.0.0 (simulates a future release)
    spawnSyncRepairMock.mockReturnValueOnce({
      status: 0, stdout: '99.0.0\n', stderr: '',
    });
    // npm install -g succeeds
    spawnSyncRepairMock.mockReturnValueOnce({ status: 0, stdout: '', stderr: '' });
    // resolveInstalledVersion re-verify after upgrade
    spawnSyncRepairMock.mockReturnValueOnce({ status: 0, stdout: JSON.stringify({ dependencies: { '@switchbot/openapi-cli': { version: '99.0.0' } } }), stderr: '' });
    registerCodexPluginMock.mockReturnValueOnce({
      ok: true, pluginId: 'switchbot@codex-plugin', packageRoot: null,
    });
    tryLoadConfigMock.mockReturnValue({ token: 't', secret: 's' });
    runDoctorChecksMock.mockResolvedValueOnce(makeBaseChecks());
    checkCodexCliMock.mockReturnValue({ name: 'codex-cli', status: 'ok', detail: 'ok' });
    checkCodexPluginNpmMock.mockReturnValue({ name: 'codex-plugin-npm', status: 'ok', detail: 'ok' });
    checkCodexPluginRegisteredMock.mockReturnValue({ name: 'codex-plugin-registered', status: 'ok', detail: 'ok' });

    const { exitCode, stdout } = await runCli(registerCodexCommand, ['codex', 'setup', '--upgrade', '--json']);
    expect(exitCode).toBe(0);
    const parsed = JSON.parse(stdout.join('')) as {
      data?: { outcomes: Array<{ step: string; status: string; message?: string }> };
    };
    const step = parsed.data!.outcomes.find((o) => o.step === 'install-switchbot-cli')!;
    expect(step.status).toBe('ok');
    expect(step.message).toMatch(/upgraded/);
    expect(step.message).toContain('1.0.0');
    expect(step.message).toContain('99.0.0');
    const installCalls = spawnSyncRepairMock.mock.calls.filter(
      (c) => (c[1] as string[]).includes('install'),
    );
    expect(installCalls).toHaveLength(1);
  });

  it('--upgrade: upgrade failure returns failed outcome with npm stderr', async () => {
    checkCodexCliMock.mockReturnValueOnce({
      name: 'codex-cli', status: 'ok', detail: { path: '/usr/local/bin/codex' },
    });
    // npm ping succeeds (check-network step)
    spawnSyncRepairMock.mockReturnValueOnce({ status: 0, stdout: 'Ping success: ...', stderr: '' });
    // npm list -g: installed at 1.0.0 (checked first)
    spawnSyncRepairMock.mockReturnValueOnce({
      status: 0,
      stdout: JSON.stringify({ dependencies: { '@switchbot/openapi-cli': { version: '1.0.0' } } }),
      stderr: '',
    });
    // npm view: latest is 99.0.0
    spawnSyncRepairMock.mockReturnValueOnce({ status: 0, stdout: '99.0.0\n', stderr: '' });
    // npm install -g fails
    spawnSyncRepairMock.mockReturnValueOnce({ status: 1, stdout: '', stderr: 'EACCES permission denied' });
    // pipeline continues past the failed install step
    registerCodexPluginMock.mockReturnValueOnce({ ok: true, pluginId: 'switchbot@codex-plugin', packageRoot: null });
    tryLoadConfigMock.mockReturnValue({ token: 't', secret: 's' });
    runDoctorChecksMock.mockResolvedValueOnce(makeBaseChecks());
    checkCodexCliMock.mockReturnValue({ name: 'codex-cli', status: 'ok', detail: 'ok' });
    checkCodexPluginNpmMock.mockReturnValue({ name: 'codex-plugin-npm', status: 'ok', detail: 'ok' });
    checkCodexPluginRegisteredMock.mockReturnValue({ name: 'codex-plugin-registered', status: 'ok', detail: 'ok' });

    const { exitCode, stdout } = await runCli(registerCodexCommand, ['codex', 'setup', '--upgrade', '--yes', '--json']);
    expect(exitCode).toBe(1);
    const parsed = JSON.parse(stdout.join('')) as {
      data?: { outcomes: Array<{ step: string; status: string; message?: string }> };
    };
    const step = parsed.data!.outcomes.find((o) => o.step === 'install-switchbot-cli')!;
    expect(step.status).toBe('failed');
    expect(step.message).toContain('EACCES');
  });

  it('--upgrade: npm view offline → falls back to VERSION as latest, still upgrades if installed is older', async () => {
    checkCodexCliMock.mockReturnValueOnce({
      name: 'codex-cli', status: 'ok', detail: { path: '/usr/local/bin/codex' },
    });
    // npm ping succeeds (check-network step)
    spawnSyncRepairMock.mockReturnValueOnce({ status: 0, stdout: 'Ping success: ...', stderr: '' });
    // npm list -g: installed at 1.0.0 (checked first)
    spawnSyncRepairMock.mockReturnValueOnce({
      status: 0,
      stdout: JSON.stringify({ dependencies: { '@switchbot/openapi-cli': { version: '1.0.0' } } }),
      stderr: '',
    });
    // npm view fails (offline)
    spawnSyncRepairMock.mockReturnValueOnce({ status: 1, stdout: '', stderr: 'ENOTFOUND' });
    // npm install -g succeeds
    spawnSyncRepairMock.mockReturnValueOnce({ status: 0, stdout: '', stderr: '' });
    // resolveInstalledVersion re-verify after upgrade
    spawnSyncRepairMock.mockReturnValueOnce({ status: 0, stdout: JSON.stringify({ dependencies: { '@switchbot/openapi-cli': { version: VERSION } } }), stderr: '' });
    registerCodexPluginMock.mockReturnValueOnce({
      ok: true, pluginId: 'switchbot@codex-plugin', packageRoot: null,
    });
    tryLoadConfigMock.mockReturnValue({ token: 't', secret: 's' });
    runDoctorChecksMock.mockResolvedValueOnce(makeBaseChecks());
    checkCodexCliMock.mockReturnValue({ name: 'codex-cli', status: 'ok', detail: 'ok' });
    checkCodexPluginNpmMock.mockReturnValue({ name: 'codex-plugin-npm', status: 'ok', detail: 'ok' });
    checkCodexPluginRegisteredMock.mockReturnValue({ name: 'codex-plugin-registered', status: 'ok', detail: 'ok' });

    const { exitCode, stdout } = await runCli(registerCodexCommand, ['codex', 'setup', '--upgrade', '--json']);
    expect(exitCode).toBe(0);
    const parsed = JSON.parse(stdout.join('')) as {
      data?: { outcomes: Array<{ step: string; status: string; message?: string }> };
    };
    const step = parsed.data!.outcomes.find((o) => o.step === 'install-switchbot-cli')!;
    expect(step.status).toBe('ok');
    expect(step.message).toMatch(/upgraded/);
    expect(step.message).toContain(VERSION);
  });

  it('--upgrade: package already at latest version → no npm install, fast path bypassed', async () => {
    checkCodexCliMock.mockReturnValueOnce({
      name: 'codex-cli', status: 'ok', detail: { path: '/usr/local/bin/codex' },
    });
    // npm ping (check-network)
    spawnSyncRepairMock.mockReturnValueOnce({ status: 0, stdout: 'Ping success: ...', stderr: '' });
    // npm list -g: already installed at VERSION
    spawnSyncRepairMock.mockReturnValueOnce({
      status: 0,
      stdout: JSON.stringify({ dependencies: { '@switchbot/openapi-cli': { version: VERSION } } }),
      stderr: '',
    });
    // npm view: same VERSION (compareVersions returns 0 → no upgrade)
    spawnSyncRepairMock.mockReturnValueOnce({ status: 0, stdout: VERSION + '\n', stderr: '' });
    registerCodexPluginMock.mockReturnValueOnce({ ok: true, pluginId: 'switchbot@codex-plugin', packageRoot: null });
    tryLoadConfigMock.mockReturnValue({ token: 't', secret: 's' });
    runDoctorChecksMock.mockResolvedValueOnce(makeBaseChecks());
    checkCodexCliMock.mockReturnValue({ name: 'codex-cli', status: 'ok', detail: 'ok' });
    checkCodexPluginNpmMock.mockReturnValue({ name: 'codex-plugin-npm', status: 'ok', detail: 'ok' });
    checkCodexPluginRegisteredMock.mockReturnValue({ name: 'codex-plugin-registered', status: 'ok', detail: 'ok' });

    const { exitCode, stdout } = await runCli(registerCodexCommand, ['codex', 'setup', '--upgrade', '--json']);
    expect(exitCode).toBe(0);
    const parsed = JSON.parse(stdout.join('')) as {
      data?: { alreadyConfigured?: boolean; outcomes: Array<{ step: string; status: string; message?: string }> };
    };
    // --upgrade bypasses fast path → alreadyConfigured absent, full pipeline ran
    expect(parsed.data?.alreadyConfigured).toBeFalsy();
    expect(parsed.data?.outcomes.length).toBeGreaterThan(0);
    const step = parsed.data!.outcomes.find((o) => o.step === 'install-switchbot-cli')!;
    expect(step.status).toBe('ok');
    expect(step.message).toMatch(/already installed/);
    // No npm install should have been made (version is current)
    const installCalls = spawnSyncRepairMock.mock.calls.filter(
      (c) => (c[1] as string[]).includes('install'),
    );
    expect(installCalls).toHaveLength(0);
  });

  it('--dry-run prints the 6-step list without mutating', async () => {
    const { exitCode, stderr } = await runCli(
      registerCodexCommand,
      ['codex', 'setup', '--dry-run'],
    );
    expect(exitCode).toBe(0);
    const out = stderr.join('\n');
    expect(out).toContain('check-codex-cli');
    expect(out).toContain('check-network');
    expect(out).toContain('install-switchbot-cli');
    expect(out).not.toContain('install-codex-plugin');
    expect(out).toContain('register-plugin');
    expect(out).toContain('auth qr');
    expect(out).toContain('doctor-verify');
    expect(out).toContain('No changes made');
    expect(spawnSyncRepairMock).not.toHaveBeenCalled();
    expect(registerCodexPluginMock).not.toHaveBeenCalled();
  });

  it('--dry-run --json emits 6 ordered steps with skippable flags', async () => {
    const { exitCode, stdout } = await runCli(
      registerCodexCommand,
      ['codex', 'setup', '--dry-run', '--json'],
    );
    expect(exitCode).toBe(0);
    const parsed = JSON.parse(stdout.join('')) as {
      data?: { dryRun: boolean; steps: Array<{ name: string; skippable: boolean; willSkip: boolean }> };
      dryRun?: boolean;
      steps?: Array<{ name: string; skippable: boolean; willSkip: boolean }>;
    };
    const data = parsed.data ?? parsed;
    expect(data.dryRun).toBe(true);
    expect(data.steps).toHaveLength(6);
    expect(data.steps?.map((s) => s.name)).toEqual([
      'check-codex-cli', 'check-network', 'install-switchbot-cli', 'register-plugin', 'auth', 'doctor-verify',
    ]);
    const skippable = Object.fromEntries(data.steps!.map((s) => [s.name, s.skippable]));
    expect(skippable['check-network']).toBe(true);
    expect(skippable['install-switchbot-cli']).toBe(true);
    expect(skippable['auth']).toBe(true);
    expect(skippable['check-codex-cli']).toBe(false);
    expect(skippable['register-plugin']).toBe(false);
    expect(skippable['doctor-verify']).toBe(false);
  });

  it('exits 2 with "not skippable" when --skip targets a non-skippable step', async () => {
    const { exitCode, stderr } = await runCli(
      registerCodexCommand,
      ['codex', 'setup', '--skip', 'register-plugin'],
    );
    expect(exitCode).toBe(2);
    expect(stderr.join('\n')).toContain("invalid --skip: 'register-plugin' is not skippable");
  });

  it('exits 2 when check-codex-cli fails (preflight)', async () => {
    // Persistent fail so both fast-path check and pipeline step return fail
    checkCodexCliMock.mockReturnValue({
      name: 'codex-cli', status: 'fail', detail: { message: 'codex CLI not found on PATH' },
    });
    const { exitCode, stdout } = await runCli(
      registerCodexCommand,
      ['codex', 'setup', '--json'],
    );
    expect(exitCode).toBe(2);
    const parsed = JSON.parse(stdout.join('')) as {
      data?: { ok: boolean; preflightFailed: boolean; outcomes: Array<{ step: string; status: string }> };
    };
    const data = parsed.data!;
    expect(data.preflightFailed).toBe(true);
    // Only the first step ran — subsequent steps must be absent
    expect(data.outcomes).toHaveLength(1);
    expect(data.outcomes[0].step).toBe('check-codex-cli');
    expect(data.outcomes[0].status).toBe('failed');
    // register-plugin must NOT have been called when preflight short-circuits
    expect(registerCodexPluginMock).not.toHaveBeenCalled();
  });

  it('--yes with credentials missing returns failed auth and private sign-in guidance', async () => {
    checkCodexCliMock.mockReturnValueOnce({
      name: 'codex-cli', status: 'ok', detail: { path: '/usr/local/bin/codex', version: 'codex 1.2.3' },
    });
    // npm ping succeeds (check-network step)
    spawnSyncRepairMock.mockReturnValueOnce({ status: 0, stdout: 'Ping success: ...', stderr: '' });
    // install-switchbot-cli step: npm list -g (no --upgrade, so no npm view call)
    spawnSyncRepairMock.mockReturnValueOnce({
      status: 0,
      stdout: JSON.stringify({ dependencies: { '@switchbot/openapi-cli': { version: VERSION } } }),
      stderr: '',
    });
    // register-plugin: Route B (registerCodexPluginGit) succeeds — no npm install needed
    registerCodexPluginMock.mockReturnValueOnce({
      ok: true, pluginId: 'switchbot@codex-plugin', packageRoot: null,
    });
    // credentials missing
    tryLoadConfigMock.mockReturnValue(null);
    mockQrHelp();
    // doctor-verify still runs (4 base + 3 codex)
    runDoctorChecksMock.mockResolvedValueOnce(makeBaseChecks());
    checkCodexCliMock.mockReturnValue({ name: 'codex-cli', status: 'ok', detail: 'ok' });
    checkCodexPluginNpmMock.mockReturnValue({ name: 'codex-plugin-npm', status: 'ok', detail: 'ok' });
    checkCodexPluginRegisteredMock.mockReturnValue({ name: 'codex-plugin-registered', status: 'ok', detail: 'ok' });

    const { exitCode, stdout } = await runCli(
      registerCodexCommand,
      ['codex', 'setup', '--yes', '--json'],
    );
    expect(exitCode).toBe(1); // anyFailed → 1, not preflight (which would be 2)
    const parsed = JSON.parse(stdout.join('')) as {
      data?: { outcomes: Array<{ step: string; status: string; message?: string }> };
    };
    const auth = parsed.data!.outcomes.find((o) => o.step === 'auth');
    expect(auth?.status).toBe('failed');
    expect(auth?.message).toContain('credentials-missing');
    expect(auth?.message).toContain('switchbot auth qr');
    expect(auth?.message).toContain('--no-wait --json');
  });

  it('--skip install-switchbot-cli marks the step as skipped and continues', async () => {
    checkCodexCliMock.mockReturnValueOnce({
      name: 'codex-cli', status: 'ok', detail: { path: '/usr/local/bin/codex' },
    });
    // npm ping succeeds (check-network step runs even when install-switchbot-cli is skipped)
    spawnSyncRepairMock.mockReturnValueOnce({ status: 0, stdout: 'Ping success: ...', stderr: '' });
    // register-plugin: Route B succeeds — no npm install needed
    registerCodexPluginMock.mockReturnValueOnce({
      ok: true, pluginId: 'switchbot@codex-plugin', packageRoot: null,
    });
    // credentials present → auth ok without spawn
    tryLoadConfigMock.mockReturnValue({ token: 't', secret: 's' });
    runDoctorChecksMock.mockResolvedValueOnce(makeBaseChecks());
    checkCodexCliMock.mockReturnValue({ name: 'codex-cli', status: 'ok', detail: 'ok' });
    checkCodexPluginNpmMock.mockReturnValue({ name: 'codex-plugin-npm', status: 'ok', detail: 'ok' });
    checkCodexPluginRegisteredMock.mockReturnValue({ name: 'codex-plugin-registered', status: 'ok', detail: 'ok' });

    const { exitCode, stdout } = await runCli(
      registerCodexCommand,
      ['codex', 'setup', '--skip', 'install-switchbot-cli', '--json'],
    );
    expect(exitCode).toBe(0);
    const parsed = JSON.parse(stdout.join('')) as {
      data?: { outcomes: Array<{ step: string; status: string }> };
    };
    const step = parsed.data!.outcomes.find((o) => o.step === 'install-switchbot-cli');
    expect(step?.status).toBe('skipped');
    // check-network calls npm ping; no npm install calls
    const installCalls = spawnSyncRepairMock.mock.calls.filter(
      (c) => (c[1] as string[]).includes('install'),
    );
    expect(installCalls).toHaveLength(0);
  });

  it('install-switchbot-cli failure exits 1 (not 2 — only check-codex-cli is preflight)', async () => {
    checkCodexCliMock.mockReturnValueOnce({
      name: 'codex-cli', status: 'ok', detail: { path: '/usr/local/bin/codex' },
    });
    // npm ping succeeds (check-network step)
    spawnSyncRepairMock.mockReturnValueOnce({ status: 0, stdout: 'Ping success: ...', stderr: '' });
    // npm list -g says not installed (no npm view without --upgrade)
    spawnSyncRepairMock.mockReturnValueOnce({ status: 1, stdout: '{}', stderr: '' });
    // npm view: called because not installed and fetchLatestPublishedVersion is needed
    spawnSyncRepairMock.mockReturnValueOnce({ status: 0, stdout: VERSION + '\n', stderr: '' });
    // npm install -g fails
    spawnSyncRepairMock.mockReturnValueOnce({ status: 1, stdout: '', stderr: 'EACCES' });
    // register-plugin: Route B succeeds (continues after non-preflight failure)
    registerCodexPluginMock.mockReturnValueOnce({
      ok: true, pluginId: 'switchbot@codex-plugin', packageRoot: null,
    });
    // auth: credentials present
    tryLoadConfigMock.mockReturnValue({ token: 't', secret: 's' });
    // doctor-verify
    runDoctorChecksMock.mockResolvedValueOnce(makeBaseChecks());
    checkCodexCliMock.mockReturnValue({ name: 'codex-cli', status: 'ok', detail: 'ok' });
    checkCodexPluginNpmMock.mockReturnValue({ name: 'codex-plugin-npm', status: 'ok', detail: 'ok' });
    checkCodexPluginRegisteredMock.mockReturnValue({ name: 'codex-plugin-registered', status: 'ok', detail: 'ok' });

    const { exitCode, stdout } = await runCli(
      registerCodexCommand,
      ['codex', 'setup', '--json'],
    );
    expect(exitCode).toBe(1); // anyFailed but not preflight → 1
    const parsed = JSON.parse(stdout.join('')) as {
      data?: { preflightFailed: boolean; outcomes: Array<{ step: string; status: string }> };
    };
    expect(parsed.data!.preflightFailed).toBe(false);
    expect(parsed.data!.outcomes).toHaveLength(6); // all 6 steps ran (no preflight halt)
    expect(parsed.data!.outcomes.find((o) => o.step === 'install-switchbot-cli')?.status).toBe('failed');
    // register-plugin still got called despite the earlier failure
    expect(registerCodexPluginMock).toHaveBeenCalledOnce();
  });

  it('installs @switchbot/codex-plugin on demand when Route B fails', async () => {
    checkCodexCliMock.mockReturnValueOnce({
      name: 'codex-cli', status: 'ok', detail: { path: '/usr/local/bin/codex' },
    });
    // npm ping succeeds (check-network step)
    spawnSyncRepairMock.mockReturnValueOnce({ status: 0, stdout: 'Ping success: ...', stderr: '' });
    // install-switchbot-cli: already installed (no npm view without --upgrade)
    spawnSyncRepairMock.mockReturnValueOnce({
      status: 0,
      stdout: JSON.stringify({ dependencies: { '@switchbot/openapi-cli': { version: VERSION } } }),
      stderr: '',
    });
    // register-plugin: registerCodexPluginAuto handles Route B failure + on-demand install internally.
    // Non-null packageRoot signals Route A was used (tested thoroughly in codex-checks.test.ts).
    registerCodexPluginMock.mockReturnValueOnce({
      ok: true, pluginId: 'switchbot@codex-plugin', packageRoot: '/some/path',
    });
    tryLoadConfigMock.mockReturnValue({ token: 't', secret: 's' });
    runDoctorChecksMock.mockResolvedValueOnce(makeBaseChecks());
    checkCodexCliMock.mockReturnValue({ name: 'codex-cli', status: 'ok', detail: 'ok' });
    checkCodexPluginNpmMock.mockReturnValue({ name: 'codex-plugin-npm', status: 'ok', detail: 'ok' });
    checkCodexPluginRegisteredMock.mockReturnValue({ name: 'codex-plugin-registered', status: 'ok', detail: 'ok' });

    const { exitCode, stdout } = await runCli(
      registerCodexCommand,
      ['codex', 'setup', '--json'],
    );
    expect(exitCode).toBe(0);
    const parsed = JSON.parse(stdout.join('')) as {
      data?: { outcomes: Array<{ step: string; status: string; message?: string }> };
    };
    // No standalone install-codex-plugin step — on-demand install is inside registerCodexPluginAuto
    expect(parsed.data!.outcomes.find((o) => o.step === 'install-codex-plugin')).toBeUndefined();
    const registerStep = parsed.data!.outcomes.find((o) => o.step === 'register-plugin');
    expect(registerStep?.status).toBe('ok');
    expect(registerStep?.message).toContain('Route A fallback');
    // registerCodexPluginAuto called once; internal npm calls tested in codex-checks.test.ts
    expect(registerCodexPluginMock).toHaveBeenCalledOnce();
  });

  it('check-network ok when npm ping succeeds', async () => {
    checkCodexCliMock.mockReturnValueOnce({
      name: 'codex-cli', status: 'ok', detail: { path: '/usr/local/bin/codex' },
    });
    // npm ping succeeds
    spawnSyncRepairMock.mockReturnValueOnce({ status: 0, stdout: 'Ping success: ...', stderr: '' });
    // npm list -g: already installed at VERSION (no npm view without --upgrade)
    spawnSyncRepairMock.mockReturnValueOnce({
      status: 0,
      stdout: JSON.stringify({ dependencies: { '@switchbot/openapi-cli': { version: VERSION } } }),
      stderr: '',
    });
    registerCodexPluginMock.mockReturnValueOnce({ ok: true, pluginId: 'switchbot@codex-plugin', packageRoot: null });
    tryLoadConfigMock.mockReturnValue({ token: 't', secret: 's' });
    runDoctorChecksMock.mockResolvedValueOnce(makeBaseChecks());
    checkCodexCliMock.mockReturnValue({ name: 'codex-cli', status: 'ok', detail: 'ok' });
    checkCodexPluginNpmMock.mockReturnValue({ name: 'codex-plugin-npm', status: 'ok', detail: 'ok' });
    checkCodexPluginRegisteredMock.mockReturnValue({ name: 'codex-plugin-registered', status: 'ok', detail: 'ok' });

    const { exitCode, stdout } = await runCli(registerCodexCommand, ['codex', 'setup', '--json']);
    expect(exitCode).toBe(0);
    const parsed = JSON.parse(stdout.join('')) as {
      data?: { hasWarnings?: boolean; outcomes: Array<{ step: string; status: string; message?: string }> };
    };
    const step = parsed.data!.outcomes.find((o) => o.step === 'check-network')!;
    expect(step.status).toBe('ok');
    expect(step.message).toContain('reachable');
    // Fix 3: no warnings → hasWarnings must be falsy
    expect(parsed.data?.hasWarnings).toBeFalsy();
  });

  it('check-network warn when npm ping fails, includes config.toml hint', async () => {
    checkCodexCliMock.mockReturnValueOnce({
      name: 'codex-cli', status: 'ok', detail: { path: '/usr/local/bin/codex' },
    });
    // npm ping fails (offline / sandboxed)
    spawnSyncRepairMock.mockReturnValueOnce({ status: 1, stdout: '', stderr: 'ENOTFOUND' });
    // install-switchbot-cli is auto-skipped when check-network warns — no npm view or npm list -g mocks needed
    registerCodexPluginMock.mockReturnValueOnce({ ok: true, pluginId: 'switchbot@codex-plugin', packageRoot: null });
    tryLoadConfigMock.mockReturnValue({ token: 't', secret: 's' });
    runDoctorChecksMock.mockResolvedValueOnce(makeBaseChecks());
    checkCodexCliMock.mockReturnValue({ name: 'codex-cli', status: 'ok', detail: 'ok' });
    checkCodexPluginNpmMock.mockReturnValue({ name: 'codex-plugin-npm', status: 'ok', detail: 'ok' });
    checkCodexPluginRegisteredMock.mockReturnValue({ name: 'codex-plugin-registered', status: 'ok', detail: 'ok' });

    const { exitCode, stdout } = await runCli(registerCodexCommand, ['codex', 'setup', '--json']);
    // warn is non-blocking — overall should still be 0 if other steps succeed
    expect(exitCode).toBe(0);
    const parsed = JSON.parse(stdout.join('')) as {
      data?: { hasWarnings?: boolean; outcomes: Array<{ step: string; status: string; message?: string }> };
    };
    const step = parsed.data!.outcomes.find((o) => o.step === 'check-network')!;
    expect(step.status).toBe('warn');
    expect(step.message).toContain('sandbox_workspace_write');
    expect(step.message).toContain('network_access = true');
    expect(step.message).toContain('~/.codex/config.toml');
    // Fix 1: install-switchbot-cli auto-skipped when network is offline
    const installStep = parsed.data!.outcomes.find((o) => o.step === 'install-switchbot-cli')!;
    expect(installStep.status).toBe('skipped');
    expect(installStep.message).toMatch(/skipped|unreachable/);
    // Fix 3: hasWarnings must be true when any step returned warn
    expect(parsed.data?.hasWarnings).toBe(true);
  });

  it('fast path: already configured → exits 0 with alreadyConfigured:true, no register call', async () => {
    checkCodexCliMock.mockReturnValue({ name: 'codex-cli', status: 'ok', detail: { path: '/usr/local/bin/codex' } });
    tryLoadConfigMock.mockReturnValue({ token: 't', secret: 's' });
    checkCodexPluginNpmMock.mockReturnValue({ name: 'codex-plugin-npm', status: 'ok', detail: 'ok' });
    checkCodexPluginRegisteredMock.mockReset();
    checkCodexPluginRegisteredMock.mockReturnValue({ name: 'codex-plugin-registered', status: 'ok', detail: { pluginName: 'switchbot@switchbot' } });

    const { exitCode, stdout } = await runCli(registerCodexCommand, ['codex', 'setup', '--json']);
    expect(exitCode).toBe(0);
    const parsed = JSON.parse(stdout.join('')) as {
      data?: { ok: boolean; alreadyConfigured: boolean; outcomes: unknown[] };
    };
    expect(parsed.data?.ok).toBe(true);
    expect(parsed.data?.alreadyConfigured).toBe(true);
    expect(parsed.data?.outcomes).toHaveLength(0);
    expect(registerCodexPluginMock).not.toHaveBeenCalled();
  });

  it('fast path: already configured → prints "Already configured" to stdout (non-JSON)', async () => {
    checkCodexCliMock.mockReturnValue({ name: 'codex-cli', status: 'ok', detail: { path: '/usr/local/bin/codex' } });
    tryLoadConfigMock.mockReturnValue({ token: 't', secret: 's' });
    checkCodexPluginNpmMock.mockReturnValue({ name: 'codex-plugin-npm', status: 'ok', detail: 'ok' });
    checkCodexPluginRegisteredMock.mockReset();
    checkCodexPluginRegisteredMock.mockReturnValue({ name: 'codex-plugin-registered', status: 'ok', detail: { pluginName: 'switchbot@switchbot' } });

    const { exitCode, stdout } = await runCli(registerCodexCommand, ['codex', 'setup']);
    expect(exitCode).toBe(0);
    const out = stdout.join('\n');
    expect(out).toMatch(/already configured/i);
    expect(out).toMatch(/switchbot codex doctor/);
  });

  it('fast path bypassed when --skip is non-empty', async () => {
    checkCodexCliMock.mockReturnValueOnce({ name: 'codex-cli', status: 'ok', detail: { path: '/usr/local/bin/codex' } });
    // check-network is skipped → no npm ping call
    // install-switchbot-cli: npm list -g shows already installed
    spawnSyncRepairMock.mockReturnValueOnce({
      status: 0,
      stdout: JSON.stringify({ dependencies: { '@switchbot/openapi-cli': { version: VERSION } } }),
      stderr: '',
    });
    registerCodexPluginMock.mockReturnValueOnce({ ok: true, pluginId: 'switchbot@switchbot', packageRoot: null });
    tryLoadConfigMock.mockReturnValue({ token: 't', secret: 's' });
    runDoctorChecksMock.mockResolvedValueOnce(makeBaseChecks());
    checkCodexCliMock.mockReturnValue({ name: 'codex-cli', status: 'ok', detail: 'ok' });
    checkCodexPluginNpmMock.mockReturnValue({ name: 'codex-plugin-npm', status: 'ok', detail: 'ok' });
    checkCodexPluginRegisteredMock.mockReturnValue({ name: 'codex-plugin-registered', status: 'ok', detail: 'ok' });

    const { exitCode, stdout } = await runCli(
      registerCodexCommand,
      ['codex', 'setup', '--json', '--skip', 'check-network'],
    );
    expect(exitCode).toBe(0);
    const parsed = JSON.parse(stdout.join('')) as {
      data?: { alreadyConfigured?: boolean; outcomes: Array<{ step: string }> };
    };
    expect(parsed.data?.alreadyConfigured).toBeFalsy();
    expect(parsed.data?.outcomes.length).toBeGreaterThan(0);
  });

  // ── Guards: our changes must not affect setup ─────────────────────────────

  it('register-plugin always runs in setup even when checkCodexPluginRegistered returns ok mid-pipeline', async () => {
    // Scenario: fast path is bypassed (isAlreadyConfigured → false because beforeEach returns warn
    // for the first checkCodexPluginRegistered call), but during the pipeline itself the check
    // returns ok. Setup must NOT apply the repair-style idempotency skip — it has no preflight-plugin
    // step, so registerCodexPluginAuto must always be called exactly once.
    checkCodexCliMock.mockReturnValueOnce({ name: 'codex-cli', status: 'ok', detail: { path: '/usr/bin/codex' } });
    spawnSyncRepairMock.mockReturnValueOnce({ status: 0, stdout: 'Ping success', stderr: '' });
    spawnSyncRepairMock.mockReturnValueOnce({
      status: 0,
      stdout: JSON.stringify({ dependencies: { '@switchbot/openapi-cli': { version: VERSION } } }),
      stderr: '',
    });
    registerCodexPluginMock.mockReturnValueOnce({ ok: true, pluginId: 'switchbot@switchbot', packageRoot: null });
    tryLoadConfigMock.mockReturnValue({ token: 't', secret: 's' });
    runDoctorChecksMock.mockResolvedValueOnce(makeBaseChecks());
    checkCodexCliMock.mockReturnValue({ name: 'codex-cli', status: 'ok', detail: 'ok' });
    checkCodexPluginNpmMock.mockReturnValue({ name: 'codex-plugin-npm', status: 'ok', detail: 'ok' });
    // Plugin appears already registered mid-pipeline (should not cause register-plugin to skip)
    checkCodexPluginRegisteredMock.mockReturnValue({ name: 'codex-plugin-registered', status: 'ok', detail: { pluginName: 'switchbot@switchbot' } });

    const { exitCode, stdout } = await runCli(registerCodexCommand, ['codex', 'setup', '--json']);
    expect(exitCode).toBe(0);
    const parsed = JSON.parse(stdout.join('')) as {
      data?: { outcomes: Array<{ step: string; status: string }> };
    };
    expect(parsed.data!.outcomes.find((o) => o.step === 'register-plugin')?.status).toBe('ok');
    // registerCodexPluginAuto must be called — no idempotency skip in setup
    expect(registerCodexPluginMock).toHaveBeenCalledOnce();
  });

  it('exits 1 when register-plugin fails during setup', async () => {
    checkCodexCliMock.mockReturnValueOnce({ name: 'codex-cli', status: 'ok', detail: { path: '/usr/bin/codex' } });
    spawnSyncRepairMock.mockReturnValueOnce({ status: 0, stdout: 'Ping success', stderr: '' });
    spawnSyncRepairMock.mockReturnValueOnce({
      status: 0,
      stdout: JSON.stringify({ dependencies: { '@switchbot/openapi-cli': { version: VERSION } } }),
      stderr: '',
    });
    registerCodexPluginMock.mockReturnValueOnce({
      ok: false,
      pluginId: 'switchbot@switchbot',
      packageRoot: null,
      error: 'marketplace-add exit 1: no supported manifest',
      exitCode: 1,
      stderr: 'no supported manifest',
    });
    tryLoadConfigMock.mockReturnValue({ token: 't', secret: 's' });
    // doctor-verify still runs after register-plugin fails
    runDoctorChecksMock.mockResolvedValueOnce(makeBaseChecks());
    checkCodexCliMock.mockReturnValue({ name: 'codex-cli', status: 'ok', detail: 'ok' });
    checkCodexPluginNpmMock.mockReturnValue({ name: 'codex-plugin-npm', status: 'ok', detail: 'ok' });
    checkCodexPluginRegisteredMock.mockReturnValue({ name: 'codex-plugin-registered', status: 'ok', detail: 'ok' });

    const { exitCode, stdout } = await runCli(registerCodexCommand, ['codex', 'setup', '--json']);
    expect(exitCode).toBe(1);
    const parsed = JSON.parse(stdout.join('')) as {
      data?: { ok: boolean; outcomes: Array<{ step: string; status: string; message?: string }> };
    };
    expect(parsed.data?.ok).toBe(false);
    const step = parsed.data!.outcomes.find((o) => o.step === 'register-plugin')!;
    expect(step.status).toBe('failed');
    expect(step.message).toContain('marketplace-add');
  });
});
