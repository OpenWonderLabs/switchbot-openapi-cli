import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import QRCode from 'qrcode';
import { tryLoadConfig } from '../config.js';
import { CredentialMutationUncertainError, CredentialSyncError } from '../credentials/change.js';
import { readConfigForUpdate } from '../credentials/files.js';
import type { CredentialFields } from '../credentials/keychain.js';
import { CredentialScopeChangedError, readCredentialScope } from '../credentials/scope.js';
import { captureCredentialTarget, saveCredentialTarget, type CredentialTarget } from '../credentials/target.js';
import { withRequestContext } from '../lib/request-context.js';
import { isDryRun } from '../utils/flags.js';
import type { AgentScanStart, AgentScanStatus } from './agent-scan-login.js';
import { LoginError, loginRecovery, serviceRecovery, type LoginRecovery } from './login-recovery.js';
import { timed, type LoginTimings } from './login-timings.js';
import { detectedAgent, renderQrText, useCompactQr } from './qr-text.js';
import { createScanChallenge, pollScanChallenge, redeemScanChallenge } from './scan-exchange.js';
import { activeStatelessOwner, clearStatelessOwner, isStatelessOwnerTargetUnchanged, lockSession, publish, recordStatelessOwner, sessionDir, storageError, type Receipt } from './scan-lock.js';
import { verifyCredentials } from './verify.js';

type TextStyle = 'ascii' | 'compact';
type StartResult = AgentScanStart & { display?: 'text_sent' };

const running = new Set(['waiting_scan', 'waiting_app', 'awaiting_confirmation', 'connecting']);
const removeOptions = { force: true, maxRetries: 5, retryDelay: 50 } as const;
const inactive = 'No matching QR login. Use the same session ID and credential destination.';

interface StatelessSessionRecord {
  sessionId: string;
  qrToken: string;
  qrContent: string;
  authCode?: string;
  expiresAt: number;
  pollMs: number;
  target: 'config' | 'profile';
  profile: string;
  replacing: boolean;
  credentialNotice?: string;
  scopeKey: string;
  scopeCacheDir: string;
  scopeStateDir: string;
  scopeFile: string;
  scopeRevision: string;
  storeName?: string;
  fileHash?: string;
  fieldsHash: string;
  timings?: LoginTimings;
  approvedAt?: number;
}

function hashValue(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function hashFields(fields: CredentialFields): string {
  return hashValue([fields.token, fields.secret]);
}

function fileSnapshotHash(target: CredentialTarget): string | undefined {
  if (!target.file) return undefined;
  return hashValue([!!target.fileExists, target.file]);
}

function sessionFilePath(dir: string, sessionId: string): string {
  return path.join(dir, `${sessionId}.session`);
}

function writeSessionRecord(dir: string, record: StatelessSessionRecord): void {
  const file = sessionFilePath(dir, record.sessionId);
  const tmp = path.join(dir, randomUUID());
  try {
    fs.writeFileSync(tmp, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {
    fs.rmSync(tmp, removeOptions);
    throw new LoginError(storageError, { reason: 'AUTH_STORAGE_UNAVAILABLE', action: 'check_credentials' });
  }
}

function readSessionRecord(dir: string, sessionId: string): StatelessSessionRecord | undefined {
  const file = sessionFilePath(dir, sessionId);
  try {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || (process.platform !== 'win32' && (stat.mode & 0o077))) return undefined;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<StatelessSessionRecord>;
    if (!parsed || parsed.sessionId !== sessionId ||
        typeof parsed.qrToken !== 'string' || typeof parsed.qrContent !== 'string' ||
        typeof parsed.expiresAt !== 'number' || typeof parsed.pollMs !== 'number' ||
        (parsed.target !== 'config' && parsed.target !== 'profile') ||
        typeof parsed.profile !== 'string' || typeof parsed.replacing !== 'boolean' ||
        typeof parsed.scopeKey !== 'string' || typeof parsed.scopeFile !== 'string' ||
        typeof parsed.scopeRevision !== 'string' || typeof parsed.fieldsHash !== 'string') {
      return undefined;
    }
    return parsed as StatelessSessionRecord;
  } catch {
    return undefined;
  }
}

function removeSessionRecord(dir: string, sessionId: string): void {
  fs.rmSync(sessionFilePath(dir, sessionId), removeOptions);
  clearStatelessOwner(sessionId);
}

function buildStatus(
  record: StatelessSessionRecord,
  state: AgentScanStatus['state'],
  options: { message?: string; backend?: string; recovery?: LoginRecovery; display?: 'text_sent' } = {},
): AgentScanStatus & { display?: 'text_sent' } {
  const destination = record.target === 'config' ? 'the selected config file' : `profile "${record.profile}"`;
  const operation = record.replacing ? 'replace existing credentials' : 'save credentials';
  let message = options.message;
  if (!message) {
    switch (state) {
      case 'waiting_scan':
        message = 'Scan with the SwitchBot App and confirm on your phone.';
        break;
      case 'waiting_app':
        message = 'Confirm the sign-in in the SwitchBot App.';
        break;
      case 'awaiting_confirmation':
        message = `Sign-in approved in the SwitchBot App. Only confirm if you signed in yourself and want to ${operation} for ${destination}.`;
        break;
      case 'connecting':
        message = 'Verifying access and saving credentials…';
        break;
      case 'connected':
        message = 'SwitchBot is connected.';
        break;
      case 'changed':
        message = 'Credentials changed. Check the current account before continuing.';
        break;
      case 'expired':
        message = 'The QR login expired. Start a new login.';
        break;
      case 'cancelled':
        message = 'SwitchBot login was cancelled.';
        break;
      case 'failed':
        message = options.recovery?.reason === 'AUTH_STORAGE_UNAVAILABLE'
          ? 'Sign-in failed. Check the credential store and its permissions before trying again.'
          : 'Sign-in failed. Check the account and network before starting a new login.';
        break;
      case 'saved_unsynced':
        message = 'Credentials saved, but account cache synchronization failed.';
        break;
      case 'verification_required':
        message = 'Credential change incomplete. Verify the original destination before recovery; do not repeat login.';
        break;
    }
  }
  if (record.credentialNotice && (state === 'waiting_scan' || state === 'awaiting_confirmation')) {
    message += ` ${record.credentialNotice}`;
  }
  return {
    state,
    expiresAt: new Date(record.expiresAt).toISOString(),
    message,
    ...(record.target === 'config' ? { target: 'config' as const } : { target: 'profile' as const, profile: record.profile }),
    ...(state === 'connected' && options.backend && { backend: options.backend }),
    ...(state === 'awaiting_confirmation' && { approvalMethod: 'app' as const }),
    sessionId: record.sessionId,
    replacing: record.replacing,
    ...(options.recovery && { recovery: options.recovery }),
    ...(record.timings && { timings: record.timings }),
    ...(options.display && { display: options.display }),
  };
}

function isDisplayUnchanged(record: StatelessSessionRecord): boolean {
  return isStatelessOwnerTargetUnchanged(record);
}

async function assertTargetMatches(record: StatelessSessionRecord): Promise<CredentialTarget> {
  const target = await captureCredentialTarget(record.profile);
  const { scope } = target;
  if (scope.key !== record.scopeKey || scope.file !== record.scopeFile || scope.revision !== record.scopeRevision) {
    throw new CredentialScopeChangedError();
  }
  if ((target.store?.name ?? undefined) !== record.storeName) {
    throw new CredentialScopeChangedError();
  }
  if (record.fileHash !== undefined && fileSnapshotHash(target) !== record.fileHash) {
    throw new CredentialScopeChangedError();
  }
  if (hashFields(target.fields) !== record.fieldsHash) {
    throw new CredentialScopeChangedError();
  }
  return target;
}

function publishStateless(dir: string, status: AgentScanStatus & { display?: 'text_sent' }, revision?: string): void {
  const active = running.has(status.state);
  publish(dir, { status, revision, ...(active && { stateless: true }) });
}

function retireIfStale(): void {
  const owner = activeStatelessOwner();
  if (!owner) return;
  const targetDir = owner.dir;
  const record = readSessionRecord(targetDir, owner.sessionId);
  if (!record || Date.now() >= record.expiresAt) {
    if (record) {
      removeSessionRecord(targetDir, record.sessionId);
      publishStateless(targetDir, buildStatus(record, 'expired'));
    } else {
      clearStatelessOwner(owner.sessionId);
    }
    return;
  }
  if (!isDisplayUnchanged(record)) {
    removeSessionRecord(targetDir, record.sessionId);
    publishStateless(targetDir, buildStatus(record, 'changed'));
    return;
  }
  throw new LoginError(
    'A QR login is already active for this destination. Check auth qr --status and return to the original login.',
    { reason: 'AUTH_SESSION_ACTIVE', action: 'check_session' },
  );
}

/** Start a self-contained text QR session that survives sandboxed shells and
 * Windows Job Objects without requiring a long-lived background worker. */
export async function startStatelessTextScan(
  profile: string,
  options: { compact?: boolean; timings?: LoginTimings } = {},
): Promise<StartResult> {
  if (isDryRun()) throw new Error('QR login is unavailable in --dry-run mode.');
  if (process.env.SWITCHBOT_TOKEN && process.env.SWITCHBOT_SECRET) {
    throw new Error('Remove SWITCHBOT_TOKEN and SWITCHBOT_SECRET before QR login; they override the selected profile.');
  }
  const dir = sessionDir();
  const unlock = lockSession(dir, () => {}, true);
  try {
    retireIfStale();
    const timings = options.timings;
    if (timings) timings.workerStartMs = Math.round(performance.now());
    const target = await timed(timings, 'credentialCheck', () => captureCredentialTarget(profile));
    const { scope, fields } = target;
    const occupied = fields.token !== null || fields.secret !== null;
    const switching = !occupied && !scope.requireKeychain && !!tryLoadConfig();
    const replacing = occupied || switching;
    const partial = (fields.token === null) !== (fields.secret === null);
    const credentialNotice = partial ? 'Existing credentials are incomplete.'
      : switching ? 'Saving will switch from file credentials to the keychain.'
      : undefined;

    const controller = new AbortController();
    const challenge = await timed(timings, 'challengeRequest', () => createScanChallenge(controller.signal));
    if (Date.now() >= challenge.expiresAt) {
      throw new Error('The QR login expired. Start a new login.');
    }
    const compact = options.compact ?? (!!detectedAgent() && useCompactQr());
    const qrText = await timed(timings, 'qrRender', async () =>
      renderQrText(QRCode.create(challenge.qrContent, { errorCorrectionLevel: 'L' }).modules, 'chat', compact));
    if (Date.now() >= challenge.expiresAt) {
      throw new Error('The QR login expired. Start a new login.');
    }

    const sessionId = randomUUID();
    const fileHash = fileSnapshotHash(target);
    const record: StatelessSessionRecord = {
      sessionId,
      qrToken: challenge.qrToken,
      qrContent: challenge.qrContent,
      expiresAt: challenge.expiresAt,
      pollMs: challenge.pollMs,
      target: scope.explicit ? 'config' : 'profile',
      profile,
      replacing,
      credentialNotice,
      scopeKey: scope.key,
      scopeCacheDir: scope.cacheDir,
      scopeStateDir: scope.stateDir,
      scopeFile: scope.file,
      scopeRevision: scope.revision,
      storeName: target.store?.name,
      fileHash,
      fieldsHash: hashFields(fields),
      timings,
    };
    const receiptStatus = buildStatus(record, 'waiting_scan', { display: 'text_sent' });
    try {
      writeSessionRecord(dir, record);
      recordStatelessOwner({
        dir,
        sessionId,
        expiresAt: record.expiresAt,
        target: record.target,
        scopeKey: record.scopeKey,
        scopeCacheDir: record.scopeCacheDir,
        scopeStateDir: record.scopeStateDir,
        scopeFile: record.scopeFile,
        scopeRevision: record.scopeRevision,
        fileHash,
      });
      publishStateless(dir, receiptStatus);
    } catch (error) {
      removeSessionRecord(dir, sessionId);
      throw error;
    }
    return { ...buildStatus(record, 'waiting_scan'), qrText };
  } finally {
    unlock();
  }
}

async function refreshStateless(
  dir: string,
  currentStatus: AgentScanStatus & { display?: 'text_sent' },
  record: StatelessSessionRecord,
): Promise<AgentScanStatus & { display?: 'text_sent' }> {
  if (!running.has(currentStatus.state)) return currentStatus;
  if (Date.now() >= record.expiresAt) {
    removeSessionRecord(dir, record.sessionId);
    const expired = buildStatus(record, 'expired');
    publishStateless(dir, expired);
    return expired;
  }
  if (!isDisplayUnchanged(record)) {
    removeSessionRecord(dir, record.sessionId);
    const changed = buildStatus(record, 'changed');
    publishStateless(dir, changed);
    return changed;
  }
  if (currentStatus.state === 'connecting') {
    removeSessionRecord(dir, record.sessionId);
    const failed = buildStatus(record, 'failed', {
      message: 'The QR login was interrupted while finishing sign-in. Check the account before starting a new login.',
      recovery: { reason: 'AUTH_STORAGE_UNAVAILABLE', action: 'check_credentials' },
    });
    publishStateless(dir, failed);
    return failed;
  }
  if (currentStatus.state === 'awaiting_confirmation') {
    return currentStatus;
  }
  const controller = new AbortController();
  try {
    const result = await pollScanChallenge(
      { qrContent: '', qrToken: record.qrToken, expiresAt: record.expiresAt, pollMs: record.pollMs },
      controller.signal,
    );
    if (Date.now() >= record.expiresAt) {
      removeSessionRecord(dir, record.sessionId);
      const expired = buildStatus(record, 'expired');
      publishStateless(dir, expired);
      return expired;
    }
    if (result.state === 'expired' || result.state === 'cancelled') {
      removeSessionRecord(dir, record.sessionId);
      const done = buildStatus(record, result.state);
      publishStateless(dir, done);
      return done;
    }
    if (result.state === 'awaiting_confirmation') {
      record.qrContent = '';
      record.authCode = result.authCode;
      record.approvedAt = Date.now();
      writeSessionRecord(dir, record);
      const pending = buildStatus(record, 'awaiting_confirmation');
      publishStateless(dir, pending);
      return pending;
    }
    if (currentStatus.state === 'waiting_app' && result.state === 'waiting_scan') {
      removeSessionRecord(dir, record.sessionId);
      const reset = buildStatus(record, 'expired', { message: 'The scan was reset. Request a fresh code to try again.' });
      publishStateless(dir, reset);
      return reset;
    }
    if (result.state === 'waiting_app') {
      if (record.qrContent) {
        record.qrContent = '';
        writeSessionRecord(dir, record);
      }
      const waitingApp = buildStatus(record, 'waiting_app');
      publishStateless(dir, waitingApp);
      return waitingApp;
    }
    return currentStatus;
  } catch (error) {
    removeSessionRecord(dir, record.sessionId);
    const recovery = loginRecovery(error);
    const failed = buildStatus(record, 'failed', { recovery });
    publishStateless(dir, failed);
    return failed;
  }
}

function normalizeCommittedReceipt(receipt: Receipt): AgentScanStatus & { display?: 'text_sent' } {
  const status = receipt.status as AgentScanStatus & { display?: 'text_sent' };
  if (status.state !== 'connected') return { ...status };
  try {
    const scope = readCredentialScope();
    if (receipt.revision && scope.revision === receipt.revision && !(process.env.SWITCHBOT_TOKEN && process.env.SWITCHBOT_SECRET)) {
      if (status.backend !== 'file') return { ...status };
      const { token, secret } = readConfigForUpdate(scope.file);
      if (token?.trim() && secret?.trim()) return { ...status };
    }
  } catch {
    // Unreadable scope falls through to changed.
  }
  return { ...status, state: 'changed', backend: undefined, message: 'Credentials changed after this login. Check the current account before continuing.' };
}

function readLatestReceipt(dir: string): Receipt | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, 'status.json'), 'utf8')) as Receipt;
    if (parsed?.status && !('owner' in parsed.status) && typeof parsed.status.sessionId === 'string') {
      return parsed;
    }
  } catch {
    return undefined;
  }
}

// A worker at another selector can retire the ticket while leaving status.json
// untouched. Apply the same read-only checks before waiting and on timeout.
export function statelessSnapshot(dir: string, receipt: Receipt, id?: string): AgentScanStatus & { display?: 'text_sent' } {
  const current = normalizeCommittedReceipt(receipt);
  if (id !== undefined && current.sessionId !== id) throw new Error(inactive);
  if (!running.has(current.state)) return current;
  const record = readSessionRecord(dir, current.sessionId);
  if (!record) return { ...current, state: 'expired', display: undefined, message: 'The QR login expired. Start a new login.' };
  if (Date.now() >= record.expiresAt) return buildStatus(record, 'expired');
  if (!isDisplayUnchanged(record)) return buildStatus(record, 'changed');
  return current;
}

function ownsConfirmation(dir: string, receipt: Receipt, record: StatelessSessionRecord): boolean {
  const { status } = receipt;
  const owner = activeStatelessOwner();
  return !!receipt.stateless && !('owner' in status) && status.sessionId === record.sessionId &&
    status.target === record.target && (record.target === 'config' || status.profile === record.profile) &&
    status.replacing === record.replacing && Date.parse(status.expiresAt) === record.expiresAt &&
    owner?.dir === dir && owner.sessionId === record.sessionId && owner.expiresAt === record.expiresAt &&
    owner.target === record.target && owner.scopeKey === record.scopeKey && owner.scopeFile === record.scopeFile &&
    owner.scopeCacheDir === record.scopeCacheDir && owner.scopeStateDir === record.scopeStateDir &&
    owner.scopeRevision === record.scopeRevision && owner.fileHash === record.fileHash;
}

class ConfirmationExpired extends Error {}
class ConfirmationLost extends Error {}

export async function controlStatelessScan(
  dir: string,
  receipt: Receipt,
  action: 'status' | 'confirm' | 'cancel' | 'show' | TextStyle | { here: TextStyle },
  id?: string,
  includeTimings = false,
  offlineOnly = false,
): Promise<(AgentScanStatus & { display?: 'text_sent'; qrText?: string })> {
  if ('owner' in receipt.status) throw new Error(inactive);
  const initial = receipt.status as AgentScanStatus & { display?: 'text_sent' };
  if (id !== undefined && initial.sessionId !== id) throw new Error(inactive);
  const here = typeof action === 'object';
  let admittedTicket: string | undefined;
  // A queued request must never inherit approval from a concurrent poll.
  if (action === 'confirm') {
    if (initial.state !== 'awaiting_confirmation') {
      throw new Error('No sign-in is awaiting confirmation. Check the session status first.');
    }
    const ticket = id && readSessionRecord(dir, id);
    if (!ticket || !ticket.authCode || dir !== sessionDir() || !ownsConfirmation(dir, receipt, ticket)) {
      throw new Error(inactive);
    }
    admittedTicket = hashValue(ticket);
  }
  const finish = <T extends AgentScanStatus & { display?: 'text_sent'; qrText?: string }>(value: T): T => {
    if (!includeTimings) delete value.timings;
    return value;
  };

  if (action === 'show') {
    throw new Error('Cannot reopen this QR in a browser. For a live, unscanned code use auth qr --show <sessionId> --ascii.');
  }

  // Offline status (agent-bootstrap) and --dry-run status must never acquire
  // write locks, delete .session files, or mutate status.json.
  if (action === 'status' && (offlineOnly || isDryRun())) {
    return finish(statelessSnapshot(dir, readLatestReceipt(dir) ?? receipt, id));
  }

  let compromised = false;
  let unlock: (() => void) | undefined;
  const deadline = Date.now() + 1_500;
  while (!unlock) {
    try {
      unlock = lockSession(dir, () => { compromised = true; }, true);
    } catch (error) {
      if (!(error instanceof LoginError && error.recovery?.reason === 'AUTH_SESSION_ACTIVE')) throw error;
      if (Date.now() >= deadline) {
        if (action === 'status') {
          return finish(statelessSnapshot(dir, readLatestReceipt(dir) ?? receipt, id));
        }
        throw error;
      }
      await delay(25);
    }
  }
  try {
    // Re-read status.json inside the lock so a concurrent --confirm or --cancel
    // that already finalized the session is never overwritten with expired.
    const latest = readLatestReceipt(dir);
    if (!latest) {
      if (action === 'status') {
        const expired = { ...initial, state: 'expired' as const, display: undefined, message: 'The QR login expired. Start a new login.' };
        return finish(expired);
      }
      throw new Error(inactive);
    }
    const lockedStatus = normalizeCommittedReceipt(latest);
    if (id !== undefined && lockedStatus.sessionId !== id) throw new Error(inactive);
    if (!running.has(lockedStatus.state)) {
      if (action === 'status' || here) return finish(lockedStatus);
      throw new Error(inactive);
    }
    const sessionId = lockedStatus.sessionId;
    const record = readSessionRecord(dir, sessionId);
    if (!record) {
      const expired = { ...lockedStatus, state: 'expired' as const, display: undefined, message: 'The QR login expired. Start a new login.' };
      clearStatelessOwner(sessionId);
      publishStateless(dir, expired);
      if (action === 'status' || here) return finish(expired);
      throw new Error(inactive);
    }

    if (action === 'cancel') {
      removeSessionRecord(dir, sessionId);
      const cancelled = buildStatus(record, 'cancelled');
      publishStateless(dir, cancelled);
      return finish(cancelled);
    }

    if (action === 'confirm') {
      if (compromised || hashValue(record) !== admittedTicket || !ownsConfirmation(dir, latest, record)) {
        throw new Error(inactive);
      }
      if (process.env.SWITCHBOT_TOKEN && process.env.SWITCHBOT_SECRET) {
        throw new Error('Remove SWITCHBOT_TOKEN and SWITCHBOT_SECRET before confirming; they override the selected destination.');
      }
      if (Date.now() >= record.expiresAt) {
        removeSessionRecord(dir, sessionId);
        const expired = buildStatus(record, 'expired');
        publishStateless(dir, expired);
        return finish(expired);
      }
      if (!isDisplayUnchanged(record)) {
        removeSessionRecord(dir, sessionId);
        const changed = buildStatus(record, 'changed');
        publishStateless(dir, changed);
        return finish(changed);
      }
      // Never poll and redeem in one call: require awaiting_confirmation to be
      // observed first via --status so the user gives explicit post-approval consent.
      if (lockedStatus.state !== 'awaiting_confirmation' || !record.authCode) {
        throw new Error('No sign-in is awaiting confirmation. Check the session status first.');
      }

      const timings = record.timings;
      if (timings && record.approvedAt !== undefined) {
        timings.confirmationWaitMs = Math.round(Date.now() - record.approvedAt);
      }
      const authCode = record.authCode;
      const controller = new AbortController();
      let saved: { revision: string };
      let backend: string;
      let phase: 'awaiting_confirmation' | 'connecting' = 'awaiting_confirmation';
      const stillOwned = () => {
        const current = readLatestReceipt(dir);
        const ticket = readSessionRecord(dir, sessionId);
        return !compromised && current?.status.state === phase && ownsConfirmation(dir, current, record) &&
          ticket && hashValue(ticket) === admittedTicket;
      };
      const assertCurrent = () => {
        if (!stillOwned()) throw new ConfirmationLost(inactive);
        if (!isDisplayUnchanged(record)) throw new CredentialScopeChangedError();
        if (Date.now() >= record.expiresAt) throw new ConfirmationExpired();
      };
      try {
        const target = await assertTargetMatches(record);
        assertCurrent();
        // Scrub the single-use authorization code from disk before exchanging it so
        // an interrupted confirm can never replay or leave authCode on disk.
        record.authCode = undefined;
        writeSessionRecord(dir, record);
        admittedTicket = hashValue(record);
        publishStateless(dir, buildStatus(record, 'connecting'));
        phase = 'connecting';
        const credentials = await timed(timings, 'exchange', () => redeemScanChallenge(authCode, controller.signal));
        assertCurrent();
        const check = await timed(timings, 'credentialVerify', () => verifyCredentials(credentials));
        assertCurrent();
        if (!check.ok) {
          throw new LoginError(`Credential verification failed: ${check.reason}`, check.recovery ?? serviceRecovery('verify'));
        }
        saved = await withRequestContext({ profile: record.profile }, () =>
          timed(timings, 'credentialSave', () => saveCredentialTarget(target, credentials, assertCurrent)));
        backend = target.store?.name ?? 'file';
      } catch (error) {
        // Never overwrite another owner's result, or relabel an actual commit.
        if (!(error instanceof CredentialSyncError || error instanceof CredentialMutationUncertainError)) {
          if (error instanceof ConfirmationLost || !stillOwned()) throw new Error(inactive);
          if (error instanceof ConfirmationExpired) {
            removeSessionRecord(dir, sessionId);
            const expired = buildStatus(record, 'expired');
            publishStateless(dir, expired);
            return finish(expired);
          }
        }
        try { removeSessionRecord(dir, sessionId); } catch { /* Best-effort session cleanup. */ }
        const recovery = loginRecovery(error);
        if (error instanceof CredentialSyncError) {
          const unsynced = buildStatus(record, 'saved_unsynced', { message: error.message, recovery });
          try { publishStateless(dir, unsynced); } catch { /* Preserve the actual commit outcome. */ }
          return finish(unsynced);
        }
        if (error instanceof CredentialMutationUncertainError) {
          const uncertain = buildStatus(record, 'verification_required', { message: error.message, recovery });
          try { publishStateless(dir, uncertain); } catch { /* Preserve the actual commit outcome. */ }
          return finish(uncertain);
        }
        const failed = buildStatus(record, 'failed', {
          message: error instanceof Error && error instanceof CredentialScopeChangedError ? error.message : undefined,
          recovery,
        });
        try { publishStateless(dir, failed); } catch { /* Keep the original failure state. */ }
        return finish(failed);
      }

      // Credentials are already durably saved. Never convert a post-commit
      // session cleanup or receipt publish error into a failed login.
      const connected = buildStatus(record, 'connected', { backend });
      try {
        removeSessionRecord(dir, sessionId);
      } catch {
        connected.message += ' Local QR session cleanup could not complete.';
      }
      try {
        publishStateless(dir, connected, saved.revision);
      } catch {
        // Remove stale "connecting" receipt if possible so later status checks
        // do not misreport a committed login as interrupted/failed.
        try { fs.rmSync(path.join(dir, 'status.json'), removeOptions); } catch { /* Ignore cleanup error. */ }
        connected.message += ' Local QR status receipt could not be updated.';
      }
      return finish(connected);
    }

    const current = await refreshStateless(dir, lockedStatus, record);
    if (action === 'status' || (here && current.state !== 'waiting_scan')) return finish(current);

    if (current.state !== 'waiting_scan' || !record.qrContent) {
      throw new Error('Only a live, unscanned QR can be shown.');
    }
    if (process.env.SWITCHBOT_TOKEN && process.env.SWITCHBOT_SECRET) {
      throw new Error('Remove SWITCHBOT_TOKEN and SWITCHBOT_SECRET before confirming; they override the selected destination.');
    }
    try {
      await assertTargetMatches(record);
    } catch {
      removeSessionRecord(dir, sessionId);
      const result = buildStatus(record, 'changed');
      publishStateless(dir, result);
      if (here) return finish(result);
      throw new Error('Only a live, unscanned QR can be shown.');
    }
    const qrText = renderQrText(
      QRCode.create(record.qrContent, { errorCorrectionLevel: 'L' }).modules,
      'chat',
      (here ? action.here : action) === 'compact',
    );
    if (Date.now() >= record.expiresAt) {
      removeSessionRecord(dir, sessionId);
      const result = buildStatus(record, 'expired');
      publishStateless(dir, result);
      if (here) return finish(result);
      throw new Error('Only a live, unscanned QR can be shown.');
    }
    return finish({ ...current, qrText });
  } finally {
    unlock();
  }
}

/** Read-only check for cross-spelling/external callers (e.g., MCP auth_login status). */
export function activeStatelessStatus(): { state: AgentScanStatus['state'] } | undefined {
  const owner = activeStatelessOwner();
  if (!owner || Date.now() >= owner.expiresAt) return undefined;
  const record = readSessionRecord(owner.dir, owner.sessionId);
  if (!record || Date.now() >= record.expiresAt || !isDisplayUnchanged(record)) return undefined;
  try {
    const receipt = JSON.parse(fs.readFileSync(path.join(owner.dir, 'status.json'), 'utf8')) as Receipt;
    if (receipt?.stateless && receipt.status && !('owner' in receipt.status) &&
        receipt.status.sessionId === owner.sessionId && running.has(receipt.status.state)) {
      return { state: receipt.status.state };
    }
  } catch {
    // Fall back to waiting_scan when the live .session exists without a readable receipt.
  }
  return { state: 'waiting_scan' };
}
