import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { registerAuthCommand } from '../../src/commands/auth.js';
import { registerConfigCommand } from '../../src/commands/config.js';
import { registerCacheCommand } from '../../src/commands/cache.js';
import { loadConfig, tryLoadConfig } from '../../src/config.js';
import { registerResetCommand } from '../../src/commands/reset.js';
import { commitCredentialChange, deleteStoredCredentials, recoverCredentialChange, recoverNativeCredentialChange } from '../../src/credentials/change.js';
import { captureCredentialTarget, saveCredentialTarget } from '../../src/credentials/target.js';
import { migrateCredentials } from '../../src/credentials/migrate.js';
import { profileFilePath } from '../../src/credentials/files.js';
import { createFileBackend } from '../../src/credentials/backends/file.js';
import { publishCredentialRevision, readCredentialScope } from '../../src/credentials/scope.js';
import { __resetPrimedCredentials, primeCredentials } from '../../src/credentials/prime.js';
import { loadMqttAccount } from '../../src/mqtt/account.js';
import { loadCache, updateCacheFromDeviceList } from '../../src/devices/cache.js';
import { IdempotencyCache } from '../../src/lib/idempotency.js';
import { stepPromptCredentials, stepWriteKeychain, type InstallContext } from '../../src/install/default-steps.js';
import { runInstall } from '../../src/install/steps.js';
import { withRequestContext } from '../../src/lib/request-context.js';
import { runCli } from '../helpers/cli.js';
import { createClient } from '../../src/api/client.js';
import { localFixturePath } from '../helpers/fixture-path.js';

const boundary = vi.hoisted(() => ({ select: vi.fn(), browser: vi.fn(), verify: vi.fn() }));
vi.mock('../../src/credentials/keychain.js', async importOriginal => ({
  ...await importOriginal<object>(), selectCredentialStore: boundary.select,
}));
vi.mock('../../src/auth/browser-login.js', () => ({ browserLogin: boundary.browser }));
vi.mock('../../src/auth/verify.js', () => ({ verifyCredentials: boundary.verify }));

const old = { token: 'fixture-old-token', secret: 'fixture-old-secret' };
const next = { token: 'fixture-new-token', secret: 'fixture-new-secret' };
let home: string;
let fields: { token: string | null; secret: string | null };
let store: ReturnType<typeof nativeStore>;
const argv = process.argv;

function nativeStore() {
  return {
    name: 'keychain' as const,
    read: vi.fn(async () => ({ ...fields })),
    get: vi.fn(async () => fields.token && fields.secret ? { token: fields.token, secret: fields.secret } : null),
    set: vi.fn(async (_profile: string, value: typeof old) => { fields = { ...value }; }),
    delete: vi.fn(async () => { fields = { token: null, secret: null }; }),
    describe: () => ({ backend: 'Fixture', tag: 'keychain' as const, writable: true }),
  };
}

function write(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

function context(): InstallContext {
  return { profile: 'default', agent: 'none', policyPath: path.join(home, 'policy.yaml'), credentials: next };
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'switchbot-write-safety-'));
  for (const name of ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME']) vi.stubEnv(name, home);
  vi.stubEnv('SWITCHBOT_TOKEN', '');
  vi.stubEnv('SWITCHBOT_SECRET', '');
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  process.argv = ['node', 'switchbot'];
  fields = { ...old };
  store = nativeStore();
  boundary.select.mockReset().mockResolvedValue(store);
  boundary.browser.mockReset().mockResolvedValue(next);
  boundary.verify.mockReset().mockResolvedValue({ ok: true });
});

afterEach(() => {
  process.argv = argv;
  __resetPrimedCredentials();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

// Simulate losing the process after the config rename but before the second
// pending-marker rename. The first durable marker must survive the failure.
async function interruptFileSave(flags: string[]) {
  const rename = fs.renameSync;
  let markers = 0;
  const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (String(to).endsWith('.credential-pending') && ++markers === 2) throw new Error('fixture disk full');
    rename(from, to);
  });
  try {
    const result = await runCli(registerConfigCommand, [...flags, 'config', 'set-token', next.token, next.secret, '--json']);
    expect(markers).toBe(2);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout.join('')).error).toMatchObject({
      state: 'verification_required', message: expect.stringContaining('config recover'),
    });
  } finally { spy.mockRestore(); }
}

describe('interrupted credential recovery', () => {
  it('explains how to use a newly saved file without dropping native protection', async () => {
    publishCredentialRevision(readCredentialScope(), true);
    const result = await runCli(registerConfigCommand, ['config', 'set-token', next.token, next.secret]);
    expect(result.exitCode).toBeNull();
    expect(result.stderr.join('')).toMatch(/still requires the OS keychain.*--config/);
    expect(readCredentialScope().requireKeychain).toBe(true);
    expect(JSON.parse(fs.readFileSync(profileFilePath('default'), 'utf8'))).toMatchObject(next);
  });

  it.each(['explicit', 'profile'])('verifies the %s file under lock and publishes only for the original cache', async mode => {
    const file = profileFilePath('default');
    const explicit = ['--config', file];
    const profile = ['--profile', 'default'];
    const flags = mode === 'explicit' ? explicit : profile;
    const alias = mode === 'explicit' ? profile : explicit;
    publishCredentialRevision(readCredentialScope(), true);
    const before = readCredentialScope();
    await interruptFileSave(flags);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject(next);
    __resetPrimedCredentials();
    process.argv = ['node', 'switchbot', ...explicit];
    expect(loadConfig).toThrow(/incomplete/);
    expect(tryLoadConfig).toThrow(/incomplete/);
    const clear = await runCli(registerCacheCommand, [...flags, 'cache', 'clear', '--json']);
    expect(clear.exitCode).toBe(1);
    expect(JSON.parse(clear.stdout[0]).error.state).toBe('verification_required');
    expect((await runCli(registerAuthCommand, ['auth', 'keychain', 'recover', '--json'])).exitCode).toBe(1);
    expect((await runCli(registerConfigCommand, [...alias, 'config', 'recover', '--json'])).exitCode).toBe(1);
    expect(boundary.verify).not.toHaveBeenCalled();
    boundary.verify.mockImplementationOnce(async () => {
      expect(() => recoverCredentialChange()).toThrow(/in progress/);
      return { ok: true };
    });
    const recovered = await runCli(registerConfigCommand, [...flags, 'config', 'recover', '--json']);
    expect(recovered.exitCode).toBeNull();
    expect(JSON.parse(recovered.stdout[0]).data).toEqual({ recovered: true });
    expect(recovered.stdout.join('')).not.toContain(home);
    expect(boundary.verify).toHaveBeenCalledWith(next);
    expect(loadConfig().token).toBe(next.token);
    const current = readCredentialScope('default', true);
    expect(current.requireKeychain).toBe(true);
    expect(current.revision).not.toBe(before.revision);
    expect((await runCli(registerConfigCommand, [...flags, 'config', 'recover'])).stdout.join('')).toMatch(/no .*file.*needs recovery/i);
    expect(boundary.verify).toHaveBeenCalledOnce();
  });

  it('blocks partial, invalid, rejected and concurrently changed files; accepts verified absence', async () => {
    const file = path.join(home, 'portable.json');
    const flags = ['--config', file];
    await interruptFileSave(flags);
    const recover = () => runCli(registerConfigCommand, [...flags, 'config', 'recover', '--json']);
    for (const data of [{ token: next.token }, { secret: next.secret }, { token: '', secret: '' }, { unrelated: true }]) {
      write(file, data);
      const failure = await recover();
      expect(failure.exitCode).toBe(1);
      expect(JSON.parse(failure.stdout[0]).error.state).toBe('verification_required');
    }
    expect(boundary.verify).not.toHaveBeenCalled();
    write(file, next);
    boundary.verify.mockResolvedValueOnce({ ok: false });
    expect((await recover()).exitCode).toBe(1);
    boundary.verify.mockImplementationOnce(async () => { write(file, old); return { ok: true }; });
    expect((await recover()).exitCode).toBe(1);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(old);
    fs.unlinkSync(file);
    const result = await runCli(registerConfigCommand, [...flags, 'config', 'recover']);
    expect(result.exitCode).toBeNull();
    expect(result.stdout.join('')).toMatch(/verified.*restart/i);
    expect(boundary.verify).toHaveBeenCalledTimes(2);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('does not offer a pending native account to plugins and reports synchronization or no recovery', async () => {
    store.delete.mockImplementation(async () => { fields.token = null; throw new Error('second field failed'); });
    await expect(deleteStoredCredentials(readCredentialScope(), store, 'default')).rejects.toThrow(/verification/);
    fields = { ...next };
    const lookup = await runCli(registerAuthCommand, ['auth', 'keychain', 'get', '--json']);
    expect(lookup.exitCode).toBe(1);
    expect(JSON.parse(lookup.stdout[0]).error.message).toMatch(/incomplete/);
    expect(store.get).not.toHaveBeenCalled();
    const recover = () => runCli(registerAuthCommand, ['auth', 'keychain', 'recover']);
    expect((await recover()).stdout.join('')).toMatch(/verified and synchronized.*restart/i);
    expect((await recover()).stdout.join('')).toMatch(/no native credential change needs recovery/i);
    expect(boundary.verify).toHaveBeenCalledOnce();
    const success = await runCli(registerAuthCommand, ['auth', 'keychain', 'get', '--json']);
    expect(JSON.parse(success.stdout[0]).data.present).toBe(true);
  });

  it('reports deletion, not a save, when native verification succeeds but the cache stays busy', async () => {
    const scope = readCredentialScope();
    store.delete.mockImplementation(async () => { fields = { token: null, secret: null }; throw new Error('lost result'); });
    await expect(deleteStoredCredentials(scope, store, 'default')).rejects.toThrow(/verification/);
    const cache = path.join(scope.cacheDir, 'status.json');
    write(cache, { fixture: true });
    const unlink = fs.unlinkSync;
    const spy = vi.spyOn(fs, 'unlinkSync').mockImplementation(file => {
      if (file === cache) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      unlink(file);
    });
    const clear = () => runCli(registerCacheCommand, ['cache', 'clear', '--json']);
    for (const result of [await runCli(registerAuthCommand, ['auth', 'keychain', 'recover', '--json']), await clear()]) {
      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stdout[0]).error).toMatchObject({ state: 'deleted_unsynced', message: expect.stringMatching(/credentials deleted/i) });
    }
    spy.mockRestore();
    expect(JSON.parse((await clear()).stdout[0]).data.credentialsSynchronized).toBe(true);
    expect(fs.existsSync(cache)).toBe(false);
    expect(boundary.verify).not.toHaveBeenCalled();
  });
});

describe('Windows Credential Manager profile aliases', () => {
  const platform = process.platform;
  beforeEach(() => { Object.defineProperty(process, 'platform', { value: 'win32' }); });
  afterEach(() => { Object.defineProperty(process, 'platform', { value: platform }); });

  function restartReader() {
    // Rebuild the Windows index without relocating the original recovery scope.
    __resetPrimedCredentials();
    vi.mocked(os.homedir).mockReturnValue(path.join(home, 'other-home'));
    readCredentialScope('default', true);
    vi.mocked(os.homedir).mockReturnValue(home);
  }

  it.each(['Work', 'DEFAULT'])('retires %s caches, subscriptions and waiting writers when its alias changes', async profile => {
    const alias = profile.toLowerCase();
    const cache = new IdempotencyCache(60_000, 8, readCredentialScope);
    const stale = await captureCredentialTarget(profile);
    await primeCredentials(profile);
    const account = withRequestContext({ profile }, () => {
      updateCacheFromDeviceList({ deviceList: [{ deviceId: 'old', deviceName: 'Old' }], infraredRemoteList: [] });
      return loadMqttAccount();
    });
    expect(withRequestContext({ profile }, () => account?.isCurrent())).toBe(true);
    await cache.run('request', async () => 'old', undefined, profile);
    await saveCredentialTarget(await captureCredentialTarget(alias), next);
    expect(withRequestContext({ profile }, () => account?.isCurrent())).toBe(false);
    expect(withRequestContext({ profile }, loadCache)).toBeNull();
    expect(await cache.run('request', async () => 'new', undefined, profile)).toEqual({ result: 'new', replayed: false });
    await expect(saveCredentialTarget(stale, old)).rejects.toThrow(/changed/);
    expect(store.set).toHaveBeenCalledOnce();
    expect(readCredentialScope(profile).requireKeychain).toBe(true);
  });

  it('shares the pending lock and native recovery across spellings but not across accounts', async () => {
    const original = readCredentialScope('Work');
    const alias = readCredentialScope('work');
    const overwrite = vi.fn();
    store.delete.mockImplementation(async () => {
      await expect(commitCredentialChange(alias, 'keychain', overwrite)).rejects.toThrow(/in progress/);
      fields.token = null;
      throw new Error('partial deletion');
    });
    await expect(deleteStoredCredentials(original, store, 'Work')).rejects.toThrow(/verification/);
    expect(overwrite).not.toHaveBeenCalled();
    expect(() => readCredentialScope('work')).toThrow(/incomplete/);
    expect(await recoverNativeCredentialChange('other', store, boundary.verify)).toBe(false);
    fields = { ...next };
    expect(await recoverNativeCredentialChange('work', store, async value => value.token === next.token)).toBe(true);
    expect(readCredentialScope('Work').requireKeychain).toBe(true);
  });

  it.each(['Work', 'work', 'WORK'])('keeps a legacy keychain guard when opening the backup as %s', async profile => {
    const dir = path.join(home, '.switchbot', 'cache', createHash('sha256').update('Work').digest('hex'));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.credential-revision'), 'keychain:pre-upgrade');
    write(profileFilePath('Work'), old);
    boundary.select.mockResolvedValue(createFileBackend());
    await expect(primeCredentials(profile)).rejects.toThrow(/keychain/i);
    expect(withRequestContext({ profile }, tryLoadConfig)).toBeNull();
    await expect(captureCredentialTarget(profile)).rejects.toThrow(/keychain/i);
    process.argv.push('--config', profileFilePath(profile));
    expect(loadConfig()).toEqual(old);
  });

  it.each(['Default', 'dEFAult'])('protects the default account after keychain-only sign-in as %s', async spelling => {
    const dir = path.join(home, '.switchbot', 'cache', createHash('sha256').update(spelling).digest('hex'));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.credential-revision'), 'keychain:pre-upgrade');
    write(profileFilePath('default'), old);
    write(profileFilePath('personal'), next);
    boundary.select.mockResolvedValue(createFileBackend());
    for (const profile of [spelling, 'default', 'DEFAULT']) {
      await expect(primeCredentials(profile)).rejects.toThrow(/keychain/i);
      expect(withRequestContext({ profile }, tryLoadConfig)).toBeNull();
      await expect(captureCredentialTarget(profile)).rejects.toThrow(/keychain/i);
    }
    await primeCredentials('personal');
    expect(withRequestContext({ profile: 'personal' }, loadConfig)).toEqual(next);
    process.argv.push('--config', profileFilePath('default'));
    expect(loadConfig()).toEqual(old);
  });

  it('does not downgrade a named native-only legacy profile to a new file', async () => {
    const dir = path.join(home, '.switchbot', 'cache', createHash('sha256').update('Work').digest('hex'));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.credential-revision'), 'keychain:pre-upgrade');
    boundary.select.mockResolvedValue(createFileBackend());
    await expect(captureCredentialTarget('Work')).rejects.toThrow(/keychain/i);
    expect(fs.existsSync(profileFilePath('Work'))).toBe(false);
  });

  it('protects a backup created via --config after a long-lived reader indexed a legacy guard', async () => {
    const dir = path.join(home, '.switchbot', 'cache', createHash('sha256').update('Work').digest('hex'));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.credential-revision'), 'keychain:pre-upgrade');
    boundary.select.mockResolvedValue(createFileBackend());
    await primeCredentials('personal');
    const file = profileFilePath('work');
    process.argv.push('--config', file);
    await saveCredentialTarget(await captureCredentialTarget('default'), old);
    expect(loadConfig()).toEqual(old);
    process.argv = ['node', 'switchbot'];
    for (const profile of ['work', 'WORK', 'Work']) {
      await expect(primeCredentials(profile)).rejects.toThrow(/keychain/i);
      expect(withRequestContext({ profile }, tryLoadConfig)).toBeNull();
      await expect(captureCredentialTarget(profile)).rejects.toThrow(/keychain/i);
    }
  });

  it.each(['pending', 'revision'])('isolates unreadable legacy %s state to its known owner', async kind => {
    write(path.join(home, '.switchbot', 'profiles', 'Work.json'), old);
    const dir = path.join(home, '.switchbot', 'cache', createHash('sha256').update('Work').digest('hex'));
    fs.mkdirSync(dir, { recursive: true });
    if (kind === 'pending') fs.writeFileSync(path.join(dir, '.credential-pending'), '{truncated');
    else fs.mkdirSync(path.join(dir, '.credential-revision'));
    boundary.select.mockResolvedValue(createFileBackend());
    for (const profile of ['personal', 'default']) write(profileFilePath(profile), next);
    for (const profile of ['personal', 'default']) {
      await primeCredentials(profile);
      expect(withRequestContext({ profile }, loadConfig)).toEqual(next);
    }
    for (const profile of ['WORK', 'work', 'Work']) {
      await expect(primeCredentials(profile)).rejects.toThrow(kind === 'pending' ? /pending/i : /revision/i);
    }
  });

  it.each(['create', 'delete'])('keeps an interrupted current file %s local when the file is absent on restart', async operation => {
    write(profileFilePath('personal'), next);
    const file = profileFilePath('work');
    if (operation === 'delete') write(file, old);
    const scope = readCredentialScope('work');
    await expect(commitCredentialChange(scope, operation === 'delete' ? 'deleted' : 'file', () => {
      if (operation === 'delete') fs.unlinkSync(file);
      throw new Error('interrupted');
    }, { unchanged: () => false })).rejects.toThrow(/verification/);
    expect(fs.existsSync(file)).toBe(false);
    restartReader();
    boundary.select.mockResolvedValue(createFileBackend());
    await primeCredentials('personal');
    expect(withRequestContext({ profile: 'personal' }, loadConfig)).toEqual(next);
    expect(() => readCredentialScope('WORK')).toThrow(/in progress or incomplete/);
    const recovered = await runCli(registerConfigCommand, ['--profile', 'Work', 'config', 'recover', '--json']);
    expect(JSON.parse(recovered.stdout[0]).data).toEqual({ recovered: true });
    expect(readCredentialScope('work').requireKeychain).toBe(false);
  });

  it('recovers a committed --config deletion only via its original selector without blocking another profile', async () => {
    write(profileFilePath('personal'), next);
    const file = profileFilePath('work');
    write(file, old);
    process.argv.push('--config', file);
    const scope = readCredentialScope();
    const blocked = path.join(scope.cacheDir, 'status.json');
    fs.mkdirSync(blocked, { recursive: true });
    await expect(commitCredentialChange(scope, 'deleted', () => fs.unlinkSync(file))).rejects.toThrow(/deleted.*synchronization/i);
    fs.rmdirSync(blocked);
    process.argv = ['node', 'switchbot'];
    restartReader();
    boundary.select.mockResolvedValue(createFileBackend());
    await primeCredentials('personal');
    expect(withRequestContext({ profile: 'personal' }, loadConfig)).toEqual(next);
    const clear = (flags: string[]) => runCli(registerCacheCommand, [...flags, 'cache', 'clear', '--json']);
    expect((await clear(['--profile', 'work'])).exitCode).toBe(1);
    expect(() => readCredentialScope('WORK')).toThrow(/in progress or incomplete/);
    expect(JSON.parse((await clear(['--config', file])).stdout[0]).data.credentialsSynchronized).toBe(true);
    expect(readCredentialScope('work').requireKeychain).toBe(false);
  });

  it.each(['verification_required', 'committed'])('blocks a legacy %s native write across spellings without a published revision', async state => {
    const dir = path.join(home, '.switchbot', 'cache', createHash('sha256').update('Work').digest('hex'));
    const marker = path.join(dir, '.credential-pending');
    const pending = { state, profile: 'Work', store: 'credman', revision: 'keychain:84cae174-daa6-40b8-bbbe-592cf205d382' };
    write(marker, pending);
    write(profileFilePath('work'), old);
    write(profileFilePath('personal'), next);
    for (const profile of ['Work', 'work', 'WORK']) {
      await expect(primeCredentials(profile)).rejects.toThrow(/incomplete/i);
      await expect(captureCredentialTarget(profile)).rejects.toThrow(/incomplete/i);
    }
    expect(store.read).not.toHaveBeenCalled();
    expect(store.set).not.toHaveBeenCalled();
    expect(JSON.parse(fs.readFileSync(marker, 'utf8'))).toEqual(pending);
    boundary.select.mockResolvedValue(createFileBackend());
    await primeCredentials('personal');
    expect(withRequestContext({ profile: 'personal' }, loadConfig)).toEqual(next);
  });

  it.each(['before', 'after'])('blocks an ownerless pending write for a backup present %s startup', async timing => {
    const dir = path.join(home, '.switchbot', 'cache', createHash('sha256').update('Work').digest('hex'));
    write(path.join(dir, '.credential-pending'), {
      state: 'verification_required', revision: '84cae174-daa6-40b8-bbbe-592cf205d382',
    });
    fs.writeFileSync(path.join(dir, '.credential-revision'), 'plain-file-revision');
    if (timing === 'after') readCredentialScope('default');
    write(profileFilePath('work'), old);
    await expect(primeCredentials('WORK')).rejects.toThrow(/incomplete/i);
    expect(store.get).not.toHaveBeenCalled();
  });

  it('does not treat a new keychain-only entry as an unowned legacy guard on restart', async () => {
    await saveCredentialTarget(await captureCredentialTarget('CloudOnly'), next);
    write(profileFilePath('local'), old);
    const root = path.join(home, '.switchbot');
    const copy = path.join(home, 'restart');
    fs.cpSync(root, path.join(copy, '.switchbot'), { recursive: true });
    vi.mocked(os.homedir).mockReturnValue(copy);
    boundary.select.mockResolvedValue(createFileBackend());
    await primeCredentials('local');
    expect(withRequestContext({ profile: 'local' }, loadConfig)).toEqual(old);
    await expect(primeCredentials('CLOUDONLY')).rejects.toThrow(/keychain/i);
  });

  it('keeps a known legacy guard local to the owning Windows profile', async () => {
    const file = path.join(home, '.switchbot', 'profiles', 'Team.json');
    write(file, old);
    const dir = path.join(home, '.switchbot', 'cache', createHash('sha256').update('Team').digest('hex'));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.credential-revision'), 'keychain:pre-upgrade');
    write(profileFilePath('personal'), next);
    boundary.select.mockResolvedValue(createFileBackend());
    expect(readCredentialScope('TEAM').requireKeychain).toBe(true);
    await primeCredentials('personal');
    expect(withRequestContext({ profile: 'personal' }, loadConfig)).toEqual(next);
  });

  it('never redirects a legacy Default.json to config.json on upgrade', async () => {
    const primary = profileFilePath('default');
    const legacy = path.join(home, '.switchbot', 'profiles', 'Default.json');
    write(primary, old);
    write(legacy, next);
    await expect(captureCredentialTarget('Default')).rejects.toThrow(/--config/);
    const reset = await runCli(registerResetCommand, ['--profile', 'work', 'reset', '--yes', '--json']);
    expect(reset.exitCode).toBe(1);
    expect(store.delete).not.toHaveBeenCalled();
    expect(JSON.parse(fs.readFileSync(primary, 'utf8'))).toEqual(old);
    process.argv.push('--config', legacy);
    expect(loadConfig()).toEqual(next);
  });
});

describe('credential write ownership regressions', () => {
  it('publishes the install revision', async () => {
    const before = readCredentialScope();
    await stepWriteKeychain().execute(context());
    expect(readCredentialScope().revision).not.toBe(before.revision);
    expect(readCredentialScope().requireKeychain).toBe(true);
  });

  it('binds install before collecting credentials and refuses a later external change', async () => {
    const ctx = context();
    await stepPromptCredentials().execute(ctx);
    fields.token = 'other-owner';
    await expect(stepWriteKeychain().execute(ctx)).rejects.toThrow(/changed/i);
    expect(fields.token).toBe('other-owner');
    expect(store.set).not.toHaveBeenCalled();
  });

  it('does not roll back credentials committed by a later login', async () => {
    const ctx = context();
    const step = stepWriteKeychain();
    await step.execute(ctx);
    await commitCredentialChange(readCredentialScope(), 'keychain', () => store.set('default', old));
    const current = readCredentialScope();
    await expect(step.undo(ctx)).rejects.toThrow(/changed|rollback/i);
    expect(fields).toEqual(old);
    expect(readCredentialScope()).toEqual(current);
  });

  it.each(['missing', 'partial'])('rolls back a file install to its exact %s original state', async original => {
    boundary.select.mockResolvedValue(createFileBackend());
    const file = profileFilePath('default');
    const metadata = { token: old.token, label: 'fixture label', accountName: 'fixture original account' };
    if (original === 'partial') write(file, metadata);
    const ctx = context();
    const step = stepWriteKeychain();
    await stepPromptCredentials().execute(ctx);
    await step.execute(ctx);
    const installed = readCredentialScope().revision;
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject(next);
    await step.undo(ctx);
    expect(readCredentialScope().revision).not.toBe(installed);
    expect(ctx.credentialsWereStored).toBe(false);
    if (original === 'partial') expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(metadata);
    else expect(fs.existsSync(file)).toBe(false);
  });

  it('reports install residue when credentials were written but publication failed', async () => {
    const rename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to).endsWith('.credential-revision')) throw new Error('fixture publication failure');
      return rename(from, to);
    });
    const ctx = context();
    const report = await runInstall([stepPromptCredentials(), stepWriteKeychain()], { context: ctx });
    expect(report.ok).toBe(false);
    expect(report.outcomes.some(x => x.status === 'rollback-failed')).toBe(true);
    expect(ctx.credentialsWereStored).toBe(true);
  });

  it('blocks browser login after an external file edit during approval', async () => {
    const file = path.join(home, 'portable.json');
    write(file, old);
    boundary.browser.mockImplementation(async () => { write(file, { token: 'external', secret: 'external' }); return next; });
    const result = await runCli(registerAuthCommand, ['--config', file, '--json', 'auth', 'login', '--no-open']);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).token).toBe('external');
  });

  it('retains profile in explicit-config login success JSON', async () => {
    const result = await runCli(registerAuthCommand, ['--config', path.join(home, 'portable.json'), '--json', 'auth', 'login', '--no-open']);
    expect(JSON.parse(result.stdout.join(''))).toMatchObject({ schemaVersion: '1.2', data: { profile: 'default', target: 'config', loggedIn: true } });
  });

  it('keeps partial native deletion blocked across cache clear', async () => {
    const scope = readCredentialScope();
    const client = createClient();
    const adapter = vi.fn();
    client.defaults.adapter = adapter;
    store.delete.mockImplementation(async () => { fields.token = null; throw new Error('second field failed'); });
    await expect(deleteStoredCredentials(scope, store, 'default')).rejects.toThrow();
    expect(() => readCredentialScope()).toThrow(/credential/i);
    expect(() => recoverCredentialChange()).toThrow(/verif|incomplete/i);
    expect(fields).toEqual({ token: null, secret: old.secret });
    expect(fs.existsSync(path.join(scope.stateDir, '.credential-pending'))).toBe(true);
    await expect(client.get('/v1.1/devices')).rejects.toThrow(/incomplete/);
    expect(adapter).not.toHaveBeenCalled();
  });

  it.each([{ token: 'partial-token', secret: null }, { token: null, secret: 'partial-secret' }])('guards each native field independently: %j', async partial => {
    fields = partial;
    const target = await captureCredentialTarget('default');
    fields = { ...old };
    await expect(saveCredentialTarget(target, next)).rejects.toThrow(/changed/i);
    expect(store.set).not.toHaveBeenCalled();
    expect(readCredentialScope().revision).toBe('');
  });

  it('allows confirmed empty native fields and an unchanged complete pair', async () => {
    for (const before of [{ token: null, secret: null }, old]) {
      fields = before;
      const target = await captureCredentialTarget('default');
      await saveCredentialTarget(target, next);
      expect(fields).toEqual(next);
    }
  });

  it('does not treat an unreadable native store as an empty first login', async () => {
    store.read.mockRejectedValue(new Error('PRIVATE fixture credential bytes'));
    await expect(captureCredentialTarget('default')).rejects.toThrow(/Cannot read the credential destination/);
    expect(store.set).not.toHaveBeenCalled();
  });

  it.each(['revision', 'lock', 'cancel', 'read-error'])('rechecks %s after awaiting the locked native read', async failure => {
    const target = await captureCredentialTarget('default');
    const controller = new AbortController();
    store.read.mockImplementationOnce(async () => {
      await Promise.resolve();
      if (failure === 'revision') publishCredentialRevision(target.scope, true);
      if (failure === 'lock') fs.rmSync(path.join(target.scope.stateDir, '.credential-write.lock'), { recursive: true });
      if (failure === 'cancel') controller.abort();
      if (failure === 'read-error') throw new Error('PRIVATE unreadable native field');
      return { ...fields };
    });
    await expect(saveCredentialTarget(target, next, () => controller.signal.throwIfAborted())).rejects.toThrow();
    expect(store.set).not.toHaveBeenCalled();
    expect(fields).toEqual(old);
    expect(fs.existsSync(path.join(target.scope.stateDir, '.credential-pending'))).toBe(false);
  });

  it('refuses a waiting login after install commits to the same destination', async () => {
    const waitingLogin = await captureCredentialTarget('default');
    await stepWriteKeychain().execute(context());
    const current = readCredentialScope();
    await expect(saveCredentialTarget(waitingLogin, old)).rejects.toThrow(/changed/i);
    expect(readCredentialScope()).toEqual(current);
    expect(fields).toEqual(next);
  });

  it('discards pending only after a failed native operation strictly reads back as restored', async () => {
    const original = readCredentialScope();
    store.delete.mockImplementation(async () => { fields.token = null; fields = { ...old }; throw new Error('restored failure'); });
    await expect(deleteStoredCredentials(original, store, 'default')).rejects.toThrow('restored failure');
    expect(readCredentialScope()).toEqual(original);
  });

  it('keeps pending if failure readback itself is unreadable', async () => {
    const scope = readCredentialScope();
    store.delete.mockImplementation(async () => {
      store.read.mockRejectedValue(new Error('PRIVATE backend error'));
      throw new Error('operation result unknown');
    });
    await expect(deleteStoredCredentials(scope, store, 'default')).rejects.toThrow(/requires verification/i);
    expect(() => readCredentialScope()).toThrow(/incomplete/i);
    expect(() => recoverCredentialChange()).toThrow(/verification/i);
  });

  it('recovers only verified complete native fields after restart, never a partial pair', async () => {
    store.delete.mockImplementation(async () => { fields.token = null; throw new Error('second field failed'); });
    await expect(deleteStoredCredentials(readCredentialScope(), store, 'default')).rejects.toThrow();
    __resetPrimedCredentials();
    const verify = vi.fn(async () => true);
    await expect(recoverNativeCredentialChange('default', store, verify)).rejects.toThrow(/verification/);
    expect(verify).not.toHaveBeenCalled();
    fields = { ...next };
    await expect(recoverNativeCredentialChange('default', store, async () => false)).rejects.toThrow(/verification/);
    await expect(recoverNativeCredentialChange('default', store, verify)).resolves.toBe(true);
    expect(readCredentialScope().requireKeychain).toBe(true);
    expect(verify).toHaveBeenCalledWith(next);
  });

  it('recovers confirmed absence without reactivating backup file credentials', async () => {
    write(profileFilePath('default'), old);
    store.delete.mockImplementation(async () => { fields = { token: null, secret: null }; throw new Error('helper result lost'); });
    await expect(deleteStoredCredentials(readCredentialScope(), store, 'default')).rejects.toThrow();
    const verify = vi.fn();
    expect(await recoverNativeCredentialChange('default', store, verify)).toBe(true);
    expect(verify).not.toHaveBeenCalled();
    expect(readCredentialScope().requireKeychain).toBe(true);
    expect(fields).toEqual({ token: null, secret: null });
  });

  it.each(['fields', 'lock', 'backend'])('keeps recovery blocked after a changed %s', async changed => {
    store.delete.mockImplementation(async () => { fields.token = null; throw new Error('incomplete deletion'); });
    const scope = readCredentialScope();
    await expect(deleteStoredCredentials(scope, store, 'default')).rejects.toThrow();
    fields = { ...next };
    const selected = changed === 'backend' ? { ...store, name: 'credman' as const } : store;
    await expect(recoverNativeCredentialChange('default', selected, async () => {
      if (changed === 'fields') fields = { ...old };
      if (changed === 'lock') fs.rmSync(path.join(scope.cacheDir, '.credential-write.lock'), { recursive: true });
      return true;
    })).rejects.toThrow();
    expect(() => readCredentialScope()).toThrow(/incomplete/);
  });

  it('does not publish a committed change until both caches can be cleared', async () => {
    const scope = readCredentialScope();
    const cache = path.join(scope.cacheDir, 'status.json');
    write(cache, { fixture: true });
    const unlink = fs.unlinkSync;
    const spy = vi.spyOn(fs, 'unlinkSync').mockImplementation(file => {
      if (file === cache) throw new Error('fixture cache failure');
      return unlink(file);
    });
    await expect(saveCredentialTarget(await captureCredentialTarget('default'), next)).rejects.toThrow(/Credentials saved/);
    expect(() => recoverCredentialChange()).toThrow();
    expect(() => readCredentialScope()).toThrow(/incomplete/);
    spy.mockRestore();
    expect(recoverCredentialChange()).toBe(true);
    expect(readCredentialScope().requireKeychain).toBe(true);
  });

  it.skipIf(process.platform === 'win32').each(['relative', 'absolute'])('refuses deletion migration through a %s source symlink', async kind => {
    const source = profileFilePath('work');
    const other = profileFilePath('personal');
    write(other, old);
    fs.symlinkSync(kind === 'relative' ? path.basename(other) : other, source);
    const result = await withRequestContext({ profile: 'work' }, () => runCli(registerAuthCommand, ['--json', 'auth', 'keychain', 'migrate', '--delete-file']));
    expect(result.exitCode).toBe(1);
    expect(store.set).not.toHaveBeenCalled();
    expect(JSON.parse(fs.readFileSync(other, 'utf8'))).toEqual(old);
  });

  it.skipIf(process.platform === 'win32').each([
    ['personal', 'work'], ['personal', 'default'], ['default', 'work'],
  ])('rejects migration of a regular %s source also used by %s', async (profile, alias) => {
    const source = profileFilePath(profile);
    const link = profileFilePath(alias);
    write(source, old);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(path.relative(path.dirname(link), source), link);
    const result = await runCli(registerAuthCommand, ['--profile', profile, 'auth', 'keychain', 'migrate', '--delete-file', '--json']);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout.join('')).error.message).toMatch(/shared account file/);
    expect(store.set).not.toHaveBeenCalled();
    expect(JSON.parse(fs.readFileSync(link, 'utf8'))).toEqual(old);
  });

  it.skipIf(process.platform === 'win32')('keeps the source when another profile starts using it during the native write', async () => {
    const source = profileFilePath('personal');
    const link = profileFilePath('work');
    write(source, { ...old, label: 'keep' });
    store.set.mockImplementation(async (_profile, value) => {
      fields = { ...value };
      fs.symlinkSync(source, link);
    });
    const result = await runCli(registerAuthCommand, ['--profile', 'personal', 'auth', 'keychain', 'migrate', '--delete-file', '--json']);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout.join('')).error).toMatchObject({ migrated: true, sourceDeleted: false, sourceScrubbed: false });
    expect(JSON.parse(fs.readFileSync(link, 'utf8'))).toEqual({ ...old, label: 'keep' });
  });

  it.each(['saved_unsynced', 'verification_required'])('reports partial migration together with %s', async state => {
    const file = profileFilePath('default');
    const dir = readCredentialScope().cacheDir;
    write(file, old);
    store.set.mockImplementation(async (_profile, value) => {
      fields = { ...value };
      write(file, next);
      if (state === 'saved_unsynced') fs.mkdirSync(path.join(dir, 'status.json'));
      else fs.rmSync(path.join(dir, '.credential-write.lock'), { recursive: true });
    });
    const result = await runCli(registerAuthCommand, ['auth', 'keychain', 'migrate', '--delete-file', '--json']);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout.join('')).error).toMatchObject({
      state, migrated: true, sourceDeleted: false, sourceScrubbed: false,
      message: expect.stringMatching(/cleanup.*(?:cache clear|verification)/i),
    });
    expect(result.stdout.join('')).not.toContain(home);
    expect(fields).toEqual(old);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(next);
    expect(() => readCredentialScope()).toThrow(/incomplete/);
  });

  it('keeps a source replaced during migration and reports the partial result', async () => {
    const file = profileFilePath('default');
    write(file, old);
    store.set.mockImplementation(async (_profile, value) => {
      fields = { ...value };
      const replacement = path.join(home, 'replacement.json');
      write(replacement, { ...next, label: 'external' });
      fs.renameSync(replacement, file);
    });
    const result = await runCli(registerAuthCommand, ['auth', 'keychain', 'migrate', '--delete-file', '--json']);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout.join('')).error).toMatchObject({ migrated: true, sourceDeleted: false, sourceScrubbed: false });
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).label).toBe('external');
    expect(readCredentialScope().requireKeychain).toBe(true);
  });

  it('rejects inconsistent source reads instead of migrating one version and deleting another', async () => {
    const file = profileFilePath('default');
    write(file, next);
    const source = fs.realpathSync.native(file);
    const before = readCredentialScope();
    const read = fs.readFileSync;
    let reads = 0;
    vi.spyOn(fs, 'readFileSync').mockImplementation((name, options) => {
      // Emulate rapid in-place content changes with unchanged file identity.
      // Windows short temp names and macOS /var aliases differ from the
      // canonical pathname used by migration. Assert that injection really ran.
      if (typeof name !== 'number' && fs.realpathSync.native(localFixturePath(name)) === source) return JSON.stringify(++reads % 2 ? old : next);
      return read(name, options);
    });
    await expect(migrateCredentials('default', store, true)).rejects.toThrow(/changed/);
    expect(reads).toBe(2);
    expect(store.set).not.toHaveBeenCalled();
    expect(fs.existsSync(file)).toBe(true);
    expect(read(file, 'utf8')).toBe(JSON.stringify(next));
    expect(readCredentialScope()).toEqual(before);
  });

  it.each(['before-write', 'before-cleanup'])('protects actual in-place source edits %s without replacing the inode', async phase => {
    const file = profileFilePath('default');
    write(file, old);
    const identity = fs.statSync(file);
    const change = () => {
      fs.writeFileSync(file, JSON.stringify(next));
      expect(fs.statSync(file).ino).toBe(identity.ino);
    };
    if (phase === 'before-write') {
      store.read.mockImplementationOnce(async () => ({ ...fields }))
        .mockImplementationOnce(async () => { change(); return { ...fields }; });
      await expect(migrateCredentials('default', store, true)).rejects.toThrow(/changed/);
      expect(store.set).not.toHaveBeenCalled();
      expect(readCredentialScope().revision).toBe('');
    } else {
      store.set.mockImplementation(async (_profile, value) => { fields = { ...value }; change(); });
      expect(await migrateCredentials('default', store, true)).toMatchObject({ cleanup: 'kept', cleanupFailed: true });
      expect(fields).toEqual(old);
      expect(readCredentialScope().requireKeychain).toBe(true);
    }
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(next);
  });

  it.skipIf(process.platform === 'win32')('copy-only linked migration publishes only the changed native scope', async () => {
    const source = profileFilePath('work');
    const other = profileFilePath('personal');
    write(other, old);
    fs.symlinkSync(other, source);
    const original = readCredentialScope('personal', true);
    const cache = path.join(original.cacheDir, 'devices.json');
    write(cache, { fixture: 'personal' });
    const result = await migrateCredentials('work', store, false);
    expect(result.sourceFile).toBe(source);
    expect(readCredentialScope('work', true).requireKeychain).toBe(true);
    expect(readCredentialScope('personal', true)).toEqual(original);
    expect(JSON.parse(fs.readFileSync(cache, 'utf8'))).toEqual({ fixture: 'personal' });
    expect(JSON.parse(fs.readFileSync(other, 'utf8'))).toEqual(old);
  });

  it.skipIf(process.platform === 'win32').each(['default', 'work'])('copying regular %s leaves file readers and reverse links current', async profile => {
    const source = profileFilePath(profile);
    const link = profileFilePath('personal');
    write(source, old);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(source, link);
    const asLink = <T>(fn: () => T) => withRequestContext({ profile: 'personal' }, fn);
    const previous = readCredentialScope(profile);
    process.argv.push('--config', source);
    await commitCredentialChange(readCredentialScope(), 'file', () => write(source, next));
    const before = readCredentialScope();
    const account = loadMqttAccount()!;
    const inventory = { deviceList: [{ deviceId: 'A', deviceName: 'Bot' }], infraredRemoteList: [] };
    updateCacheFromDeviceList(inventory);
    process.argv = ['node', 'switchbot'];
    asLink(() => updateCacheFromDeviceList(inventory));
    const personal = asLink(() => loadMqttAccount()!);
    const nativeBefore = readCredentialScope(profile);
    expect(nativeBefore.revision).not.toBe(previous.revision);
    store.set.mockImplementation(async (_profile, value) => {
      expect(asLink(personal.isCurrent)).toBe(true);
      fields = { ...value };
    });
    for (let i = 0; i < 2; i++) await migrateCredentials(profile, store, false);
    expect(fields).toEqual(next);
    const current = readCredentialScope(profile);
    expect(current.requireKeychain).toBe(true);
    expect(current.revision).not.toBe(nativeBefore.revision);
    expect(asLink(personal.isCurrent)).toBe(true);
    expect(asLink(loadCache)?.devices.A.name).toBe('Bot');
    process.argv.push('--config', source);
    expect(readCredentialScope().revision).toBe(before.revision);
    expect(account.isCurrent()).toBe(true);
    expect(loadCache()?.devices.A.name).toBe('Bot');
    await commitCredentialChange(readCredentialScope(), 'file', () => write(source, old));
    expect(account.isCurrent()).toBe(false);
    process.argv = ['node', 'switchbot'];
    expect(asLink(personal.isCurrent)).toBe(false);
    expect(readCredentialScope(profile).requireKeychain).toBe(true);
  });

  it('recovers an interrupted copy after both native fields and the source have disappeared', async () => {
    const file = profileFilePath('default');
    write(file, next);
    store.set.mockImplementation(async () => {
      fields = { token: null, secret: null };
      throw new Error('write reply lost');
    });
    await expect(migrateCredentials('default', store, false)).rejects.toThrow(/verification/);
    fs.unlinkSync(file);
    const recover = () => runCli(registerAuthCommand, ['auth', 'keychain', 'recover', '--json']);
    expect(JSON.parse((await recover()).stdout[0]).data).toMatchObject({ recovered: true });
    expect(boundary.verify).not.toHaveBeenCalled();
    expect(readCredentialScope().requireKeychain).toBe(false);
    expect(JSON.parse((await recover()).stdout[0]).data).toMatchObject({ recovered: false });
    expect(fs.existsSync(file)).toBe(false);
  });

  it.each(['delete', 'migrate'])('can sign back in to a credential file with extensions after %s', async operation => {
    const file = profileFilePath('default');
    const metadata = { label: 'office', custom: { keep: true } };
    write(file, { ...old, ...metadata, accountName: 'old-owner' });
    if (operation === 'delete') {
      boundary.select.mockResolvedValue(createFileBackend());
      const result = await runCli(registerAuthCommand, ['auth', 'keychain', 'delete', '--yes', '--json']);
      expect(JSON.parse(result.stdout[0]).data.deleted).toBe(true);
    } else {
      await migrateCredentials('default', store, true);
      process.argv.push('--config', file);
    }
    const scrubbed = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(scrubbed).toMatchObject(metadata);
    expect(scrubbed).not.toHaveProperty('token');
    expect(scrubbed).not.toHaveProperty('secret');
    const target = await captureCredentialTarget('default');
    expect(target.fields).toEqual({ token: null, secret: null });
    await saveCredentialTarget(target, next);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ ...metadata, ...next });
  });

  it('preserves sign-in eligibility after an install rolls back to scrubbed metadata', async () => {
    const file = profileFilePath('default');
    const metadata = { custom: { keep: true } };
    write(file, { ...old, ...metadata });
    const backend = createFileBackend();
    boundary.select.mockResolvedValue(backend);
    await backend.delete('default');
    const step = stepWriteKeychain();
    const ctx = context();
    await step.execute(ctx);
    await step.undo(ctx);
    expect(await backend.get('default')).toBeNull();
    const result = await runCli(registerConfigCommand, ['config', 'set-token', next.token, next.secret, '--json']);
    expect(result.exitCode).toBeNull();
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ ...metadata, ...next });
  });

  it('keeps the original file revision through recovery of an interrupted copy', async () => {
    const file = profileFilePath('default');
    write(file, next);
    process.argv.push('--config', file);
    const original = readCredentialScope();
    process.argv = ['node', 'switchbot'];
    store.set.mockImplementation(async (_profile, value) => {
      fields = { ...value };
      throw new Error('write reply lost');
    });
    await expect(migrateCredentials('default', store, false)).rejects.toThrow(/verification/);
    expect(() => readCredentialScope()).toThrow(/incomplete/);
    process.argv.push('--config', file);
    expect(readCredentialScope()).toEqual(original);
    await expect(commitCredentialChange(readCredentialScope(), 'file', () => write(file, old))).rejects.toThrow(/incomplete/);
    process.argv = ['node', 'switchbot'];
    expect(await recoverNativeCredentialChange('default', store, async () => true)).toBe(true);
    expect(readCredentialScope().requireKeychain).toBe(true);
    process.argv.push('--config', file);
    expect(readCredentialScope()).toEqual(original);
    expect(loadConfig()).toEqual(next);
  });

  it('keeps the source when no native backend is available', async () => {
    const file = profileFilePath('default');
    write(file, old);
    const fallback = { ...store, name: 'file' as const };
    boundary.select.mockResolvedValue(fallback);
    await expect(migrateCredentials('default', fallback, true)).rejects.toThrow(/source file was kept/);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(old);
    expect(store.set).not.toHaveBeenCalled();
    expect(readCredentialScope().revision).toBe('');
  });

  it('preserves default native credentials and its guard when reset only selected a named profile', async () => {
    write(profileFilePath('default'), old);
    publishCredentialRevision(readCredentialScope(), true);
    const result = await withRequestContext({ profile: 'work' }, () => runCli(registerResetCommand, ['reset', '--yes', '--json']));
    expect(result.exitCode).toBeNull();
    expect(store.delete.mock.calls.map(args => args[0])).toEqual(['work']);
    expect(fs.existsSync(profileFilePath('default'))).toBe(false);
    expect(readCredentialScope().requireKeychain).toBe(true);
  });
});
