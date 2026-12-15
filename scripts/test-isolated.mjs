#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';

const names = ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'APPDATA', 'LOCALAPPDATA', 'XDG_RUNTIME_DIR', 'TMPDIR', 'TMP', 'TEMP'];
const [command, ...args] = process.argv.slice(2);
if (command === '--inside') {
  const [root, sentinel, originalHome, executable, ...parameters] = args;
  if (names.some(key => process.env[key] !== root) || process.env.SWITCHBOT_TOKEN || process.env.SWITCHBOT_SECRET) throw new Error('Unsafe test environment');
  let denied = false;
  try { fs.appendFileSync(sentinel, 'must not be written'); } catch (error) { denied = ['EROFS', 'EACCES', 'EPERM'].includes(error.code); }
  if (!denied || fs.readFileSync(sentinel, 'utf8') !== 'isolation-sentinel') throw new Error('Read-only sentinel protection failed');
  if (fs.existsSync(path.join(originalHome, '.switchbot'))) throw new Error('Real credential directory is visible');
  console.error('Isolation verified: temporary HOME/XDG/app data; read-only sentinel unchanged; real credential directory hidden; no host D-Bus or network namespace.');
  if (executable !== '--validate-only') {
    const result = spawnSync(executable, parameters, { stdio: 'inherit' });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  }
} else {
  if (!command) throw new Error('Usage: node scripts/test-isolated.mjs <command> [args...]');
  if (process.platform !== 'linux') throw new Error('This Linux isolation launcher requires bubblewrap. Native Windows CI uses disposable runner accounts and isolated test fixtures.');
  const originalHome = os.homedir();
  const workspace = fs.realpathSync(process.cwd());
  const runtime = path.dirname(path.dirname(process.execPath));
  const gitDir = fs.realpathSync(execFileSync('git', ['rev-parse', '--git-common-dir'], { encoding: 'utf8' }).trim());
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'switchbot-check-'));
  // A short namespace-only alias keeps Unix socket paths below OS limits. The
  // backing directory still lives in the caller's selected worktree scratch area.
  const insideRoot = '/tmp/switchbot-home';
  // A worktree-local temp directory must not inherit the repository's ESM
  // package scope: existing extensionless CLI fixtures intentionally use require.
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"commonjs"}\n');
  const sentinel = path.join(root, 'protected-sentinel');
  fs.writeFileSync(sentinel, 'isolation-sentinel');
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^SWITCHBOT_|^DBUS_|^GNOME_KEYRING_|^SSH_AUTH_SOCK$/.test(key)) delete env[key];
  }
  for (const key of names) env[key] = insideRoot;
  env.SWITCHBOT_TOKEN = '';
  env.SWITCHBOT_SECRET = '';
  env.npm_config_cache = path.join(insideRoot, 'npm-cache');
  const sandbox = [
    '--die-with-parent', '--new-session', '--unshare-all', '--ro-bind', '/', '/',
    '--tmpfs', originalHome, '--ro-bind', runtime, runtime, '--bind', workspace, workspace,
    '--ro-bind', gitDir, gitDir, '--remount-ro', originalHome,
    '--tmpfs', '/tmp', '--tmpfs', '/run', '--bind', root, insideRoot,
    '--ro-bind', sentinel, path.join(insideRoot, 'protected-sentinel'),
    '--proc', '/proc', '--dev', '/dev', '--chdir', workspace,
    process.execPath, path.join(workspace, 'scripts/test-isolated.mjs'), '--inside', insideRoot, path.join(insideRoot, 'protected-sentinel'), originalHome, command, ...args,
  ];
  try {
    const result = spawnSync('bwrap', sandbox, { env, stdio: 'inherit' });
    if (result.error) throw result.error;
    if (fs.readFileSync(sentinel, 'utf8') !== 'isolation-sentinel') throw new Error('Host sentinel changed');
    process.exitCode = result.status ?? 1;
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
