import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { runCli } from '../helpers/cli.js';
import { registerGeminiCommand } from '../../src/commands/gemini.js';

const spawnSyncMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<Record<string, unknown>>(),
  spawnSync: spawnSyncMock,
}));

const terminalLogin = vi.hoisted(() => vi.fn());
vi.mock('../../src/auth/terminal-scan-login.js', () => ({ runTerminalScanLogin: terminalLogin }));
const tryLoadConfig = vi.hoisted(() => vi.fn());
vi.mock('../../src/config.js', async (importOriginal) => ({
  ...await importOriginal<Record<string, unknown>>(),
  tryLoadConfig,
}));

vi.mock('../../src/install/gemini-checks.js', () => ({
  checkGeminiCli:    vi.fn(() => ({ name: 'check-gemini-cli',    status: 'ok', detail: { version: '0.1.12' } })),
  checkMcpRegistered: vi.fn(() => ({ name: 'check-mcp-registered', status: 'ok', detail: 'registered' })),
  registerMcp:        vi.fn(() => ({ ok: true })),
  GEMINI_SETTINGS_PATH: '/home/user/.gemini/settings.json',
}));

vi.mock('../../src/commands/doctor.js', async (importOriginal) => {
  const actual = await importOriginal() as Record<string, unknown>;
  return {
    ...actual,
    runDoctorChecks: vi.fn(async () => []),
    formatDoctorChecks: vi.fn(),
  };
});

import { buildProgram } from '../../src/program-builder.js';

describe('gemini command registration', () => {
  it('registers gemini command on the root program', () => {
    const program = buildProgram();
    expect(program.commands.find((c) => c.name() === 'gemini')).toBeDefined();
  });

  it('registers setup subcommand', () => {
    const program = buildProgram();
    const gemini = program.commands.find((c) => c.name() === 'gemini')!;
    expect(gemini.commands.find((c) => c.name() === 'setup')).toBeDefined();
  });

  it('registers doctor subcommand', () => {
    const program = buildProgram();
    const gemini = program.commands.find((c) => c.name() === 'gemini')!;
    expect(gemini.commands.find((c) => c.name() === 'doctor')).toBeDefined();
  });

  it('setup has --skip option', () => {
    const program = buildProgram();
    const setup = program.commands
      .find((c) => c.name() === 'gemini')!.commands
      .find((c) => c.name() === 'setup')!;
    expect(setup.options.some((o) => o.long === '--skip')).toBe(true);
  });

  it('setup has --yes option', () => {
    const program = buildProgram();
    const setup = program.commands
      .find((c) => c.name() === 'gemini')!.commands
      .find((c) => c.name() === 'setup')!;
    expect(setup.options.some((o) => o.long === '--yes')).toBe(true);
  });
});

describe('gemini setup credentials', () => {
  beforeEach(() => {
    tryLoadConfig.mockReset();
    terminalLogin.mockReset();
    spawnSyncMock.mockReset();
  });

  it('does not start sign-in or disclose the config path in machine-readable output', async () => {
    tryLoadConfig.mockReturnValue(null);
    spawnSyncMock
      .mockReturnValueOnce({ status: 0, stdout: '{"name":"auth","subcommands":[{"name":"qr"}]}' })
      .mockReturnValueOnce({ status: 0, stdout: JSON.stringify({
        name: 'qr', options: ['--no-wait', '--status [sessionId]', '--confirm <sessionId>', '--cancel <sessionId>'].map(flags => ({ flags })),
      }) });
    const result = await runCli(registerGeminiCommand, [
      'gemini', 'setup', '--config', '/private/account.json', '--json', '--skip', 'check-network,install-switchbot-cli',
    ]);
    expect(result.exitCode).toBe(1);
    const data = JSON.parse(result.stdout.join('')).data;
    const auth = data.outcomes.find((outcome: { step: string }) => outcome.step === 'auth');
    expect(auth.status).toBe('failed');
    expect(JSON.parse(auth.message).hint).toContain('switchbot --config "$SWITCHBOT_CONFIG" auth qr --no-wait --json');
    expect([...result.stdout, ...result.stderr].join(' ')).not.toContain('/private/account.json');
    expect(terminalLogin).not.toHaveBeenCalled();
  });

  it('keeps the already-configured fast path with existing credentials', async () => {
    tryLoadConfig.mockReturnValue({ token: 'test-token', secret: 'test-secret' });
    const result = await runCli(registerGeminiCommand, ['gemini', 'setup', '--yes', '--json']);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.join('')).data.alreadyConfigured).toBe(true);
    expect(terminalLogin).not.toHaveBeenCalled();
    expect(spawnSyncMock).not.toHaveBeenCalled();
  });
});

describe('gemini setup --dry-run', () => {
  let exitMock: ReturnType<typeof vi.spyOn>;
  let logMock: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    exitMock = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never);
    logMock  = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    exitMock.mockRestore();
    logMock.mockRestore();
  });

  it('prints all 6 step names without executing anything', async () => {
    const program = buildProgram();
    await program.parseAsync(['node', 'switchbot', 'gemini', 'setup', '--dry-run']);
    const output = logMock.mock.calls.flat().join('\n');
    expect(output).toContain('check-gemini-cli');
    expect(output).toContain('check-network');
    expect(output).toContain('install-switchbot-cli');
    expect(output).toContain('register-mcp');
    expect(output).toContain('auth qr');
    expect(terminalLogin).not.toHaveBeenCalled();
    expect(output).toContain('doctor-verify');
    expect(exitMock).toHaveBeenCalledWith(0);
  });
});
