import { expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';

const available = process.platform === 'linux' && spawnSync('bwrap', ['--version']).status === 0;
it.skipIf(!available)('proves the Linux read-only sentinel and hidden credential directory before running checks', () => {
  const result = spawnSync(process.execPath, ['scripts/test-isolated.mjs', '--validate-only'], { encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toContain('read-only sentinel unchanged');
  expect(result.stderr).toContain('real credential directory hidden');
});

it.skipIf(!available)('contains temporary files and preserves CommonJS fixture executables in an ESM worktree', () => {
  const script = `
    const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
    const { spawnSync } = require('node:child_process');
    if (os.tmpdir() !== os.homedir()) throw new Error('Temporary files escaped the isolated home');
    if (Buffer.byteLength(os.tmpdir()) > 40) throw new Error('Temporary path is too long for Unix sockets');
    const file = path.join(os.tmpdir(), 'fixture-cli');
    fs.writeFileSync(file, 'require("node:fs"); process.stdout.write("fixture-ok")');
    const child = spawnSync(process.execPath, [file], { encoding: 'utf8' });
    if (child.status !== 0 || child.stdout !== 'fixture-ok') throw new Error('CommonJS fixture did not run');
  `;
  const result = spawnSync(process.execPath, ['scripts/test-isolated.mjs', process.execPath, '-e', script], { encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
});
