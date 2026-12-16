import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as scan from '../../src/auth/local-scan-login.js';
import { registerAuthCommand } from '../../src/commands/auth.js';
import { registerConfigCommand } from '../../src/commands/config.js';
import { createFileBackend } from '../../src/credentials/backends/file.js';
import * as keychain from '../../src/credentials/keychain.js';
import { stepWriteKeychain } from '../../src/install/default-steps.js';
import { runCli } from '../helpers/cli.js';

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'switchbot-file-ownership-'));
  for (const name of ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME']) vi.stubEnv(name, home);
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  vi.stubEnv('SWITCHBOT_TOKEN', '');
  vi.stubEnv('SWITCHBOT_SECRET', '');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

it('config set-token refuses a project file with its own limits', async () => {
  const file = path.join(home, 'project.json');
  const original = JSON.stringify({ name: 'project', limits: { cpu: 2 } });
  fs.writeFileSync(file, original);

  const result = await runCli(registerConfigCommand, ['--json', '--config', file, 'config', 'set-token', 'new-token', 'new-secret']);
  expect(result.exitCode).toBe(1);
  expect(JSON.parse(result.stdout.join('')).error.message).toMatch(/invalid|unrecognized/i);
  expect(fs.readFileSync(file, 'utf8')).toBe(original);
});

it('auth qr rejects unrelated --config metadata before opening a login session', async () => {
  const file = path.join(home, 'project.json');
  const original = JSON.stringify({ name: 'project', label: 'production' });
  fs.writeFileSync(file, original);
  const start = vi.spyOn(scan, 'startLocalScanLogin').mockRejectedValue(new Error('unexpected login'));

  const result = await runCli(registerAuthCommand, ['--json', '--config', file, 'auth', 'qr', '--browser']);
  expect(result.exitCode).toBe(1);
  expect(JSON.parse(result.stdout.join('')).error.message).toMatch(/invalid|unrecognized/i);
  expect(start).not.toHaveBeenCalled();
  expect(fs.readFileSync(file, 'utf8')).toBe(original);
});

it('install file fallback refuses unrelated defaults in an existing profile path', async () => {
  vi.spyOn(keychain, 'selectCredentialStore').mockResolvedValue(createFileBackend());
  const file = path.join(home, '.switchbot', 'config.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const original = JSON.stringify({ defaults: { region: 'west' } });
  fs.writeFileSync(file, original);

  await expect(stepWriteKeychain().execute({
    profile: 'default', agent: 'none', policyPath: path.join(home, 'policy.yaml'),
    credentials: { token: 'new-token', secret: 'new-secret' },
  })).rejects.toThrow(/invalid|unrecognized/i);
  expect(fs.readFileSync(file, 'utf8')).toBe(original);
});
