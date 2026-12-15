import { expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';

const available = process.platform === 'linux' && spawnSync('bwrap', ['--version']).status === 0;
it.skipIf(!available)('proves the Linux read-only sentinel and hidden credential directory before running checks', () => {
  const result = spawnSync(process.execPath, ['scripts/test-isolated.mjs', '--validate-only'], { encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toContain('read-only sentinel unchanged');
  expect(result.stderr).toContain('real credential directory hidden');
});
