import fs from 'node:fs';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import { clearCache, clearStatusCache } from '../devices/cache.js';
import { clearPrimedCredentials, KeychainCredentialsUnavailableError } from './prime.js';
import { readStoreFields, sameFields, type CredentialStore, type CredentialBundle } from './keychain.js';
import { canonicalPath, credentialProfileName, readConfigForUpdate } from './files.js';
import {
  credentialDestination, CredentialScopeChangedError, destinationRevision, discardPendingRevision,
  invalidateLinkTarget, markCredentialCommitted, publishPendingRevision, readCredentialRevision, readPendingRevision,
  profileCacheDir, recoveryScopeId, stageCredentialRevision, type CredentialDestination, type CredentialScope,
} from './scope.js';

export class CredentialSyncError extends Error {
  readonly state: 'deleted_unsynced' | 'saved_unsynced';
  constructor(deleted = false) {
    super(`Credentials ${deleted ? 'deleted' : 'saved'}, but account cache synchronization failed. Stop other SwitchBot processes, run switchbot cache clear with the same destination, then restart and verify the account before continuing.`);
    this.state = deleted ? 'deleted_unsynced' : 'saved_unsynced';
  }
}

export class CredentialMutationUncertainError extends Error {
  readonly state = 'verification_required';
  constructor() {
    super('Credential change incomplete: the destination requires verification. Stop affected processes. Use config recover for a file or auth keychain recover for a native store with the original destination. Ordinary cache clear cannot recover an unverified store.');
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

// Unlinking a selector changes where its next invocation would look for a
// pending marker. Finish all fallible synchronization before removing it.
export function unlinkCredentialAlias(scope: CredentialScope) {
  const lock = lockDestination(scope.stateDir);
  try {
    const assertLink = () => {
      lock.assert();
      if (!fs.lstatSync(scope.sourceFile, { throwIfNoEntry: false })?.isSymbolicLink() ||
          canonicalPath(scope.sourceFile) !== scope.file) throw new CredentialScopeChangedError();
    };
    assertLink();
    if (destinationRevision(scope) !== scope.revision) throw new CredentialScopeChangedError();
    try {
      const devices = clearCache(scope);
      const status = clearStatusCache(scope);
      if (devices === 'failed' || status === 'failed') throw new Error();
      assertLink();
      invalidateLinkTarget(scope.stateDir);
      assertLink();
      fs.unlinkSync(scope.sourceFile);
      return { result: 'removed' as const, devices, status };
    } catch {
      throw new Error('Could not reset the config link. The link was kept; check permissions and retry reset.');
    }
  } finally { lock.release(); }
}

export interface CredentialChangeChecks {
  validate?: () => void | Promise<void>;
  /** Last synchronous cancellation boundary, after all awaited reads and lock checks. */
  beginCommit?: () => void;
  /** Proof that a failed store operation left the original fields intact/restored. */
  unchanged?: () => boolean | Promise<boolean>;
  /** A native transaction also changes its fallback file (migration/reset). */
  changesFile?: boolean;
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
  const deleted = backend === 'deleted' || backend === 'keychain-delete';
  const owner = { ...(keychain ? options.owner : { store: 'file' }), scopeId: recoveryScopeId(scope), deleted };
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
      // Updating a file cannot authorize switching away from a protected native account.
      return (dir === scope.cacheDir && scope.requireKeychain) || readCredentialRevision(dir).startsWith('keychain:');
    });
    const fileRevision = backend === 'keychain' && options.changesFile === false && scope.stateDir === scope.cacheDir
      ? readCredentialRevision(scope.stateDir, true) : undefined;
    options.beginCommit?.();
    for (let i = 0; i < revisionDirs.length; i++) {
      stageCredentialRevision(revisionDirs[i], !!guards[i], { ...owner, fileRevision });
    }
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
        stageCredentialRevision(scope.cacheDir, false, owner);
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
  if (written && (!revision || incomplete)) throw new CredentialSyncError(deleted);
  return { revision: revision!, result, devices, status };
}

type VerifyCredentials = (credentials: CredentialBundle) => Promise<boolean>;
type NativeOwner = { profile: string; store: CredentialStore };

export async function recoverNativeCredentialChange(profile: string, store: CredentialStore, verify: VerifyCredentials): Promise<boolean> {
  if (store.name === 'file') throw new CredentialMutationUncertainError();
  return verifyPendingChange(credentialDestination(profile, true), verify, { profile, store });
}

export function recoverFileCredentialChange(verify: VerifyCredentials): Promise<boolean> {
  return verifyPendingChange(credentialDestination(), verify);
}

function recoveryDirs(destination: CredentialDestination): string[] {
  return destination.explicit || destination.stateDir === destination.cacheDir
    ? [destination.stateDir] : [destination.stateDir, destination.cacheDir].sort();
}

function assertRecoveryScope(destination: CredentialDestination, scopeId: string | undefined) {
  if (scopeId !== recoveryScopeId(destination)) {
    throw new Error('Cannot match the pending change to this destination. Use the original --profile or --config; inspect older records without ownership information manually.');
  }
}

/** Only verified fields or confirmed absence can promote an uncertain write.
 * Neither the credential pair nor a fingerprint of it is persisted. */
async function verifyPendingChange(destination: CredentialDestination, verify: VerifyCredentials, native?: NativeOwner): Promise<boolean> {
  const dir = native ? destination.cacheDir : destination.stateDir;
  if (!readPendingRevision(dir)) return false;
  const dirs = recoveryDirs(destination);
  const locks: ReturnType<typeof lockDestination>[] = [];
  try {
    for (const name of dirs) locks.push(lockDestination(name));
    const pending = readPendingRevision(dir);
    if (!pending) return false;
    if (pending.store !== (native?.store.name ?? 'file') ||
        (native && (!pending.profile || credentialProfileName(pending.profile) !== credentialProfileName(native.profile))) ||
        dirs.some(other => other !== dir && readPendingRevision(other))) throw new CredentialMutationUncertainError();
    // Older native markers bind both profile and backend; older file markers
    // cannot distinguish the profile cache from the explicit file cache.
    if (!native || pending.scopeId !== undefined) assertRecoveryScope(destination, pending.scopeId);
    if (pending.state === 'committed') throw new CredentialSyncError(pending.deleted);
    const read = async () => {
      if (native) return readStoreFields(native.store, native.profile);
      const { token, secret } = readConfigForUpdate(destination.file);
      return { token: token ?? null, secret: secret ?? null };
    };
    let empty: boolean;
    try {
      const initial = await read();
      empty = initial.token === null && initial.secret === null;
      if (!empty && (!initial.token || !initial.secret || !await verify({ token: initial.token, secret: initial.secret }))) {
        throw new CredentialMutationUncertainError();
      }
      if (!sameFields(initial, await read())) throw new CredentialScopeChangedError();
      for (const lock of locks) lock.assert();
      if (canonicalPath(destination.sourceFile) !== destination.file ||
          JSON.stringify(readPendingRevision(dir)) !== JSON.stringify(pending)) throw new CredentialScopeChangedError();
      const guarded = native ? !empty || !!fs.lstatSync(destination.file, { throwIfNoEntry: false }) : pending.revision.startsWith('keychain:');
      stageCredentialRevision(dir, guarded, {
        store: pending.store, profile: pending.profile, scopeId: recoveryScopeId(destination), deleted: empty,
        // With no native entry or source file left, there is no unchanged
        // file generation to publish alongside the keychain revision.
        fileRevision: guarded ? pending.fileRevision : undefined,
      });
      markCredentialCommitted(dir);
    } catch (error) {
      if (error instanceof CredentialScopeChangedError) throw error;
      throw new CredentialMutationUncertainError();
    }
    finishRecovery(destination, [dir], locks, empty);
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

function finishRecovery(destination: CredentialDestination, dirs: string[], locks: ReturnType<typeof lockDestination>[], deleted: boolean) {
  const scope = { ...destination, revision: '', requireKeychain: false };
  clearPrimedCredentials(undefined, scope);
  try {
    const devices = clearCache(scope);
    const status = clearStatusCache(scope);
    if (devices === 'failed' || status === 'failed') throw new CredentialSyncError(deleted);
    for (const lock of locks) lock.assert();
    for (const dir of dirs) publishPendingRevision(dir);
  } catch {
    // Do not expose failed cache paths, or invite another credential write.
    throw new CredentialSyncError(deleted);
  }
}

/** Only committed changes may be recovered by clearing both account caches. */
export function recoverCredentialChange(): boolean {
  const destination = credentialDestination();
  const dirs = recoveryDirs(destination);
  if (!dirs.some(dir => readPendingRevision(dir))) return false;
  const locks: ReturnType<typeof lockDestination>[] = [];
  try {
    for (const dir of dirs) locks.push(lockDestination(dir));
    const pending: string[] = [];
    let deleted = false;
    for (const dir of dirs) {
      const record = readPendingRevision(dir);
      if (!record) continue;
      if (record.state !== 'committed') throw new CredentialMutationUncertainError();
      // Before scope IDs, only native markers unambiguously identified a cache.
      const legacyNative = !record.scopeId && !destination.explicit && dir === destination.cacheDir &&
        record.profile && record.store && record.store !== 'file' && profileCacheDir(record.profile) === dir;
      if (!legacyNative) assertRecoveryScope(destination, record.scopeId);
      pending.push(dir);
      deleted = !!record.deleted;
    }
    if (!pending.length) return false;
    if (canonicalPath(destination.sourceFile) !== destination.file) throw new CredentialScopeChangedError();
    finishRecovery(destination, pending, locks, deleted);
    return true;
  } finally {
    for (const lock of locks.reverse()) lock.release();
  }
}
