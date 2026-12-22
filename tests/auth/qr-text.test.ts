import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import QRCode from 'qrcode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { detectedAgent, preferTextQr, renderQrText, useCompactQr } from '../../src/auth/qr-text.js';
import { crossNsStaleMs, currentPidNamespace, isProcessAlive, isWorkerDead, type Receipt } from '../../src/auth/scan-lock.js';
import { agentInstructions, agentLoginFlow, agentQrMode, cliSignInHint, mcpSignInHint } from '../../src/install/auth-hint.js';

const RESET_VARS = [
  'CODEX_THREAD_ID', 'CODEX_CI', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT',
  'GEMINI_CLI', 'OPENCODE', 'CURSOR_AGENT', 'ANTIGRAVITY_AGENT',
  'WT_SESSION', 'WSL_DISTRO_NAME', 'WSL_INTEROP', 'TERM_PROGRAM', 'TERM',
  'KITTY_WINDOW_ID', 'WEZTERM_EXECUTABLE', 'WEZTERM_VERSION',
  'SSH_TTY', 'SSH_CLIENT', 'SSH_CONNECTION', 'MOSH_IP',
  'TMUX', 'TMUX_PANE', 'STY', 'ZELLIJ', 'ZELLIJ_SESSION_NAME',
  'DISPLAY', 'WAYLAND_DISPLAY', 'SWITCHBOT_QR_COMPACT', 'SWITCHBOT_QR_MODE',
] as const;

describe('qr-text and agent mode detection', () => {
  const realPlatform = process.platform;

  beforeEach(() => {
    for (const key of RESET_VARS) vi.stubEnv(key, '');
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true });
    vi.unstubAllEnvs();
  });

  it('detects supported terminal agents without matching user preference flags', () => {
    expect(detectedAgent()).toBeUndefined();

    vi.stubEnv('CLAUDE_CODE_DISABLE_1M_CONTEXT', '1');
    expect(detectedAgent()).toBeUndefined();

    const cases: Array<[string, string, ReturnType<typeof detectedAgent>]> = [
      ['CODEX_THREAD_ID', 'thread-1', 'codex'],
      ['CODEX_CI', '1', 'codex'],
      ['CLAUDECODE', '1', 'claude-code'],
      ['CLAUDE_CODE_ENTRYPOINT', 'cli', 'claude-code'],
      ['GEMINI_CLI', '1', 'gemini'],
      ['OPENCODE', '1', 'opencode'],
      ['CURSOR_AGENT', '1', 'cursor'],
      ['ANTIGRAVITY_AGENT', '1', 'antigravity'],
    ];

    for (const [envVar, value, expected] of cases) {
      for (const key of RESET_VARS) vi.stubEnv(key, '');
      vi.stubEnv(envVar, value);
      expect(detectedAgent()).toBe(expected);
    }
  });

  it('prefers text QR on native Windows even outside Windows Terminal unless Kitty graphics exist', () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    vi.stubEnv('TERM_PROGRAM', 'vscode');
    expect(preferTextQr()).toBe(true);

    vi.stubEnv('CODEX_THREAD_ID', 'win-thread');
    expect(agentQrMode('auto')).toBe('text');
    expect(agentLoginFlow.start).toEqual(['auth', 'login', '--agent', '--format', 'markdown']);
    expect(agentQrMode('agent-json')).toBe('text');

    vi.stubEnv('KITTY_WINDOW_ID', '1');
    expect(preferTextQr()).toBe(false);
    expect(agentQrMode('auto')).toBe('image');
    expect(agentQrMode('agent-json')).toBe('image');
  });

  it('prefers text QR on WSL, Windows Terminal, and headless Linux, while honoring SWITCHBOT_QR_MODE overrides', () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    vi.stubEnv('TERM', 'xterm-256color');
    // Headless Linux (no DISPLAY/WAYLAND_DISPLAY) defaults to text.
    expect(preferTextQr()).toBe(true);

    vi.stubEnv('DISPLAY', ':0');
    expect(preferTextQr()).toBe(false);

    vi.stubEnv('SWITCHBOT_QR_MODE', '  TEXT ');
    expect(preferTextQr()).toBe(true);

    vi.stubEnv('SWITCHBOT_QR_MODE', '');
    vi.stubEnv('WSL_DISTRO_NAME', 'Ubuntu');
    expect(preferTextQr()).toBe(true);

    vi.stubEnv('WSL_DISTRO_NAME', '');
    vi.stubEnv('WT_SESSION', 'wt-guid');
    expect(preferTextQr()).toBe(true);

    vi.stubEnv('SWITCHBOT_QR_MODE', ' Image ');
    expect(preferTextQr()).toBe(false);

    vi.stubEnv('SWITCHBOT_QR_MODE', '');
    vi.stubEnv('WEZTERM_VERSION', '20250101');
    expect(preferTextQr()).toBe(false);
  });

  it('defaults to standard half blocks on Windows Terminal and WSL unless SWITCHBOT_QR_COMPACT=1', () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    vi.stubEnv('WT_SESSION', 'wt-guid');
    vi.stubEnv('WSL_DISTRO_NAME', 'Ubuntu');
    vi.stubEnv('CODEX_THREAD_ID', 'wsl-thread');

    expect(useCompactQr()).toBe(false);

    vi.stubEnv('SWITCHBOT_QR_COMPACT', '1');
    expect(useCompactQr()).toBe(true);

    vi.stubEnv('TMUX', '/tmp/tmux');
    expect(useCompactQr()).toBe(false);

    vi.stubEnv('TMUX', '');
    vi.stubEnv('SSH_CONNECTION', '1.2.3.4 22');
    expect(useCompactQr()).toBe(false);
  });

  it('routes non-Codex terminal agents to text QR for both auto and agent-json requests', () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    for (const [envVar, value] of [
      ['CLAUDECODE', '1'],
      ['GEMINI_CLI', '1'],
      ['OPENCODE', '1'],
      ['CURSOR_AGENT', '1'],
      ['ANTIGRAVITY_AGENT', '1'],
    ] as const) {
      for (const key of RESET_VARS) vi.stubEnv(key, '');
      vi.stubEnv(envVar, value);
      expect(agentQrMode('auto')).toBe('text');
      expect(agentQrMode('agent-json')).toBe('text');
      expect(agentLoginFlow.start).toEqual(['auth', 'login', '--agent', '--format', 'markdown']);
      expect(cliSignInHint('AUTH_REQUIRED')).toMatch(/non-destructive.*auth login --agent --format markdown|auth login --agent --format markdown.*non-destructive/);
      expect(mcpSignInHint()).toContain('auth login --agent --format markdown');
      expect(agentLoginFlow.redisplay).toContain('--show <sessionId> --ascii');
      expect(agentLoginFlow.redisplay).not.toContain('--show <sessionId> --browser');
      expect(agentInstructions('present_qr', 'text')).not.toContain('--show <sessionId> --browser');
    }
  });

  it('treats EPERM as alive (unknown) and only ESRCH as dead when checking worker PIDs', () => {
    const killSpy = vi.spyOn(process, 'kill');
    try {
      const eperm = Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
      killSpy.mockImplementationOnce(() => { throw eperm; });
      expect(isProcessAlive(424242)).toBe(true);

      const esrch = Object.assign(new Error('no such process'), { code: 'ESRCH' });
      killSpy.mockImplementationOnce(() => { throw esrch; });
      expect(isProcessAlive(424242)).toBe(false);

      const record: Receipt = {
        status: { owner: 'mcp', state: 'waiting_scan', message: 'Return to the original login to continue.' },
        workerPid: 424242,
        workerPidNs: currentPidNamespace(),
      };
      killSpy.mockImplementationOnce(() => { throw eperm; });
      expect(isWorkerDead(record)).toBe(false);

      killSpy.mockImplementationOnce(() => { throw esrch; });
      expect(isWorkerDead(record)).toBe(true);
    } finally {
      killSpy.mockRestore();
    }
  });

  it('does not treat a live lock holder in another PID namespace as dead until lock heartbeats expire', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'switchbot-lock-ns-'));
    try {
      const lockTarget = path.join(tmp, 'session');
      const lockDir = `${lockTarget}.lock`;
      fs.mkdirSync(lockDir, { mode: 0o700 });
      const now = Date.now();
      const record: Receipt = {
        status: { owner: 'terminal', state: 'waiting_scan', message: 'Return to the original login to continue.' },
        workerPid: 999_999_999,
        workerPidNs: currentPidNamespace() ? `${currentPidNamespace()}-other` : undefined,
      };
      if (process.platform === 'linux' && currentPidNamespace()) {
        // Fresh lock mtime in another PID namespace -> still alive (do not steal lock).
        expect(isWorkerDead(record, lockTarget, now)).toBe(false);
        // Stale lock mtime past crossNsStaleMs -> dead.
        expect(isWorkerDead(record, lockTarget, now + crossNsStaleMs + 1_000)).toBe(true);
        // Missing lock directory -> dead.
        fs.rmSync(lockDir, { recursive: true, force: true });
        expect(isWorkerDead(record, lockTarget, now)).toBe(true);
      } else {
        expect(isWorkerDead(record, lockTarget, now)).toBe(true);
      }
      // Stateless receipts are never reported as dead workers.
      expect(isWorkerDead({ ...record, stateless: true }, lockTarget, now + crossNsStaleMs + 10_000)).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('renders chat and terminal QR codes in both standard half-block and compact octant formats', () => {
    const { modules } = QRCode.create('https://example.test/scan/unit', { errorCorrectionLevel: 'L' });
    const chatHalf = renderQrText(modules, 'chat', false);
    const chatCompact = renderQrText(modules, 'chat', true);
    const termHalf = renderQrText(modules, 'terminal', false);
    const termCompact = renderQrText(modules, 'terminal', true);

    expect(chatHalf.split('\n').every(line => /^[█▀▄ ]+$/.test(line))).toBe(true);
    expect(chatCompact.split('\n').length).toBeLessThan(chatHalf.split('\n').length);
    expect(termHalf).toContain('\x1b[30;47m');
    expect(termHalf).toContain('\x1b[0m');
    expect(termCompact).toContain('\x1b[30;47m');
  });
});
