#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const manifest = join(root, 'tests/contracts/required-cases.json');
const temporary = mkdtempSync(join(tmpdir(), 'switchbot-interface-contracts-'));
const reportFile = join(temporary, 'vitest.json');

try {
  const requiredCases = Object.entries(JSON.parse(readFileSync(manifest, 'utf8')))
    .flatMap(([file, cases]) => cases.map(name => `${file} > ${name}`));
  if (!requiredCases.length || new Set(requiredCases).size !== requiredCases.length) {
    throw new Error('The contract manifest must list unique required tests');
  }
  const result = spawnSync(process.execPath, [
    join(root, 'node_modules/vitest/vitest.mjs'), 'run', 'tests/contracts',
    '--expect.requireAssertions',
    '--reporter=default', '--reporter=json', '--outputFile.json=' + reportFile,
  ], { cwd: root, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    process.exitCode = result.status ?? 1;
  } else {
    const report = JSON.parse(readFileSync(reportFile, 'utf8'));
    const passed = new Set(report.testResults.flatMap(file => file.assertionResults
      .filter(test => test.status === 'passed')
      .map(test => `${relative(root, file.name).replaceAll('\\', '/')} > ${test.fullName}`)));
    const missing = requiredCases.filter(test => !passed.has(test));
    if (missing.length > 0) {
      throw new Error('Required tests did not pass:\n' + missing.join('\n'));
    }
    console.log(`Verified all ${requiredCases.length} required interface contracts.`);
  }
} catch (error) {
  console.error('Interface contracts: ' + error.message);
  process.exitCode = 1;
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
