/**
 * File-backed credential store.
 *
 * Reads/writes the same `~/.switchbot/config.json` shape the CLI has
 * used since v1.0, so a fresh install on a machine without a keychain
 * still works and legacy users can migrate in-place via
 * `switchbot auth keychain migrate` without data loss.
 *
 * Profile layout, metadata merging and private atomic writes are shared
 * with explicit config files.
 */

import fs from 'node:fs';
import { canonicalPath, InvalidCredentialFileError, profileFilePath, readConfigForUpdate, writeConfigFile, writeCredentials } from '../files.js';
import {
  CredentialBundle,
  CredentialStore,
  CredentialStoreDescribe,
  KeychainError,
} from '../keychain.js';

function readJson(file: string): Record<string, unknown> | null {
  if (!fs.existsSync(file)) return null;
  try {
    const raw = fs.readFileSync(file, 'utf-8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function createFileBackend(): CredentialStore {
  return {
    name: 'file',
    async read(profile) {
      const data = readConfigForUpdate(canonicalPath(profileFilePath(profile)));
      return { token: data.token ?? null, secret: data.secret ?? null };
    },
    async get(profile: string): Promise<CredentialBundle | null> {
      const data = readJson(profileFilePath(profile));
      if (!data) return null;
      const token = typeof data.token === 'string' ? data.token : '';
      const secret = typeof data.secret === 'string' ? data.secret : '';
      if (!token || !secret) return null;
      return { token, secret };
    },
    async set(profile: string, creds: CredentialBundle & { accountName?: string }): Promise<void> {
      try {
        writeCredentials(profileFilePath(profile), creds.token, creds.secret, { accountName: creds.accountName });
      } catch (err) {
        if (err instanceof InvalidCredentialFileError) throw err;
        throw new KeychainError('file', 'set', 'Cannot write credentials. Check directory permissions and free space.');
      }
    },
    async delete(profile: string): Promise<void> {
      const file = canonicalPath(profileFilePath(profile));
      if (!fs.existsSync(file)) return;
      const existing = readConfigForUpdate(file);
      delete existing.token;
      delete existing.secret;
      delete existing.accountName;
      try {
        if (Object.keys(existing).length === 0) fs.unlinkSync(file);
        else writeConfigFile(file, existing);
      } catch {
        throw new KeychainError('file', 'delete', 'Cannot remove credentials. Check directory permissions.');
      }
    },
    describe(): CredentialStoreDescribe {
      return {
        backend: 'File (~/.switchbot/)',
        tag: 'file',
        writable: true,
        notes: 'Last-resort fallback; credentials stored in a 0600 JSON file.',
      };
    },
  };
}
