import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expectJsonEnvelopeContainingKeys } from '../helpers/contracts.js';
import { registerUninstallCommand } from '../../src/commands/uninstall.js';
import { createFileBackend } from '../../src/credentials/backends/file.js';
import { commitCredentialChange } from '../../src/credentials/change.js';
import * as keychain from '../../src/credentials/keychain.js';
import { assertCredentialScope, CredentialScopeChangedError, publishCredentialRevision, readCredentialScope } from '../../src/credentials/scope.js';
import { primeCredentials } from '../../src/credentials/prime.js';
import { tryLoadConfig } from '../../src/config.js';
import { runCli as runCommand } from '../helpers/cli.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(__dirname, '..', '..', 'dist', 'index.js');

const originalArgv = process.argv;
let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'switchbot-uninstall-'));
  process.argv = ['node', 'switchbot'];
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('XDG_CONFIG_HOME', home);
  vi.spyOn(os, 'homedir').mockReturnValue(home);
});

afterEach(() => {
  process.argv = originalArgv;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

function runCli(args: string[]): { code: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf-8',
    env: { ...process.env, SWITCHBOT_TOKEN: 'fixture-token', SWITCHBOT_SECRET: 'fixture-secret' },
  });
  return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

describe('switchbot uninstall credential removal', () => {
  const profile = 'office';
  const credentials = { token: 'fixture-token', secret: 'fixture-secret' };

  it('invalidates retained profile sessions, not the unrelated --config file', async () => {
    const store = createFileBackend();
    vi.spyOn(keychain, 'selectCredentialStore').mockResolvedValue(store);
    await store.set(profile, credentials);
    const prior = readCredentialScope(profile, true);
    const other = readCredentialScope('default', true);
    const config = path.join(home, 'portable.json');
    fs.writeFileSync(config, 'project data');
    const res = await runCommand(registerUninstallCommand, [
      '--profile', profile, '--config', config, 'uninstall', '--agent', 'none', '--yes',
    ]);
    expect(res.exitCode).toBeNull();
    expect(res.stdout.join(' ')).toContain('remove-credentials [removed]');
    expect(await store.get(profile)).toBeNull();
    expect(() => assertCredentialScope(prior, profile)).toThrow(CredentialScopeChangedError);
    expect(readCredentialScope('default', true)).toEqual(other);
    expect(fs.readFileSync(config, 'utf8')).toBe('project data');
  });

  it('does not activate an older fallback account when uninstall removes the native entry', async () => {
    vi.stubEnv('SWITCHBOT_TOKEN', '');
    vi.stubEnv('SWITCHBOT_SECRET', '');
    process.argv.push('--profile', profile);
    const file = createFileBackend();
    await file.set(profile, credentials);
    publishCredentialRevision(readCredentialScope(), true);
    let account: keychain.CredentialBundle | null = { token: 'current', secret: 'current-secret' };
    vi.spyOn(keychain, 'selectCredentialStore').mockResolvedValue({
      ...file, name: 'keychain', get: async () => account,
      read: async () => account ?? { token: null, secret: null },
      delete: async () => { account = null; },
    });
    await primeCredentials(profile);
    expect(tryLoadConfig()?.token).toBe('current');
    const prior = readCredentialScope();
    const res = await runCommand(registerUninstallCommand, ['--profile', profile, 'uninstall', '--agent', 'none', '--yes']);
    expect(res.exitCode).toBeNull();
    expect(res.stdout.join(' ')).toMatch(/file.*not used automatically/i);
    expect(() => assertCredentialScope(prior)).toThrow(CredentialScopeChangedError);
    await expect(primeCredentials(profile)).rejects.toThrow(/keychain/i);
    expect(tryLoadConfig()).toBeNull();
    process.argv.push('--config', prior.file);
    expect(tryLoadConfig()).toEqual(credentials);
  });

  it('does not claim removal or erase a file if the required native backend is unavailable', async () => {
    const file = createFileBackend();
    await file.set(profile, credentials);
    publishCredentialRevision(readCredentialScope(profile, true), true);
    const prior = readCredentialScope(profile, true);
    vi.spyOn(keychain, 'selectCredentialStore').mockResolvedValue(file);
    const res = await runCommand(registerUninstallCommand, ['--json', '--profile', profile, 'uninstall', '--agent', 'none', '--yes']);
    expect(res.exitCode).toBe(3);
    expect(JSON.parse(res.stdout.join('')).data.outcomes).toContainEqual(expect.objectContaining({
      action: 'remove-credentials', status: 'failed', error: expect.stringMatching(/keychain/i),
    }));
    expect(await file.get(profile)).toEqual(credentials);
    expect(readCredentialScope(profile, true)).toEqual(prior);
  });

  it.each([
    ['deleted_unsynced', /credentials deleted.*cache clear/i],
    ['verification_required', /config recover/i],
  ] as const)('reports %s only on the affected credential outcome', async (state, message) => {
    const store = createFileBackend();
    await store.set(profile, credentials);
    if (state === 'deleted_unsynced') {
      fs.mkdirSync(path.join(readCredentialScope(profile, true).cacheDir, 'status.json'), { recursive: true });
    } else {
      const remove = store.delete;
      store.delete = async target => {
        await remove(target);
        throw new Error(`lost acknowledgement: ${credentials.secret}`);
      };
    }
    vi.spyOn(keychain, 'selectCredentialStore').mockResolvedValue(store);

    const res = await runCommand(registerUninstallCommand, [
      '--json', '--profile', profile, 'uninstall', '--agent', 'none', '--yes',
    ]);
    expect(res.exitCode).toBe(3);
    expect(await store.get(profile)).toBeNull();
    const { data } = JSON.parse(res.stdout.join(''));
    expect(data).toMatchObject({
      ok: false,
      outcomes: [
        { action: 'remove-credentials', status: 'failed', state, error: expect.stringMatching(message) },
        { action: 'remove-policy', status: 'skipped' },
      ],
    });
    expect(data.outcomes[1]).not.toHaveProperty('state');
    expect([...res.stdout, ...res.stderr].join('')).not.toMatch(/lost acknowledgement|fixture-token|fixture-secret/);
  });

  it('reports contention without deleting the credentials of the competing writer', async () => {
    const store = createFileBackend();
    vi.spyOn(keychain, 'selectCredentialStore').mockResolvedValue(store);
    await commitCredentialChange(readCredentialScope(profile, true), 'file', async () => {
      await store.set(profile, credentials);
      const res = await runCommand(registerUninstallCommand, [
        '--json', '--profile', profile, 'uninstall', '--agent', 'none', '--yes',
      ]);
      expect(res.exitCode).toBe(3);
      expect(JSON.parse(res.stdout.join('')).data).toMatchObject({
        ok: false,
        outcomes: expect.arrayContaining([expect.objectContaining({
          action: 'remove-credentials', status: 'failed', error: expect.stringMatching(/credential change is in progress/i),
        })]),
      });
      expect(await store.get(profile)).toEqual(credentials);
    });
  });
});

describe('switchbot uninstall (dry-run smoke)', () => {
  it('--help prints expected sections', () => {
    const { code, stdout } = runCli(['uninstall', '--help']);
    expect(code).toBe(0);
    expect(stdout).toContain('Reverse of `switchbot install`');
    expect(stdout).toContain('--agent <name>');
    expect(stdout).toContain('--remove-creds');
    expect(stdout).toContain('--remove-policy');
    expect(stdout).toContain('-y, --yes');
    expect(stdout).toContain('--purge');
  });

  it('--dry-run lists the planned removals without mutating anything', () => {
    const { code, stderr } = runCli(['--dry-run', 'uninstall', '--agent', 'none']);
    expect(code).toBe(0);
    expect(stderr).toContain('switchbot uninstall — dry run');
    expect(stderr).toContain('remove-credentials');
    expect(stderr).toContain('remove-policy');
    expect(stderr).toContain('No changes made');
  });

  it('--dry-run --json emits a structured plan including skill link for claude-code', () => {
    const { code, stdout } = runCli(['--dry-run', '--json', 'uninstall', '--agent', 'claude-code']);
    expect(code).toBe(0);
    const parsed = JSON.parse(stdout) as Record<string, unknown>;
    const data = expectJsonEnvelopeContainingKeys(parsed, ['dryRun', 'agent', 'plan']) as {
      dryRun: boolean;
      agent: string;
      plan: Array<{ action: string }>;
    };
    expect(data.dryRun).toBe(true);
    expect(data.agent).toBe('claude-code');
    const actions = data.plan.map((p) => p.action);
    expect(actions).toContain('remove-skill-link');
    expect(actions).toContain('remove-credentials');
    expect(actions).toContain('remove-policy');
  });

  it('--dry-run --json for agent=none omits the skill link action', () => {
    const { code, stdout } = runCli(['--dry-run', '--json', 'uninstall', '--agent', 'none']);
    expect(code).toBe(0);
    const parsed = JSON.parse(stdout) as Record<string, unknown>;
    const data = expectJsonEnvelopeContainingKeys(parsed, ['dryRun', 'agent', 'plan']) as {
      plan: Array<{ action: string }>;
    };
    const actions = data.plan.map((p) => p.action);
    expect(actions).not.toContain('remove-skill-link');
    expect(actions).toEqual(['remove-credentials', 'remove-policy']);
  });

  it('--purge implies --yes --remove-creds --remove-policy (visible in dry-run)', () => {
    // dry-run just prints the plan, but purge flag acceptance (no parse error) is the key test
    const { code } = runCli(['--dry-run', 'uninstall', '--agent', 'none', '--purge']);
    expect(code).toBe(0);
  });

  it('rejects unknown --agent values', () => {
    const { code, stderr } = runCli(['--dry-run', 'uninstall', '--agent', 'bogus']);
    expect(code).toBe(2);
    expect(stderr).not.toMatch(/at parseAgent/);
  });
});
