import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { getConfigPath } from './utils/flags.js';
import { getActiveProfile, requestContext } from './lib/request-context.js';
import { parseConfigForUpdate, profileFilePath, writeCredentials } from './credentials/files.js';
import { readCredentialScope } from './credentials/scope.js';
import { exitWithError } from './utils/output.js';
import { LoginError } from './auth/login-recovery.js';
import { agentCredentialCheck, cliSignInHint, cliSignInRecovery, credentialCommand, mcpSignInHint, signInHint, signInRecovery } from './install/auth-hint.js';
import { credentialReadFailed, getPrimedCredentials, clearPrimedCredentials, KeychainCredentialsUnavailableError } from './credentials/prime.js';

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
  agentInstructions?: string;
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

function configError(message: string, hint: string): never {
  const recovery = { reason: 'AUTH_STORAGE_UNAVAILABLE', action: 'check_credentials' };
  if (requestContext.getStore()?.transport === 'mcp') throw new LoginError(message, recovery);
  exitWithError({ code: 1, kind: 'runtime', message, hint, extra: { recovery } });
}

function hasCredentials(cfg: Partial<SwitchBotConfig>): cfg is SwitchBotConfig {
  return typeof cfg.token === 'string' && !!cfg.token.trim() && typeof cfg.secret === 'string' && !!cfg.secret.trim();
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
  let cfg: Partial<SwitchBotConfig>;
  try {
    cfg = fs.existsSync(file) ? parseConfigForUpdate(fs.readFileSync(file, 'utf-8')) : {};
  } catch {
    configError('Failed to read config file. Back it up and repair it before signing in.', 'Check file permissions and JSON syntax. Do not start a new login.');
  }
  if (hasCredentials(cfg)) return cfg;
  if (cfg.token !== undefined || cfg.secret !== undefined) {
    configError('Invalid config format. Check the credential file.', 'Check both credential fields. Do not start a new login.');
  }
  if (credentialReadFailed()) {
    configError('Cannot read complete credentials from the credential store.', 'Unlock the store and check both credential fields before signing in.');
  }
  const profile = getActiveProfile();
  const target = getConfigPath() ? ' for the specified --config file' : profile ? ` for profile "${profile}"` : '';
  const message = `No credentials configured${target}.`;
  // A signing read can fail even after MCP preflight. Never exit the host or switch transports.
  if (requestContext.getStore()?.transport === 'mcp') {
    throw new LoginError(message, signInRecovery('AUTH_REQUIRED'), mcpSignInHint());
  }
  exitWithError({
    code: 1, kind: 'runtime', message,
    hint: cliSignInHint('AUTH_REQUIRED'),
    extra: { recovery: cliSignInRecovery('AUTH_REQUIRED') },
  });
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
    const cfg = parseConfigForUpdate(raw);
    return hasCredentials(cfg) ? cfg : null;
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
    if (summary.agentInstructions) {
      console.log(summary.agentInstructions);
      return;
    }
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
  try {
    const cfg = fs.existsSync(file) ? parseConfigForUpdate(fs.readFileSync(file, 'utf-8')) : {};
    if (cfg.token === undefined && cfg.secret === undefined) {
      return { source: 'none', agentInstructions: agentCredentialCheck() };
    }
    if (!hasCredentials(cfg)) return { source: 'invalid', path: file };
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
