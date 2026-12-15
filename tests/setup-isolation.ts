import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll } from 'vitest';

// A store mock alone is insufficient: credential transactions also write
// revisions and caches. Every test file gets a disposable outer home, even
// when a particular suite forgets to create its own fixture directory.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'switchbot-test-home-'));
const names = ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'APPDATA', 'LOCALAPPDATA', 'SWITCHBOT_TOKEN', 'SWITCHBOT_SECRET'] as const;
const original = Object.fromEntries(names.map(name => [name, process.env[name]]));
for (const name of names) process.env[name] = name.startsWith('SWITCHBOT_') ? '' : home;
afterAll(() => {
  for (const name of names) {
    if (original[name] === undefined) delete process.env[name];
    else process.env[name] = original[name];
  }
  fs.rmSync(home, { recursive: true, force: true });
});
