import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerAuthCommand } from '../../src/commands/auth.js';
import { registerResetCommand } from '../../src/commands/reset.js';
import { commitCredentialChange, deleteStoredCredentials, recoverCredentialChange, recoverNativeCredentialChange } from '../../src/credentials/change.js';
import { captureCredentialTarget, saveCredentialTarget } from '../../src/credentials/target.js';
import { migrateCredentials } from '../../src/credentials/migrate.js';
import { profileFilePath } from '../../src/credentials/files.js';
import { createFileBackend } from '../../src/credentials/backends/file.js';
import { publishCredentialRevision, readCredentialScope } from '../../src/credentials/scope.js';
import { __resetPrimedCredentials } from '../../src/credentials/prime.js';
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
