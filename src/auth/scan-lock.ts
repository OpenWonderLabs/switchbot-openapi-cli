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
}

export const storageError = 'Cannot access private QR session data. Check your home directory permissions.';
export const stale = 30_000;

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
    throw new Error(storageError);
  }
}

// An explicit --config may select the file belonging to a named profile.
// Serialize both spellings using the credential writer's shared state key.
// Keep each selector's receipt and control files separate.
export function lockSession(dir: string, compromised: () => void) {
  const scope = credentialDestination();
  if (directoryFor(scope.key, scope.file) !== dir) throw new Error(storageError);
  const shared = directoryFor(scope.stateDir, scope.file);
  const release = lockDirectory(shared, compromised);
  if (shared === dir) return release;
  try {
    const local = lockDirectory(dir, compromised);
    return () => { try { local(); } finally { release(); } };
  } catch (error) {
    release();
    throw error;
  }
}

function lockDirectory(dir: string, compromised: () => void) {
  try {
    fs.mkdirSync(dir, { mode: 0o700, recursive: true });
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || (process.platform !== 'win32' && (stat.mode & 0o077))) throw new Error();
    return lockfile.lockSync(dir, { stale, onCompromised: compromised });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOCKED') {
      throw new LoginError('A QR login is already active for this destination. Check auth qr --status and return to the original login.',
        { reason: 'AUTH_SESSION_ACTIVE', action: 'check_session' });
    }
    throw new Error(storageError);
  }
}

/** Only the initiating process owns the image, ID and control channel. */
export function claimLogin(owner: LoginOwner, stop: () => void) {
  const dir = sessionDir();
  let compromised = false;
  const unlock = lockSession(dir, () => { compromised = true; stop(); });
  let announced = false;
  return {
    report(state: PrivateStatus['state']) {
      if (compromised) return;
      publish(dir, { status: { owner, state, message: 'Return to the original login to continue.' } });
      announced = true;
    },
    release() {
      if (compromised) return;
      try { if (announced) fs.rmSync(path.join(dir, 'status.json'), { force: true }); }
      finally { unlock(); }
    },
  };
}
