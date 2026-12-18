import { randomUUID } from 'node:crypto';
import QRCode from 'qrcode';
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
  verificationUrl?: string;
}

export type AgentScanLogin = Awaited<ReturnType<typeof startAgentScan>>;

export type DisplayState = 'open_requested' | 'page_requested' | 'unavailable';

export async function startAgentScan(options: ScanLoginOptions & { replacing: boolean },
  onDisplay?: (state: DisplayState) => void) {
  const sessionId = randomUUID();
  let recovery: LoginRecovery | undefined;
  let png: Buffer | undefined;
  let verificationUrl: string | undefined;
  const release = () => { png = undefined; verificationUrl = undefined; };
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
  const content = scan.takeQrContent();
  if (!content) throw new Error(scan.status().message);
  try {
    [verificationUrl, png] = await Promise.all([
      timed(options.timings, 'oauthPrepare', () => attachScanOAuth(scan, { onUnavailable: () => { verificationUrl = undefined; } })),
      timed(options.timings, 'qrRender', () => QRCode.toBuffer(content, { margin: 4, width: 600 })),
    ]);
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
    if (delivered || !png || result.state !== 'waiting_scan') return result;
    delivered = true;
    return present(result, png, output);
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
      if (!png || !await options.canRedisplay?.()) return undefined;
      const { state, expiresAt } = scan.status();
      if (state === 'waiting_scan' && Date.now() < Date.parse(expiresAt)) return png;
    } catch { /* A credential change in progress invalidates display. */ }
    return undefined;
  }
  return {
    sessionId, status, takePresentation, approved, close: scan.close, wait: scan.wait,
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
      await launchLoginPage(viewer.url, () => onDisplay('unavailable'));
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
