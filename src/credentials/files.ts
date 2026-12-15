import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { SwitchBotConfig } from '../config.js';
import { assertValidProfileName } from '../lib/request-context.js';

/** Win32 Credential Manager matches generic targets case-insensitively. */
export function credentialProfileName(profile: string): string {
  return process.platform === 'win32' ? profile.toLowerCase() : profile;
}

export function profileFilePath(profile: string): string {
  assertValidProfileName(profile);
  profile = credentialProfileName(profile);
  const root = path.join(os.homedir(), '.switchbot');
  return profile === 'default' ? path.join(root, 'config.json') : path.join(root, 'profiles', `${profile}.json`);
}

/** Resolve existing links, including a linked parent of a not-yet-created file. */
export function canonicalPath(file: string): string {
  const absolute = path.resolve(file);
  let parent = absolute;
  try {
    while (!fs.existsSync(parent)) {
      const next = path.dirname(parent);
      if (next === parent) break;
      parent = next;
    }
    const real = fs.realpathSync.native(parent);
    return parent === absolute ? real : path.join(real, path.relative(parent, absolute));
  } catch {
    throw new Error('Cannot resolve the credential destination. Check directory permissions.');
  }
}

export class InvalidCredentialFileError extends Error {
  constructor() {
    super('Invalid or unrecognized credential file. Back it up and repair it, or select a different destination.');
  }
}

const configFields = new Set(['token', 'secret', 'accountName', 'label', 'limits', 'defaults']);

/** A missing file is a new account. An unreadable or unrelated file is not. */
export function readConfigForUpdate(file: string): Partial<SwitchBotConfig> {
  try {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return {};
    if (!stat.isFile()) throw new InvalidCredentialFileError();
    return parseConfigForUpdate(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new InvalidCredentialFileError();
  }
}

/** Validate the exact bytes used for an ownership snapshot. */
export function parseConfigForUpdate(raw: string): Partial<SwitchBotConfig> {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new InvalidCredentialFileError(); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new InvalidCredentialFileError();
  const keys = Object.keys(value);
  if (keys.length && !keys.some(key => configFields.has(key)) && !(keys.length === 1 && keys[0] === 'description')) {
    throw new InvalidCredentialFileError();
  }
  if (('token' in value && typeof value.token !== 'string') || ('secret' in value && typeof value.secret !== 'string')) {
    throw new InvalidCredentialFileError();
  }
  return value;
}

/** Replace the inode so even an existing 0644 file never contains the new secret. */
export function writeConfigFile(file: string, cfg: Partial<SwitchBotConfig>): void {
  const dir = path.dirname(file);
  const temporary = path.join(dir, `.credentials-${randomUUID()}.tmp`);
  try {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(temporary, JSON.stringify(cfg, null, 2), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  } catch {
    try { fs.rmSync(temporary, { force: true }); } catch { /* Preserve the write failure. */ }
    throw new Error('Cannot write credentials. Check directory permissions and free space.');
  }
}

export function writeCredentials(file: string, token: string, secret: string, extras?: Partial<SwitchBotConfig>): void {
  const target = canonicalPath(file);
  const cfg = readConfigForUpdate(target);
  if (cfg.token !== token || cfg.secret !== secret) delete cfg.accountName;
  cfg.token = token;
  cfg.secret = secret;
  if (extras) {
    for (const field of ['label', 'description', 'accountName'] as const) {
      const value = extras[field];
      if (typeof value === 'string' && value.trim()) cfg[field] = value.trim();
    }
    if (extras.limits) cfg.limits = { ...cfg.limits, ...extras.limits };
    if (extras.defaults) cfg.defaults = { ...cfg.defaults, ...extras.defaults };
  }
  writeConfigFile(target, cfg);
}
