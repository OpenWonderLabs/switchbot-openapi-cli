import { randomUUID } from 'node:crypto';
import QRCode from 'qrcode';
import { attachScanOAuth } from './scan-oauth.js';
import { createScanSession, type LocalScanStatus, type ScanLoginOptions } from './scan-session.js';

export interface AgentScanStatus extends LocalScanStatus {
  sessionId: string;
  replacing: boolean;
}

export interface AgentScanStart extends AgentScanStatus {
  qrPng?: string;
  verificationUrl?: string;
}

export type AgentScanLogin = Awaited<ReturnType<typeof startAgentScan>>;

/** Only the initial, explicitly requested private presentation carries the image and URL. */
export async function startAgentScan(options: ScanLoginOptions & { replacing: boolean }) {
  const sessionId = randomUUID();
  const scan = await createScanSession(options);
  const content = scan.takeQrContent();
  if (!content) throw new Error(scan.status().message);
  let png: Buffer | undefined;
  let verificationUrl: string | undefined;
  try {
    verificationUrl = await attachScanOAuth(scan);
    png = await QRCode.toBuffer(content, { margin: 4, width: 600 });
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
      message = 'Sign-in failed. Check the account and network before starting a new login.';
    }
    return { ...result, sessionId, replacing: options.replacing, message };
  };

  function takePresentation(output?: (image: Buffer) => void): AgentScanStart {
    const result = status();
    if (!png || result.state !== 'waiting_scan') return result;
    const image = png;
    const url = verificationUrl;
    png = undefined;
    verificationUrl = undefined;
    output?.(image);
    const hint = url ? ' Or open the SwitchBot sign-in link on this machine.' : ' Browser sign-in is unavailable; use the QR code.';
    return {
      ...result, message: `${result.message}${hint} Return here after signing in to confirm whether to ${operation} for ${destination}. Do not forward this code or link.`,
      ...(!output && { qrPng: image.toString('base64') }), ...(url && { verificationUrl: url }),
    };
  }

  const approved = scan.waitForApproval();
  void approved.then(() => { png = undefined; verificationUrl = undefined; });
  return {
    sessionId, status, takePresentation, approved, close: scan.close, wait: scan.wait,
    async confirm(): Promise<AgentScanStatus> {
      if (scan.status().state !== 'awaiting_confirmation') {
        throw new Error('No sign-in is awaiting confirmation. Check the session status first.');
      }
      await scan.confirm();
      return status();
    },
  };
}
