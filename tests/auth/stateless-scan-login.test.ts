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
  publish,
  sessionDir,
  type Receipt,
} from '../../src/auth/scan-lock.js';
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
