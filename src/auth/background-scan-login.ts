import { fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import lockfile from 'proper-lockfile';
import { LoginError, loginRecovery, type LoginRecovery } from './login-recovery.js';
import { credentialDestination, readCredentialScope } from '../credentials/scope.js';
import { canonicalPath } from '../credentials/files.js';
import { startAgentScan, type DisplayState, type AgentScanLogin, type AgentScanStart, type AgentScanStatus } from './agent-scan-login.js';
import type { ScanLoginOptions } from './scan-session.js';

// One short-lived worker per account. Grants, polling tokens and OAuth state stay
// in its memory. Subsequent commands exchange only a redacted receipt and an
// empty, session-specific confirm/cancel/show signal in the user's private directory.
interface Receipt { status: AgentScanStatus & { display?: DisplayState }; revision?: string }
type Reply = { data: AgentScanStart } | { error: string; recovery?: LoginRecovery };
const storageError = 'Cannot access private QR session data. Check your home directory permissions.';
const inactive = 'No matching QR login. Use the same session ID and credential destination.';
const running = new Set(['waiting_scan', 'waiting_app', 'awaiting_confirmation', 'connecting']);
const stale = 30_000;

function sessionDir(): string {
  const scope = credentialDestination();
  const key = createHash('sha256').update(scope.key).update('\0').update(scope.file).digest('hex');
  return path.join(os.homedir(), '.switchbot', 'qr-sessions', key);
}

function publish(dir: string, record: Receipt) {
  const tmp = path.join(dir, randomUUID());
  try {
    fs.writeFileSync(tmp, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, path.join(dir, 'status.json'));
  } catch {
    fs.rmSync(tmp, { force: true });
    throw new Error(storageError);
  }
}

/** Never truncate a file or delete a different image the user put at the same path. */
function saveImage(output: string, image: Buffer): () => void {
  let fd: number | undefined;
  try {
    if (canonicalPath(output) === credentialDestination().file) throw new Error();
    fd = fs.openSync(output, 'wx', 0o600);
    fs.writeFileSync(fd, image);
    const original = fs.fstatSync(fd, { bigint: true });
    return () => {
      const current = fs.lstatSync(output, { bigint: true, throwIfNoEntry: false });
      if (current?.dev === original.dev && current.ino === original.ino && current.isFile() &&
          current.ctimeNs === original.ctimeNs && current.size === original.size) fs.unlinkSync(output);
    };
  } catch {
    if (fd !== undefined) fs.rmSync(output, { force: true });
    throw new Error('Cannot create the QR image. Choose a new .png file in a private, writable folder.');
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function lockSession(dir: string, compromised: () => void) {
  try {
    fs.mkdirSync(dir, { mode: 0o700, recursive: true });
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || (process.platform !== 'win32' && (stat.mode & 0o077))) throw new Error();
    return lockfile.lockSync(dir, { stale, onCompromised: compromised });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOCKED') {
      throw new LoginError('A QR login is already active for this destination. Check it with auth qr --status, or cancel it before starting another.',
        { reason: 'AUTH_SESSION_ACTIVE', action: 'check_session' });
    }
    throw new Error(storageError);
  }
}

async function serve(options: ScanLoginOptions & { replacing: boolean }, output?: string) {
  const dir = sessionDir();
  let active: AgentScanLogin | undefined;
  let revision: string | undefined;
  let watcher: fs.FSWatcher | undefined;
  let controlPoll: NodeJS.Timeout | undefined;
  let cleanup: (() => void) | undefined;
  const stop = () => active?.close();
  const unlock = lockSession(dir, stop);
  try {
    let display: DisplayState | undefined;
    const update = () => {
      if (!active) return;
      const status = active.status();
      if (status.state !== 'waiting_scan') {
        // The pending approval may outlive the image by minutes.
        try { cleanup?.(); cleanup = undefined; }
        catch { /* Retry at termination and report a cleanup failure then. */ }
        display = undefined;
      }
      try { publish(dir, { status: { ...status, display }, revision }); }
      catch { stop(); }
    };
    const session = await startAgentScan({
      ...options, onScanChange: () => queueMicrotask(update),
      async save(credentials, commit) {
        const saved = await options.save(credentials, commit);
        revision = saved.revision;
        return saved;
      },
    }, state => { display = state; update(); });
    active = session;
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    const cancel = `${session.sessionId}.cancel`;
    const confirm = `${session.sessionId}.confirm`;
    const show = `${session.sessionId}.show`;
    let opening = false;
    const checkControl = () => {
      try {
        if (fs.existsSync(path.join(dir, cancel))) stop();
        else if (fs.existsSync(path.join(dir, confirm)) && session.status().state === 'awaiting_confirmation') {
          void session.confirm().catch(stop);
          update();
        } else if (!opening && fs.existsSync(path.join(dir, show))) {
          opening = true;
          void session.show().catch(() => {
            display = 'unavailable';
            update();
          }).finally(() => {
            try { fs.rmSync(path.join(dir, show), { force: true }); }
            catch { stop(); }
            opening = false;
          });
        }
      } catch { stop(); }
    };
    watcher = fs.watch(dir, (_, name) => {
      if (!name || name === show || name === cancel || name === confirm) checkControl();
    });
    watcher.once('error', stop);
    // Filesystem events can be coalesced or lost on supported platforms. The
    // private control files are authoritative; the watcher only accelerates them.
    controlPoll = setInterval(checkControl, 100);
    controlPoll.unref();
    const data = session.takePresentation(output ? image => { cleanup = saveImage(output, image); } : undefined);
    publish(dir, { status: session.status() });
    process.send!({ data }, (error: Error | null) => { if (error) stop(); });
    if (await session.approved) update();
    await session.wait();
    watcher.close();
    const status = session.status();
    try { cleanup?.(); }
    catch { status.message += ' Remove the private QR image manually.'; }
    cleanup = undefined;
    publish(dir, { status, revision });
    for (const file of [confirm, cancel, show]) fs.rmSync(path.join(dir, file), { force: true });
  } finally {
    clearInterval(controlPoll);
    watcher?.close();
    stop();
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
    try { cleanup?.(); } finally { unlock(); }
  }
}

/** Fork the same CLI with its original argv, including --config/--profile. Only
 * the initial response crosses the private parent/child IPC channel. */
export async function startBackgroundScan(
  options: () => Promise<ScanLoginOptions & { replacing: boolean }>, output?: string,
): Promise<AgentScanStart | undefined> {
  if (process.send && process.env.SWITCHBOT_QR_WORKER === '1') {
    try { await serve(await options(), output); }
    catch (error) {
      if (process.connected) process.send({ error: error instanceof Error && !('code' in error) ? error.message : storageError, recovery: loginRecovery(error) });
    }
    return;
  }
  return new Promise((resolve, reject) => {
    // The parent owns the terminal. Even a plain --output launch has a
    // non-interactive worker; its only output channel is the private IPC reply.
    const args = process.argv.slice(2);
    if (!args.includes('--json')) args.unshift('--json');
    const child = fork(process.argv[1], args, {
      detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { ...process.env, SWITCHBOT_QR_WORKER: '1' },
    });
    const failed = () => {
      clearTimeout(timer);
      reject(new Error('Could not start the QR login process. Use switchbot auth qr in a private terminal.'));
    };
    const timer = setTimeout(() => { child.kill(); failed(); }, 30_000);
    child.once('error', failed);
    child.once('exit', failed);
    child.once('message', (reply: Reply) => {
      clearTimeout(timer);
      child.off('exit', failed);
      if (child.connected) child.disconnect();
      child.unref();
      if ('error' in reply) reject(new LoginError(reply.error, reply.recovery));
      else resolve(reply.data);
    });
  });
}

function readReceipt(dir: string): Receipt['status'] | undefined {
  let record: Receipt;
  try {
    record = JSON.parse(fs.readFileSync(path.join(dir, 'status.json'), 'utf8'));
    if (!record.status?.sessionId) throw new Error();
    if (running.has(record.status.state) && !lockfile.checkSync(dir, { stale })) {
      throw new Error();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new Error('The QR session ended unexpectedly. Check the account before trying again.');
  }
  const { status, revision } = record;
  if (status.state === 'connected' && (!revision || readCredentialScope().revision !== revision ||
      (process.env.SWITCHBOT_TOKEN && process.env.SWITCHBOT_SECRET))) {
    return { ...status, state: 'changed', backend: undefined, message: 'Credentials changed after this login. Check the current account before continuing.' };
  }
  return status;
}

export async function controlBackgroundScan(action: 'status' | 'confirm' | 'cancel' | 'show', id?: string, includeTimings = false) {
  const dir = sessionDir();
  const read = () => {
    const status = readReceipt(dir);
    if (status && !includeTimings) delete status.timings;
    if (id !== undefined && status?.sessionId !== id) throw new Error(inactive);
    return status;
  };
  const status = read();
  if (action === 'status') return status ?? { state: 'idle' as const, message: 'No QR login for this destination.' };
  if (!status || !id || !running.has(status.state)) throw new Error(inactive);
  if (action === 'show' && (status.state !== 'waiting_scan' || Date.parse(status.expiresAt) <= Date.now())) {
    throw new Error('Only a live, unscanned QR can be shown.');
  }
  if ((action === 'confirm' || action === 'show') && process.env.SWITCHBOT_TOKEN && process.env.SWITCHBOT_SECRET) {
    throw new Error('Remove SWITCHBOT_TOKEN and SWITCHBOT_SECRET before confirming; they override the selected destination.');
  }
  if (action === 'confirm' && status.state !== 'awaiting_confirmation') {
    throw new Error('No sign-in is awaiting confirmation. Check the session status first.');
  }
  try {
    fs.writeFileSync(path.join(dir, `${id}.${action}`), '', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw new Error(storageError);
  }
  // Only the worker can say whether cancellation won the race with a commit.
  const deadline = Date.now() + (action === 'show' ? 5_000 : 120_000);
  while (Date.now() < deadline) {
    await delay(100);
    const result = read();
    if (action === 'show') {
      if (!result || result.state !== 'waiting_scan') throw new Error(inactive);
      if (fs.existsSync(path.join(dir, `${id}.show`))) continue;
      if (!result.display || result.display === 'unavailable') throw new Error('Cannot reopen this QR. Check auth qr --status.');
      return result;
    }
    if (result && !running.has(result.state)) return result;
  }
  throw new Error('No response from the login process. Check auth qr --status before retrying.');
}
