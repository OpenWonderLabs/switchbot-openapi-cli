import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const exchangeMocks = vi.hoisted(() => ({
  createScanChallenge: vi.fn(),
  pollScanChallenge: vi.fn(),
  redeemScanChallenge: vi.fn(),
  verifyCredentials: vi.fn(),
  configPath: '' as string | undefined,
  dryRun: false,
}));

vi.mock('../../src/auth/scan-exchange.js', () => ({
  createScanChallenge: exchangeMocks.createScanChallenge,
  pollScanChallenge: exchangeMocks.pollScanChallenge,
  redeemScanChallenge: exchangeMocks.redeemScanChallenge,
}));

vi.mock('../../src/auth/verify.js', () => ({
  verifyCredentials: exchangeMocks.verifyCredentials,
}));

vi.mock('../../src/utils/flags.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/utils/flags.js')>();
  return {
    ...original,
    getConfigPath: () => exchangeMocks.configPath,
    isDryRun: () => exchangeMocks.dryRun,
  };
});

import {
  activeStatelessStatus,
  controlStatelessScan,
  startStatelessTextScan,
} from '../../src/auth/stateless-scan-login.js';
import {
  activeStatelessOwner,
  claimLogin,
  lockSession,
  publish,
  sessionDir,
  type Receipt,
} from '../../src/auth/scan-lock.js';
import * as locks from '../../src/auth/scan-lock.js';
import { controlBackgroundScan, startBackgroundScan } from '../../src/auth/background-scan-login.js';
import * as targets from '../../src/credentials/target.js';
import { LoginError } from '../../src/auth/login-recovery.js';

function readReceipt(dir: string): Receipt {
  return JSON.parse(fs.readFileSync(path.join(dir, 'status.json'), 'utf8')) as Receipt;
}

describe('stateless text QR login (in-process)', () => {
  let tmpDir: string;
  let configFile: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'switchbot-stateless-unit-'));
    configFile = path.join(tmpDir, 'config.json');
    exchangeMocks.configPath = configFile;
    exchangeMocks.dryRun = false;
    vi.stubEnv('SWITCHBOT_TOKEN', '');
    vi.stubEnv('SWITCHBOT_SECRET', '');
    vi.stubEnv('CODEX_THREAD_ID', 'unit-thread');
    vi.stubEnv('WT_SESSION', 'wt-unit');
    vi.stubEnv('SWITCHBOT_QR_COMPACT', '');

    exchangeMocks.createScanChallenge.mockResolvedValue({
      qrContent: 'https://example.test/scan/unit',
      qrToken: 'unit-qr-token',
      expiresAt: Date.now() + 60_000,
      pollMs: 1_000,
    });
    exchangeMocks.pollScanChallenge.mockResolvedValue({ state: 'waiting_scan', pollMs: 1_000 });
    exchangeMocks.redeemScanChallenge.mockResolvedValue({
      token: 'saved-token',
      secret: 'saved-secret',
    });
    exchangeMocks.verifyCredentials.mockResolvedValue({ ok: true });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    exchangeMocks.configPath = undefined;
    exchangeMocks.dryRun = false;
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('completes start -> waiting_app -> awaiting_confirmation -> confirm and cleans up session artifacts', async () => {
    const timings = {};
    const start = await startStatelessTextScan('default', { timings });
    expect(start.state).toBe('waiting_scan');
    expect(start.target).toBe('config');
    expect(start.qrText).toBeDefined();
    expect(activeStatelessStatus()).toEqual({ state: 'waiting_scan' });

    const dir = sessionDir();
    const ascii = await controlStatelessScan(dir, readReceipt(dir), 'ascii', start.sessionId);
    expect(ascii.qrText).toBe(start.qrText);

    const compact = await controlStatelessScan(dir, readReceipt(dir), 'compact', start.sessionId);
    expect(compact.qrText).toBeDefined();
    expect(compact.qrText!.split('\n').length).toBeLessThan(ascii.qrText!.split('\n').length);

    await expect(controlStatelessScan(dir, readReceipt(dir), 'show', start.sessionId))
      .rejects.toThrow(/Cannot reopen this QR/);

    exchangeMocks.pollScanChallenge.mockResolvedValueOnce({ state: 'waiting_app', pollMs: 1_000 });
    const waitingApp = await controlStatelessScan(dir, readReceipt(dir), 'status', start.sessionId);
    expect(waitingApp.state).toBe('waiting_app');
    expect(activeStatelessStatus()).toEqual({ state: 'waiting_app' });

    // Redisplay must be denied once scanned (keep mock returning waiting_app so scan-back reset is not triggered).
    exchangeMocks.pollScanChallenge.mockResolvedValueOnce({ state: 'waiting_app', pollMs: 1_000 });
    await expect(controlStatelessScan(dir, readReceipt(dir), 'ascii', start.sessionId))
      .rejects.toThrow(/Only a live, unscanned QR/);

    exchangeMocks.pollScanChallenge.mockResolvedValueOnce({ state: 'awaiting_confirmation', authCode: 'unit-auth-code' });
    const pending = await controlStatelessScan(dir, readReceipt(dir), 'status', start.sessionId);
    expect(pending.state).toBe('awaiting_confirmation');
    expect(pending.approvalMethod).toBe('app');

    const connected = await controlStatelessScan(dir, readReceipt(dir), 'confirm', start.sessionId, true);
    expect(connected.state).toBe('connected');
    expect(connected.backend).toBe('file');
    expect(connected.timings?.exchangeMs).toBeGreaterThanOrEqual(0);
    expect(JSON.parse(fs.readFileSync(configFile, 'utf8')).token).toBe('saved-token');
    expect(fs.existsSync(path.join(dir, `${start.sessionId}.session`))).toBe(false);
    expect(activeStatelessOwner()).toBeUndefined();
    expect(activeStatelessStatus()).toBeUndefined();
  });

  it('handles cancel, scan-back reset, poll errors, expiry, and interrupted connecting recovery', async () => {
    const start1 = await startStatelessTextScan('default');
    const dir = sessionDir();
    // Duplicate start while active must fail with AUTH_SESSION_ACTIVE.
    await expect(startStatelessTextScan('default')).rejects.toMatchObject({
      recovery: { reason: 'AUTH_SESSION_ACTIVE', action: 'check_session' },
    });
    const cancelled = await controlStatelessScan(dir, readReceipt(dir), 'cancel', start1.sessionId);
    expect(cancelled.state).toBe('cancelled');

    // Scan-back reset (waiting_app -> waiting_scan) expires the session.
    const start2 = await startStatelessTextScan('default');
    exchangeMocks.pollScanChallenge.mockResolvedValueOnce({ state: 'waiting_app', pollMs: 1_000 });
    await controlStatelessScan(dir, readReceipt(dir), 'status', start2.sessionId);
    exchangeMocks.pollScanChallenge.mockResolvedValueOnce({ state: 'waiting_scan', pollMs: 1_000 });
    const reset = await controlStatelessScan(dir, readReceipt(dir), 'status', start2.sessionId);
    expect(reset.state).toBe('expired');
    expect(reset.message).toContain('scan was reset');

    // Poll throwing an error transitions to failed cleanly.
    const start3 = await startStatelessTextScan('default');
    exchangeMocks.pollScanChallenge.mockRejectedValueOnce(new LoginError('upstream failed', { reason: 'AUTH_NETWORK_ERROR', action: 'check_network' }));
    const failed = await controlStatelessScan(dir, readReceipt(dir), 'status', start3.sessionId);
    expect(failed.state).toBe('failed');
    expect(failed.recovery?.reason).toBe('AUTH_NETWORK_ERROR');

    // Interrupted connecting receipt recovers to failed without re-polling qrToken.
    const start4 = await startStatelessTextScan('default');
    const connectingReceipt = readReceipt(dir);
    (connectingReceipt.status as { state: string }).state = 'connecting';
    publish(dir, connectingReceipt);
    const interrupted = await controlStatelessScan(dir, readReceipt(dir), 'status', start4.sessionId);
    expect(interrupted.state).toBe('failed');
    expect(interrupted.message).toContain('interrupted');
  });

  it('keeps offline and dry-run status checks strictly read-only and retires changed targets on new start', async () => {
    const start = await startStatelessTextScan('default');
    const dir = sessionDir();
    const sessionFile = path.join(dir, `${start.sessionId}.session`);

    fs.writeFileSync(configFile, JSON.stringify({ token: 'ext', secret: 'ext' }));
    const offline = await controlStatelessScan(dir, readReceipt(dir), 'status', start.sessionId, false, true);
    expect(offline.state).toBe('changed');
    expect(fs.existsSync(sessionFile)).toBe(true);

    exchangeMocks.dryRun = true;
    const dry = await controlStatelessScan(dir, readReceipt(dir), 'status', start.sessionId);
    expect(dry.state).toBe('changed');
    expect(fs.existsSync(sessionFile)).toBe(true);
    exchangeMocks.dryRun = false;

    // Starting a new login retires the externally-changed session automatically.
    const next = await startStatelessTextScan('default');
    expect(next.sessionId).not.toBe(start.sessionId);
    expect(next.replacing).toBe(true);
    await controlStatelessScan(dir, readReceipt(dir), 'cancel', next.sessionId);
  });

  it('guards dry-run/env starts, rejects invalid confirm states, handles verify failure, and preserves committed state on EBUSY', async () => {
    exchangeMocks.dryRun = true;
    await expect(startStatelessTextScan('default')).rejects.toThrow(/--dry-run/);
    exchangeMocks.dryRun = false;

    vi.stubEnv('SWITCHBOT_TOKEN', 'env-t');
    vi.stubEnv('SWITCHBOT_SECRET', 'env-s');
    await expect(startStatelessTextScan('default')).rejects.toThrow(/Remove SWITCHBOT_TOKEN/);
    vi.stubEnv('SWITCHBOT_TOKEN', '');
    vi.stubEnv('SWITCHBOT_SECRET', '');

    const start = await startStatelessTextScan('default');
    const dir = sessionDir();
    await expect(controlStatelessScan(dir, readReceipt(dir), 'confirm', start.sessionId))
      .rejects.toThrow(/No sign-in is awaiting confirmation/);

    // Verify failure transitions to failed without saving credentials.
    exchangeMocks.pollScanChallenge.mockResolvedValueOnce({ state: 'awaiting_confirmation', authCode: 'bad-code' });
    await controlStatelessScan(dir, readReceipt(dir), 'status', start.sessionId);
    exchangeMocks.verifyCredentials.mockResolvedValueOnce({ ok: false, reason: 'unauthorized' });
    const verifyFailed = await controlStatelessScan(dir, readReceipt(dir), 'confirm', start.sessionId);
    expect(verifyFailed.state).toBe('failed');
    expect(fs.existsSync(configFile)).toBe(false);

    // Post-commit EBUSY on status.json still returns connected and keeps saved credentials.
    const start2 = await startStatelessTextScan('default');
    exchangeMocks.pollScanChallenge.mockResolvedValueOnce({ state: 'awaiting_confirmation', authCode: 'good-code' });
    await controlStatelessScan(dir, readReceipt(dir), 'status', start2.sessionId);
    const realRename = fs.renameSync;
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to).endsWith('status.json') && fs.existsSync(configFile)) {
        throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      }
      return realRename(from, to);
    });
    try {
      const done = await controlStatelessScan(dir, readReceipt(dir), 'confirm', start2.sessionId);
      expect(done.state).toBe('connected');
      expect(JSON.parse(fs.readFileSync(configFile, 'utf8')).token).toBe('saved-token');
    } finally {
      renameSpy.mockRestore();
    }
  });

  it('rejects premature confirm in waiting_scan and waiting_app even when remote approval is ready', async () => {
    const existing = JSON.stringify({ token: 'keep-token', secret: 'keep-secret' });
    fs.writeFileSync(configFile, existing);

    const start = await startStatelessTextScan('default');
    const dir = sessionDir();
    // Remote server already has approval ready (even with a delayed response).
    exchangeMocks.pollScanChallenge.mockImplementation(async () => ({
      state: 'awaiting_confirmation' as const,
      authCode: 'delayed-auth-code',
    }));

    // 1. Premature confirm while waiting_scan must fail without polling or writing.
    await expect(controlStatelessScan(dir, readReceipt(dir), 'confirm', start.sessionId))
      .rejects.toThrow(/No sign-in is awaiting confirmation/);
    expect(exchangeMocks.pollScanChallenge).not.toHaveBeenCalled();
    expect(fs.readFileSync(configFile, 'utf8')).toBe(existing);

    // 2. Move to waiting_app; premature confirm must still fail without polling or writing.
    exchangeMocks.pollScanChallenge.mockResolvedValueOnce({ state: 'waiting_app', pollMs: 1_000 });
    const appState = await controlStatelessScan(dir, readReceipt(dir), 'status', start.sessionId);
    expect(appState.state).toBe('waiting_app');
    exchangeMocks.pollScanChallenge.mockClear();
    await expect(controlStatelessScan(dir, readReceipt(dir), 'confirm', start.sessionId))
      .rejects.toThrow(/No sign-in is awaiting confirmation/);
    expect(exchangeMocks.pollScanChallenge).not.toHaveBeenCalled();
    expect(fs.readFileSync(configFile, 'utf8')).toBe(existing);

    // 3. Explicit --status observes awaiting_confirmation, then second --confirm succeeds.
    const pending = await controlStatelessScan(dir, readReceipt(dir), 'status', start.sessionId);
    expect(pending.state).toBe('awaiting_confirmation');
    expect(fs.readFileSync(configFile, 'utf8')).toBe(existing);

    const done = await controlStatelessScan(dir, readReceipt(dir), 'confirm', start.sessionId);
    expect(done.state).toBe('connected');
    expect(JSON.parse(fs.readFileSync(configFile, 'utf8')).token).toBe('saved-token');
  });

  async function pendingLogin() {
    const { sessionId } = await startStatelessTextScan('default');
    const dir = sessionDir();
    exchangeMocks.pollScanChallenge.mockResolvedValueOnce({ state: 'awaiting_confirmation', authCode: 'fixture' });
    await controlStatelessScan(dir, readReceipt(dir), 'status', sessionId);
    const receipt = readReceipt(dir);
    return { dir, sessionId, receipt, confirm: () => controlStatelessScan(dir, receipt, 'confirm', sessionId) };
  }

  it.each(['waiting_scan', 'waiting_app'])('discards consent received in %s while a poll owns the lock', async state => {
    const original = JSON.stringify({ token: 'original', secret: 'fixture' });
    fs.writeFileSync(configFile, original);
    const { sessionId } = await startStatelessTextScan('default');
    const dir = sessionDir();
    const control = (action: 'status' | 'confirm') => controlStatelessScan(dir, readReceipt(dir), action, sessionId);
    if (state === 'waiting_app') {
      exchangeMocks.pollScanChallenge.mockResolvedValueOnce({ state });
      await control('status');
    }
    let approve!: () => void;
    const gate = new Promise<void>(resolve => { approve = resolve; });
    exchangeMocks.pollScanChallenge.mockImplementationOnce(async () => {
      await gate;
      return { state: 'awaiting_confirmation', authCode: 'fixture' };
    });
    const poll = control('status');
    expect(readReceipt(dir).status.state).toBe(state);
    const early = control('confirm').catch(error => error.message);
    const immediate = await Promise.race([early, Promise.resolve().then(() => 'queued')]);
    approve();
    expect((await poll).state).toBe('awaiting_confirmation');
    expect(await early).toMatch(/No sign-in is awaiting/);
    expect(immediate).toMatch(/No sign-in is awaiting/);
    expect(exchangeMocks.redeemScanChallenge).not.toHaveBeenCalled();
    expect(fs.readFileSync(configFile, 'utf8')).toBe(original);
    expect((await control('confirm')).state).toBe('connected');
    expect(exchangeMocks.redeemScanChallenge).toHaveBeenCalledTimes(1);
  });

  it('commits only once when another valid confirmation is queued', async () => {
    const { confirm, dir } = await pendingLogin();
    const save = vi.spyOn(targets, 'saveCredentialTarget');
    const first = confirm();
    const second = confirm();
    expect((await first).state).toBe('connected');
    await expect(second).rejects.toThrow(/No matching/);
    expect(exchangeMocks.redeemScanChallenge).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledTimes(1);
    expect(readReceipt(dir).status.state).toBe('connected');
  });

  it.each(['cancelled', 'expired', 'changed'])('rechecks %s after waiting for the session lock', async state => {
    const { dir, confirm, receipt } = await pendingLogin();
    const unlock = lockSession(dir, () => {}, true);
    const result = confirm();
    try {
      if (state === 'cancelled') publish(dir, { status: { ...receipt.status, state } });
      if (state === 'expired') vi.spyOn(Date, 'now').mockReturnValue(activeStatelessOwner()!.expiresAt);
      if (state === 'changed') fs.writeFileSync(configFile, '{}');
    } finally { unlock(); }
    if (state === 'cancelled') await expect(result).rejects.toThrow(/No matching/);
    else expect((await result).state).toBe(state);
    expect(readReceipt(dir).status.state).toBe(state);
    expect(exchangeMocks.redeemScanChallenge).not.toHaveBeenCalled();
    expect(fs.existsSync(configFile) ? fs.readFileSync(configFile, 'utf8') : '').toBe(state === 'changed' ? '{}' : '');
  });

  it.each(['exchange', 'verify', 'commit'])('expires during %s without committing', async stage => {
    const { confirm, dir } = await pendingLogin();
    const deadline = activeStatelessOwner()!.expiresAt;
    const expire = () => { vi.spyOn(Date, 'now').mockReturnValue(deadline); };
    if (stage === 'exchange') exchangeMocks.redeemScanChallenge.mockImplementationOnce(async () => {
      expire();
      return { token: 'dummy', secret: 'fixture' };
    });
    if (stage === 'verify') exchangeMocks.verifyCredentials.mockImplementationOnce(async () => {
      expire();
      return { ok: true };
    });
    if (stage === 'commit') {
      const save = targets.saveCredentialTarget;
      vi.spyOn(targets, 'saveCredentialTarget').mockImplementationOnce((target, credentials, begin) =>
        save(target, credentials, () => { expire(); begin?.(); }));
    }
    expect((await confirm()).state).toBe('expired');
    expect(readReceipt(dir).status.state).toBe('expired');
    if (stage === 'exchange') expect(exchangeMocks.verifyCredentials).not.toHaveBeenCalled();
    expect(fs.existsSync(configFile)).toBe(false);
  });

  it.each(['exchange', 'verify'])('preserves a changed target during %s', async stage => {
    const { confirm } = await pendingLogin();
    const changed = JSON.stringify({ token: 'other', secret: 'fixture' });
    if (stage === 'exchange') exchangeMocks.redeemScanChallenge.mockImplementationOnce(async () => {
      fs.writeFileSync(configFile, changed);
      return { token: 'dummy', secret: 'fixture' };
    });
    else exchangeMocks.verifyCredentials.mockImplementationOnce(async () => {
      fs.writeFileSync(configFile, changed);
      return { ok: true };
    });
    expect((await confirm()).state).toBe('failed');
    expect(fs.readFileSync(configFile, 'utf8')).toBe(changed);
    if (stage === 'exchange') expect(exchangeMocks.verifyCredentials).not.toHaveBeenCalled();
  });

  it('leaves a superseding cancellation intact when verification returns', async () => {
    const { dir, confirm, receipt } = await pendingLogin();
    exchangeMocks.verifyCredentials.mockImplementationOnce(async () => {
      publish(dir, { status: { ...receipt.status, state: 'cancelled' } });
      return { ok: true };
    });
    await expect(confirm()).rejects.toThrow(/No matching/);
    expect(readReceipt(dir).status.state).toBe('cancelled');
    expect(fs.existsSync(configFile)).toBe(false);
  });

  it('stops before saving when the session lock reports lost ownership', async () => {
    const { confirm } = await pendingLogin();
    const acquire = locks.lockSession;
    let loseLock!: () => void;
    vi.spyOn(locks, 'lockSession').mockImplementationOnce((dir, compromised, allowStateless) => {
      loseLock = compromised;
      return acquire(dir, compromised, allowStateless);
    });
    exchangeMocks.verifyCredentials.mockImplementationOnce(async () => {
      loseLock();
      return { ok: true };
    });
    await expect(confirm()).rejects.toThrow(/No matching/);
    expect(fs.existsSync(configFile)).toBe(false);
  });

  it.each(['before', 'during'])('returns the alias worker when a ticket disappears %s lock acquisition', async when => {
    const { sessionId } = await startStatelessTextScan('default');
    const dir = sessionDir();
    const receipt = readReceipt(dir);
    const alias = path.join(tmpDir, 'alias');
    const switchToWorker = () => {
      fs.unlinkSync(path.join(dir, sessionId + '.session'));
      fs.mkdirSync(alias);
      fs.mkdirSync(alias + '.lock');
      publish(alias, { status: { ...receipt.status, sessionId: 'private-worker-id' }, workerPid: process.pid });
    };
    vi.spyOn(locks, 'aliasSessionDirs').mockReturnValue([alias]);
    const unlock = lockSession(dir, () => {}, true);
    const acquire = vi.spyOn(locks, 'lockSession');
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      if (when === 'before') switchToWorker();
      const queued = controlBackgroundScan('status');
      if (when === 'during') switchToWorker();
      clock.mockReturnValue(now + 1_501);
      const result = await queued;
      if (when === 'before') expect(acquire).not.toHaveBeenCalled();
      else expect(acquire).toHaveBeenCalled();
      expect(result).toMatchObject({ owner: 'cli', state: 'waiting_scan' });
      expect(result).not.toHaveProperty('sessionId');
      expect(readReceipt(dir)).toEqual(receipt);
    } finally { unlock(); }
  });

  it.each(['expired', 'missing', 'changed'])('rechecks %s text sessions on status lock timeout', async reason => {
    if (reason === 'expired') exchangeMocks.createScanChallenge.mockResolvedValueOnce({
      qrContent: 'https://example.test/scan/short', qrToken: 'fixture', expiresAt: Date.now() + 2_000, pollMs: 1_000,
    });
    const { sessionId } = await startStatelessTextScan('default');
    const dir = sessionDir();
    const receipt = readReceipt(dir);
    const unlock = lockSession(dir, () => {}, true);
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const queued = controlStatelessScan(dir, receipt, 'status', sessionId);
      if (reason === 'missing') fs.unlinkSync(path.join(dir, sessionId + '.session'));
      if (reason === 'changed') fs.writeFileSync(configFile, '{}');
      clock.mockReturnValue(reason === 'expired' ? activeStatelessOwner()!.expiresAt : now + 1_501);
      expect(await queued).toMatchObject({ sessionId, state: reason === 'changed' ? 'changed' : 'expired' });
      expect(readReceipt(dir)).toEqual(receipt);
      expect(exchangeMocks.pollScanChallenge).not.toHaveBeenCalled();
    } finally { unlock(); }
  });

  it('times out without retaining a queued confirmation', async () => {
    const { dir, confirm } = await pendingLogin();
    const unlock = lockSession(dir, () => {}, true);
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const queued = confirm();
      clock.mockReturnValue(now + 1_501);
      await expect(queued).rejects.toMatchObject({ recovery: { reason: 'AUTH_SESSION_ACTIVE' } });
    } finally { unlock(); }
    expect(readReceipt(dir).status.state).toBe('awaiting_confirmation');
    expect(exchangeMocks.redeemScanChallenge).not.toHaveBeenCalled();
    expect(fs.existsSync(configFile)).toBe(false);
  });

  it('reports expiry in place without issuing another challenge or returning the old QR', async () => {
    const { sessionId } = await pendingLogin();
    vi.spyOn(Date, 'now').mockReturnValue(activeStatelessOwner()!.expiresAt);
    const result = await startBackgroundScan(vi.fn(), { mode: 'text', here: true });
    expect(result).toMatchObject({ state: 'expired', sessionId });
    expect(result?.qrText).toBeUndefined();
    expect(exchangeMocks.createScanChallenge).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(configFile)).toBe(false);
  });

  it('enforces post-await expiry deadlines on slow challenge creation, slow poll, and slow redisplay', async () => {
    let now = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      // 1. Slow createScanChallenge crossing expiresAt must not publish or return qrText.
      exchangeMocks.createScanChallenge.mockImplementationOnce(async () => {
        const expiresAt = now + 1_000;
        now += 1_300;
        return { qrContent: 'https://example.test/scan/slow', qrToken: 'slow-tok', expiresAt, pollMs: 1_000 };
      });
      await expect(startStatelessTextScan('default')).rejects.toThrow(/expired/i);
      expect(activeStatelessOwner()).toBeUndefined();

      // 2. Slow pollScanChallenge crossing expiresAt must return expired, never awaiting_confirmation.
      exchangeMocks.createScanChallenge.mockImplementationOnce(async () => ({
        qrContent: 'https://example.test/scan/slow-poll',
        qrToken: 'slow-poll-tok',
        expiresAt: now + 1_000,
        pollMs: 1_000,
      }));
      const start2 = await startStatelessTextScan('default');
      const dir = sessionDir();
      exchangeMocks.pollScanChallenge.mockImplementationOnce(async () => {
        now += 1_300;
        return { state: 'awaiting_confirmation' as const, authCode: 'late-code' };
      });
      const polled = await controlStatelessScan(dir, readReceipt(dir), 'status', start2.sessionId);
      expect(polled.state).toBe('expired');
      expect(fs.existsSync(path.join(dir, `${start2.sessionId}.session`))).toBe(false);

      // 3. Redisplay crossing expiresAt during async check must reject and clean up.
      exchangeMocks.createScanChallenge.mockImplementationOnce(async () => ({
        qrContent: 'https://example.test/scan/slow-show',
        qrToken: 'slow-show-tok',
        expiresAt: now + 1_000,
        pollMs: 1_000,
      }));
      const start3 = await startStatelessTextScan('default');
      exchangeMocks.pollScanChallenge.mockImplementationOnce(async () => {
        now += 1_100;
        return { state: 'waiting_scan' as const, pollMs: 1_000 };
      });
      await expect(controlStatelessScan(dir, readReceipt(dir), 'ascii', start3.sessionId))
        .rejects.toThrow(/Only a live, unscanned QR/);
      expect(readReceipt(dir).status.state).toBe('expired');
      expect(fs.existsSync(path.join(dir, `${start3.sessionId}.session`))).toBe(false);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('coordinates claimLogin mutual exclusion and releases receipts cleanly', () => {
    const claim = claimLogin('mcp', () => {});
    try {
      claim.report('waiting_scan');
      const dir = sessionDir();
      const receipt = readReceipt(dir);
      expect('owner' in receipt.status && receipt.status.owner).toBe('mcp');
      expect(() => claimLogin('terminal', () => {})).toThrow(/already active/);
    } finally {
      claim.release();
    }
    expect(fs.existsSync(path.join(sessionDir(), 'status.json'))).toBe(false);
  });
});
