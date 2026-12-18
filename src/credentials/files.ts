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

export class CredentialStateError extends Error {
  constructor(message = 'Cannot read credential synchronization state. Check directory permissions before continuing.') {
    super(message);
    this.name = 'CredentialStateError';
  }
}

/** A missing entry is safe to distinguish from an inaccessible one. Never expose its path. */
export function credentialEntryExists(file: string): boolean {
  try {
    return !!fs.lstatSync(file, { throwIfNoEntry: false });
  } catch {
    throw new CredentialStateError();
  }
}

export function profileFilePath(profile: string): string {
  assertValidProfileName(profile);
  const name = credentialProfileName(profile);
  const root = path.join(os.homedir(), '.switchbot');
  if (name !== 'default') return path.join(root, 'profiles', `${name}.json`);
  if (profile !== name && credentialEntryExists(path.join(root, 'profiles', `${profile}.json`))) {
    throw new CredentialStateError('A legacy Windows profile conflicts with default. Use --config to select the intended file and move the legacy profile before continuing.');
  }
  return path.join(root, 'config.json');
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

function isProfileField(key: string, value: unknown): boolean {
  if (typeof value === 'string') {
    return key === 'token' || key === 'secret' || key === 'accountName' || key === 'label' || key === 'description';
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (key === 'limits') {
    return 'dailyCap' in value && typeof value.dailyCap === 'number' && Number.isSafeInteger(value.dailyCap) &&
      value.dailyCap > 0 && Object.keys(value).length === 1;
  }
  if (key !== 'defaults') return false;
  const keys = Object.keys(value);
  return keys.length > 0 && keys.every(name => {
    // `config agent-profile` writes auditLog instead of flags.
    if (name === 'auditLog') return 'auditLog' in value && typeof value.auditLog === 'boolean';
    return name === 'flags' && 'flags' in value && Array.isArray(value.flags) && value.flags.every(flag => typeof flag === 'string');
  });
}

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

const profileMarker = 'metadata/v1';
function isScrubbedProfile(value: object): value is { $switchbotProfile?: string } {
  return '$switchbotProfile' in value && value.$switchbotProfile === profileMarker &&
    !('token' in value) && !('secret' in value);
}

/** Validate the exact bytes used for an ownership snapshot. */
export function parseConfigForUpdate(raw: string): Partial<SwitchBotConfig> {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new InvalidCredentialFileError(); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new InvalidCredentialFileError();
  // Extensions require either credentials or an explicit ownership marker
  // left when the CLI removed them. A generic label alone is not evidence.
  const hasCredentials = 'token' in value && typeof value.token === 'string' && value.token.trim() &&
    'secret' in value && typeof value.secret === 'string' && value.secret.trim();
  if (!hasCredentials && !isScrubbedProfile(value)) {
    for (const [key, field] of Object.entries(value)) {
      if (!isProfileField(key, field)) throw new InvalidCredentialFileError();
    }
  }
  return value;
}

/** Keep extension fields recognizable without granting arbitrary project JSON write access. */
export function scrubCredentialFile(file: string, document: Partial<SwitchBotConfig>): 'deleted' | 'scrubbed' {
  delete document.token;
  delete document.secret;
  const entries = Object.entries(document);
  if (!entries.length) {
    fs.unlinkSync(file);
    return 'deleted';
  }
  if (!isScrubbedProfile(document) && entries.some(([key, field]) => !isProfileField(key, field))) {
    if ('$switchbotProfile' in document) throw new InvalidCredentialFileError();
    Object.assign(document, { $switchbotProfile: profileMarker });
  }
  writeConfigFile(file, document);
  return 'scrubbed';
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
    throw new CredentialStateError('Cannot write credentials. Check directory permissions and free space.');
  }
}

export function writeCredentials(file: string, token: string, secret: string, extras?: Partial<SwitchBotConfig>): void {
  const target = canonicalPath(file);
  const cfg = readConfigForUpdate(target);
  if (isScrubbedProfile(cfg)) delete cfg.$switchbotProfile;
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
