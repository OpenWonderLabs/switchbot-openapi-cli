import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const keychainMock = vi.hoisted(() => vi.fn());
const readOp = vi.hoisted(() => vi.fn());

vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<Record<string, unknown>>(),
  execFileSync: readOp,
}));

vi.mock('../../src/credentials/keychain.js', () => ({
  selectCredentialStore: keychainMock,
}));

const configMock = vi.hoisted(() => ({
  saveConfig: vi.fn(),
  showConfig: vi.fn(),
  getConfigSummary: vi.fn(() => ({ source: 'none' })),
  listProfiles: vi.fn(() => [] as string[]),
  readProfileMeta: vi.fn(() => null),
}));

vi.mock('../../src/config.js', () => configMock);


import { registerConfigCommand } from '../../src/commands/config.js';
import { publishCredentialRevision, readCredentialScope } from '../../src/credentials/scope.js';
import { runCli } from '../helpers/cli.js';
import { expectJsonEnvelopeShape } from '../helpers/contracts.js';

const originalArgv = process.argv;
let isolatedHome: string;
beforeEach(() => {
  isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'switchbot-config-command-'));
  vi.stubEnv('HOME', isolatedHome);
  vi.stubEnv('USERPROFILE', isolatedHome);
  vi.stubEnv('XDG_CONFIG_HOME', isolatedHome);
  process.argv = ['node', 'switchbot'];
});
afterEach(() => {
  process.argv = originalArgv;
  vi.unstubAllEnvs();
  fs.rmSync(isolatedHome, { recursive: true, force: true });
});

describe('config command', () => {
  beforeEach(() => {
    configMock.saveConfig.mockReset();
    configMock.showConfig.mockReset();
    configMock.getConfigSummary.mockReset();
    configMock.getConfigSummary.mockReturnValue({ source: 'none' });
    configMock.listProfiles.mockReset();
    configMock.listProfiles.mockReturnValue([]);
  });

  describe('set-token', () => {
    it('calls saveConfig with positional token and secret', async () => {
      const res = await runCli(registerConfigCommand, ['config', 'set-token', 'MY_T', 'MY_S']);
      expect(configMock.saveConfig).toHaveBeenCalledWith('MY_T', 'MY_S', expect.any(Object));
      expect(res.stdout.join('\n')).toContain('Credentials saved');
    });

    it('does not report success or publish a change when saving fails', async () => {
      configMock.saveConfig.mockImplementationOnce(() => { throw new Error('Cannot write credentials'); });
      const result = await runCli(registerConfigCommand, ['--json', 'config', 'set-token', 'MY_T', 'MY_S']);
      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stdout.join('')).error).toMatchObject({ kind: 'runtime', message: 'Cannot write credentials' });
      expect(fs.existsSync(path.join(isolatedHome, '.switchbot', '.credential-revision'))).toBe(false);
    });

    it('warns on stderr when positional token/secret are passed', async () => {
      const res = await runCli(registerConfigCommand, ['config', 'set-token', 'MY_T', 'MY_S']);
      expect(res.stderr.join('\n').toLowerCase()).toMatch(/discouraged/);
    });

    it('scrubs token/secret out of process.argv before saveConfig runs', async () => {
      let argvAtCallTime: string[] = [];
      configMock.saveConfig.mockImplementation(() => {
        argvAtCallTime = [...process.argv];
      });
      await runCli(registerConfigCommand, ['config', 'set-token', 'RAW_TOK', 'RAW_SEC']);
      expect(argvAtCallTime).not.toContain('RAW_TOK');
      expect(argvAtCallTime).not.toContain('RAW_SEC');
      expect(argvAtCallTime.filter((a) => a === '***').length).toBeGreaterThanOrEqual(2);
    });

    it.each(['--config', '--profile'])('does not redact or redirect %s between the subcommand and the token', async option => {
      const target = option === '--config' ? path.join(isolatedHome, 'work.json') : 'work';
      let seen: string[] = [];
      configMock.saveConfig.mockImplementation(() => { seen = [...process.argv]; });
      const res = await runCli(registerConfigCommand, ['config', 'set-token', option, target, 'tok-value', 'key-value']);
      expect(res.exitCode).toBeNull();
      expect(seen).toContain(target);
      expect(seen).not.toContain('tok-value');
      expect(seen).not.toContain('key-value');
    });

    it('fails when token is missing (no positional, no --from-*)', async () => {
      const res = await runCli(registerConfigCommand, ['config', 'set-token']);
      expect(configMock.saveConfig).not.toHaveBeenCalled();
      expect(res.exitCode).toBe(2);
      expect(res.stderr.join('\n').toLowerCase()).toMatch(/missing token\/secret/);
    });

    it('reports missing input as usage before inspecting an invalid destination', async () => {
      const file = path.join(isolatedHome, 'invalid.json');
      fs.writeFileSync(file, '{');
      const result = await runCli(registerConfigCommand, ['--json', '--config', file, 'config', 'set-token']);
      expect(result.exitCode).toBe(2);
      expect(JSON.parse(result.stdout.join('')).error.kind).toBe('usage');
    });

    it('fails when secret is missing', async () => {
      const res = await runCli(registerConfigCommand, ['config', 'set-token', 'only-token']);
      expect(configMock.saveConfig).not.toHaveBeenCalled();
      expect(res.exitCode).toBe(2);
      expect(res.stderr.join('\n').toLowerCase()).toMatch(/missing token\/secret/);
    });

    it('passes --label to saveConfig', async () => {
      const res = await runCli(registerConfigCommand, [
        'config', 'set-token', 'MY_T', 'MY_S', '--label', 'home',
      ]);
      expect(configMock.saveConfig).toHaveBeenCalledWith(
        'MY_T', 'MY_S',
        expect.objectContaining({ label: 'home' }),
      );
      expect(res.exitCode).toBeNull();
    });

    it('passes --daily-cap as a numeric limit to saveConfig', async () => {
      const res = await runCli(registerConfigCommand, [
        'config', 'set-token', 'MY_T', 'MY_S', '--daily-cap', '200',
      ]);
      expect(configMock.saveConfig).toHaveBeenCalledWith(
        'MY_T', 'MY_S',
        expect.objectContaining({ limits: { dailyCap: 200 } }),
      );
      expect(res.exitCode).toBeNull();
    });

    it('passes --default-flags as a split array to saveConfig', async () => {
      const res = await runCli(registerConfigCommand, [
        'config', 'set-token', 'MY_T', 'MY_S', '--default-flags', 'audit-log,verbose',
      ]);
      expect(configMock.saveConfig).toHaveBeenCalledWith(
        'MY_T', 'MY_S',
        expect.objectContaining({ defaults: { flags: ['audit-log', 'verbose'] } }),
      );
      expect(res.exitCode).toBeNull();
    });

  });

  describe('show', () => {
    it('delegates to showConfig()', async () => {
      await runCli(registerConfigCommand, ['config', 'show']);
      expect(configMock.showConfig).toHaveBeenCalledTimes(1);
    });

    it('emits structured JSON in --json mode', async () => {
      configMock.getConfigSummary.mockReturnValue({
        source: 'file',
        path: '/tmp/config.json',
        token: 'abcd****wxyz',
        secret: 'ab****yz',
      });
      const res = await runCli(registerConfigCommand, ['--json', 'config', 'show']);
      const parsed = JSON.parse(res.stdout.join('\n')) as Record<string, unknown>;
      const data = expectJsonEnvelopeShape(parsed, ['source', 'path', 'token', 'secret']);
      expect(data.source).toBe('file');
      expect(data.path).toBe('/tmp/config.json');
      expect(data.token).toBe('abcd****wxyz');
    });
  });

  describe('list-profiles', () => {
    it('prints each profile on its own line', async () => {
      configMock.listProfiles.mockReturnValue(['home', 'work']);
      const res = await runCli(registerConfigCommand, ['config', 'list-profiles']);
      expect(res.stdout.join('\n')).toContain('home');
      expect(res.stdout.join('\n')).toContain('work');
    });

    it('prints a helpful message when no profiles exist', async () => {
      configMock.listProfiles.mockReturnValue([]);
      const res = await runCli(registerConfigCommand, ['config', 'list-profiles']);
      expect(res.stdout.join('\n').toLowerCase()).toContain('no profiles');
    });

    it('emits JSON with --json', async () => {
      configMock.listProfiles.mockReturnValue(['home']);
      const res = await runCli(registerConfigCommand, ['--json', 'config', 'list-profiles']);
      const out = JSON.parse(res.stdout.filter((l) => l.trim().startsWith('{')).join('')) as Record<string, unknown>;
      const data = expectJsonEnvelopeShape(out, ['profiles']) as {
        profiles: Array<{ name: string }>;
      };
      expect(data.profiles).toEqual([{ name: 'home' }]);
    });

    it('C5: surfaces label and dailyCap when present', async () => {
      configMock.listProfiles.mockReturnValue(['home']);
      configMock.readProfileMeta.mockImplementation((p: string) =>
        p === 'home' ? { label: 'Home Account', limits: { dailyCap: 500 }, path: '/x' } : null,
      );
      const res = await runCli(registerConfigCommand, ['config', 'list-profiles']);
      const combined = res.stdout.join('\n');
      expect(combined).toContain('Home Account');
      expect(combined).toContain('dailyCap=500');
    });
  });

  describe('set-token --from-op', () => {
    const args = ['--json', 'config', 'set-token', '--from-op', 'op://fixture/token', '--op-secret', 'op://fixture/secret'];

    beforeEach(() => {
      const home = vi.spyOn(os, 'homedir').mockReturnValue(isolatedHome);
      readOp.mockReset();
      return () => home.mockRestore();
    });

    it.each(['new revision', 'file replacement', 'file removal'])('rejects a %s during the first 1Password read', async change => {
      const scope = readCredentialScope();
      fs.mkdirSync(path.dirname(scope.file), { recursive: true });
      fs.writeFileSync(scope.file, '{}');
      let revision = scope.revision;
      readOp.mockImplementationOnce(() => {
        if (change === 'new revision') revision = publishCredentialRevision(scope, true);
        else if (change === 'file removal') fs.unlinkSync(scope.file);
        else {
          fs.writeFileSync(`${scope.file}.replacement`, '{}');
          fs.renameSync(`${scope.file}.replacement`, scope.file);
        }
        return 'fixture-token';
      }).mockReturnValueOnce('fixture-secret');

      const result = await runCli(registerConfigCommand, args);
      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stdout.join('')).error).toMatchObject({
        kind: 'runtime', message: expect.stringContaining('Credentials changed'),
      });
      expect(configMock.saveConfig).not.toHaveBeenCalled();
      expect(readCredentialScope().revision).toBe(revision);
    });

    it('checks the file again after input returns, inside the write lock', async () => {
      const scope = readCredentialScope();
      fs.mkdirSync(path.dirname(scope.file), { recursive: true });
      const external = JSON.stringify({ label: 'Edited' });
      readOp.mockReturnValueOnce('fixture-token').mockImplementationOnce(() => {
        queueMicrotask(() => fs.writeFileSync(scope.file, external));
        return 'fixture-secret';
      });

      const result = await runCli(registerConfigCommand, args);
      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stdout.join('')).error.message).toContain('Credentials changed');
      expect(fs.readFileSync(scope.file, 'utf8')).toBe(external);
      expect(readCredentialScope().revision).toBe(scope.revision);
    });

    it.skipIf(process.platform === 'win32')('rejects a symlink retargeted to an identical file during input', async () => {
      const link = readCredentialScope().sourceFile;
      const first = path.join(isolatedHome, 'first.json');
      const second = path.join(isolatedHome, 'second.json');
      fs.mkdirSync(path.dirname(link), { recursive: true });
      fs.writeFileSync(first, '{}');
      fs.writeFileSync(second, '{}');
      fs.symlinkSync(first, link);
      readOp.mockImplementationOnce(() => {
        fs.unlinkSync(link);
        fs.symlinkSync(second, link);
        return 'fixture-token';
      }).mockReturnValueOnce('fixture-secret');

      const result = await runCli(registerConfigCommand, args);
      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stdout.join('')).error.message).toContain('Credentials changed');
      expect(configMock.saveConfig).not.toHaveBeenCalled();
    });
  });

  describe('set-token --from-env-file', () => {
    it('reads SWITCHBOT_TOKEN / SWITCHBOT_SECRET from a .env file', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbenv-'));
      const envFile = path.join(dir, '.env');
      fs.writeFileSync(
        envFile,
        '# comment\nSWITCHBOT_TOKEN=env_tok_abc\nSWITCHBOT_SECRET="env_sec_xyz"\nUNRELATED=ignored\n',
      );
      const res = await runCli(registerConfigCommand, [
        'config', 'set-token', '--from-env-file', envFile,
      ]);
      expect(configMock.saveConfig).toHaveBeenCalledWith('env_tok_abc', 'env_sec_xyz', expect.any(Object));
      expect(res.stdout.join('\n')).toContain('Credentials saved');
      fs.rmSync(dir, { recursive: true, force: true });
    });

    it('fails with exit 2 when the env file does not exist', async () => {
      const res = await runCli(registerConfigCommand, [
        'config', 'set-token', '--from-env-file', '/nonexistent/path/.env',
      ]);
      expect(res.exitCode).toBe(2);
      expect(configMock.saveConfig).not.toHaveBeenCalled();
    });

    it('fails with exit 2 when env file has neither var', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbenv-'));
      const envFile = path.join(dir, '.env');
      fs.writeFileSync(envFile, 'OTHER=foo\n');
      const res = await runCli(registerConfigCommand, [
        'config', 'set-token', '--from-env-file', envFile,
      ]);
      expect(res.exitCode).toBe(2);
      expect(configMock.saveConfig).not.toHaveBeenCalled();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    it('returns ok:true under --json when credentials are saved', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbenv-'));
      const envFile = path.join(dir, '.env');
      fs.writeFileSync(envFile, 'SWITCHBOT_TOKEN=env_tok\nSWITCHBOT_SECRET=env_sec\n');
      const res = await runCli(registerConfigCommand, ['--json', 'config', 'set-token', '--from-env-file', envFile]);
      expect(res.exitCode).toBeNull();
      const out = JSON.parse(res.stdout.filter((l) => l.trim().startsWith('{')).join('')) as Record<string, unknown>;
      const data = expectJsonEnvelopeShape(out, ['ok', 'message']);
      expect(data.ok).toBe(true);
      expect(data.message).toBe('credentials saved');
      fs.rmSync(dir, { recursive: true, force: true });
    });
  });

  describe('agent-profile', () => {

    let tmpHome: string;
    let homedirSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sbagent-'));
      homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
    });

    afterEach(() => {
      homedirSpy.mockRestore();
      fs.rmSync(tmpHome, { recursive: true, force: true });
    });

    it('emits the template as JSON without --write', async () => {
      const res = await runCli(registerConfigCommand, ['--json', 'config', 'agent-profile']);
      expect(res.exitCode).toBeNull();
      const out = JSON.parse(res.stdout.filter((l) => l.trim().startsWith('{')).join('')) as Record<string, unknown>;
      const tpl = expectJsonEnvelopeShape(out, ['label', 'description', 'limits', 'defaults']) as {
        label: string;
        limits: { dailyCap: number };
        defaults: { auditLog: boolean };
      };
      expect(tpl.label).toBe('agent');
      expect(tpl.limits.dailyCap).toBe(100);
      expect(tpl.defaults.auditLog).toBe(true);
    });

    it('prints JSON to stdout in text mode without --write', async () => {
      const res = await runCli(registerConfigCommand, ['config', 'agent-profile']);
      expect(res.exitCode).toBeNull();
      const combined = res.stdout.join('\n');
      expect(combined).toContain('"label": "agent"');
      expect(combined).toContain('"dailyCap": 100');
    });

    it('--write creates ~/.switchbot/profiles/agent.json with mode 0600', async () => {
      const res = await runCli(registerConfigCommand, ['config', 'agent-profile', '--write']);
      expect(res.exitCode).toBeNull();
      const dest = path.join(tmpHome, '.switchbot', 'profiles', 'agent.json');
      expect(fs.existsSync(dest)).toBe(true);
      const parsed = JSON.parse(fs.readFileSync(dest, 'utf-8'));
      expect(parsed.label).toBe('agent');
      expect(parsed.limits.dailyCap).toBe(100);
      expect(res.stdout.join('\n')).toContain('agent.json');
    });

    it('--write refuses to overwrite without --force (exit 2)', async () => {
      const dest = path.join(tmpHome, '.switchbot', 'profiles', 'agent.json');
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, '{"original":true}', 'utf-8');

      const res = await runCli(registerConfigCommand, ['config', 'agent-profile', '--write']);
      expect(res.exitCode).toBe(2);
      expect(JSON.parse(fs.readFileSync(dest, 'utf-8'))).toEqual({ original: true });
    });

    it('--write --force overwrites an existing agent.json', async () => {
      const dest = path.join(tmpHome, '.switchbot', 'profiles', 'agent.json');
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, '{"original":true}', 'utf-8');

      const res = await runCli(registerConfigCommand, ['config', 'agent-profile', '--write', '--force']);
      expect(res.exitCode).toBeNull();
      const parsed = JSON.parse(fs.readFileSync(dest, 'utf-8'));
      expect(parsed.label).toBe('agent');
    });

    it('--write --json returns ok:true with path and template', async () => {
      const res = await runCli(registerConfigCommand, ['--json', 'config', 'agent-profile', '--write']);
      expect(res.exitCode).toBeNull();
      const out = JSON.parse(res.stdout.filter((l) => l.trim().startsWith('{')).join('')) as Record<string, unknown>;
      const data = expectJsonEnvelopeShape(out, ['ok', 'path', 'template']) as {
        ok: boolean;
        path: string;
        template: { label: string };
      };
      expect(data.ok).toBe(true);
      expect(typeof data.path).toBe('string');
      expect(data.template.label).toBe('agent');
    });
  });
});

describe('set-token platform keychain hint', () => {
  let savedPlatformDescriptor: PropertyDescriptor | undefined;

  beforeEach(() => {
    configMock.saveConfig.mockReset();
    keychainMock.mockReset();
    savedPlatformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
    keychainMock.mockResolvedValue({
      name: 'file',
      describe: () => ({ backend: 'file', tag: 'file', writable: true }),
      get: vi.fn(),
      set: vi.fn(),
      delete: vi.fn(),
    });
  });

  afterEach(() => {
    if (savedPlatformDescriptor) {
      Object.defineProperty(process, 'platform', savedPlatformDescriptor);
    }
  });

  it('emits native-keychain tip to stderr on darwin when backend is file', async () => {
    Object.defineProperty(process, 'platform', {
      value: 'darwin',
      configurable: true,
      writable: false,
    });
    const res = await runCli(registerConfigCommand, ['config', 'set-token', 'T', 'S']);
    expect(res.exitCode).toBeNull();
    expect(res.stderr.join('\n')).toContain('native keychain');
  });

  it('emits GNOME Keyring tip to stderr on linux when backend is file', async () => {
    Object.defineProperty(process, 'platform', {
      value: 'linux',
      configurable: true,
      writable: false,
    });
    const res = await runCli(registerConfigCommand, ['config', 'set-token', 'T', 'S']);
    expect(res.exitCode).toBeNull();
    expect(res.stderr.join('\n')).toContain('GNOME Keyring');
  });

  it('emits no keychain tip when the backend is not file', async () => {
    Object.defineProperty(process, 'platform', {
      value: 'darwin',
      configurable: true,
      writable: false,
    });
    keychainMock.mockResolvedValue({
      name: 'keychain',
      describe: () => ({ backend: 'keychain', tag: 'keychain', writable: true }),
      get: vi.fn(),
      set: vi.fn(),
      delete: vi.fn(),
    });
    const res = await runCli(registerConfigCommand, ['config', 'set-token', 'T', 'S']);
    expect(res.exitCode).toBeNull();
    expect(res.stderr.join('\n')).not.toContain('native keychain');
    expect(res.stderr.join('\n')).not.toContain('GNOME');
  });
});
