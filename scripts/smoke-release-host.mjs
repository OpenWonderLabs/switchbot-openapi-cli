#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLI, PACKAGES, checkOutcomes, downloadVerified, readBundle } from './release-artifacts.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packageDirectories = new Map(PACKAGES.slice(1));

function argument(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

function option(name) {
  const value = argument(name);
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed: ${result.stderr || result.stdout || result.error?.message || `exit ${result.status}`}`);
  }
  return result.stdout;
}

function readOutcomes(file) {
  const value = JSON.parse(readFileSync(file, 'utf8'));
  if (value?.schemaVersion !== 1 || !Array.isArray(value.packages)) throw new Error('Invalid release candidate outcome manifest');
  const byName = new Map(value.packages.map((item) => [item.name, item]));
  for (const name of ['@switchbot/openapi-cli', ...packageDirectories.keys()]) {
    const item = byName.get(name);
    if (!item || typeof item.version !== 'string' || !['published', 'already-published'].includes(item.outcome)) {
      throw new Error(`Host verification requires a publishable exact candidate for ${name}`);
    }
  }
  return byName;
}

function packedTarball(spec, directory) {
  const output = run('npm', ['pack', spec, '--json', '--pack-destination', directory], { cwd: root });
  const [entry] = JSON.parse(output);
  if (!entry?.filename) throw new Error(`npm pack did not return a tarball for ${spec}`);
  return path.join(directory, entry.filename);
}

function verifyPackage(file, name, version) {
  const value = JSON.parse(readFileSync(file, 'utf8'));
  if (value.name !== name || value.version !== version) {
    throw new Error(`Installed ${name}@${value.version ?? '<unknown>'}, expected ${name}@${version}`);
  }
  return value;
}

function verifyInstalledPackage(work, { name, version }) {
  const packageDir = path.join(work, 'node_modules', name);
  const manifest = verifyPackage(path.join(packageDir, 'package.json'), name, version);
  const peer = manifest.peerDependencies?.[CLI];
  if (name !== CLI && (typeof peer !== 'string' || !peer.trim() || peer.trim().startsWith('workspace:'))) {
    throw new Error('Invalid CLI peer dependency for ' + name);
  }
  const bin = typeof manifest.bin === 'string' ? [manifest.bin] : Object.values(manifest.bin ?? {});
  if (bin.some(entry => !existsSync(path.join(packageDir, entry)))) {
    throw new Error('Installed bin entry is missing for ' + name);
  }
}

function verifyInstalledCli(work, version) {
  const cli = path.join(work, 'node_modules', '.bin', 'switchbot');
  const env = { ...process.env, HOME: work, USERPROFILE: work, XDG_CONFIG_HOME: work,
    SWITCHBOT_TOKEN: '', SWITCHBOT_SECRET: '' };
  if (run(cli, ['--version'], { cwd: work, env }).trim() !== version) {
    throw new Error('CLI binary version does not match the release candidate');
  }
  run(cli, ['--help'], { cwd: work, env });
  run(cli, ['schema', 'export', '--compact'], { cwd: work, env });
  if (!JSON.parse(run(cli, ['capabilities', '--json'], { cwd: work, env })).data?.commandMeta) {
    throw new Error('Candidate CLI capabilities are missing command metadata');
  }
}

function runHosts(candidate) {
  cpSync(path.join(root, '.agents'), path.join(candidate, '.agents'), { recursive: true });
  const args = [path.join(root, 'scripts', 'smoke-host-runtime.mjs'), '--candidate', candidate, '--host', 'all'];
  if (process.argv.includes('--require-host')) args.push('--require-host');
  if (argument('--evidence')) args.push('--evidence', option('--evidence'));
  const result = spawnSync(process.execPath, args, { cwd: root, env: process.env, stdio: 'inherit' });
  if (result.status !== 0) throw new Error('Required release host smoke failed with exit ' + (result.status ?? 1));
}

async function verifyBundleInstallation(directory) {
  const fromRegistry = process.argv.includes('--registry');
  const bundle = readBundle(directory, { sealed: fromRegistry, verifyFiles: !fromRegistry });
  if (fromRegistry) checkOutcomes(bundle, option('--outcomes-dir'));
  const selected = argument('--package');
  if (selected && !bundle.packages.some(item => item.name === selected)) throw new Error('Unknown smoke package: ' + selected);
  const packages = bundle.packages.filter(item => !selected || item.name === selected || item.name === CLI);
  const work = mkdtempSync(path.join(os.tmpdir(), 'switchbot-release-bundle-'));
  try {
    const files = [];
    for (const item of packages) {
      files.push(fromRegistry ? await downloadVerified(item, work) : path.resolve(directory, item.file));
    }
    run('npm', ['init', '--yes'], { cwd: work });
    run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', ...files], { cwd: work });
    const installed = JSON.parse(readFileSync(path.join(work, 'package-lock.json'), 'utf8')).packages;
    for (const item of packages) {
      verifyInstalledPackage(work, item);
      const expected = 'sha512-' + Buffer.from(item.sha512, 'hex').toString('base64');
      if (installed?.['node_modules/' + item.name]?.integrity !== expected) {
        throw new Error('Installed artifact integrity mismatch for ' + item.name);
      }
    }
    const candidate = path.join(work, 'node_modules', CLI);
    verifyInstalledCli(work, bundle.packages[0].version);
    if (!selected) {
      for (const [index, [name, relative]] of PACKAGES.slice(1).entries()) {
        const destination = path.join(candidate, relative);
        // Use the tarball's original layout for hosts that scan linked bundles.
        // Copying an npm installation can create links to its old directory.
        mkdirSync(destination, { recursive: true });
        run('tar', ['-xzf', files[index + 1], '--strip-components=1', '-C', destination], { cwd: work });
        verifyPackage(path.join(destination, 'package.json'), name, packages[index + 1].version);
      }
      runHosts(candidate);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function verifyExistingOutcomes() {
  if (!process.env.NODE_AUTH_TOKEN) throw new Error('NPM authentication is required for release host verification');
  const outcomes = readOutcomes(option('--outcomes'));
  const work = mkdtempSync(path.join(os.tmpdir(), 'switchbot-release-host-'));
  try {
    const cli = outcomes.get('@switchbot/openapi-cli');
    run('npm', ['init', '--yes'], { cwd: work });
    run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', `@switchbot/openapi-cli@${cli.version}`], { cwd: work });
    const candidate = path.join(work, 'node_modules', '@switchbot', 'openapi-cli');
    verifyPackage(path.join(candidate, 'package.json'), cli.name, cli.version);

    for (const [name, relative] of packageDirectories) {
      const item = outcomes.get(name);
      const destination = path.join(candidate, relative);
      mkdirSync(destination, { recursive: true });
      const tarball = packedTarball(`${name}@${item.version}`, work);
      run('tar', ['-xzf', tarball, '--strip-components=1', '-C', destination], { cwd: work });
      verifyPackage(path.join(destination, 'package.json'), name, item.version);
    }

    runHosts(candidate);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

try {
  if (process.argv.includes('--bundle')) await verifyBundleInstallation(option('--bundle'));
  else if (process.argv.includes('--installed-project')) {
    const work = path.resolve(option('--installed-project'));
    const name = option('--package');
    const version = option('--version');
    if (!PACKAGES.some(([packageName]) => name === packageName)) throw new Error('Unknown smoke package: ' + name);
    verifyInstalledPackage(work, { name, version });
    if (name === CLI) verifyInstalledCli(work, version);
  }
  else verifyExistingOutcomes();
} catch (error) {
  process.stderr.write(`smoke-release-host: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
