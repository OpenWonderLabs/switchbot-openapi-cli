import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import QRCode from 'qrcode';
import { tryLoadConfig } from '../config.js';
import { CredentialMutationUncertainError, CredentialSyncError } from '../credentials/change.js';
import { readConfigForUpdate } from '../credentials/files.js';
import type { CredentialFields } from '../credentials/keychain.js';
import { CredentialScopeChangedError, credentialDestination, readCredentialScope } from '../credentials/scope.js';
import { captureCredentialTarget, saveCredentialTarget, type CredentialTarget } from '../credentials/target.js';
import { withRequestContext } from '../lib/request-context.js';
import { isDryRun } from '../utils/flags.js';
import type { AgentScanStart, AgentScanStatus } from './agent-scan-login.js';
import { LoginError, loginRecovery, serviceRecovery, type LoginRecovery } from './login-recovery.js';
import { timed, type LoginTimings } from './login-timings.js';
import { detectedAgent, renderQrText, useCompactQr } from './qr-text.js';
import { createScanChallenge, pollScanChallenge, redeemScanChallenge } from './scan-exchange.js';
import { activeStatelessOwner, clearStatelessOwner, lockSession, publish, recordStatelessOwner, sessionDir, storageError, type Receipt } from './scan-lock.js';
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
  scopeFile: string;
  scopeRevision: string;
  storeName?: string;
  fileExists?: boolean;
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

function currentFileSnapshotHash(file: string): string {
  const exists = !!fs.lstatSync(file, { throwIfNoEntry: false });
  const content = readConfigForUpdate(file);
  return hashValue([exists, content]);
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
    if (!stat?.isFile()) return undefined;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<StatelessSessionRecord>;
    if (!parsed || parsed.sessionId !== sessionId || typeof parsed.qrToken !== 'string' || typeof parsed.expiresAt !== 'number') {
      return undefined;
    }
    return parsed as StatelessSessionRecord;
  } catch {
    return undefined;
  }
}

function removeSessionRecord(dir: string, sessionId: string): void {
  fs.rmSync(sessionFilePath(dir, sessionId), removeOptions);
  clearStatelessOwner(dir, sessionId);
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
  try {
    const current = readCredentialScope(record.profile);
    if (current.key !== record.scopeKey || current.file !== record.scopeFile || current.revision !== record.scopeRevision) {
      return false;
    }
    if (record.fileHash !== undefined && currentFileSnapshotHash(record.scopeFile) !== record.fileHash) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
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

function retireIfStale(dir: string): void {
  const owner = activeStatelessOwner(dir);
  if (!owner) return;
  const targetDir = owner.dir;
  const record = readSessionRecord(targetDir, owner.sessionId);
  if (!record || Date.now() >= record.expiresAt) {
    if (record) {
      removeSessionRecord(targetDir, record.sessionId);
      publishStateless(targetDir, buildStatus(record, 'expired'));
    } else {
      clearStatelessOwner(targetDir, owner.sessionId);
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
    retireIfStale(dir);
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
    const compact = options.compact ?? (!!detectedAgent() && useCompactQr());
    const qrText = await timed(timings, 'qrRender', async () =>
      renderQrText(QRCode.create(challenge.qrContent, { errorCorrectionLevel: 'L' }).modules, 'chat', compact));

    const sessionId = randomUUID();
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
      scopeFile: scope.file,
      scopeRevision: scope.revision,
      storeName: target.store?.name,
      fileExists: target.fileExists,
      fileHash: fileSnapshotHash(target),
      fieldsHash: hashFields(fields),
      timings,
    };
    writeSessionRecord(dir, record);
    recordStatelessOwner(dir, sessionId, record.expiresAt);
    const receiptStatus = buildStatus(record, 'waiting_scan', { display: 'text_sent' });
    publishStateless(dir, receiptStatus);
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
  if (currentStatus.state === 'awaiting_confirmation') {
    return currentStatus;
  }
  const controller = new AbortController();
  try {
    const result = await pollScanChallenge(
      { qrContent: '', qrToken: record.qrToken, expiresAt: record.expiresAt, pollMs: record.pollMs },
      controller.signal,
    );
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

export async function controlStatelessScan(
  dir: string,
  receipt: Receipt,
  action: 'status' | 'confirm' | 'cancel' | 'show' | TextStyle,
  id?: string,
  includeTimings = false,
  offlineOnly = false,
): Promise<(AgentScanStatus & { display?: 'text_sent'; qrText?: string })> {
  if ('owner' in receipt.status) throw new Error(inactive);
  const initial = receipt.status as AgentScanStatus & { display?: 'text_sent' };
  if (id !== undefined && initial.sessionId !== id) throw new Error(inactive);
  const sessionId = initial.sessionId;
  const finish = <T extends AgentScanStatus & { display?: 'text_sent'; qrText?: string }>(value: T): T => {
    if (!includeTimings) delete value.timings;
    return value;
  };

  if (action === 'show') {
    throw new Error('Cannot reopen this QR. Check auth qr --status.');
  }
  const unlock = lockSession(dir, () => {}, true);
  try {
    const record = readSessionRecord(dir, sessionId);
    if (!record) {
      if (action === 'status' && !running.has(initial.state)) return finish({ ...initial });
      if (running.has(initial.state)) {
        const expired = { ...initial, state: 'expired' as const, display: undefined, message: 'The QR login expired. Start a new login.' };
        clearStatelessOwner(dir, sessionId);
        publishStateless(dir, expired);
        if (action === 'status') return finish(expired);
      }
      throw new Error(inactive);
    }

    if (action === 'cancel') {
      removeSessionRecord(dir, sessionId);
      const cancelled = buildStatus(record, 'cancelled');
      publishStateless(dir, cancelled);
      return finish(cancelled);
    }

    if (offlineOnly && action === 'status') {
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
      return finish({ ...initial });
    }

    const current = await refreshStateless(dir, initial, record);
    if (action === 'status') return finish(current);

    if (action === 'ascii' || action === 'compact') {
      if (current.state !== 'waiting_scan' || !record.qrContent || Date.now() >= record.expiresAt) {
        throw new Error('Only a live, unscanned QR can be shown.');
      }
      if (process.env.SWITCHBOT_TOKEN && process.env.SWITCHBOT_SECRET) {
        throw new Error('Remove SWITCHBOT_TOKEN and SWITCHBOT_SECRET before confirming; they override the selected destination.');
      }
      try {
        await assertTargetMatches(record);
      } catch {
        removeSessionRecord(dir, sessionId);
        publishStateless(dir, buildStatus(record, 'changed'));
        throw new Error('Only a live, unscanned QR can be shown.');
      }
      const qrText = renderQrText(
        QRCode.create(record.qrContent, { errorCorrectionLevel: 'L' }).modules,
        'chat',
        action === 'compact',
      );
      return finish({ ...current, qrText });
    }

    // action === 'confirm'
    if (process.env.SWITCHBOT_TOKEN && process.env.SWITCHBOT_SECRET) {
      throw new Error('Remove SWITCHBOT_TOKEN and SWITCHBOT_SECRET before confirming; they override the selected destination.');
    }
    if (current.state !== 'awaiting_confirmation' || !record.authCode) {
      throw new Error('No sign-in is awaiting confirmation. Check the session status first.');
    }
    if (Date.now() >= record.expiresAt) {
      removeSessionRecord(dir, sessionId);
      const expired = buildStatus(record, 'expired');
      publishStateless(dir, expired);
      return finish(expired);
    }

    const timings = record.timings;
    if (timings && record.approvedAt !== undefined) {
      timings.confirmationWaitMs = Math.round(Date.now() - record.approvedAt);
    }
    const controller = new AbortController();
    try {
      const target = await assertTargetMatches(record);
      const credentials = await timed(timings, 'exchange', () => redeemScanChallenge(record.authCode!, controller.signal));
      const check = await timed(timings, 'credentialVerify', () => verifyCredentials(credentials));
      if (!check.ok) {
        throw new LoginError(`Credential verification failed: ${check.reason}`, check.recovery ?? serviceRecovery('verify'));
      }
      const saved = await withRequestContext({ profile: record.profile }, () =>
        timed(timings, 'credentialSave', () => saveCredentialTarget(target, credentials)));
      const backend = target.store?.name ?? 'file';
      removeSessionRecord(dir, sessionId);
      const connected = buildStatus(record, 'connected', { backend });
      publishStateless(dir, connected, saved.revision);
      return finish(connected);
    } catch (error) {
      removeSessionRecord(dir, sessionId);
      const recovery = loginRecovery(error);
      if (error instanceof CredentialSyncError) {
        const unsynced = buildStatus(record, 'saved_unsynced', { message: error.message, recovery });
        publishStateless(dir, unsynced);
        return finish(unsynced);
      }
      if (error instanceof CredentialMutationUncertainError) {
        const uncertain = buildStatus(record, 'verification_required', { message: error.message, recovery });
        publishStateless(dir, uncertain);
        return finish(uncertain);
      }
      const failed = buildStatus(record, 'failed', {
        message: error instanceof Error && error instanceof CredentialScopeChangedError ? error.message : undefined,
        recovery,
      });
      publishStateless(dir, failed);
      return finish(failed);
    }
  } finally {
    unlock();
  }
}

export function hasActiveStatelessSession(): boolean {
  const scope = credentialDestination();
  const dir = sessionDir();
  const owner = activeStatelessOwner(dir);
  if (!owner) return false;
  const record = readSessionRecord(owner.dir, owner.sessionId);
  return !!record && Date.now() < record.expiresAt && scope.file === record.scopeFile && isDisplayUnchanged(record);
}
