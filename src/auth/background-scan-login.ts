import { fork, type SpawnOptions } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import lockfile from 'proper-lockfile';
import { LoginError, loginRecovery, type LoginRecovery } from './login-recovery.js';
import { qrLoginHint } from './login-launcher.js';
import { aliasSessionDirs, currentPidNamespace, isWorkerDead, sessionDir, lockSession, publish, storageError, stale, type Receipt } from './scan-lock.js';
import { credentialDestination, readCredentialScope } from '../credentials/scope.js';
import { canonicalPath, readConfigForUpdate } from '../credentials/files.js';
import { startAgentScan, type DisplayState, type AgentScanLogin, type AgentScanStart, type AgentScanStatus } from './agent-scan-login.js';
import type { LoginTimings } from './login-timings.js';
import type { ScanLoginOptions } from './scan-session.js';
import { activeStatelessStatus, controlStatelessScan, startStatelessTextScan, statelessSnapshot } from './stateless-scan-login.js';
import { getActiveProfile } from '../lib/request-context.js';

// One short-lived worker per account. Grants, polling tokens and OAuth state stay
// in its memory. Status receipts never include sign-in material. Only an
// explicit text redisplay gets a response on its private control descriptor.
type TextStyle = 'ascii' | 'compact';
type Delivery = { output?: string; mode?: 'browser' | 'image' | 'text'; here?: boolean; compact?: boolean; timings?: LoginTimings };
type StartResult = AgentScanStart & { display?: DisplayState };
type Reply = { data: StartResult } | { error: string; recovery?: LoginRecovery };
const inactive = 'No matching QR login. Use the same session ID and credential destination.';
const running = new Set(['waiting_scan', 'waiting_app', 'awaiting_confirmation', 'connecting']);
const replyTokenPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const removeOptions = { force: true, maxRetries: 5, retryDelay: 50 } as const;

function writePrivateAtomic(file: string, content: string) {
  const tmp = path.join(path.dirname(file), `.tmp-${randomUUID()}`);
  try {
    fs.writeFileSync(tmp, content, { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    fs.rmSync(tmp, removeOptions);
    throw error;
  }
}

/** Atomically publish a control request so fs.watch never reads a half-written file. */
function publishControlRequest(request: string, token: string, allowExisting: boolean) {
  const tmp = path.join(path.dirname(request), `.req-${randomUUID()}`);
  try {
    fs.writeFileSync(tmp, token, { flag: 'wx', mode: 0o600 });
    if (allowExisting) {
      fs.renameSync(tmp, request);
      return;
    }
    try {
      fs.linkSync(tmp, request);
      fs.rmSync(tmp, removeOptions);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') throw error;
      // Fallback for filesystems without hard links.
      if (fs.existsSync(request)) {
        const exists = new Error('EEXIST') as NodeJS.ErrnoException;
        exists.code = 'EEXIST';
        throw exists;
      }
      fs.renameSync(tmp, request);
    }
  } catch (error) {
    fs.rmSync(tmp, removeOptions);
    throw error;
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

async function serve(options: ScanLoginOptions & { replacing: boolean }, { output, mode, compact }: Delivery) {
  const browser = mode === 'browser';
  const dir = sessionDir();
  let active: AgentScanLogin | undefined;
  let revision: string | undefined;
  let watcher: fs.FSWatcher | undefined;
  let controlPoll: NodeJS.Timeout | undefined;
  let cleanup: (() => void) | undefined;
  const pendingReplies = new Set<string>();
  const clearReplies = () => {
    for (const file of pendingReplies) {
      try { fs.rmSync(file, removeOptions); } catch { /* Best-effort cleanup of expired reply files. */ }
      pendingReplies.delete(file);
    }
  };
  const stop = () => active?.close();
  const unlock = lockSession(dir, stop);
  try {
    let display: DisplayState | undefined;
    let finishLaunch: (() => void) | undefined;
    const workerPidNs = currentPidNamespace();
    const publishStatus = (status: AgentScanStatus & { display?: DisplayState }) => {
      publish(dir, {
        status,
        revision,
        browserOnly: browser,
        ...(running.has(status.state) && { workerPid: process.pid, ...(workerPidNs && { workerPidNs }) }),
      });
    };
    const update = () => {
      if (!active) return;
      const status = active.status();
      if (status.state !== 'waiting_scan') {
        // The pending approval may outlive the image by minutes.
        clearReplies();
        try { cleanup?.(); cleanup = undefined; }
        catch { /* Retry at termination and report a cleanup failure then. */ }
        display = undefined;
      }
      if (display !== 'open_requested') finishLaunch?.();
      try { publishStatus({ ...status, display }); }
      catch { stop(); }
    };
    const savePreview = (image: Buffer) => {
      const file = path.join(dir, `${randomUUID()}.png`);
      cleanup = saveImage(file, image);
      return file;
    };
    const session = await startAgentScan({
      ...options, owner: undefined, onScanChange: () => queueMicrotask(update),
      chatQr: mode === 'image' ? savePreview : mode === 'browser' ? undefined : mode,
      compact,
      async save(credentials, commit) {
        const saved = await options.save(credentials, commit);
        revision = saved.revision;
        return saved;
      },
    }, state => { display = state; update(); });
    active = session;
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    const control = (action: string) => path.join(dir, `${session.sessionId}.${action}`);
    const cancel = control('cancel');
    const confirm = control('confirm');
    const show = control('show');
    const compactRequest = control('compact');
    const requests = [control('ascii'), compactRequest, show];
    let opening = false;
    const redisplay = async (request: string) => {
      opening = true;
      try {
        if (request === show) return await session.show();
        // Read the per-request token and close the file before writing a
        // separate atomic reply so Windows never unlinks an open descriptor.
        const stat = fs.lstatSync(request, { throwIfNoEntry: false });
        if (!stat?.isFile() || stat.size > 128) return;
        const token = fs.readFileSync(request, 'utf8').trim();
        if (!replyTokenPattern.test(token)) return;
        const response = path.join(dir, `${session.sessionId}.${token}.reply`);
        // Only a browser-only login forbids text. A failed attempt to open
        // a viewer for a chat QR must not revoke its original delivery mode.
        const text = !browser && session.status().state === 'waiting_scan'
          ? await session.replayText(request === compactRequest) : undefined;
        writePrivateAtomic(response, text && session.status().state === 'waiting_scan' ? text : '');
        pendingReplies.add(response);
        const expireReply = setTimeout(() => {
          try { fs.rmSync(response, removeOptions); } catch { /* Caller already removed it. */ }
          pendingReplies.delete(response);
        }, 5_000);
        expireReply.unref();
        if (text && display === 'unavailable') { display = 'text_sent'; update(); }
      } catch {
        // An empty text reply signals failure without cancelling the login.
        if (request === show) { display = 'unavailable'; update(); }
      } finally {
        try { fs.rmSync(request, removeOptions); }
        catch { stop(); }
        opening = false;
      }
    };
    const checkControl = () => {
      try {
        if (fs.existsSync(cancel)) stop();
        else if (fs.existsSync(confirm) && session.status().state === 'awaiting_confirmation') {
          void session.confirm().catch(stop);
          update();
        } else if (!opening) {
          const request = requests.find(fs.existsSync);
          if (request) void redisplay(request);
        }
      } catch { stop(); }
    };
    watcher = fs.watch(dir, (_, name) => {
      if (!name || name.startsWith(session.sessionId)) checkControl();
    });
    watcher.once('error', stop);
    // Filesystem events can be coalesced or lost on supported platforms. The
    // private control files are authoritative; the watcher only accelerates them.
    controlPoll = setInterval(checkControl, 100);
    controlPoll.unref();
    // The local viewer owns the image and link. Neither crosses IPC in browser mode.
    if (browser) {
      await session.show();
      // Successful process creation does not mean a browser received the page.
      // Wait for the viewer GET, not for a scan or credential approval.
      if (display === 'open_requested') {
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 5_000);
          finishLaunch = () => { clearTimeout(timer); resolve(); };
        });
        finishLaunch = undefined;
      }
      if (display !== 'page_requested' && session.status().state === 'waiting_scan') {
        session.close();
        publish(dir, { status: session.status() });
        throw new LoginError(`The browser did not load the QR page. This login was cancelled. ${qrLoginHint('terminal')}`,
          { reason: 'AUTH_DISPLAY_UNAVAILABLE', action: 'use_private_terminal' });
      }
    }
    const data: StartResult = browser ? { ...session.status(), display }
      : session.takePresentation(output ? image => { cleanup = saveImage(output, image); } : undefined);
    // Only the foreground CLI can access the invoking terminal. The receipt
    // records delivery, never the QR or an assumption about its visibility.
    if (data.state === 'waiting_scan' && (data.file_path || data.qrPng || output)) display = 'image_sent';
    else if (data.qrText) display = 'text_sent';
    publishStatus({ ...session.status(), display });
    process.send!({ data }, (error: Error | null) => { if (error) stop(); });
    if (await session.approved) update();
    await session.wait();
    watcher.close();
    const status = session.status();
    clearReplies();
    try { cleanup?.(); }
    catch { status.message += ' Remove the private QR image manually.'; }
    cleanup = undefined;
    publish(dir, { status, revision });
    for (const file of [confirm, cancel, ...requests]) fs.rmSync(file, removeOptions);
  } finally {
    clearInterval(controlPoll);
    watcher?.close();
    stop();
    clearReplies();
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
    try { cleanup?.(); } finally { unlock(); }
  }
}

/** Fork the same CLI with its original argv, including --config/--profile. Only
 * the initial response crosses the private parent/child IPC channel. */
export async function startBackgroundScan(
  options: () => Promise<ScanLoginOptions & { replacing: boolean }>, delivery: Delivery,
): Promise<StartResult | undefined> {
  if (process.send && process.env.SWITCHBOT_QR_WORKER === '1') {
    try { await serve(await options(), delivery); }
    catch (error) {
      if (process.connected) process.send({ error: error instanceof Error && !('code' in error) ? error.message : storageError, recovery: loginRecovery(error) });
    }
    return;
  }
  // Only an explicit in-place display request can reuse an existing login.
  // Pin its ID before redisplay so a concurrent replacement cannot leak through.
  if (delivery.here) {
    let record: Receipt | undefined;
    let status: Receipt['status'] | undefined;
    try {
      record = readReceiptRecord(sessionDir());
      status = record ? normalizeReceiptStatus(record) : undefined;
    } catch (error) {
      // A dead background worker must not block --here from starting a fresh text QR.
      if (!(error instanceof LoginError && error.recovery?.reason === 'AUTH_DISPLAY_UNAVAILABLE')) throw error;
    }
    if (status && 'owner' in status) throw new Error(status.message);
    // Use the raw active receipt so an expiry first observed here is reported
    // before a subsequent invocation can request a fresh challenge.
    if (record?.stateless && !('owner' in record.status) &&
        ['waiting_scan', 'waiting_app', 'awaiting_confirmation'].includes(record.status.state)) {
      return controlStatelessScan(sessionDir(), record, { here: delivery.compact ? 'compact' : 'ascii' }, record.status.sessionId);
    }
    if (status?.state === 'waiting_scan') {
      const replay = await controlBackgroundScan(delivery.compact ? 'compact' : 'ascii', status.sessionId);
      if ('qrText' in replay) return replay;
      throw new Error(inactive);
    }
    if (status && !['expired', 'cancelled', 'failed', 'changed'].includes(status.state)) return status;
  }
  // Text chat QR does not need a loopback OAuth callback or PNG cleanup worker.
  // Run it statelessly so sandboxed agent shells (bwrap / Windows Job Objects)
  // never terminate the login before the user scans and confirms.
  if (delivery.mode === 'text' && !delivery.output) {
    return startStatelessTextScan(getActiveProfile() ?? 'default', {
      compact: delivery.compact, timings: delivery.timings,
    });
  }
  return new Promise((resolve, reject) => {
    // The parent owns the terminal. Even a plain --output launch has a
    // non-interactive worker; its only output channel is the private IPC reply.
    const args = process.argv.slice(2);
    if (delivery.output && !args.includes('--json')) args.unshift('--json');
    // fork forwards these options to spawn, including windowsHide.
    const workerOptions: SpawnOptions = {
      detached: true, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { ...process.env, SWITCHBOT_QR_WORKER: '1' },
    };
    const child = fork(process.argv[1], args, workerOptions);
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

function readReceiptRecord(dir: string): Receipt | undefined {
  let record: Receipt;
  try {
    record = JSON.parse(fs.readFileSync(path.join(dir, 'status.json'), 'utf8'));
    if (!record.status || (!('owner' in record.status) && !record.status.sessionId)) throw new Error();
    if (running.has(record.status.state) && !record.stateless) {
      if (isWorkerDead(record, dir)) {
        throw new LoginError(
          `The QR session process ended unexpectedly before sign-in finished. Check the account before trying again, or ${qrLoginHint('terminal')}`,
          { reason: 'AUTH_DISPLAY_UNAVAILABLE', action: 'use_private_terminal' },
        );
      }
      if (!lockfile.checkSync(dir, { stale })) throw new Error();
    }
  } catch (error) {
    if (error instanceof LoginError) throw error;
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new Error('The QR session ended unexpectedly. Check the account before trying again.');
  }
  return record;
}

function normalizeReceiptStatus(record: Receipt): Receipt['status'] {
  const { status, revision } = record;
  if ('owner' in status) return status;
  if (record.stateless && running.has(status.state) && Date.parse(status.expiresAt) <= Date.now()) {
    return { ...status, state: 'expired', display: undefined, message: 'The QR login expired. Start a new login.' };
  }
  if (status.state !== 'connected') return status;
  const scope = readCredentialScope();
  if (revision && scope.revision === revision && !(process.env.SWITCHBOT_TOKEN && process.env.SWITCHBOT_SECRET)) {
    if (status.backend !== 'file') return status;
    // Removing file credentials outside the CLI does not rotate the revision.
    // Never query the native keystore just to check a receipt.
    const { token, secret } = readConfigForUpdate(scope.file);
    if (token?.trim() && secret?.trim()) return status;
  }
  return { ...status, state: 'changed', backend: undefined, message: 'Credentials changed after this login. Check the current account before continuing.' };
}

function readReceipt(dir: string): Receipt['status'] | undefined {
  const record = readReceiptRecord(dir);
  return record ? normalizeReceiptStatus(record) : undefined;
}

// Never return the original handle, link or image across selectors/transports.
function publicSummary(status: Receipt['status'] | Pick<AgentScanStatus, 'state'>) {
  return {
    state: status.state, owner: 'owner' in status ? status.owner : 'cli' as const,
    message: 'Return to the original login with the same --profile or --config to continue.',
  };
}

function aliasScanStatus() {
  for (const dir of aliasSessionDirs()) {
    try {
      const record = readReceiptRecord(dir);
      if (record && !record.stateless && running.has(record.status.state)) return publicSummary(record.status);
    } catch { /* Ignore stale workers belonging to other selectors. */ }
  }
  const stateless = activeStatelessStatus();
  if (stateless) return publicSummary(stateless);
}

// A selector's text receipt can outlive its ticket after another selector
// takes over the same destination. CLI and MCP must agree on local activity.
function activeLocalStatus(dir: string, record: Receipt | undefined) {
  if (!record) return;
  const status = record.stateless ? statelessSnapshot(dir, record) : record.status;
  if (running.has(status.state)) return status;
}

export function externalScanStatus() {
  try {
    const dir = sessionDir();
    const status = activeLocalStatus(dir, readReceiptRecord(dir));
    if (status) return publicSummary(status);
  } catch { /* A dead worker must not hide a live login at another selector. */ }
  return aliasScanStatus();
}

export function redisplayModes(sessionId: string): string[] {
  try {
    const record = readReceiptRecord(sessionDir());
    if (record && !('owner' in record.status) && record.status.sessionId === sessionId &&
        record.status.state === 'waiting_scan' && Date.parse(record.status.expiresAt) > Date.now()) {
      if (record.stateless) return ['ascii'];
      return record.browserOnly ? ['browser'] : ['ascii', 'browser'];
    }
  } catch { /* Discovery is read-only and must not revive stale sessions. */ }
  return [];
}

function cleanupDeadWorkerArtifacts(dir: string, sessionId: string): void {
  try {
    for (const entry of fs.readdirSync(dir)) {
      if (entry.startsWith(`${sessionId}.`) || /^[a-f0-9-]{36}\.png$/i.test(entry)) {
        fs.rmSync(path.join(dir, entry), removeOptions);
      }
    }
  } catch {
    // Best-effort cleanup of orphaned private preview/control files.
  }
}

export async function controlBackgroundScan(action: 'status' | 'confirm' | 'cancel' | 'show' | TextStyle, id?: string, includeTimings = false, offlineOnly = false) {
  const dir = sessionDir();
  if (action === 'cancel' && id) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, 'status.json'), 'utf8')) as Receipt;
      if (raw?.status && !('owner' in raw.status) && raw.status.sessionId === id && isWorkerDead(raw, dir)) {
        const unlock = lockSession(dir, () => {}, true);
        try {
          cleanupDeadWorkerArtifacts(dir, id);
          const cancelled = { ...raw.status, state: 'cancelled' as const, display: undefined, message: 'SwitchBot login was cancelled.' };
          publish(dir, { status: cancelled });
          if (!includeTimings) delete cancelled.timings;
          return cancelled;
        } finally {
          unlock();
        }
      }
    } catch {
      // Fall through to standard receipt handling.
    }
  }
  const initialRecord = readReceiptRecord(dir);
  const unscopedStatus = action === 'status' && id === undefined;
  if (unscopedStatus && !activeLocalStatus(dir, initialRecord)) {
    const external = aliasScanStatus();
    if (external) return external;
  }
  if (initialRecord?.stateless) {
    const result = await controlStatelessScan(dir, initialRecord, action, id, includeTimings, offlineOnly);
    // The old session may also have expired while waiting for the shared lock.
    if (unscopedStatus && !running.has(result.state)) return aliasScanStatus() ?? result;
    return result;
  }
  const read = () => {
    const status = readReceipt(dir);
    if (status && 'owner' in status) {
      if (id !== undefined || action !== 'status') throw new Error(inactive);
      return status;
    }
    if (status && !includeTimings) delete status.timings;
    if (id !== undefined && status?.sessionId !== id) throw new Error(inactive);
    return status;
  };
  const status = read();
  if (action === 'status') return status ?? { state: 'idle' as const, message: 'No QR login for this destination.' };
  if (!status || 'owner' in status || !id || !running.has(status.state)) throw new Error(inactive);
  const text = action === 'ascii' || action === 'compact';
  const redisplay = action === 'show' || text;
  if (redisplay && (status.state !== 'waiting_scan' || Date.parse(status.expiresAt) <= Date.now())) {
    throw new Error('Only a live, unscanned QR can be shown.');
  }
  if ((action === 'confirm' || redisplay) && process.env.SWITCHBOT_TOKEN && process.env.SWITCHBOT_SECRET) {
    throw new Error('Remove SWITCHBOT_TOKEN and SWITCHBOT_SECRET before confirming; they override the selected destination.');
  }
  if (action === 'confirm' && status.state !== 'awaiting_confirmation') {
    throw new Error('No sign-in is awaiting confirmation. Check the session status first.');
  }
  const request = path.join(dir, `${id}.${action}`);
  const replyPath = text ? path.join(dir, `${id}.${randomUUID()}.reply`) : undefined;
  const token = replyPath ? path.basename(replyPath).slice(id.length + 1, -'.reply'.length) : '';
  try {
    publishControlRequest(request, token, !text);
  } catch (error) {
    if (text || (error as NodeJS.ErrnoException).code !== 'EEXIST') throw new Error(storageError);
  }
  // Only the worker can say whether cancellation won the race with a commit.
  const deadline = Date.now() + (redisplay ? 5_000 : 120_000);
  try {
    while (Date.now() < deadline) {
      await delay(100);
      const result = read();
      if (redisplay) {
        if (!result || 'owner' in result || result.state !== 'waiting_scan' || Date.parse(result.expiresAt) <= Date.now()) throw new Error(inactive);
        if (fs.existsSync(request)) continue;
        if (replyPath !== undefined) {
          const stat = fs.lstatSync(replyPath, { throwIfNoEntry: false });
          const qrText = stat?.isFile() ? fs.readFileSync(replyPath, 'utf8') : '';
          if (!qrText) throw new Error('Cannot redisplay this QR. Check auth qr --status.');
          return { ...result, qrText };
        }
        if (result.display !== 'open_requested' && result.display !== 'page_requested') {
          throw new Error('Cannot reopen this QR. Check auth qr --status.');
        }
        return result;
      }
      if (result && !running.has(result.state)) return result;
    }
    throw new Error('No response from the login process. Check auth qr --status before retrying.');
  } finally {
    if (replyPath !== undefined) fs.rmSync(replyPath, removeOptions);
  }
}
