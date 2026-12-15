import fs from 'node:fs';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import { clearCache, clearStatusCache } from '../devices/cache.js';
import { clearPrimedCredentials, KeychainCredentialsUnavailableError } from './prime.js';
import { readStoreFields, sameFields, type CredentialStore, type CredentialBundle } from './keychain.js';
import { canonicalPath } from './files.js';
import {
  credentialDestination, CredentialScopeChangedError, destinationRevision, discardPendingRevision,
  markCredentialCommitted, publishPendingRevision, readCredentialRevision, readPendingRevision,
  stageCredentialRevision, type CredentialScope,
} from './scope.js';

export class CredentialSyncError extends Error {
  constructor(deleted = false) {
    super(`Credentials ${deleted ? 'deleted' : 'saved'}, but account cache synchronization failed. Stop other SwitchBot processes, run switchbot cache clear with the same destination, then restart and verify the account before continuing.`);
  }
}

export class CredentialMutationUncertainError extends Error {
  constructor() {
    super('Credential change incomplete: the destination requires verification. Old clients are blocked; ordinary cache clear cannot recover an unverified store. Verify or restore the same destination, then use auth keychain recover for that native profile.');
    this.name = 'CredentialMutationUncertainError';
  }
}

function lockDestination(stateDir: string) {
  let compromised = false;
  try {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const lock = path.join(stateDir, '.credential-write.lock');
    const release = lockfile.lockSync(stateDir, {
      lockfilePath: lock, stale: 30_000, onCompromised: () => { compromised = true; },
    });
    const identity = fs.statSync(lock);
    return {
      release,
      assert() {
        const current = fs.lstatSync(lock, { throwIfNoEntry: false });
        if (compromised || !current?.isDirectory() || current.ino !== identity.ino || current.dev !== identity.dev || current.birthtimeMs !== identity.birthtimeMs) {
          throw new CredentialScopeChangedError();
        }
      },
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOCKED') {
      throw new Error('Another credential change is in progress. Check the account before retrying.');
    }
    throw new Error('Cannot lock the credential destination. Check directory permissions.');
  }
}

export function assertCredentialStore(scope: CredentialScope, store: CredentialStore): void {
  if (scope.requireKeychain && store.name === 'file') throw new KeychainCredentialsUnavailableError();
}

export async function deleteStoredCredentials(scope: CredentialScope, store: CredentialStore, profile: string) {
  assertCredentialStore(scope, store);
  const fields = await readStoreFields(store, profile);
  const unchanged = async () => sameFields(fields, await readStoreFields(store, profile));
  return commitCredentialChange(scope, store.name === 'file' ? 'deleted' : 'keychain-delete', () => store.delete(profile), {
    validate: async () => { if (!await unchanged()) throw new CredentialScopeChangedError(); }, unchanged, owner: { store: store.name, profile },
  });
}

export interface CredentialChangeChecks {
  validate?: () => void | Promise<void>;
  /** Last synchronous cancellation boundary, after all awaited reads and lock checks. */
  beginCommit?: () => void;
  /** Proof that a failed store operation left the original fields intact/restored. */
  unchanged?: () => boolean | Promise<boolean>;
  /** A native transaction also changes its fallback file (migration/reset). */
  changesFile?: boolean;
  /** File-only cleanup must retain the native guard even for an implicit profile. */
  preserveNative?: boolean;
  nativeGuard?: boolean;
  owner?: { store: string; profile: string };
}

/** Fail fast rather than queueing an overwrite behind another user's approval. */
export async function commitCredentialChange<T>(
  scope: CredentialScope,
  backend: 'file' | 'keychain' | 'deleted' | 'keychain-delete',
  write: () => T | Promise<T>,
  checks: CredentialChangeChecks | (() => void) = {},
) {
  const options = typeof checks === 'function' ? { beginCommit: checks } : checks;
  const keychain = backend === 'keychain' || backend === 'keychain-delete';
  const dirs = [...new Set([scope.stateDir, ...(keychain ? [scope.cacheDir] : [])])].sort();
  const locks: ReturnType<typeof lockDestination>[] = [];
  const revisionDirs = [...new Set([keychain ? scope.cacheDir : scope.stateDir,
    ...(keychain && options.changesFile ? [scope.stateDir] : [])])];
  let incomplete = false;
  let written = false;
  let revision: string | undefined;
  let devices: ReturnType<typeof clearCache> = 'failed';
  let status: ReturnType<typeof clearStatusCache> = 'failed';
  let result!: T;
  const assertLocks = () => { for (const lock of locks) lock.assert(); };
  const assertDestination = () => {
    assertLocks();
    if (canonicalPath(scope.sourceFile) !== scope.file || destinationRevision(scope) !== scope.revision) throw new CredentialScopeChangedError();
  };
  try {
    for (const dir of dirs) locks.push(lockDestination(dir));
    assertDestination();
    await options.validate?.();
    // Async native reads can outlive the lock, cancellation, or the selected path.
    assertDestination();
    const originalFile = !keychain && !options.unchanged ? readFileBytes(scope.file) : undefined;
    const guards = revisionDirs.map(dir => {
      if (keychain && dir === scope.cacheDir) return options.nativeGuard ?? (backend === 'keychain' || !!fs.lstatSync(scope.file, { throwIfNoEntry: false }));
      return (options.preserveNative || scope.explicit || scope.cacheDir !== scope.stateDir) && readCredentialRevision(dir).startsWith('keychain:');
    });
    options.beginCommit?.();
    for (let i = 0; i < revisionDirs.length; i++) stageCredentialRevision(revisionDirs[i], !!guards[i], options.owner);
    try {
      result = await write();
      written = true;
    } catch (error) {
      let unchanged = false;
      try {
        unchanged = options.unchanged ? await options.unchanged() : !keychain && readFileBytes(scope.file) === originalFile;
        assertLocks();
        if (canonicalPath(scope.sourceFile) !== scope.file) unchanged = false;
      } catch { unchanged = false; }
      if (unchanged) {
        for (const dir of revisionDirs) discardPendingRevision(dir);
        throw error;
      }
      clearPrimedCredentials(undefined, scope);
      // Leave the pending marker so existing clients and MQTT cannot use the old account.
      throw new CredentialMutationUncertainError();
    }
    clearPrimedCredentials(undefined, scope);
    let committed = false;
    try {
      assertLocks();
      if (backend === 'keychain-delete' && !fs.lstatSync(scope.file, { throwIfNoEntry: false })) {
        stageCredentialRevision(scope.cacheDir, false, options.owner);
      }
      for (const dir of revisionDirs) markCredentialCommitted(dir);
      committed = true;
      devices = clearCache(scope);
      status = clearStatusCache(scope);
      if (devices === 'failed' || status === 'failed') throw new Error();
      assertLocks();
      for (const dir of revisionDirs) publishPendingRevision(dir);
      revision = destinationRevision(scope);
    } catch {
      if (!committed) throw new CredentialMutationUncertainError();
      incomplete = true;
    }
  } finally {
    for (const lock of locks.reverse()) {
      try { lock.release(); } catch { incomplete = true; }
    }
  }
  if (written && (!revision || incomplete)) throw new CredentialSyncError(backend === 'deleted' || backend === 'keychain-delete');
  return { revision: revision!, result, devices, status };
}

/** Explicit recovery verifies the native store under the same locks. No secrets
 * or original snapshots are written to disk, including after a process crash. */
export async function recoverNativeCredentialChange(profile: string, store: CredentialStore, verify: (credentials: CredentialBundle) => Promise<boolean>): Promise<boolean> {
  if (store.name === 'file') throw new CredentialMutationUncertainError();
  const destination = credentialDestination(profile, true);
  const dirs = [...new Set([destination.stateDir, destination.cacheDir])].sort();
  const locks: ReturnType<typeof lockDestination>[] = [];
  try {
    for (const dir of dirs) locks.push(lockDestination(dir));
    const pending = readPendingRevision(destination.cacheDir);
    if (!pending) return false;
    if (pending.store !== store.name || pending.profile !== profile ||
        dirs.some(dir => dir !== destination.cacheDir && readPendingRevision(dir))) throw new CredentialMutationUncertainError();
    const initial = await readStoreFields(store, profile);
    const empty = initial.token === null && initial.secret === null;
    if (!empty && (!initial.token || !initial.secret || !await verify({ token: initial.token, secret: initial.secret }))) throw new CredentialMutationUncertainError();
    if (!sameFields(initial, await readStoreFields(store, profile))) throw new CredentialScopeChangedError();
    for (const lock of locks) lock.assert();
    if (canonicalPath(destination.sourceFile) !== destination.file ||
        JSON.stringify(readPendingRevision(destination.cacheDir)) !== JSON.stringify(pending)) throw new CredentialScopeChangedError();
    const scope = { ...destination, revision: '', requireKeychain: !empty };
    stageCredentialRevision(destination.cacheDir, !empty || !!fs.lstatSync(destination.file, { throwIfNoEntry: false }), { store: store.name, profile });
    markCredentialCommitted(destination.cacheDir);
    clearPrimedCredentials(undefined, scope);
    const devices = clearCache(scope);
    const status = clearStatusCache(scope);
    if (devices === 'failed' || status === 'failed') throw new CredentialSyncError(empty);
    for (const lock of locks) lock.assert();
    publishPendingRevision(destination.cacheDir);
    return true;
  } finally { for (const lock of locks.reverse()) lock.release(); }
}

function readFileBytes(file: string): string | null {
  try { return fs.readFileSync(file, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Only committed changes may be recovered by clearing both account caches. */
export function recoverCredentialChange(): boolean {
  const destination = credentialDestination();
  const dirs = [...new Set([destination.stateDir, ...(!destination.explicit ? [destination.cacheDir] : [])])].sort();
  if (!dirs.some(dir => readPendingRevision(dir))) return false;
  const locks: ReturnType<typeof lockDestination>[] = [];
  try {
    for (const dir of dirs) locks.push(lockDestination(dir));
    const pending = dirs.filter(dir => readPendingRevision(dir));
    if (pending.some(dir => readPendingRevision(dir)?.state !== 'committed')) throw new CredentialMutationUncertainError();
    if (canonicalPath(destination.sourceFile) !== destination.file) throw new CredentialScopeChangedError();
    const scope = { ...destination, revision: '', requireKeychain: false };
    clearPrimedCredentials(undefined, scope);
    const devices = clearCache(scope);
    const status = clearStatusCache(scope);
    if (devices === 'failed' || status === 'failed') throw new CredentialSyncError();
    for (const lock of locks) lock.assert();
    for (const dir of pending) publishPendingRevision(dir);
    return pending.length > 0;
  } finally {
    for (const lock of locks.reverse()) lock.release();
  }
}
