import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import { credentialDestination } from '../credentials/scope.js';
import { LoginError } from './login-recovery.js';
import type { AgentScanStatus, DisplayState } from './agent-scan-login.js';
import type { LocalScanStatus } from './scan-session.js';

export type LoginOwner = 'mcp' | 'terminal';
type PrivateStatus = { owner: LoginOwner; state: LocalScanStatus['state']; message: string };
export interface Receipt {
  status: (AgentScanStatus & { display?: DisplayState }) | PrivateStatus;
  revision?: string;
  workerPid?: number;
  workerPidNs?: string;
  stateless?: boolean;
}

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
  } catch {
    return false;
  }
}

export function isWorkerDead(record: Receipt): boolean {
  if (record.stateless || !activeStates.has(record.status.state) || record.workerPid === undefined) return false;
  const currentNs = currentPidNamespace();
  if (record.workerPidNs && currentNs && record.workerPidNs !== currentNs) return true;
  return !isProcessAlive(record.workerPid);
}

function hasDeadRecordedWorker(dirs: string[]): boolean {
  for (const dir of dirs) {
    try {
      const record = JSON.parse(fs.readFileSync(path.join(dir, 'status.json'), 'utf8')) as Receipt;
      if (record?.status && isWorkerDead(record)) return true;
    } catch {
      // Missing or unreadable receipt cannot prove the lock holder is dead.
    }
  }
  return false;
}

export interface StatelessOwner {
  dir: string;
  sessionId: string;
  expiresAt: number;
}

export const storageError = 'Cannot access private QR session data. Check your home directory permissions.';
export const stale = 30_000;
const storageUnavailable = () => new LoginError(storageError, { reason: 'AUTH_STORAGE_UNAVAILABLE', action: 'check_credentials' });
const activeStates = new Set(['waiting_scan', 'waiting_app', 'awaiting_confirmation', 'connecting']);

export function sessionDir(): string {
  const scope = credentialDestination();
  return directoryFor(scope.key, scope.file);
}

function directoryFor(destination: string, file: string): string {
  const key = createHash('sha256').update(destination).update('\0').update(file).digest('hex');
  return path.join(os.homedir(), '.switchbot', 'qr-sessions', key);
}

export function publish(dir: string, record: Receipt) {
  const tmp = path.join(dir, randomUUID());
  try {
    fs.writeFileSync(tmp, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, path.join(dir, 'status.json'));
  } catch {
    fs.rmSync(tmp, { force: true });
    throw storageUnavailable();
  }
}

function ownerFileFor(dir: string): string {
  const scope = credentialDestination();
  const shared = directoryFor(scope.stateDir, scope.file);
  return path.join(shared, 'stateless-owner.json');
}

export function recordStatelessOwner(dir: string, sessionId: string, expiresAt: number): void {
  const file = ownerFileFor(dir);
  const tmp = path.join(path.dirname(file), randomUUID());
  try {
    fs.mkdirSync(path.dirname(file), { mode: 0o700, recursive: true });
    fs.writeFileSync(tmp, JSON.stringify({ dir, sessionId, expiresAt }), { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {
    fs.rmSync(tmp, { force: true });
    throw storageUnavailable();
  }
}

export function activeStatelessOwner(dir: string): StatelessOwner | undefined {
  const file = ownerFileFor(dir);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<StatelessOwner>;
    if (typeof parsed?.dir === 'string' && typeof parsed.sessionId === 'string' && typeof parsed.expiresAt === 'number') {
      return parsed as StatelessOwner;
    }
  } catch {
    return undefined;
  }
}

export function clearStatelessOwner(dir: string, sessionId?: string): void {
  const file = ownerFileFor(dir);
  if (sessionId) {
    const current = activeStatelessOwner(dir);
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
      const owner = activeStatelessOwner(dir);
      if (owner) {
        const sessionFile = path.join(owner.dir, `${owner.sessionId}.session`);
        if (Date.now() < owner.expiresAt && fs.existsSync(sessionFile)) {
          throw new LoginError('A QR login is already active for this destination. Check auth qr --status and return to the original login.',
            { reason: 'AUTH_SESSION_ACTIVE', action: 'check_session' });
        }
        clearStatelessOwner(dir, owner.sessionId);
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
    try {
      return lockfile.lockSync(dir, { stale, onCompromised: compromised });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ELOCKED' && hasDeadRecordedWorker(statusDirs)) {
        fs.rmSync(`${dir}.lock`, { recursive: true, force: true });
        return lockfile.lockSync(dir, { stale, onCompromised: compromised });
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
