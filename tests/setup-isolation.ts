import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll } from 'vitest';

// A store mock alone is insufficient: credential transactions also write
// revisions and caches. Every test file gets a disposable outer home, even
// when a particular suite forgets to create its own fixture directory.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'switchbot-test-home-'));
const homeNames = ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'APPDATA', 'LOCALAPPDATA'] as const;
const clearedNames = [
  'SWITCHBOT_TOKEN', 'SWITCHBOT_SECRET', 'SWITCHBOT_QR_COMPACT', 'SWITCHBOT_QR_MODE',
  'CODEX_THREAD_ID', 'CODEX_CI', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT',
  'GEMINI_CLI', 'OPENCODE', 'CURSOR_AGENT', 'ANTIGRAVITY_AGENT',
] as const;
const names = [...homeNames, ...clearedNames] as const;
const original = Object.fromEntries(names.map(name => [name, process.env[name]]));
for (const name of homeNames) process.env[name] = home;
for (const name of clearedNames) process.env[name] = '';
afterAll(() => {
  for (const name of names) {
    if (original[name] === undefined) delete process.env[name];
    else process.env[name] = original[name];
  }
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});
