import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { registerResetCommand } from '../../src/commands/reset.js';
import { profileFilePath } from '../../src/credentials/files.js';
import { commitCredentialChange } from '../../src/credentials/change.js';
import {
  assertCredentialScope, configCacheDir, CredentialChangePendingError, CredentialScopeChangedError,
  publishCredentialRevision, readCredentialScope,
} from '../../src/credentials/scope.js';
import { runCli } from '../helpers/cli.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const selectMock = vi.fn();

vi.mock('../../src/credentials/keychain.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/credentials/keychain.js')>(
    '../../src/credentials/keychain.js',
  );
  return { ...actual, selectCredentialStore: (...args: unknown[]) => selectMock(...args) };
});

const originalArgv = process.argv;
let home: string;
const deleteCredentials = vi.fn();

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'switchbot-reset-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('XDG_CONFIG_HOME', home);
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  process.argv = ['node', 'switchbot'];
  deleteCredentials.mockReset().mockResolvedValue(undefined);
  selectMock.mockReset().mockResolvedValue({ name: 'keychain', delete: deleteCredentials, read: async () => ({ token: null, secret: null }) });
});

afterEach(() => {
  process.argv = originalArgv;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

function write(file: string, contents = 'fixture'): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
  return file;
}

function seedCache(dir: string): string[] {
  return ['devices.json', 'status.json'].map(file => write(path.join(dir, file)));
}

describe('reset --dry-run', () => {
  it.runIf(process.platform === 'win32')('plans each Windows profile only once, including aliases of default', async () => {
    write(profileFilePath('office'));
    const preview = async (profile: string) => {
      const res = await runCli(registerResetCommand, ['--profile', profile, '--dry-run', '--json', 'reset']);
      expect(res.exitCode).toBeNull();
      return JSON.parse(res.stdout.join('')).data.wouldDelete.filter((label: string) => /^(Credentials|Config file)/.test(label));
    };
    expect(await preview('OFFICE')).toEqual(['Credentials (OFFICE)', 'Config file (config.json)']);
    expect(await preview('DEFAULT')).toEqual(['Credentials (DEFAULT)', 'Credentials (office)']);
  });

  it('lists items that would be deleted without touching filesystem', async () => {
    const file = write(profileFilePath('default'));
    const prior = readCredentialScope();
    const res = await runCli(registerResetCommand, ['--dry-run', 'reset', '--yes']);
    expect(res.exitCode).toBeNull();
    const output = [...res.stdout, ...res.stderr].join('\n');
    expect(output).toMatch(/dry.run/i);
    expect(output).toContain('Credentials (default)');
    expect(output).not.toContain('Profiles directory');
    expect(selectMock).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf8')).toBe('fixture');
    expect(readCredentialScope()).toEqual(prior);
  });
});

describe('reset --yes (skip confirmation)', () => {
  it('deletes default and named credentials, notifying prior sessions without wiping unrelated files', async () => {
    const profiles = ['default', 'office', 'home'];
    const sessions = profiles.map(profile => {
      const scope = readCredentialScope(profile, true);
      return { profile, scope, file: write(profileFilePath(profile)), caches: seedCache(scope.cacheDir) };
    });
    const unrelated = write(path.join(home, '.switchbot', 'profiles', 'notes.txt'));
    const res = await runCli(registerResetCommand, ['--profile', 'office', 'reset', '--yes']);
    expect(res.exitCode).toBeNull();
    for (const { profile, scope, file, caches } of sessions) {
      if (profile === 'default') expect(deleteCredentials).not.toHaveBeenCalledWith(profile);
      else expect(deleteCredentials).toHaveBeenCalledWith(profile);
      expect(fs.existsSync(file)).toBe(false);
      for (const cache of caches) expect(fs.existsSync(cache)).toBe(false);
      expect(() => assertCredentialScope(scope, profile)).toThrow(CredentialScopeChangedError);
      expect(readCredentialScope(profile, true).requireKeychain).toBe(false);
    }
    expect(fs.readFileSync(unrelated, 'utf8')).toBe('fixture');
  });

  it.each(['default', 'office', '--config'])('does not bypass an active %s writer', async destination => {
    const portable = destination === '--config';
    const file = portable ? path.join(home, 'portable.json') : profileFilePath(destination);
    const flags = portable ? ['--config', file] : ['--profile', destination];
    process.argv.push(...flags);
    const scope = readCredentialScope();
    await commitCredentialChange(scope, 'file', async () => {
      write(file, 'replacement');
      const caches = seedCache(scope.cacheDir);
      const res = await runCli(registerResetCommand, [...flags, 'reset', '--yes']);
      expect(res.exitCode).toBe(1);
      expect(res.stderr.join(' ')).toMatch(/credential change is in progress/i);
      if (portable) expect(selectMock).not.toHaveBeenCalled();
      else expect(deleteCredentials).not.toHaveBeenCalledWith(destination);
      expect(fs.readFileSync(file, 'utf8')).toBe('replacement');
      for (const cache of caches) expect(fs.existsSync(cache)).toBe(true);
    });
  });

  it('keeps the backup account disabled if only the native deletion succeeded', async () => {
    const file = write(profileFilePath('default'), JSON.stringify({ token: 'backup', secret: 'stale' }));
    const unlink = fs.unlinkSync;
    vi.spyOn(fs, 'unlinkSync').mockImplementation(target => {
      if (target === file) throw new Error('file is read-only');
      return unlink(target);
    });
    const result = await runCli(registerResetCommand, ['--json', 'reset', '--yes']);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout.join('')).error.results).toContainEqual(expect.objectContaining({
      key: 'config-file:default', status: 'failed', error: 'file is read-only',
    }));
    expect(deleteCredentials).toHaveBeenCalledWith('default');
    expect(readCredentialScope().requireKeychain).toBe(true);
  });

  it('reports "failed" (not "absent") when keychain delete throws', async () => {
    const file = write(profileFilePath('default'));
    const prior = readCredentialScope();
    deleteCredentials.mockRejectedValue(new Error('keychain locked'));
    const res = await runCli(registerResetCommand, ['reset', '--yes']);
    expect(fs.readFileSync(file, 'utf8')).toBe('fixture');
    expect(readCredentialScope()).toEqual(prior);
    expect(res.exitCode).toBe(1);
    const output = [...res.stdout, ...res.stderr].join('\n');
    // The credential line should say "failed", not "not found"
    expect(output).toMatch(/Credentials \(default\):.*failed/i);
    expect(output).not.toMatch(/Credentials \(default\):.*not found/i);
  });
});

describe('reset --keep-credentials', () => {
  it('clears inventory and status but preserves keychain requirements and revisions', async () => {
    // Keychain-only profiles have a cache directory but no profiles/<name>.json.
    publishCredentialRevision(readCredentialScope('office', true), true);
    const office = readCredentialScope('office', true);
    const file = write(profileFilePath('default'));
    const unrelated = write(path.join(office.cacheDir, 'notes.txt'));
    const caches = [...seedCache(office.cacheDir), ...seedCache(readCredentialScope().cacheDir)];
    const res = await runCli(registerResetCommand, ['reset', '--yes', '--keep-credentials']);
    expect(res.exitCode).toBeNull();
    expect(selectMock).not.toHaveBeenCalled();
    expect(readCredentialScope('office', true)).toMatchObject({ revision: office.revision, requireKeychain: true });
    expect(fs.readFileSync(file, 'utf8')).toBe('fixture');
    expect(fs.readFileSync(unrelated, 'utf8')).toBe('fixture');
    for (const cache of caches) expect(fs.existsSync(cache)).toBe(false);
  });

  it('preserves a named profile lock and pending revision', async () => {
    const office = readCredentialScope('office', true);
    const file = write(profileFilePath('office'));
    await commitCredentialChange(office, 'file', async () => {
      const res = await runCli(registerResetCommand, ['reset', '--yes', '--keep-credentials']);
      expect(res.exitCode).toBeNull();
      expect(() => readCredentialScope('office', true)).toThrow(CredentialChangePendingError);
      await expect(commitCredentialChange(office, 'deleted', () => fs.unlinkSync(file)))
        .rejects.toThrow(/credential change is in progress/i);
      expect(fs.readFileSync(file, 'utf8')).toBe('fixture');
    });
  });

  it.skipIf(process.platform === 'win32')('refuses a linked cache root rather than deleting external data', async () => {
    const external = path.join(home, 'project');
    const caches = seedCache(path.join(external, 'a'.repeat(64)));
    fs.mkdirSync(path.join(home, '.switchbot'));
    fs.symlinkSync(external, path.join(home, '.switchbot', 'cache'));
    const res = await runCli(registerResetCommand, ['reset', '--yes', '--keep-credentials']);
    expect(res.exitCode).toBe(1);
    expect(res.stderr.join(' ')).toContain('symbolic link');
    for (const file of caches) expect(fs.readFileSync(file, 'utf8')).toBe('fixture');
  });
});

describe('reset --json', () => {
  it('emits JSON with results array under --json --yes', async () => {
    const res = await runCli(registerResetCommand, ['--json', 'reset', '--yes']);
    expect(res.exitCode).toBeNull();

    const output = res.stdout.join('\n');
    const parsed = JSON.parse(output) as Record<string, unknown>;
    // printJson wraps in { schemaVersion, data } envelope
    expect(parsed).toHaveProperty('schemaVersion');
    const data = parsed['data'] as Record<string, unknown>;
    expect(data).toHaveProperty('reset', true);
    expect(Array.isArray(data['results'])).toBe(true);
  });

  it('previews default file-only cleanup for a named reset and reports the individual cache results', async () => {
    const root = readCredentialScope().cacheDir;
    write(path.join(root, 'devices.json'));
    const preview = await runCli(registerResetCommand, ['--profile', 'office', 'reset', '--dry-run', '--json']);
    expect(JSON.parse(preview.stdout.join('')).data.wouldDelete).toEqual(expect.arrayContaining([
      'Credentials (office)', 'Config file (config.json)', 'Devices list cache', 'Status cache',
    ]));
    expect(deleteCredentials).not.toHaveBeenCalled();
    const result = await runCli(registerResetCommand, ['--profile', 'office', 'reset', '--yes', '--json']);
    expect(result.exitCode).toBeNull();
    expect(JSON.parse(result.stdout.join('')).data.results).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'creds:office', status: 'removed' }),
      expect.objectContaining({ key: 'devices', status: 'removed' }),
      expect.objectContaining({ key: 'status', status: 'absent' }),
    ]));
    expect(fs.existsSync(path.join(root, 'devices.json'))).toBe(false);
  });

  it('marks only the deleted default file when its cache cannot be cleared', async () => {
    const file = write(profileFilePath('default'), JSON.stringify({ token: 'fixture-token', secret: 'fixture-secret' }));
    fs.mkdirSync(path.join(readCredentialScope().cacheDir, 'status.json'), { recursive: true });

    const res = await runCli(registerResetCommand, ['--profile', 'office', '--json', 'reset', '--yes']);
    expect(res.exitCode).toBe(1);
    expect(fs.existsSync(file)).toBe(false);
    const { results } = JSON.parse(res.stdout.join('')).error;
    expect(results).toMatchObject([
      { key: 'config-file', status: 'failed', state: 'deleted_unsynced', error: expect.stringMatching(/credentials deleted.*cache clear/i) },
      { key: 'creds:office', status: 'removed' },
    ]);
    expect(results[1]).not.toHaveProperty('state');
    expect([...res.stdout, ...res.stderr].join('')).not.toMatch(/fixture-token|fixture-secret/);
  });

  it('marks only the partially deleted native profile as requiring verification', async () => {
    const fields: { token: string | null; secret: string } = { token: 'fixture-token', secret: 'fixture-secret' };
    selectMock.mockResolvedValue({
      name: 'keychain',
      read: async () => ({ ...fields }),
      delete: async () => {
        fields.token = null;
        throw new Error(`native helper failed: ${fields.secret}`);
      },
    });

    const res = await runCli(registerResetCommand, ['--profile', 'office', '--json', 'reset', '--yes']);
    expect(res.exitCode).toBe(1);
    const { results } = JSON.parse(res.stdout.join('')).error;
    expect(results).toMatchObject([
      { key: 'config-file', status: 'absent' },
      { key: 'creds:office', status: 'failed', state: 'verification_required', error: expect.stringContaining('auth keychain recover') },
    ]);
    expect(results[0]).not.toHaveProperty('state');
    expect([...res.stdout, ...res.stderr].join('')).not.toMatch(/native helper failed|fixture-token|fixture-secret/);
  });

  it('does not silently substitute the file store for a protected keychain during reset', async () => {
    const file = write(profileFilePath('default'));
    publishCredentialRevision(readCredentialScope(), true);
    const prior = readCredentialScope();
    selectMock.mockResolvedValue({ name: 'file', delete: deleteCredentials });
    const result = await runCli(registerResetCommand, ['--json', 'reset', '--yes']);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout.join('')).error.results).toContainEqual(expect.objectContaining({
      key: 'creds:default', status: 'failed', error: expect.stringMatching(/keychain/i),
    }));
    expect(deleteCredentials).not.toHaveBeenCalled();
    expect(readCredentialScope()).toEqual(prior);
    expect(fs.readFileSync(file, 'utf8')).toBe('fixture');
  });

  it('exits 1 under --json when a keychain delete fails', async () => {
    deleteCredentials.mockRejectedValue(new Error('keychain locked'));

    const res = await runCli(registerResetCommand, ['--json', 'reset', '--yes']);
    expect(res.exitCode).toBe(1);

    const output = res.stdout.join('\n');
    const parsed = JSON.parse(output) as Record<string, unknown>;
    expect(parsed).toHaveProperty('error');
    const err = parsed['error'] as Record<string, unknown>;
    expect(err['kind']).toBe('runtime');
    expect(typeof err['message']).toBe('string');
  });
});

describe('reset --config <path>', () => {
  it.each([true, false])('targets only the selected file and cache (keep credentials: %s)', async keep => {
    const project = path.join(home, 'project');
    const config = write(path.join(project, 'portable.json'));
    const native = readCredentialScope('default', true);
    const untouched = [
      write(profileFilePath('default')),
      ...seedCache(native.cacheDir),
      ...seedCache(project),
      ...seedCache(configCacheDir(path.join(project, 'other.json'))),
      write(path.join(project, 'cache', 'notes.txt')),
      write(path.join(project, '.credential-revision')),
    ];
    const metadata = write(path.join(project, 'device-meta.json'), '{"version":"1","devices":{}}');
    process.argv.push('--config', config);
    const prior = readCredentialScope();
    const caches = seedCache(prior.cacheDir);
    const res = await runCli(registerResetCommand, [
      '--config', config, 'reset', '--yes', ...(keep ? ['--keep-credentials'] : []),
    ]);
    expect(res.exitCode).toBeNull();
    expect(selectMock).not.toHaveBeenCalled();
    expect(fs.existsSync(config)).toBe(keep);
    expect(fs.existsSync(metadata)).toBe(false);
    for (const cache of caches) expect(fs.existsSync(cache)).toBe(false);
    for (const file of untouched) expect(fs.readFileSync(file, 'utf8')).toBe('fixture');
    expect(readCredentialScope('default', true)).toEqual(native);
    if (keep) expect(readCredentialScope()).toEqual(prior);
    else expect(() => assertCredentialScope(prior)).toThrow(CredentialScopeChangedError);
  });

  it('cannot bypass a native profile lock by selecting its file with --config', async () => {
    const native = readCredentialScope('office', true);
    const file = profileFilePath('office');
    await commitCredentialChange(native, 'keychain', async () => {
      write(file, 'native metadata');
      const res = await runCli(registerResetCommand, ['--config', file, 'reset', '--yes']);
      expect(res.exitCode).toBe(1);
      expect(res.stderr.join(' ')).toMatch(/credential change is in progress/i);
      expect(fs.readFileSync(file, 'utf8')).toBe('native metadata');
    });
    const session = readCredentialScope('office', true);
    const res = await runCli(registerResetCommand, ['--config', file, 'reset', '--yes']);
    expect(res.exitCode).toBeNull();
    expect(selectMock).not.toHaveBeenCalled();
    expect(fs.existsSync(file)).toBe(false);
    expect(() => assertCredentialScope(session, 'office')).toThrow(CredentialScopeChangedError);
    expect(readCredentialScope('office', true).requireKeychain).toBe(true);
  });

  it.skipIf(process.platform === 'win32').each(['cache', 'publication'])('keeps an alias usable when %s fails before unlink', async fault => {
    const file = write(path.join(home, 'account.json'));
    const link = path.join(home, 'linked.json');
    fs.symlinkSync(path.basename(file), link);
    const reset = () => runCli(registerResetCommand, ['--config', link, '--json', 'reset', '--yes']);
    const cache = path.join(configCacheDir(file), 'status.json');
    if (fault === 'cache') fs.mkdirSync(cache, { recursive: true });
    const rename = fs.renameSync;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (fault === 'publication' && String(to).endsWith('.credential-revision')) throw new Error('disk full');
      rename(from, to);
    });
    const failed = await reset();
    spy.mockRestore();
    expect(failed.exitCode).toBe(1);
    expect(JSON.parse(failed.stdout.join('')).error.results[0]).toMatchObject({
      status: 'failed', error: expect.stringMatching(/link.*kept/i),
    });
    expect(fs.readlinkSync(link)).toBe(path.basename(file));
    process.argv.push('--config', file);
    expect(readCredentialScope().revision).toBe('');
    if (fault === 'cache') fs.rmdirSync(cache);
    expect((await reset()).exitCode).toBeNull();
    expect(fs.existsSync(link)).toBe(false);
    expect(fs.readFileSync(file, 'utf8')).toBe('fixture');
    expect(readCredentialScope().revision).not.toBe('');
  });

  it.skipIf(process.platform === 'win32')('unlinks only the requested symlink and leaves unrelated project metadata alone', async () => {
    const file = write(path.join(home, 'account.json'));
    const metadata = write(path.join(home, 'device-meta.json'), '{"project":true}');
    const link = path.join(home, 'linked.json');
    fs.symlinkSync(file, link);
    process.argv.push('--config', file);
    const prior = readCredentialScope();
    const res = await runCli(registerResetCommand, ['--config', link, 'reset', '--yes']);
    expect(res.exitCode).toBeNull();
    expect(fs.existsSync(link)).toBe(false);
    expect(fs.readFileSync(file, 'utf8')).toBe('fixture');
    expect(fs.readFileSync(metadata, 'utf8')).toBe('{"project":true}');
    expect(() => assertCredentialScope(prior)).toThrow(CredentialScopeChangedError);
  });

  it('previews only the override, not native credential removal', async () => {
    const config = write(path.join(home, 'portable.json'));
    const res = await runCli(registerResetCommand, ['--config', config, '--dry-run', 'reset']);
    expect(res.stderr.join(' ')).toContain('portable.json');
    expect(res.stderr.join(' ')).not.toContain('Credentials (default)');
    expect(selectMock).not.toHaveBeenCalled();
    expect(fs.readFileSync(config, 'utf8')).toBe('fixture');
  });

  it('reports a failed override unlink without publishing a deletion', async () => {
    const dir = path.join(home, 'portable.json');
    fs.mkdirSync(dir);
    process.argv.push('--config', dir);
    const prior = readCredentialScope();
    const res = await runCli(registerResetCommand, ['--config', dir, 'reset', '--yes']);
    expect(res.exitCode).toBe(1);
    expect(res.stderr.join(' ')).toMatch(/Config file .*failed/i);
    expect(readCredentialScope()).toEqual(prior);
    expect(fs.statSync(dir).isDirectory()).toBe(true);
  });
});

describe('reset — non-interactive abort', () => {
  it('prints reason and exits 1 when stdin is not a TTY and --yes is absent', async () => {
    const origIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    try {
      const res = await runCli(registerResetCommand, ['reset']);
      expect(res.exitCode).toBe(1);
      const output = [...res.stdout, ...res.stderr].join('\n');
      expect(output).toContain('--yes');
      expect(output).toContain('non-interactive');
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', { value: origIsTTY, configurable: true });
    }
  });
});

describe('reset --json — error exit uses structured error envelope', () => {
  it('emits error envelope (not data envelope) when a step fails', async () => {
    deleteCredentials.mockRejectedValue(new Error('keychain locked'));

    const res = await runCli(registerResetCommand, ['--json', 'reset', '--yes']);
    expect(res.exitCode).toBe(1);

    const output = res.stdout.join('\n');
    const parsed = JSON.parse(output) as Record<string, unknown>;
    expect(parsed).toHaveProperty('error');
    expect(parsed).not.toHaveProperty('data');
    const err = parsed['error'] as Record<string, unknown>;
    expect(err['kind']).toBe('runtime');
    expect(err['code']).toBe(1);
  });
});
