import fs from 'node:fs';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import { clearCache, clearStatusCache } from '../devices/cache.js';
import { clearPrimedCredentials, KeychainCredentialsUnavailableError } from './prime.js';
import type { CredentialStore } from './keychain.js';
import { canonicalPath } from './files.js';
import {
  credentialDestination, CredentialScopeChangedError, destinationRevision, discardPendingRevision, hasPendingRevision,
  publishPendingRevision, readCredentialRevision, stageCredentialRevision, type CredentialScope,
} from './scope.js';

export class CredentialSyncError extends Error {
  constructor(deleted = false) {
    super(`Credentials ${deleted ? 'deleted' : 'saved'}, but account cache synchronization failed. Stop other SwitchBot processes, run switchbot cache clear with the same destination, then restart and verify the account before continuing.`);
  }
}

function lockDestination(stateDir: string, onCompromised: () => void): () => void {
  try {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    return lockfile.lockSync(stateDir, {
      lockfilePath: path.join(stateDir, '.credential-write.lock'), stale: 30_000, onCompromised,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOCKED') {
      throw new Error('Another credential change is in progress. Check the account before retrying.');
    }
    throw new Error('Cannot lock the credential destination. Check directory permissions.');
  }
}

/** Backend discovery may fall back to a file. Never treat that as consent to
 * replace or delete a profile whose current account lives in the keychain. */
export function assertCredentialStore(scope: CredentialScope, store: CredentialStore): void {
  if (scope.requireKeychain && store.name === 'file') throw new KeychainCredentialsUnavailableError();
}

export async function deleteStoredCredentials(scope: CredentialScope, store: CredentialStore, profile: string) {
  assertCredentialStore(scope, store);
  const backend = store.name === 'file' ? 'deleted' : 'keychain-delete';
  return commitCredentialChange(scope, backend, () => store.delete(profile));
}

/** Fail fast rather than queueing a second overwrite behind another user's approval. */
export async function commitCredentialChange<T>(
  scope: CredentialScope,
  backend: 'file' | 'keychain' | 'deleted' | 'keychain-delete',
  write: () => T | Promise<T>,
  beforeWrite?: () => void,
) {
  const { stateDir } = scope;
  let incomplete = false;
  const release = lockDestination(stateDir, () => { incomplete = true; });
  let revision: string | undefined;
  let devices: ReturnType<typeof clearCache> = 'failed';
  let status: ReturnType<typeof clearStatusCache> = 'failed';
  let result: T;
  try {
    if (canonicalPath(scope.sourceFile) !== scope.file || destinationRevision(scope) !== scope.revision) {
      throw new CredentialScopeChangedError();
    }
    const keychain = backend === 'keychain' || backend === 'keychain-delete';
    const revisionDir = keychain ? scope.cacheDir : stateDir;
    if (revisionDir !== stateDir) fs.mkdirSync(revisionDir, { recursive: true, mode: 0o700 });
    // Deleting a native entry does not authorize using a backup account.
    // File aliases must also preserve the target profile's native guard.
    const native = keychain
      ? backend === 'keychain' || !!fs.lstatSync(scope.file, { throwIfNoEntry: false })
      : (scope.explicit || scope.cacheDir !== stateDir) && readCredentialRevision(stateDir).startsWith('keychain:');
    beforeWrite?.();
    let staged = stageCredentialRevision(revisionDir, native);
    try {
      result = await write();
    } catch (error) {
      discardPendingRevision(revisionDir);
      throw error;
    }
    // Nothing after a completed store write may be reported as a failed save.
    clearPrimedCredentials(undefined, scope);
    try { devices = clearCache(scope); } catch { incomplete = true; }
    try { status = clearStatusCache(scope); } catch { incomplete = true; }
    try {
      // Reset also removes the backup. Drop its guard only once removal is
      // complete; a partial reset or interrupted write must stay fail-closed.
      if (backend === 'keychain-delete' && native && !fs.lstatSync(scope.file, { throwIfNoEntry: false })) {
        staged = stageCredentialRevision(revisionDir, false);
      }
      if (publishPendingRevision(revisionDir) === staged) {
        revision = !scope.explicit && scope.cacheDir !== stateDir ? destinationRevision(scope) : staged;
      }
    } catch { incomplete = true; }
  } finally {
    try { release(); } catch { incomplete = true; }
  }
  if (!revision || incomplete) throw new CredentialSyncError(backend === 'deleted' || backend === 'keychain-delete');
  return { revision, result, devices, status };
}

/** Only a full cache clear can finish publication, never while a writer owns the lock. */
export function recoverCredentialChange(): boolean {
  const destination = credentialDestination();
  const { cacheDir, stateDir } = destination;
  const revisionDir = !destination.explicit && cacheDir !== stateDir && hasPendingRevision(cacheDir) ? cacheDir : stateDir;
  if (!hasPendingRevision(revisionDir)) return false;
  let compromised = false;
  const release = lockDestination(stateDir, () => { compromised = true; });
  try {
    if (!hasPendingRevision(revisionDir)) return false;
    const scope = { ...destination, revision: '', requireKeychain: false };
    clearPrimedCredentials(undefined, scope);
    clearCache(scope);
    clearStatusCache(scope);
    if (compromised || !publishPendingRevision(revisionDir)) throw new Error('Credential synchronization incomplete. Check permissions and retry cache clear.');
    return true;
  } finally {
    release();
  }
}
