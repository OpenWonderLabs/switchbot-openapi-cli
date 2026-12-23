/**
 * `switchbot auth keychain` subcommand tests. Backends are mocked —
 * these tests only exercise the commander wiring, output shape, and
 * failure branches.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Command } from 'commander';
import { registerAuthCommand } from '../../src/commands/auth.js';
import { expectJsonEnvelopeShape } from '../helpers/contracts.js';
import { loadConfig, saveConfig } from '../../src/config.js';
import { publishCredentialRevision, readCredentialScope } from '../../src/credentials/scope.js';
import { registerCacheCommand } from '../../src/commands/cache.js';
import { runCli as runCommand } from '../helpers/cli.js';
import { getCachedStatus, loadCache, resetListCache, resetStatusCache, setCachedStatus, updateCacheFromDeviceList } from '../../src/devices/cache.js';
import { __resetPrimedCredentials, getPrimedCredentials, primeCredentials } from '../../src/credentials/prime.js';
import { idempotencyCache } from '../../src/lib/idempotency.js';

const selectMock = vi.fn();

vi.mock('../../src/credentials/keychain.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/credentials/keychain.js')>(
    '../../src/credentials/keychain.js',
  );
  return {
    ...actual,
    selectCredentialStore: (...args: unknown[]) => selectMock(...args),
  };
});

function makeProgram(): Command {
  const program = new Command();
  program.exitOverride();
  program.option('--json');
  program.option('--config <path>', 'Override credential file location');
  registerAuthCommand(program);
  return program;
}

class ExitError extends Error {
  constructor(public code: number) {
    super(`__exit:${code}__`);
  }
}

async function runCli(argv: string[]): Promise<{ stdout: string[]; stderr: string[]; exitCode: number }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    stdout.push(args.map(String).join(' '));
  });
  const errSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    stderr.push(args.map(String).join(' '));
  });
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new ExitError(code ?? 0);
  }) as never);

  const program = makeProgram();
  let exitCode = 0;
  const prevArgv = process.argv;
  process.argv = ['node', 'switchbot', ...argv];
  try {
    await program.parseAsync(['node', 'switchbot', ...argv]);
  } catch (err) {
    if (err instanceof ExitError) exitCode = err.code;
    else throw err;
  } finally {
    process.argv = prevArgv;
    logSpy.mockRestore();
    errSpy.mockRestore();
    exitSpy.mockRestore();
  }
  return { stdout, stderr, exitCode };
}

function makeStore(overrides: {
  name?: 'keychain' | 'credman' | 'secret-service' | 'file';
  writable?: boolean;
  getResult?: { token: string; secret: string } | null;
  setImpl?: (profile: string, creds: { token: string; secret: string }) => Promise<void>;
  deleteImpl?: (profile: string) => Promise<void>;
} = {}) {
  return {
    name: overrides.name ?? 'file',
    get: vi.fn().mockResolvedValue(overrides.getResult ?? null),
    read: vi.fn().mockResolvedValue(overrides.getResult ?? { token: null, secret: null }),
    set: vi.fn(overrides.setImpl ?? (async () => {})),
    delete: vi.fn(overrides.deleteImpl ?? (async () => {})),
    describe: () => ({
      backend: 'Mock backend',
      tag: overrides.name ?? 'file',
      writable: overrides.writable ?? true,
    }),
  };
}

const originalArgv = process.argv;
let isolatedHome: string;
beforeEach(() => {
  isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'switchbot-auth-command-'));
  vi.stubEnv('HOME', isolatedHome);
  vi.stubEnv('USERPROFILE', isolatedHome);
  vi.stubEnv('XDG_CONFIG_HOME', isolatedHome);
  vi.stubEnv('SWITCHBOT_TOKEN', '');
  vi.stubEnv('SWITCHBOT_SECRET', '');
  process.argv = ['node', 'switchbot'];
  resetListCache();
  resetStatusCache();
  __resetPrimedCredentials();
  idempotencyCache.clear();
  selectMock.mockReset();
});

afterEach(() => {
  process.argv = originalArgv;
  resetListCache();
  resetStatusCache();
  __resetPrimedCredentials();
  idempotencyCache.clear();
  vi.unstubAllEnvs();
  fs.rmSync(isolatedHome, { recursive: true, force: true });
});

describe('auth keychain describe', () => {
  it('prints backend/tag/writable in human mode', async () => {
    selectMock.mockResolvedValue(makeStore({ name: 'keychain', writable: true }));
    const res = await runCli(['auth', 'keychain', 'describe']);
    expect(res.exitCode).toBe(0);
    expect(res.stdout.join('\n')).toMatch(/backend/i);
    expect(res.stdout.join('\n')).toMatch(/writable: yes/);
  });

  it('emits a JSON envelope under --json', async () => {
    selectMock.mockResolvedValue(makeStore({ name: 'file', writable: true }));
    const res = await runCli(['--json', 'auth', 'keychain', 'describe']);
    expect(res.exitCode).toBe(0);
    const parsed = JSON.parse(res.stdout[0]) as Record<string, unknown>;
    const data = expectJsonEnvelopeShape(parsed, ['backend', 'tag', 'writable']);
    expect(data.tag).toBe('file');
    expect(data.writable).toBe(true);
  });
});

describe('auth keychain get', () => {
  it('does not report a stale account if the profile changes during a keychain lookup', async () => {
    const store = makeStore({ name: 'keychain' });
    store.get.mockImplementationOnce(async () => {
      publishCredentialRevision(readCredentialScope(), true);
      return { token: 'old-token', secret: 'old-secret' };
    });
    selectMock.mockResolvedValue(store);
    const result = await runCli(['auth', 'keychain', 'get', '--json']);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout[0]).error.message).toMatch(/credentials changed/i);
  });

  it('exits 1 when the active profile has no credentials', async () => {
    selectMock.mockResolvedValue(makeStore({ getResult: null }));
    const res = await runCli(['auth', 'keychain', 'get']);
    expect(res.exitCode).toBe(1);
    expect(res.stdout.join('\n')).toContain('No credentials');
  });

  it('shows a masked summary in human mode when credentials exist', async () => {
    selectMock.mockResolvedValue(makeStore({ getResult: { token: 'abcdefghij', secret: 'zyxwv' } }));
    const res = await runCli(['auth', 'keychain', 'get']);
    expect(res.exitCode).toBe(0);
    const joined = res.stdout.join('\n');
    expect(joined).toContain('profile');
    expect(joined).toMatch(/token/i);
    // must not leak either raw value
    expect(joined).not.toContain('abcdefghij');
    expect(joined).not.toContain('zyxwv');
  });

  it('does not report the fallback file as a usable keychain entry', async () => {
    saveConfig('backup-token', 'backup-secret');
    publishCredentialRevision(readCredentialScope(), true);
    selectMock.mockResolvedValue(makeStore({ name: 'file', getResult: { token: 'backup-token', secret: 'backup-secret' } }));
    const res = await runCli(['--json', 'auth', 'keychain', 'get']);
    expect(JSON.parse(res.stdout.join('')).data).toEqual({ profile: 'default', backend: 'file', present: false });
  });

  it('returns length + masked preview under --json', async () => {
    selectMock.mockResolvedValue(makeStore({ getResult: { token: 'tok-1234', secret: 'sec-abcd' } }));
    const res = await runCli(['--json', 'auth', 'keychain', 'get']);
    expect(res.exitCode).toBe(0);
    const parsed = JSON.parse(res.stdout[0]) as Record<string, unknown>;
    const data = expectJsonEnvelopeShape(parsed, [
      'profile',
      'backend',
      'present',
      'token',
      'secret',
    ]) as {
      present: boolean;
      token: { length: number; masked: string; raw?: string };
      secret: { length: number; masked: string };
    };
    expect(data.present).toBe(true);
    expect(data.token.length).toBe('tok-1234'.length);
    expect(data.token).not.toHaveProperty('raw');
    expect(data.token.masked).not.toBe('tok-1234');
  });
});

describe('auth keychain set', () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'switchbot-auth-cmd-'));
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('reads token/secret from --stdin-file and writes via store.set', async () => {
    const store = makeStore({ writable: true });
    selectMock.mockResolvedValue(store);

    const file = path.join(tmpDir, 'creds.json');
    fs.writeFileSync(file, JSON.stringify({ token: 't-from-file', secret: 's-from-file' }));

    const res = await runCli(['auth', 'keychain', 'set', '--stdin-file', file]);
    expect(res.exitCode).toBe(0);
    expect(store.set).toHaveBeenCalledWith('default', { token: 't-from-file', secret: 's-from-file' }, { token: null, secret: null });
  });

  it('rejects a non-existent --stdin-file with exit 2', async () => {
    selectMock.mockResolvedValue(makeStore({ writable: true }));
    const res = await runCli(['auth', 'keychain', 'set', '--stdin-file', path.join(tmpDir, 'nope.json')]);
    expect(res.exitCode).toBe(2);
  });

  it('rejects an --stdin-file missing token/secret with exit 2', async () => {
    selectMock.mockResolvedValue(makeStore({ writable: true }));
    const file = path.join(tmpDir, 'bad.json');
    fs.writeFileSync(file, JSON.stringify({ token: 't' }));
    const res = await runCli(['auth', 'keychain', 'set', '--stdin-file', file]);
    expect(res.exitCode).toBe(2);
  });

  it('refuses to write to a non-writable backend', async () => {
    selectMock.mockResolvedValue(makeStore({ writable: false }));
    const res = await runCli(['auth', 'keychain', 'set', '--stdin-file', path.join(tmpDir, 'doesntmatter.json')]);
    expect(res.exitCode).toBe(1);
  });

  it('returns written:true under --json', async () => {
    const store = makeStore({ writable: true });
    selectMock.mockResolvedValue(store);

    const file = path.join(tmpDir, 'creds.json');
    fs.writeFileSync(file, JSON.stringify({ token: 't-from-file', secret: 's-from-file' }));

    const res = await runCli(['--json', 'auth', 'keychain', 'set', '--stdin-file', file]);
    expect(res.exitCode).toBe(0);
    const parsed = JSON.parse(res.stdout[0]) as Record<string, unknown>;
    const data = expectJsonEnvelopeShape(parsed, ['profile', 'backend', 'written']);
    expect(data.written).toBe(true);
  });

});

describe('auth keychain delete', () => {
  it('deletes without prompting when --yes is passed', async () => {
    const store = makeStore({ writable: true });
    selectMock.mockResolvedValue(store);

    const res = await runCli(['auth', 'keychain', 'delete', '--yes']);
    expect(res.exitCode).toBe(0);
    expect(store.delete).toHaveBeenCalledWith('default');
  });

  it('emits a JSON envelope with deleted:true under --json', async () => {
    const store = makeStore({ writable: true });
    selectMock.mockResolvedValue(store);

    const res = await runCli(['--json', 'auth', 'keychain', 'delete', '--yes']);
    expect(res.exitCode).toBe(0);
    const parsed = JSON.parse(res.stdout[0]) as Record<string, unknown>;
    const data = expectJsonEnvelopeShape(parsed, ['profile', 'backend', 'deleted']);
    expect(data.deleted).toBe(true);
  });

});

describe('auth keychain migrate', () => {
  let tmpHome: string;
  let origHome: string | undefined;
  let origUserProfile: string | undefined;

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'switchbot-auth-migrate-'));
    origHome = process.env.HOME;
    origUserProfile = process.env.USERPROFILE;
    process.env.HOME = tmpHome;
    if (process.platform === 'win32') process.env.USERPROFILE = tmpHome;
  });
  afterEach(() => {
    process.env.HOME = origHome;
    if (process.platform === 'win32') process.env.USERPROFILE = origUserProfile;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  it('copies config.json into the keychain and leaves the file intact by default', async () => {
    const store = makeStore({ name: 'keychain', writable: true });
    selectMock.mockResolvedValue(store);

    const file = path.join(tmpHome, '.switchbot', 'config.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ token: 't-src', secret: 's-src', label: 'keep' }));

    const res = await runCli(['auth', 'keychain', 'migrate']);
    expect(res.exitCode).toBe(0);
    expect(store.set).toHaveBeenCalledWith('default', { token: 't-src', secret: 's-src' }, { token: null, secret: null });
    expect(fs.existsSync(file)).toBe(true);
  });

  it('deletes the source file when --delete-file is passed and no metadata remains', async () => {
    const store = makeStore({ name: 'keychain', writable: true });
    selectMock.mockResolvedValue(store);

    const file = path.join(tmpHome, '.switchbot', 'config.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ token: 't-src', secret: 's-src' }));

    const res = await runCli(['auth', 'keychain', 'migrate', '--delete-file']);
    expect(res.exitCode).toBe(0);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('scrubs token/secret but preserves metadata when --delete-file is passed', async () => {
    const store = makeStore({ name: 'keychain', writable: true });
    selectMock.mockResolvedValue(store);

    const file = path.join(tmpHome, '.switchbot', 'config.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({ token: 't-src', secret: 's-src', label: 'keep-me', limits: { dailyCap: 12 } }),
    );

    const res = await runCli(['auth', 'keychain', 'migrate', '--delete-file']);
    expect(res.exitCode).toBe(0);
    expect(fs.existsSync(file)).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual({
      label: 'keep-me',
      limits: { dailyCap: 12 },
    });
  });

  it('exits 2 when the source file is missing', async () => {
    selectMock.mockResolvedValue(makeStore({ name: 'keychain', writable: true }));
    const res = await runCli(['auth', 'keychain', 'migrate']);
    expect(res.exitCode).toBe(2);
  });

  it('exits 1 when the source file is missing a token', async () => {
    selectMock.mockResolvedValue(makeStore({ name: 'keychain', writable: true }));
    const file = path.join(tmpHome, '.switchbot', 'config.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ secret: 'only-secret' }));

    const res = await runCli(['auth', 'keychain', 'migrate']);
    expect(res.exitCode).toBe(1);
  });

  it('returns migration cleanup details under --json', async () => {
    const store = makeStore({ name: 'keychain', writable: true });
    selectMock.mockResolvedValue(store);

    const file = path.join(tmpHome, '.switchbot', 'config.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ token: 't-src', secret: 's-src' }));

    const res = await runCli(['--json', 'auth', 'keychain', 'migrate', '--delete-file']);
    expect(res.exitCode).toBe(0);
    const parsed = JSON.parse(res.stdout[0]) as Record<string, unknown>;
    const data = expectJsonEnvelopeShape(parsed, [
      'profile',
      'backend',
      'migrated',
      'sourceFile',
      'sourceDeleted',
      'sourceScrubbed',
    ]);
    expect(data.migrated).toBe(true);
    expect(data.sourceDeleted).toBe(true);
    expect(data.sourceScrubbed).toBe(false);
  });

  it('exits 1 when the keychain write fails during migrate', async () => {
    const store = makeStore({ name: 'keychain',
      writable: true,
      setImpl: async () => {
        throw new Error('permission denied');
      },
    });
    selectMock.mockResolvedValue(store);

    const file = path.join(tmpHome, '.switchbot', 'config.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ token: 't-src', secret: 's-src' }));

    const res = await runCli(['auth', 'keychain', 'migrate']);
    expect(res.exitCode).toBe(1);
    expect(res.stderr.join('\n')).toContain('permission denied');
  });

  it('exits 1 when source config.json contains invalid JSON', async () => {
    const file = path.join(tmpHome, '.switchbot', 'config.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'THIS IS NOT JSON');
    const store = makeStore({ name: 'keychain', writable: true });
    selectMock.mockResolvedValue(store);
    const res = await runCli(['auth', 'keychain', 'migrate']);
    expect(res.exitCode).toBe(1);
    expect(res.stderr.join('\n')).toMatch(/invalid|unrecognized/i);
  });

  it('exits 1 when source config.json contains a non-object (array)', async () => {
    const file = path.join(tmpHome, '.switchbot', 'config.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify([1, 2, 3]));
    const store = makeStore({ name: 'keychain', writable: true });
    selectMock.mockResolvedValue(store);
    const res = await runCli(['auth', 'keychain', 'migrate']);
    expect(res.exitCode).toBe(1);
    expect(res.stderr.join('\n')).toMatch(/invalid|unrecognized/i);
  });

  it('reports a partial migration when source cleanup throws', async () => {
    const store = makeStore({ name: 'keychain', writable: true });
    selectMock.mockResolvedValue(store);

    const file = path.join(tmpHome, '.switchbot', 'config.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // Only token+secret → no metadata → cleanup tries fs.unlinkSync
    fs.writeFileSync(file, JSON.stringify({ token: 't-src', secret: 's-src' }));

    const unlink = fs.unlinkSync;
    const unlinkSpy = vi.spyOn(fs, 'unlinkSync').mockImplementation(target => {
      if (target === file) throw new Error('EPERM: operation not permitted');
      return unlink(target);
    });
    try {
      const res = await runCli(['auth', 'keychain', 'migrate', '--delete-file']);
      expect(res.exitCode).toBe(1);
      expect(res.stderr.join('\n')).toContain('Credentials migrated');
    } finally {
      unlinkSpy.mockRestore();
    }
  });

});

// ── auth login ────────────────────────────────────────────────────────────────

const browserLoginMock = vi.fn();
const verifyCredsMock = vi.fn();

vi.mock('../../src/auth/browser-login.js', () => ({
  browserLogin: (...args: unknown[]) => browserLoginMock(...args),
}));

vi.mock('../../src/auth/verify.js', () => ({
  verifyCredentials: (...args: unknown[]) => verifyCredsMock(...args),
}));


describe('auth login', () => {
  beforeEach(() => {
    browserLoginMock.mockReset();
    verifyCredsMock.mockReset();
  });

  it.each([['browser', '--method', 'browser'], ['legacy JSON'], ['explicit timeout', '--timeout', '30']])(
    'preserves blocking %s login until verification and save', async (_label, ...flags) => {
      browserLoginMock.mockResolvedValue({ token: 'tok-abc123', secret: 'sec-xyz987' });
      verifyCredsMock.mockResolvedValue({ ok: true });
      selectMock.mockResolvedValue(makeStore({ writable: true }));
      const res = await runCli(['auth', 'login', '--json', ...flags]);
      expect(res.exitCode).toBe(0);
      expect(JSON.parse(res.stdout.join('')).data).toMatchObject({ loggedIn: true, verified: true });
    });

  it.each([
    [['auth', 'login', '--timeout', '30'], 30_000],
    [['auth', 'login', '--timeout=60'], 60_000],
    [['--timeout', '4500', 'auth', 'login'], 120_000],
    [['--profile', 'login', '--timeout', '4500', 'auth', 'login'], 120_000],
    [['--config', 'login', '--timeout=4500', 'auth', 'login'], 120_000],
    [['--timeout', '4500', 'auth', 'login', '--timeout=30', '--profile', 'login'], 30_000],
  ] as const)('keeps the browser deadline distinct from root HTTP timeouts (%#)', async (argv, timeoutMs) => {
    browserLoginMock.mockRejectedValue(new Error('cancelled'));
    selectMock.mockResolvedValue(makeStore({ writable: true }));
    expect((await runCommand(registerAuthCommand, [...argv])).exitCode).toBe(1);
    expect(browserLoginMock).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs }));
  });

  it('saves credentials and exits 0 on success', async () => {
    browserLoginMock.mockResolvedValue({ token: 'tok-abc123', secret: 'sec-xyz987' });
    verifyCredsMock.mockResolvedValue({ ok: true });
    const store = makeStore({ writable: true });
    selectMock.mockResolvedValue(store);

    const res = await runCli(['auth', 'login', '--no-open']);
    expect(res.exitCode).toBe(0);
    expect(store.set).toHaveBeenCalledWith('default', { token: 'tok-abc123', secret: 'sec-xyz987' }, { token: null, secret: null });
  });

  it('never downgrades a protected profile to the fallback file when signing in', async () => {
    saveConfig('old-token', 'old-secret');
    publishCredentialRevision(readCredentialScope(), true);
    const prior = readCredentialScope();
    const file = makeStore({ name: 'file' });
    selectMock.mockResolvedValue(file);
    browserLoginMock.mockResolvedValue({ token: 'new-token', secret: 'new-secret' });
    verifyCredsMock.mockResolvedValue({ ok: true });
    const res = await runCli(['auth', 'login', '--no-open', '--json']);
    expect(res.exitCode).toBe(1);
    expect(JSON.parse(res.stdout.join('')).error).toMatchObject({ kind: 'runtime', message: expect.stringMatching(/keychain/i) });
    expect(file.set).not.toHaveBeenCalled();
    expect(readCredentialScope()).toEqual(prior);
    expect(JSON.parse(fs.readFileSync(prior.file, 'utf8')).token).toBe('old-token');
  });

  it('exits 1 when browserLogin rejects', async () => {
    browserLoginMock.mockRejectedValue(new Error('user cancelled'));
    const res = await runCli(['auth', 'login', '--no-open']);
    expect(res.exitCode).toBe(1);
  });

  it('exits 1 when credential verification fails (non-100 statusCode)', async () => {
    browserLoginMock.mockResolvedValue({ token: 'bad-tok', secret: 'bad-sec' });
    verifyCredsMock.mockResolvedValue({ ok: false, reason: 'API returned statusCode 401' });
    const res = await runCli(['auth', 'login', '--no-open']);
    expect(res.exitCode).toBe(1);
  });

  it('emits JSON on success under --json', async () => {
    browserLoginMock.mockResolvedValue({ token: 'tok-abc123', secret: 'sec-xyz987' });
    verifyCredsMock.mockResolvedValue({ ok: true });
    const store = makeStore({ writable: true });
    selectMock.mockResolvedValue(store);

    const res = await runCli(['--json', 'auth', 'login', '--no-open']);
    expect(res.exitCode).toBe(0);
    const parsed = JSON.parse(res.stdout[0]) as Record<string, unknown>;
    const data = (parsed['data'] ?? parsed) as Record<string, unknown>;
    expect(data).toHaveProperty('loggedIn', true);
    expect(data).toHaveProperty('verified', true);
  });

  it.each(['{"token":"damaged"', 'null', '[]', '{"token":{"foo":42}}', '{"name":"project","description":"unrelated"}'])('keeps invalid or unrelated --config data intact: %s', async original => {
    const file = path.join(isolatedHome, 'private.json');
    fs.writeFileSync(file, original);
    browserLoginMock.mockResolvedValue({ token: 'next-token', secret: 'next-secret' });
    verifyCredsMock.mockResolvedValue({ ok: true });
    const result = await runCli(['auth', 'login', '--no-open', '--config', file, '--json']);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout[0]).error.message).toMatch(/invalid|unrecognized/i);
    expect(result.stdout.join('') + result.stderr.join('')).not.toContain(file);
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
  });

  it('rotates the explicit file privately, retaining extensions but not the old account identity', async () => {
    const file = path.join(isolatedHome, 'private.json');
    const metadata = { label: 'office', custom: { keep: true } };
    fs.writeFileSync(file, JSON.stringify({ token: 'old', secret: 'old', accountName: 'former', ...metadata }));
    fs.chmodSync(file, 0o644);
    browserLoginMock.mockResolvedValue({ token: 'next-token', secret: 'next-secret' });
    verifyCredsMock.mockResolvedValue({ ok: true });
    expect((await runCli(['auth', 'login', '--config', file, '--no-open'])).exitCode).toBe(0);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ ...metadata, token: 'next-token', secret: 'next-secret' });
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it('never reports a failed save if the revision becomes unreadable after the file replacement', async () => {
    const file = path.join(isolatedHome, 'portable.json');
    browserLoginMock.mockResolvedValue({ token: 'saved-token', secret: 'saved-secret' });
    verifyCredsMock.mockResolvedValue({ ok: true });
    const read = fs.readFileSync;
    const spy = vi.spyOn(fs, 'readFileSync').mockImplementation((name, options) => {
      if (String(name).endsWith('.credential-revision') && fs.existsSync(file)) throw new Error('read refused');
      return read(name, options);
    });
    try {
      const res = await runCli(['auth', 'login', '--config', file, '--no-open', '--json']);
      expect(JSON.parse(fs.readFileSync(file, 'utf8')).token).toBe('saved-token');
      expect(JSON.parse(res.stdout[0]).error).toMatchObject({ state: 'saved_unsynced', message: expect.stringMatching(/cache clear/) });
      expect(res.exitCode).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('writes credentials directly to the --config file instead of the keychain', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-auth-login-config-'));
    const configFile = path.join(tmpDir, 'portable.json');

    try {
      browserLoginMock.mockResolvedValue({ token: 'tok-portable', secret: 'sec-portable' });
      verifyCredsMock.mockResolvedValue({ ok: true });
      // selectMock is already reset in beforeEach — it must not be called at all

      const res = await runCli([
        '--config', configFile,
        'auth', 'login', '--no-open',
      ]);
      expect(res.exitCode).toBe(0);
      expect(res.stdout.join(' ')).toContain('saved to the specified --config file');
      expect(res.stdout.join(' ')).not.toContain('profile "default"');

      // Credentials must be written to the config file, NOT to the keychain
      expect(selectMock).not.toHaveBeenCalled();
      expect(fs.existsSync(configFile)).toBe(true);
      const saved = JSON.parse(fs.readFileSync(configFile, 'utf-8')) as Record<string, unknown>;
      expect(saved['token']).toBe('tok-portable');
      expect(saved['secret']).toBe('sec-portable');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

});

describe('authentication cache lifecycle', () => {
  beforeEach(async () => {
    saveConfig('old-token', 'old-secret');
    selectMock.mockResolvedValue(makeStore({
      writable: true, getResult: { token: 'old-token', secret: 'old-secret' },
    }));
    updateCacheFromDeviceList({
      deviceList: [{ deviceId: 'OLD', deviceName: 'Old device', deviceType: 'Bot' }],
      infraredRemoteList: [],
    });
    setCachedStatus('OLD', { power: 'on' });
    await primeCredentials('default');
    await idempotencyCache.run('key', async () => 'old result', undefined, 'default');
  });

  it.each(['login', 'set', 'delete', 'migrate'])('invalidates old account data after successful %s', async command => {
    browserLoginMock.mockResolvedValue({ token: 'new-token', secret: 'new-secret' });
    verifyCredsMock.mockResolvedValue({ ok: true });
    if (command === 'migrate') selectMock.mockResolvedValue(makeStore({ name: 'keychain' }));
    const input = path.join(isolatedHome, 'credentials.json');
    fs.writeFileSync(input, JSON.stringify({ token: 'new-token', secret: 'new-secret' }));
    const args = command === 'login' ? ['auth', 'login', '--no-open']
      : command === 'set' ? ['auth', 'keychain', 'set', '--stdin-file', input]
        : ['auth', 'keychain', command, ...(command === 'delete' ? ['--yes'] : [])];

    expect((await runCli(args)).exitCode).toBe(0);
    expect(loadCache()).toBeNull();
    expect(getCachedStatus('OLD', 60_000)).toBeNull();
    if (command === 'migrate') expect(() => getPrimedCredentials('default')).toThrow(/keychain/i);
    else expect(getPrimedCredentials('default')).toBeNull();
    expect(await idempotencyCache.run('key', async () => 'new result', undefined, 'default'))
      .toEqual({ result: 'new result', replayed: false });
  });

  it.each([
    ['login', 'cancelled'], ['login', 'verification'], ['login', 'persistence'],
    ['set', 'persistence'], ['delete', 'persistence'], ['migrate', 'persistence'],
  ])('preserves the current account caches after %s %s failure', async (command, failure) => {
    browserLoginMock.mockResolvedValue({ token: 'new-token', secret: 'new-secret' });
    verifyCredsMock.mockResolvedValue({ ok: true });
    if (failure === 'cancelled') browserLoginMock.mockRejectedValue(new Error('user cancelled'));
    else if (failure === 'verification') verifyCredsMock.mockResolvedValue({ ok: false, reason: 'invalid credentials' });
    else selectMock.mockResolvedValue(makeStore({
      writable: true,
      getResult: { token: 'old-token', secret: 'old-secret' },
      setImpl: async () => { throw new Error('credential store is read-only'); },
      deleteImpl: async () => { throw new Error('credential store is read-only'); },
    }));
    const input = path.join(isolatedHome, 'credentials.json');
    fs.writeFileSync(input, JSON.stringify({ token: 'new-token', secret: 'new-secret' }));
    const args = command === 'login' ? ['auth', 'login', '--no-open']
      : command === 'set' ? ['auth', 'keychain', 'set', '--stdin-file', input]
        : ['auth', 'keychain', command, ...(command === 'delete' ? ['--yes'] : [])];
    const result = await runCli(args);
    expect(result.exitCode).toBe(1);
    if (command === 'login' && failure === 'persistence') {
      expect(result.stderr.join(' ')).toContain('credential store is read-only');
      expect(result.stderr.join(' ')).not.toContain('verification failed');
    }
    expect(loadCache()?.devices.OLD.name).toBe('Old device');
    expect(getCachedStatus('OLD', 60_000)).toEqual({ power: 'on' });
    expect(getPrimedCredentials('default')?.token).toBe('old-token');
    expect(await idempotencyCache.run('key', async () => 'unexpected repeat', undefined, 'default'))
      .toEqual({ result: 'old result', replayed: true });
  });

  it.each(['set', 'migrate', 'delete'])('distinguishes a completed keychain %s from a failed refresh', async command => {
    if (command === 'migrate') selectMock.mockResolvedValue(makeStore({ name: 'keychain' }));
    const file = path.join(isolatedHome, '.switchbot', 'config.json');
    const args = command === 'set' ? ['--stdin-file', file] : command === 'delete' ? ['--yes'] : [];
    const rename = fs.renameSync;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
      if (String(destination).endsWith('.credential-revision')) throw new Error('revision unavailable');
      return rename(source, destination);
    });
    try {
      const result = await runCli(['--json', 'auth', 'keychain', command, ...args]);
      expect(result.exitCode).toBe(1);
      const action = command === 'delete' ? 'deleted' : 'saved';
      expect(JSON.parse(result.stdout[0]).error).toMatchObject({
        state: `${action}_unsynced`, message: expect.stringContaining(`Credentials ${action}`),
      });
      expect(() => getPrimedCredentials('default')).toThrow(/cache clear/);
    } finally {
      spy.mockRestore();
    }
    expect((await runCommand(registerCacheCommand, ['cache', 'clear'])).exitCode).toBeNull();
    if (command === 'migrate') expect(() => getPrimedCredentials('default')).toThrow(/keychain/i);
    else expect(getPrimedCredentials('default')).toBeNull();
  });

  it('recovers an interrupted native revision after restart without re-enabling an old file account', async () => {
    selectMock.mockResolvedValue(makeStore({ name: 'keychain' }));
    browserLoginMock.mockResolvedValue({ token: 'native-token', secret: 'native-secret' });
    verifyCredsMock.mockResolvedValue({ ok: true });
    const rename = fs.renameSync;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to).endsWith('.credential-revision')) throw new Error('publication interrupted');
      return rename(from, to);
    });
    try {
      const login = await runCli(['auth', 'login', '--no-open', '--json']);
      expect(JSON.parse(login.stdout[0]).error.state).toBe('saved_unsynced');
    } finally {
      spy.mockRestore();
    }

    __resetPrimedCredentials();
    selectMock.mockResolvedValue(makeStore({ name: 'file', getResult: { token: 'old-token', secret: 'old-secret' } }));
    expect(() => loadConfig()).toThrow(/cache clear/);
    expect((await runCommand(registerCacheCommand, ['cache', 'clear', '--key', 'list'])).exitCode).toBe(1);
    expect(() => readCredentialScope()).toThrow(/cache clear/);
    const repair = await runCommand(registerCacheCommand, ['cache', 'clear', '--json']);
    expect(repair.exitCode).toBeNull();
    expect(JSON.parse(repair.stdout[0]).data).toMatchObject({ credentialsSynchronized: true });
    expect(readCredentialScope().requireKeychain).toBe(true);
    await expect(primeCredentials('default')).rejects.toThrow(/keychain/i);
    expect(() => loadConfig()).toThrow(/keychain/i);
    selectMock.mockResolvedValue(makeStore({ name: 'keychain', getResult: { token: 'native-token', secret: 'native-secret' } }));
    await primeCredentials('default');
    expect(loadConfig().token).toBe('native-token');
  });

  it('keeps a committed change pending when a stale inventory cannot be removed', async () => {
    browserLoginMock.mockResolvedValue({ token: 'new-token', secret: 'new-secret' });
    verifyCredsMock.mockResolvedValue({ ok: true });
    const unlink = fs.unlinkSync;
    const spy = vi.spyOn(fs, 'unlinkSync').mockImplementation(file => {
      if (String(file).endsWith('devices.json')) throw new Error('read-only cache');
      unlink(file);
    });
    try {
      const result = await runCli(['auth', 'login', '--no-open', '--json']);
      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stdout[0]).error).toMatchObject({
        state: 'saved_unsynced', message: expect.stringMatching(/Credentials saved.*cache clear/i),
      });
      resetListCache();
      expect(() => loadCache()).toThrow(/incomplete/);
      expect(() => getCachedStatus('OLD', 60_000)).toThrow(/incomplete/);
      expect(() => getPrimedCredentials('default')).toThrow(/incomplete/);
    } finally {
      spy.mockRestore();
    }
  });

  it('invalidates the modified keychain profile rather than an unrelated --config directory', async () => {
    const portable = path.join(isolatedHome, 'portable', 'config.json');
    const defaultArgv = process.argv;
    process.argv = [...defaultArgv, '--config', portable];
    updateCacheFromDeviceList({
      deviceList: [{ deviceId: 'PORTABLE', deviceName: 'Portable device', deviceType: 'Bot' }], infraredRemoteList: [],
    });
    setCachedStatus('PORTABLE', { power: 'off' });
    await idempotencyCache.run('key', async () => 'portable result', undefined, 'default');
    process.argv = defaultArgv;
    const input = path.join(isolatedHome, 'credentials.json');
    fs.writeFileSync(input, JSON.stringify({ token: 'new-token', secret: 'new-secret' }));

    expect((await runCli(['--config', portable, 'auth', 'keychain', 'set', '--stdin-file', input])).exitCode).toBe(0);
    expect(loadCache()).toBeNull();
    expect(getCachedStatus('OLD', 60_000)).toBeNull();
    expect(getPrimedCredentials('default')).toBeNull();
    expect(await idempotencyCache.run('key', async () => 'new result', undefined, 'default'))
      .toEqual({ result: 'new result', replayed: false });

    process.argv = [...defaultArgv, '--config', portable];
    expect(loadCache()?.devices.PORTABLE.name).toBe('Portable device');
    expect(getCachedStatus('PORTABLE', 60_000)).toEqual({ power: 'off' });
    expect(await idempotencyCache.run('key', async () => 'unexpected repeat', undefined, 'default'))
      .toEqual({ result: 'portable result', replayed: true });
  });
});
