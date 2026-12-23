import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let home: string;
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'switchbot-diagnostics-')); });
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

const preload = `
  import fs from 'node:fs';
  import cp from 'node:child_process';
  import { syncBuiltinESMExports } from 'node:module';
  const fault = process.env.DIAGNOSTIC_FAULT ?? '';
  if (fault.startsWith('default-alias')) Object.defineProperty(process, 'platform', { value: 'win32' });
  const read = fs.readFileSync;
  fs.readFileSync = (file, ...args) => {
    if (fault === 'revision' && String(file).endsWith('.credential-revision')) throw Object.assign(new Error('PRIVATE-SENTINEL ' + file), { code: 'EACCES' });
    return read(file, ...args);
  };
  const stat = fs.lstatSync;
  fs.lstatSync = (file, ...args) => {
    if (fault.startsWith('default-alias-') && String(file).endsWith('Default.json')) {
      throw Object.assign(new Error('PRIVATE-SENTINEL ' + file), { code: fault.split('-').at(-1) });
    }
    if (fault === 'pending' && String(file).endsWith('.credential-pending')) throw Object.assign(new Error('PRIVATE-SENTINEL ' + file), { code: 'EACCES' });
    return stat(file, ...args);
  };
  const spawn = cp.spawn;
  cp.spawn = (command, args, options) => {
    if (command === 'which' || command === 'where') return spawn(process.execPath, ['-e', 'process.exit(1)'], options);
    throw new Error('Unexpected diagnostic subprocess');
  };
  syncBuiltinESMExports();
  process.argv = [process.execPath, process.cwd() + '/dist/index.js', ...process.argv.slice(1)];
  process.execArgv = [];
  await import('./dist/index.js');
`;

function diagnostic(target: string, command: string[], fault: string) {
  const file = target === 'config' ? path.join(home, 'portable.json') : path.join(home, '.switchbot', ...(target === 'named' ? ['profiles', 'work.json'] : ['config.json']));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ token: 'FIXTURE-TOKEN', secret: 'FIXTURE-SECRET' }));
  const flags = target === 'config' ? ['--config', file] : target === 'named' ? ['--profile', 'work'] : [];
  return spawnSync(process.execPath, ['--input-type=module', '--eval', preload, '--', ...flags, ...command], {
    env: { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, SWITCHBOT_TOKEN: '', SWITCHBOT_SECRET: '', DIAGNOSTIC_FAULT: fault },
    encoding: 'utf8', timeout: 15_000,
  });
}

describe('credential state runtime JSON boundary', () => {
  for (const target of ['config', 'default', 'named']) {
    for (const command of [['doctor', '--section', 'credentials'], ['doctor'], ['config', 'show'], ['auth', 'qr', '--status']]) {
      it.each(['revision', 'pending'])(`${target} ${command.join(' ')} returns one redacted error for unreadable %s`, fault => {
        const result = diagnostic(target, [...command, '--json'], fault);
        expect(result.status, result.stdout + result.stderr).toBe(1);
        expect(JSON.parse(result.stdout)).toMatchObject({ schemaVersion: '1.2', error: { code: 1, kind: 'runtime', message: expect.stringMatching(/credential/i) } });
        expect(result.stdout + result.stderr).not.toMatch(/PRIVATE-SENTINEL|FIXTURE-TOKEN|FIXTURE-SECRET|Error:|at file:/);
        expect(result.stdout + result.stderr).not.toContain(home);
      });
    }
  }
  it.each(['config', 'default', 'named'])('accepts genuinely absent revision state for %s', target => {
    const result = diagnostic(target, ['doctor', '--section', 'credentials', '--json'], '');
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).data.checks[0].status).toBe('ok');
  });
  for (const args of [['--profile', 'Default', 'config', 'show'], ['config', 'list-profiles']]) {
    it(`returns one redacted error for conflicting Windows profiles: ${args.join(' ')}`, () => {
      const dir = path.join(home, '.switchbot', 'profiles');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'Default.json'), JSON.stringify({ token: 'PRIVATE-SENTINEL', secret: 'other' }));
      const result = diagnostic('default', [...args, '--json'], 'default-alias');
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({
        schemaVersion: '1.2', error: { code: 1, kind: 'runtime', message: expect.stringMatching(/conflicts.*--config/) },
      });
      expect(result.stdout + result.stderr).not.toMatch(/PRIVATE-SENTINEL|FIXTURE-TOKEN|FIXTURE-SECRET|Error:|at file:/);
      expect(result.stdout + result.stderr).not.toContain(home);
    });
  }

  it.each(['EACCES', 'EPERM'])('redacts %s while checking the legacy Windows default alias', code => {
    const result = diagnostic('default', ['--profile', 'Default', 'config', 'show', '--json'], `default-alias-${code}`);
    expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).not.toMatch(/PRIVATE-SENTINEL|FIXTURE-TOKEN|FIXTURE-SECRET|Error:|at file:/);
    expect(result.stdout + result.stderr).not.toContain(home);
    expect(JSON.parse(result.stdout)).toMatchObject({
      schemaVersion: '1.2', error: { code: 1, kind: 'runtime', message: expect.stringMatching(/permissions/i) },
    });
  });

  it('gives an actionable text error without a stack', () => {
    const result = diagnostic('config', ['doctor', '--section', 'credentials'], 'revision');
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stderr).toMatch(/credential revision/i);
    expect(result.stderr).not.toContain('PRIVATE-SENTINEL');
  });
});
