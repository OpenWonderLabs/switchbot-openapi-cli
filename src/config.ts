import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { getConfigPath } from './utils/flags.js';
import { getActiveProfile, requestContext } from './lib/request-context.js';
import { isScrubbedProfile, profileFilePath, writeCredentials } from './credentials/files.js';
import { readCredentialScope } from './credentials/scope.js';
import { exitWithError } from './utils/output.js';
import { LoginError } from './auth/login-recovery.js';
import { credentialCommand, signInHint, signInRecovery } from './install/auth-hint.js';
import { getPrimedCredentials, clearPrimedCredentials, KeychainCredentialsUnavailableError } from './credentials/prime.js';

export interface SwitchBotConfig {
  token: string;
  secret: string;
  accountName?: string;
  label?: string;
  description?: string;
  limits?: { dailyCap?: number };
  defaults?: { flags?: string[] };
}

export interface ConfigSummary {
  source: 'env' | 'file' | 'none' | 'invalid';
  path?: string;
  token?: string;
  secret?: string;
  accountName?: string;
  label?: string;
  description?: string;
  dailyCap?: number;
  defaultFlags?: string[];
}

/**
 * Credential file resolution priority:
 *   1. --config <path> (absolute override — wins over everything)
 *   2. active profile (ALS request context, else --profile flag) → ~/.switchbot/profiles/<name>.json
 *   3. default        → ~/.switchbot/config.json
 *
 * Env SWITCHBOT_TOKEN+SWITCHBOT_SECRET still take priority inside loadConfig.
 */
export function configFilePath(): string {
  const override = getConfigPath();
  return override ? path.resolve(override) : profileFilePath(getActiveProfile() ?? 'default');
}

export function listProfiles(): string[] {
  const dir = path.join(os.homedir(), '.switchbot', 'profiles');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => f.slice(0, -5))
    .sort();
}

function configError(message: string, hint: string, missing = false): never {
  // A signing read can fail even after an MCP tool's credential preflight.
  // Only a standalone CLI command owns the process and its output streams.
  const recovery = missing
    ? signInRecovery('AUTH_REQUIRED')
    : { reason: 'AUTH_STORAGE_UNAVAILABLE', action: 'check_credentials' };
  if (requestContext.getStore()?.transport === 'mcp') throw new LoginError(message, recovery);
  exitWithError({ code: 1, kind: 'runtime', message, hint, extra: { recovery } });
}

export function loadConfig(): SwitchBotConfig {
  const envToken = process.env.SWITCHBOT_TOKEN;
  const envSecret = process.env.SWITCHBOT_SECRET;
  if (envToken && envSecret) {
    return { token: envToken, secret: envSecret };
  }

  // After env, try the OS keychain (via the priming cache populated at
  // command start). When --config is passed we skip the keychain so the
  // override remains authoritative.
  if (getConfigPath()) {
    readCredentialScope();
  } else {
    const primed = getPrimedCredentials(getActiveProfile() ?? 'default');
    if (primed) return primed;
  }

  const file = configFilePath();
  if (!fs.existsSync(file)) {
    const profile = getActiveProfile();
    const target = getConfigPath() ? ' for the specified --config file' : profile ? ` for profile "${profile}"` : '';
    configError(`No credentials configured${target}.`,
      `${signInHint()}\nManual alternatives: ${credentialCommand()} config set-token or set SWITCHBOT_TOKEN and SWITCHBOT_SECRET locally.`, true);
  }

  let cfg: SwitchBotConfig;
  try {
    cfg = JSON.parse(fs.readFileSync(file, 'utf-8')) as SwitchBotConfig;
  } catch {
    configError('Failed to read config file. Back it up and repair it before signing in.', signInHint());
  }
  if (cfg && typeof cfg === 'object' && isScrubbedProfile(cfg)) {
    configError('No credentials configured for the selected profile.', signInHint(), true);
  }
  if (!cfg?.token || !cfg.secret) {
    configError('Invalid config format. Check the credential file.', signInHint());
  }
  return cfg;
}

/**
 * Like loadConfig but returns null instead of exiting. Use this in code paths
 * that want graceful degradation (e.g. optional MQTT init in `mcp serve`).
 */
export function tryLoadConfig(): SwitchBotConfig | null {
  const envToken = process.env.SWITCHBOT_TOKEN;
  const envSecret = process.env.SWITCHBOT_SECRET;
  if (envToken && envSecret) return { token: envToken, secret: envSecret };

  if (getConfigPath()) {
    readCredentialScope();
  } else {
    try {
      const primed = getPrimedCredentials(getActiveProfile() ?? 'default');
      if (primed) return primed;
    } catch (error) {
      if (error instanceof KeychainCredentialsUnavailableError) return null;
      throw error;
    }
  }

  const file = configFilePath();
  if (!fs.existsSync(file)) return null;
  try {
    const raw = fs.readFileSync(file, 'utf-8');
    const cfg = JSON.parse(raw) as SwitchBotConfig;
    if (!cfg.token || !cfg.secret) return null;
    return cfg;
  } catch {
    return null;
  }
}

export function saveConfig(token: string, secret: string, extras?: Partial<SwitchBotConfig>): void {
  writeCredentials(configFilePath(), token, secret, extras);
  if (!getConfigPath()) clearPrimedCredentials(getActiveProfile() ?? 'default');
}

/**
 * Read a profile's metadata (label / description / limits / defaults) without
 * exposing the token/secret. Returns null when the file is missing or invalid.
 */
export function readProfileMeta(profile?: string): {
  label?: string;
  description?: string;
  limits?: { dailyCap?: number };
  defaults?: { flags?: string[] };
  path: string;
} | null {
  const file = profile
    ? profileFilePath(profile)
    : path.join(os.homedir(), '.switchbot', 'config.json');
  if (!fs.existsSync(file)) return null;
  try {
    const raw = fs.readFileSync(file, 'utf-8');
    const cfg = JSON.parse(raw) as SwitchBotConfig;
    return {
      label: cfg.label,
      description: cfg.description,
      limits: cfg.limits,
      defaults: cfg.defaults,
      path: file,
    };
  } catch {
    return null;
  }
}

export function showConfig(): void {
  const summary = getConfigSummary();
  if (summary.source === 'env') {
    console.log('Credential source: environment variables');
    console.log(`token : ${summary.token ?? ''}`);
    console.log(`secret: ${summary.secret ?? ''}`);
    return;
  }
  if (summary.source === 'none') {
    console.log('No credentials configured via environment variables or file.');
    if (!getConfigPath()) console.log(`Check the OS keychain first with \`${credentialCommand()} auth keychain get\`.`);
    console.log(signInHint());
    return;
  }
  if (summary.source === 'invalid') {
    console.error('Failed to read config file');
    return;
  }
  console.log(`Credential source: ${summary.path}`);
  if (summary.accountName) console.log(`account: ${summary.accountName}`);
  if (summary.label) console.log(`label : ${summary.label}`);
  if (summary.description) console.log(`desc  : ${summary.description}`);
  console.log(`token : ${summary.token ?? ''}`);
  console.log(`secret: ${summary.secret ?? ''}`);
  if (summary.dailyCap) console.log(`limits: dailyCap=${summary.dailyCap}`);
  if (summary.defaultFlags?.length) console.log(`defaults: ${summary.defaultFlags.join(' ')}`);
}

export function getConfigSummary(): ConfigSummary {
  const envToken = process.env.SWITCHBOT_TOKEN;
  const envSecret = process.env.SWITCHBOT_SECRET;

  if (envToken && envSecret) {
    return {
      source: 'env',
      token: maskCredential(envToken),
      secret: maskSecret(envSecret),
    };
  }

  const file = configFilePath();
  if (!fs.existsSync(file)) {
    return { source: 'none' };
  }

  try {
    const raw = fs.readFileSync(file, 'utf-8');
    const cfg = JSON.parse(raw) as SwitchBotConfig;
    return {
      source: 'file',
      path: file,
      accountName: cfg.accountName,
      label: cfg.label,
      description: cfg.description,
      token: maskCredential(cfg.token),
      secret: maskSecret(cfg.secret),
      dailyCap: cfg.limits?.dailyCap,
      defaultFlags: cfg.defaults?.flags,
    };
  } catch {
    return { source: 'invalid', path: file };
  }
}

function maskCredential(token: string): string {
  return `**** [sha256:${fingerprintCredential(token)}]`;
}

function maskSecret(secret: string): string {
  return `**** [sha256:${fingerprintCredential(secret)}]`;
}

function fingerprintCredential(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(-8);
}
