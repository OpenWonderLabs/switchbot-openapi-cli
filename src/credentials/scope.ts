import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { getConfigPath } from '../utils/flags.js';
import { getActiveProfile } from '../lib/request-context.js';
import { canonicalPath, credentialProfileName, CredentialStateError, profileFilePath } from './files.js';

export interface CredentialDestination {
  key: string;
  cacheDir: string;
  stateDir: string;
  sourceFile: string;
  file: string;
  explicit: boolean;
  legacyGuard?: boolean;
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

// Only the original spelling's hash survives a keychain-only upgrade.
// Unlike arbitrary profile names, 'default' has just 127 noncanonical spellings.
let defaultAliases: Set<string> | undefined;
function isDefaultAlias(id: string): boolean {
  if (!defaultAliases) {
    const name = 'default';
    defaultAliases = new Set();
    for (let mask = 1; mask < 1 << name.length; mask++) {
      const spelling = name.replace(/./g, (letter, i) => mask & (1 << i) ? letter.toUpperCase() : letter);
      defaultAliases.add(hash(spelling));
    }
  }
  return defaultAliases.has(id);
}

type LegacyState = 'guarded' | 'pending';

// Older clients must be stopped before upgrading. Index their immutable
// records once, leaving canonical records to the live revision checks.
function indexWindowsState(root: string) {
  const names = new Map<string, LegacyState>();
  const unknown = new Map<string, LegacyState>();
  const cache = path.join(root, 'cache');
  const profiles = path.join(root, 'profiles');
  if (!fs.existsSync(cache)) return { root, names, unknown };
  const owners = new Map<string, string>();
  const canonical = new Set<string>();
  if (fs.existsSync(profiles)) {
    for (const entry of fs.readdirSync(profiles)) {
      if (!/^[a-z0-9][a-z0-9_-]*\.json$/i.test(entry)) continue;
      const name = entry.slice(0, -5);
      const folded = credentialProfileName(name);
      owners.set(hash(name), folded);
      if (folded !== 'default') canonical.add(hash(folded));
    }
  }
  function protect(name: string, state: LegacyState) {
    if (names.get(name) !== 'pending') names.set(name, state);
  }
  for (const entry of fs.readdirSync(cache, { withFileTypes: true })) {
    const id = entry.name;
    if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(id) || canonical.has(id)) continue;
    const dir = path.join(cache, id);
    const pending = readPendingRevision(dir);
    let owner = owners.get(id);
    if (pending?.profile) {
      const folded = credentialProfileName(pending.profile);
      if (hash(folded) === id) continue;
      if (hash(pending.profile) === id) owner = folded;
    }
    if (!pending) {
      let value: string;
      try { value = fs.readFileSync(path.join(dir, REVISION_FILE), 'utf8'); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      if (!value.startsWith('keychain:') || value.startsWith('keychain:win32:')) continue;
    }
    const state = pending ? 'pending' : 'guarded';
    if (owner) protect(owner, state);
    else if (isDefaultAlias(id)) protect('default', state);
    else unknown.set(id, state);
  }
  // A file can predate migration under a different spelling. In that case
  // an opaque hash cannot tell us which named backup is safe to reactivate.
  if (unknown.size) {
    const state = [...unknown.values()].includes('pending') ? 'pending' : 'guarded';
    for (const name of owners.values()) if (name !== 'default') protect(name, state);
  }
  return { root, names, unknown };
}

let windowsState: ReturnType<typeof indexWindowsState> | undefined;
function legacyWindowsGuard(profile: string): boolean {
  const root = profileCacheDir('default');
  if (windowsState?.root !== root) {
    try { windowsState = indexWindowsState(root); }
    catch { throw new CredentialStateError(); }
  }
  const name = credentialProfileName(profile);
  const state = windowsState.names.get(name) ??
    (name !== profile && windowsState.unknown.size ? windowsState.unknown.get(hash(profile)) : undefined);
  if (state === 'pending') {
    throw new CredentialStateError('Incomplete credential change from an older Windows CLI. Stop other clients and finish recovery with the original CLI and profile spelling before upgrading.');
  }
  return state === 'guarded';
}

export function credentialDestination(profile = getActiveProfile() ?? 'default', ignoreConfigOverride = false): CredentialDestination {
  const override = ignoreConfigOverride ? undefined : getConfigPath();
  const sourceFile = override ? path.resolve(override) : profileFilePath(profile);
  const file = canonicalPath(sourceFile);
  const cacheDir = override ? fileCacheDir(file) : profileCacheDir(profile);
  const stateDir = !override && file === sourceFile ? cacheDir : fileStateDir(file);
  const destination: CredentialDestination = { key: cacheDir, cacheDir, stateDir, file, sourceFile, explicit: !!override };
  if (!override && process.platform === 'win32') {
    destination.legacyGuard = legacyWindowsGuard(profile);
  }
  return destination;
}

export class CredentialChangePendingError extends CredentialStateError {
  constructor() {
    super('Another credential change is in progress or incomplete. Stop other SwitchBot processes and verify the same credential destination before recovery; cache clear can finish only a committed change.');
  }
}

export function readCredentialRevision(stateDir: string, fileOnly = false): string {
  let revision = '';
  try {
    revision = fs.readFileSync(path.join(stateDir, REVISION_FILE), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new CredentialStateError('Cannot read the credential revision. Check directory permissions.');
  }
  const pending = readPendingRevision(stateDir);
  if (pending) {
    if (fileOnly && pending.fileRevision !== undefined) return pending.fileRevision;
    throw new CredentialChangePendingError();
  }
  // Copy-only migration rotates the native revision without changing the
  // shared file. Both generations are published in one atomic rename.
  const separator = revision.indexOf('\n');
  if (separator === -1) return revision;
  return fileOnly ? revision.slice(separator + 1) : revision.slice(0, separator);
}

type PendingRevision = {
  revision: string;
  state: 'verification_required' | 'committed';
  store?: string;
  profile?: string;
  scopeId?: string;
  deleted?: boolean;
  fileRevision?: string;
};

/** Profile and --config aliases can share a marker but never a cache. */
export function recoveryScopeId(destination: CredentialDestination): string {
  return hash(`${destination.cacheDir}\0${destination.file}`);
}
const revisionPattern = /^(keychain:(win32:)?)?[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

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
        (pending.fileRevision !== undefined && (pending.store === 'file' || !pending.revision.startsWith('keychain:') ||
          typeof pending.fileRevision !== 'string' || pending.fileRevision.includes('\n'))) ||
        (pending.deleted !== undefined && typeof pending.deleted !== 'boolean')) throw new Error();
    return pending;
  } catch {
    throw new CredentialStateError('Invalid or unreadable pending credential revision. Verify the account and permissions before continuing.');
  }
}

/** A linked profile has two independent sources: the original native store
 * and the shared file. A file rotation invalidates both readers, but cannot
 * remove the profile's keychain requirement or import another profile's. */
export function destinationRevision(destination: CredentialDestination): string {
  if (destination.explicit) return readCredentialRevision(destination.stateDir, true);
  let native = readCredentialRevision(destination.cacheDir);
  if (destination.legacyGuard && !native.startsWith('keychain:')) native = `keychain:${native}`;
  if (destination.stateDir === destination.cacheDir) return native;
  const shared = readCredentialRevision(destination.stateDir, true);
  const prefix = native.startsWith('keychain:') ? 'keychain:' : '';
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
  const revision = newRevision(requireKeychain);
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

function newRevision(guarded: boolean): string {
  const id = randomUUID();
  if (!guarded) return id;
  return process.platform === 'win32' ? `keychain:win32:${id}` : `keychain:${id}`;
}

function writeRevision(stateDir: string, revision: string): void {
  const temporary = path.join(stateDir, `${REVISION_FILE}.${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, revision, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, path.join(stateDir, REVISION_FILE));
  } catch {
    try { fs.rmSync(temporary, { force: true }); } catch { /* preserve pending */ }
    throw new CredentialStateError('Cannot publish the credential revision. Check directory permissions and retry cache clear.');
  }
}

/** Invalidate readers under the target lock before unlinking an alias. No store contents change. */
export function invalidateLinkTarget(stateDir: string): void {
  writeRevision(stateDir, newRevision(readCredentialRevision(stateDir).startsWith('keychain:')));
}

export function publishPendingRevision(stateDir: string): string {
  const pending = readPendingRevision(stateDir);
  if (!pending || pending.state !== 'committed') throw new CredentialChangePendingError();
  const { revision, fileRevision } = pending;
  writeRevision(stateDir, fileRevision === undefined ? revision : `${revision}\n${fileRevision}`);
  discardPendingRevision(stateDir);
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
