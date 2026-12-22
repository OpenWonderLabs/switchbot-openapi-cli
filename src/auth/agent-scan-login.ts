import { randomUUID } from 'node:crypto';
import QRCode from 'qrcode';
import { detectedAgent, QUIET_ZONE, renderQrText, useCompactQr } from './qr-text.js';
import { loginRecovery, type LoginRecovery } from './login-recovery.js';
import { timed, type LoginTimings } from './login-timings.js';
import { startScanViewer } from './local-scan-login.js';
import { launchLoginPage } from './login-launcher.js';
import { attachScanOAuth } from './scan-oauth.js';
import { createScanSession, type LocalScanStatus, type ScanLoginOptions } from './scan-session.js';

export interface AgentScanStatus extends LocalScanStatus {
  recovery?: LoginRecovery;
  timings?: LoginTimings;
  sessionId: string;
  replacing: boolean;
}

export interface AgentScanStart extends AgentScanStatus {
  qrPng?: string;
  qrText?: string;
  file_path?: string;
  verificationUrl?: string;
}

export type AgentScanLogin = Awaited<ReturnType<typeof startAgentScan>>;

export type DisplayState = 'open_requested' | 'page_requested' | 'text_sent' | 'image_sent' | 'unavailable';

export async function startAgentScan(options: ScanLoginOptions & {
  replacing: boolean;
  chatQr?: 'text' | ((image: Buffer) => string);
  compact?: boolean;
}, onDisplay?: (state: DisplayState) => void) {
  const sessionId = randomUUID();
  let recovery: LoginRecovery | undefined;
  let content = '';
  let qrText: string | undefined;
  let qrFile: string | undefined;
  let png: Buffer | undefined;
  let verificationUrl: string | undefined;
  const release = () => { content = ''; qrText = undefined; qrFile = undefined; png = undefined; verificationUrl = undefined; };
  const scan = await createScanSession({
    ...options,
    onFailure(error) { recovery = loginRecovery(error); },
    onScanChange(scanned) {
      if (scanned) release();
      options.onScanChange?.(scanned);
    },
  });
  if (options.isDisplayCurrent) {
    const check = options.isDisplayCurrent;
    const monitor = setInterval(() => {
      if (scan.status().state !== 'waiting_scan') { clearInterval(monitor); return; }
      try { if (check()) return; } catch { /* An unreadable destination also invalidates the QR. */ }
      scan.invalidateDisplay();
    }, 750);
    monitor.unref();
    void scan.waitForApproval().then(() => clearInterval(monitor));
  }
  content = scan.takeQrContent();
  if (!content) throw new Error(scan.status().message);

  // Chat previews don't start OAuth. Keep the same challenge in memory for
  // an explicit --show until scanned, even if the terminal can't show PNGs.
  // Keep the modules distinguishable in small inline previews.
  const errorCorrectionLevel = 'L';
  const renderText = (compact: boolean) => renderQrText(QRCode.create(content, { errorCorrectionLevel }).modules, 'chat', compact);

  async function prepareImage() {
    const [url, image] = await Promise.all([
      timed(options.timings, 'oauthPrepare', () => attachScanOAuth(scan, { onUnavailable: () => { verificationUrl = undefined; } })),
      timed(options.timings, 'qrRender', () => QRCode.toBuffer(content, { margin: QUIET_ZONE, width: 600 })),
    ]);
    if (!content) return;
    // The CLI worker can also redisplay an explicitly saved PNG as text.
    // MCP only replays the image and no longer needs the original payload.
    if (!onDisplay) content = '';
    verificationUrl = url;
    png = image;
  }

  try {
    const chat = options.chatQr;
    if (chat) {
      await timed(options.timings, 'qrRender', async () => {
        if (typeof chat === 'function') {
          try {
            // qrcode floors (width / modules) * modules, which can lose a pixel.
            const width = 256 * (1 + Number.EPSILON);
            const image = await QRCode.toBuffer(content, { margin: QUIET_ZONE, width, errorCorrectionLevel });
            if (content && scan.status().state === 'waiting_scan') qrFile = chat(image);
          } catch { /* A failed private preview must not invalidate the challenge. */ }
        }
        if (content && !qrFile) qrText = renderText(options.compact ?? (!!detectedAgent() && useCompactQr()));
      });
    } else {
      await prepareImage();
    }
  } catch {
    scan.close();
    throw new Error('Could not prepare the private SwitchBot QR code.');
  }

  const destination = options.configPath ? 'the selected config file' : `profile "${options.profile}"`;
  const operation = options.replacing ? 'replace existing credentials' : 'save credentials';
  const status = (): AgentScanStatus => {
    const result = scan.status();
    let message = result.message;
    if (result.state === 'waiting_scan') {
      message = 'Scan with the SwitchBot App and confirm on your phone.';
    } else if (result.state === 'awaiting_confirmation') {
      const method = result.approvalMethod === 'browser' ? 'browser' : 'SwitchBot App';
      message = `Sign-in approved in the ${method}. Only confirm if you signed in yourself and want to ${operation} for ${destination}.`;
    } else if (result.state === 'failed') {
      // An agent reply or a receipt must not include upstream response bodies, paths or grants.
      message = recovery?.reason === 'AUTH_STORAGE_UNAVAILABLE'
        ? 'Sign-in failed. Check the credential store and its permissions before trying again.'
        : 'Sign-in failed. Check the account and network before starting a new login.';
    }
    if (options.credentialNotice && (result.state === 'waiting_scan' || result.state === 'awaiting_confirmation')) {
      message += ` ${options.credentialNotice}`;
    }
    return {
      ...result, sessionId, replacing: options.replacing, message,
      ...(recovery && { recovery }), ...(options.timings && { timings: options.timings }),
    };
  };

  let delivered = false;
  /** Repeated start and status calls never disclose another image. */
  function takePresentation(output?: (image: Buffer) => void): AgentScanStart {
    const result = status();
    if (delivered || result.state !== 'waiting_scan') return result;
    delivered = true;
    if (qrFile || qrText) {
      const start = qrFile ? { ...result, file_path: qrFile } : { ...result, qrText };
      qrFile = qrText = undefined;
      return start;
    }
    return png ? present(result, png, output) : result;
  }

  function present(result: AgentScanStatus, image: Buffer, output?: (image: Buffer) => void): AgentScanStart {
    const url = verificationUrl;
    output?.(image);
    const hint = url ? ' Or open the SwitchBot sign-in link on this machine.' : ' Browser sign-in is unavailable; use the QR code.';
    return {
      ...result, message: `${result.message}${hint} Return here after signing in to confirm whether to ${operation} for ${destination}. Do not forward this code or link.`,
      ...(!output && { qrPng: image.toString('base64') }), ...(url && { verificationUrl: url }),
    };
  }

  const approved = timed(options.timings, 'approvalWait', () => scan.waitForApproval());
  let approvedAt: number | undefined;
  void approved.then(ok => {
    release();
    if (ok && options.timings) approvedAt = performance.now();
  });

  // Only the CLI worker can reopen its own QR. The private viewer cannot
  // confirm, cancel, create another challenge or bind a second OAuth callback.
  let viewer: Awaited<ReturnType<typeof startScanViewer>>;
  async function currentImage() {
    try {
      if ((!png && !content) || !await options.canRedisplay?.()) return undefined;
      if (!png && content && scan.status().state === 'waiting_scan') await prepareImage();
      const { state, expiresAt } = scan.status();
      if (state === 'waiting_scan' && Date.now() < Date.parse(expiresAt)) return png;
    } catch { /* A credential change in progress invalidates display. */ }
    return undefined;
  }
  return {
    sessionId, status, takePresentation, approved, close: scan.close, wait: scan.wait,
    async replayText(compact: boolean) {
      if (!content || !await options.canRedisplay?.()) return;
      const { state, expiresAt } = scan.status();
      if (content && state === 'waiting_scan' && Date.now() < Date.parse(expiresAt)) return renderText(compact);
    },
    async replay(): Promise<AgentScanStart> {
      const image = await currentImage();
      if (!image) throw new Error('Only a live, unscanned QR for this destination can be shown.');
      return present(status(), image);
    },
    async show() {
      if (!onDisplay || !await currentImage()) return onDisplay?.('unavailable');
      viewer ??= await startScanViewer(scan, {
        image: currentImage, link: () => verificationUrl, viewed: () => onDisplay('page_requested'),
      }, options.configPath);
      if (!viewer || !png || scan.status().state !== 'waiting_scan') return onDisplay('unavailable');
      onDisplay('open_requested');
      await launchLoginPage(viewer.url, () => {
        if (!viewer?.viewed) onDisplay('unavailable');
      });
    },
    async confirm(): Promise<AgentScanStatus> {
      if (scan.status().state !== 'awaiting_confirmation') {
        throw new Error('No sign-in is awaiting confirmation. Check the session status first.');
      }
      if (options.timings && approvedAt !== undefined) {
        options.timings.confirmationWaitMs = Math.round(performance.now() - approvedAt);
      }
      await scan.confirm();
      return status();
    },
  };
}
