import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { getConfigPath } from '../utils/flags.js';
import { getActiveProfile } from '../lib/request-context.js';
import { canonicalPath, credentialProfileName, profileFilePath } from './files.js';

export interface CredentialDestination {
  key: string;
  cacheDir: string;
  stateDir: string;
  sourceFile: string;
  file: string;
  explicit: boolean;
  legacyCacheDir?: string;
}

export interface CredentialScope extends CredentialDestination {
  revision: string;
  requireKeychain: boolean;
}

const REVISION_FILE = '.credential-revision';
const PENDING_FILE = '.credential-pending';

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function cacheDirForName(name: string): string {
  const root = path.join(os.homedir(), '.switchbot');
  return name === 'default' ? root : path.join(root, 'cache', hash(name));
}

export function profileCacheDir(profile: string): string {
  return cacheDirForName(credentialProfileName(profile));
}

/** Never read or remove project files named devices.json/status.json as caches. */
export function configCacheDir(configFile: string): string {
  return fileCacheDir(canonicalPath(configFile));
}

function fileCacheDir(file: string): string {
  return path.join(path.dirname(file), '.switchbot-cache', hash(path.basename(file)));
}

/** A file and its profile share a lock and revision, not their cache: only the profile can use a native keychain. */
function fileStateDir(file: string): string {
  const root = profileCacheDir('default');
  const relative = credentialProfileName(path.relative(canonicalPath(root), file));
  if (relative === 'config.json') return root;
  if (path.dirname(relative) === 'profiles' && relative.endsWith('.json')) {
    const name = path.basename(relative, '.json');
    if (name !== 'default' && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name)) return profileCacheDir(name);
  }
  return fileCacheDir(file);
}

export function credentialDestination(profile = getActiveProfile() ?? 'default', ignoreConfigOverride = false): CredentialDestination {
  const override = ignoreConfigOverride ? undefined : getConfigPath();
  const sourceFile = override ? path.resolve(override) : profileFilePath(profile);
  const file = canonicalPath(sourceFile);
  const cacheDir = override ? fileCacheDir(file) : profileCacheDir(profile);
  const stateDir = !override && file === sourceFile ? cacheDir : fileStateDir(file);
  const destination: CredentialDestination = { key: cacheDir, cacheDir, stateDir, file, sourceFile, explicit: !!override };
  if (!override && credentialProfileName(profile) !== profile) destination.legacyCacheDir = cacheDirForName(profile);
  return destination;
}

export class CredentialStateError extends Error {
  constructor(message = 'Cannot read credential synchronization state. Check directory permissions before continuing.') {
    super(message);
    this.name = 'CredentialStateError';
  }
}

export class CredentialChangePendingError extends CredentialStateError {
  constructor() {
    super('Another credential change is in progress or incomplete. Stop other SwitchBot processes and verify the same credential destination before recovery; cache clear can finish only a committed change.');
  }
}

export function readCredentialRevision(stateDir: string): string {
  let revision = '';
  try {
    revision = fs.readFileSync(path.join(stateDir, REVISION_FILE), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new CredentialStateError('Cannot read the credential revision. Check directory permissions.');
  }
  if (hasPendingRevision(stateDir)) throw new CredentialChangePendingError();
  return revision;
}

type PendingRevision = {
  revision: string;
  state: 'verification_required' | 'committed';
  store?: string;
  profile?: string;
  scopeId?: string;
  deleted?: boolean;
};

/** Profile and --config aliases can share a marker but never a cache. */
export function recoveryScopeId(destination: CredentialDestination): string {
  return hash(`${destination.cacheDir}\0${destination.file}`);
}
const revisionPattern = /^(keychain:)?[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export function readPendingRevision(stateDir: string): PendingRevision | undefined {
  try {
    const file = path.join(stateDir, PENDING_FILE);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isFile()) throw new Error();
    const raw = fs.readFileSync(file, 'utf8');
    // Older writers did not record whether the store finished. Never guess.
    const pending = revisionPattern.test(raw)
      ? { revision: raw, state: 'verification_required' }
      : JSON.parse(raw);
    if (!revisionPattern.test(pending?.revision) || !['verification_required', 'committed'].includes(pending?.state) ||
        (pending.scopeId !== undefined && (typeof pending.scopeId !== 'string' || !/^[a-f0-9]{64}$/.test(pending.scopeId))) ||
        (pending.profile !== undefined && (typeof pending.profile !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(pending.profile))) ||
        (pending.store !== undefined && !['keychain', 'credman', 'secret-service', 'file'].includes(pending.store)) ||
        (pending.deleted !== undefined && typeof pending.deleted !== 'boolean')) throw new Error();
    return pending;
  } catch {
    throw new CredentialStateError('Invalid or unreadable pending credential revision. Verify the account and permissions before continuing.');
  }
}

export function hasPendingRevision(stateDir: string): boolean {
  return !!readPendingRevision(stateDir);
}

/** A linked profile has two independent sources: the original native store
 * and the shared file. A file rotation invalidates both readers, but cannot
 * remove the profile's keychain requirement or import another profile's. */
export function destinationRevision(destination: CredentialDestination): string {
  const shared = readCredentialRevision(destination.stateDir);
  if (destination.explicit) return shared;
  const linked = destination.stateDir !== destination.cacheDir;
  const native = linked ? readCredentialRevision(destination.cacheDir) : shared;
  // Older Windows versions hashed the original spelling. Never let the move
  // to a shared scope silently reactivate a protected profile's backup file.
  const guarded = native.startsWith('keychain:') || (destination.legacyCacheDir &&
    readCredentialRevision(destination.legacyCacheDir).startsWith('keychain:'));
  if (!linked) return guarded && !native.startsWith('keychain:') ? `keychain:${native}` : native;
  const prefix = guarded ? 'keychain:' : '';
  return prefix + hash(`${native}\0${destination.file}\0${shared}`);
}

export function readCredentialScope(profile = getActiveProfile(), ignoreConfigOverride = false): CredentialScope {
  const destination = credentialDestination(profile, ignoreConfigOverride);
  const revision = destinationRevision(destination);
  return { ...destination, revision, requireKeychain: !destination.explicit && revision.startsWith('keychain:') };
}

export class CredentialScopeChangedError extends Error {
  constructor() {
    super('Credentials changed during this operation; retry explicitly with the current account.');
    this.name = 'CredentialScopeChangedError';
  }
}

/** Never complete an old-account operation under a replacement account. */
export function assertCredentialScope(expected: CredentialScope, profile = getActiveProfile()): void {
  const current = readCredentialScope(profile);
  if (current.key !== expected.key || current.file !== expected.file || current.revision !== expected.revision) {
    throw new CredentialScopeChangedError();
  }
}

/** Only non-secret state is persisted. An interrupted store write requires verification. */
function writePendingRevision(stateDir: string, pending: PendingRevision): void {
  const temporary = path.join(stateDir, `${PENDING_FILE}.${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, JSON.stringify(pending), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, path.join(stateDir, PENDING_FILE));
  } catch {
    try { fs.rmSync(temporary, { force: true }); } catch { /* keep the original failure */ }
    throw new CredentialStateError('Cannot prepare credential synchronization. Check directory permissions.');
  }
}

export function stageCredentialRevision(stateDir: string, requireKeychain: boolean, owner: Omit<PendingRevision, 'revision' | 'state'> = {}): string {
  const id = randomUUID();
  const revision = requireKeychain ? `keychain:${id}` : id;
  writePendingRevision(stateDir, { ...owner, revision, state: 'verification_required' });
  return revision;
}

export function markCredentialCommitted(stateDir: string): void {
  const pending = readPendingRevision(stateDir);
  if (!pending) throw new CredentialStateError();
  writePendingRevision(stateDir, { ...pending, state: 'committed' });
}

export function discardPendingRevision(stateDir: string): void {
  fs.unlinkSync(path.join(stateDir, PENDING_FILE));
}

export function publishPendingRevision(stateDir: string): string {
  const pending = readPendingRevision(stateDir);
  if (!pending || pending.state !== 'committed') throw new CredentialChangePendingError();
  const temporary = path.join(stateDir, `${REVISION_FILE}.${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, pending.revision, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, path.join(stateDir, REVISION_FILE));
    discardPendingRevision(stateDir);
  } catch {
    try { fs.rmSync(temporary, { force: true }); } catch { /* preserve pending */ }
    throw new CredentialStateError('Cannot publish the credential revision. Check directory permissions and retry cache clear.');
  }
  return readCredentialRevision(stateDir);
}

/** Publish a revision for an already changed external store. */
export function publishCredentialRevision(scope: CredentialScope, requireKeychain = false): string {
  const dir = requireKeychain && !scope.explicit ? scope.cacheDir : scope.stateDir;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  stageCredentialRevision(dir, requireKeychain, { scopeId: recoveryScopeId(scope) });
  markCredentialCommitted(dir);
  publishPendingRevision(dir);
  return destinationRevision(scope);
}
