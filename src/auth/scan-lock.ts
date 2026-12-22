import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import { readConfigForUpdate } from '../credentials/files.js';
import { configCacheDir, credentialDestination, destinationRevision } from '../credentials/scope.js';
import { LoginError } from './login-recovery.js';
import type { AgentScanStatus, DisplayState } from './agent-scan-login.js';
import type { LocalScanStatus } from './scan-session.js';

export type LoginOwner = 'mcp' | 'terminal';
type PrivateStatus = { owner: LoginOwner; state: LocalScanStatus['state']; message: string };
export interface Receipt {
  status: (AgentScanStatus & { display?: DisplayState }) | PrivateStatus;
  revision?: string;
  browserOnly?: boolean;
  workerPid?: number;
  workerPidNs?: string;
  stateless?: boolean;
}

export const storageError = 'Cannot access private QR session data. Check your home directory permissions.';
export const stale = 30_000;
export const lockHeartbeatMs = 1_500;
export const crossNsStaleMs = 4_000;
const storageUnavailable = () => new LoginError(storageError, { reason: 'AUTH_STORAGE_UNAVAILABLE', action: 'check_credentials' });
const activeStates = new Set(['waiting_scan', 'waiting_app', 'awaiting_confirmation', 'connecting']);

export function currentPidNamespace(): string | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    return fs.readlinkSync('/proc/self/ns/pid');
  } catch {
    return undefined;
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Only ESRCH proves the process exited. EPERM (or any other errno) means
    // we cannot prove death, so preserve the lock rather than stealing it.
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function isCrossNamespaceLockStale(lockDir?: string, now = Date.now()): boolean {
  if (!lockDir) return false;
  try {
    const stat = fs.lstatSync(`${lockDir}.lock`, { throwIfNoEntry: false });
    if (!stat || !stat.isDirectory()) return true;
    return now - stat.mtimeMs > crossNsStaleMs;
  } catch {
    return false;
  }
}

export function isWorkerDead(record: Receipt, lockDir?: string, now = Date.now()): boolean {
  if (record.stateless || !activeStates.has(record.status.state) || record.workerPid === undefined) return false;
  const currentNs = currentPidNamespace();
  if (record.workerPidNs && currentNs && record.workerPidNs !== currentNs) {
    // Another PID namespace (e.g. host terminal vs bwrap sandbox): never kill a
    // live lock holder; only treat it as dead after missed lock heartbeats.
    return isCrossNamespaceLockStale(lockDir, now);
  }
  return !isProcessAlive(record.workerPid);
}

function hasDeadRecordedWorker(statusDirs: string[], lockDir: string): boolean {
  for (const dir of statusDirs) {
    try {
      const record = JSON.parse(fs.readFileSync(path.join(dir, 'status.json'), 'utf8')) as Receipt;
      if (record?.status && isWorkerDead(record, lockDir)) return true;
    } catch {
      // Missing or unreadable receipt cannot prove the lock holder is dead.
    }
  }
  return false;
}

function removeStaleLockDir(lockDir: string): void {
  const lockPath = `${lockDir}.lock`;
  const stat = fs.lstatSync(lockPath, { throwIfNoEntry: false });
  if (stat?.isDirectory()) fs.rmSync(lockPath, { recursive: true, force: true });
}

export interface StatelessOwner {
  dir: string;
  sessionId: string;
  expiresAt: number;
  target?: 'config' | 'profile';
  scopeKey?: string;
  scopeCacheDir?: string;
  scopeStateDir?: string;
  scopeFile?: string;
  scopeRevision?: string;
  fileHash?: string;
}

export function hashFileSnapshot(file: string): string {
  const exists = !!fs.lstatSync(file, { throwIfNoEntry: false });
  const content = readConfigForUpdate(file);
  return createHash('sha256').update(JSON.stringify([exists, content])).digest('hex');
}

export function isStatelessOwnerTargetUnchanged(owner: Pick<StatelessOwner, 'target' | 'scopeKey' | 'scopeCacheDir' | 'scopeStateDir' | 'scopeFile' | 'scopeRevision' | 'fileHash'>): boolean {
  if (!owner.scopeCacheDir || !owner.scopeStateDir || !owner.scopeFile || owner.scopeRevision === undefined) return true;
  try {
    const revision = destinationRevision({
      key: owner.scopeKey ?? owner.scopeCacheDir,
      cacheDir: owner.scopeCacheDir,
      stateDir: owner.scopeStateDir,
      file: owner.scopeFile,
      sourceFile: owner.scopeFile,
      explicit: owner.target === 'config',
    });
    if (revision !== owner.scopeRevision) return false;
    if (owner.fileHash !== undefined && hashFileSnapshot(owner.scopeFile) !== owner.fileHash) return false;
    return true;
  } catch {
    return false;
  }
}

export function sessionDir(): string {
  const scope = credentialDestination();
  return directoryFor(scope.key, scope.file);
}

/** Other selectors sharing the same physical lock, for summary reads only. */
export function aliasSessionDirs(): string[] {
  const scope = credentialDestination();
  const keys = new Set([scope.stateDir, configCacheDir(scope.file)]);
  keys.delete(scope.key);
  return [...keys].map(key => directoryFor(key, scope.file));
}

function directoryFor(destination: string, file: string): string {
  const key = createHash('sha256').update(destination).update('\0').update(file).digest('hex');
  return path.join(os.homedir(), '.switchbot', 'qr-sessions', key);
}

const retryableFsCodes = new Set(['EBUSY', 'EPERM', 'EACCES']);
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(sleepBuffer, 0, 0, ms);
}

export function publish(dir: string, record: Receipt) {
  const tmp = path.join(dir, randomUUID());
  const target = path.join(dir, 'status.json');
  try {
    fs.writeFileSync(tmp, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(tmp, target);
        return;
      } catch (error) {
        if (attempt < 4 && retryableFsCodes.has((error as NodeJS.ErrnoException).code ?? '')) {
          sleepSync(25 * (attempt + 1));
          continue;
        }
        throw error;
      }
    }
  } catch {
    fs.rmSync(tmp, { force: true });
    throw storageUnavailable();
  }
}

function ownerFile(): string {
  const scope = credentialDestination();
  const shared = directoryFor(scope.stateDir, scope.file);
  return path.join(shared, 'stateless-owner.json');
}

export function recordStatelessOwner(owner: StatelessOwner): void {
  const file = ownerFile();
  const tmp = path.join(path.dirname(file), randomUUID());
  try {
    fs.mkdirSync(path.dirname(file), { mode: 0o700, recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {
    fs.rmSync(tmp, { force: true });
    throw storageUnavailable();
  }
}

export function activeStatelessOwner(): StatelessOwner | undefined {
  const file = ownerFile();
  try {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || (process.platform !== 'win32' && (stat.mode & 0o077))) return undefined;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<StatelessOwner>;
    if (typeof parsed?.dir === 'string' && typeof parsed.sessionId === 'string' && typeof parsed.expiresAt === 'number') {
      return parsed as StatelessOwner;
    }
  } catch {
    return undefined;
  }
}

export function clearStatelessOwner(sessionId?: string): void {
  const file = ownerFile();
  if (sessionId) {
    const current = activeStatelessOwner();
    if (current && current.sessionId !== sessionId) return;
  }
  fs.rmSync(file, { force: true });
}

// An explicit --config may select the file belonging to a named profile.
// Serialize both spellings using the credential writer's shared state key.
// Keep each selector's receipt and control files separate.
export function lockSession(dir: string, compromised: () => void, allowStateless = false) {
  const scope = credentialDestination();
  if (directoryFor(scope.key, scope.file) !== dir) throw storageUnavailable();
  const shared = directoryFor(scope.stateDir, scope.file);
  const statusDirs = shared === dir ? [dir] : [dir, shared];
  const release = lockDirectory(shared, compromised, statusDirs);
  try {
    if (!allowStateless) {
      const owner = activeStatelessOwner();
      if (owner) {
        const sessionFile = path.join(owner.dir, `${owner.sessionId}.session`);
        if (Date.now() < owner.expiresAt && fs.existsSync(sessionFile) && isStatelessOwnerTargetUnchanged(owner)) {
          throw new LoginError('A QR login is already active for this destination. Check auth qr --status and return to the original login.',
            { reason: 'AUTH_SESSION_ACTIVE', action: 'check_session' });
        }
        fs.rmSync(sessionFile, { force: true });
        clearStatelessOwner(owner.sessionId);
      }
    }
    if (shared === dir) return release;
    const local = lockDirectory(dir, compromised, statusDirs);
    return () => { try { local(); } finally { release(); } };
  } catch (error) {
    release();
    throw error;
  }
}

function lockDirectory(dir: string, compromised: () => void, statusDirs: string[] = [dir]) {
  try {
    fs.mkdirSync(dir, { mode: 0o700, recursive: true });
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || (process.platform !== 'win32' && (stat.mode & 0o077))) throw new Error();
    const lockOptions = { stale, update: lockHeartbeatMs, onCompromised: compromised };
    try {
      return lockfile.lockSync(dir, lockOptions);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ELOCKED' && hasDeadRecordedWorker(statusDirs, dir)) {
        removeStaleLockDir(dir);
        return lockfile.lockSync(dir, lockOptions);
      }
      throw error;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOCKED') {
      throw new LoginError('A QR login is already active for this destination. Check auth qr --status and return to the original login.',
        { reason: 'AUTH_SESSION_ACTIVE', action: 'check_session' });
    }
    throw storageUnavailable();
  }
}

/** Only the initiating process owns the image, ID and control channel. */
export function claimLogin(owner: LoginOwner, stop: () => void) {
  const dir = sessionDir();
  let compromised = false;
  const unlock = lockSession(dir, () => { compromised = true; stop(); });
  let announced = false;
  const workerPidNs = currentPidNamespace();
  return {
    report(state: PrivateStatus['state']) {
      if (compromised) return;
      publish(dir, {
        status: { owner, state, message: 'Return to the original login to continue.' },
        ...(activeStates.has(state) && { workerPid: process.pid, ...(workerPidNs && { workerPidNs }) }),
      });
      announced = true;
    },
    release() {
      if (compromised) return;
      try { if (announced) fs.rmSync(path.join(dir, 'status.json'), { force: true }); }
      finally { unlock(); }
    },
  };
}
