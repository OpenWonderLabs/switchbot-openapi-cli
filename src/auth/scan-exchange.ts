import { randomBytes, randomUUID } from 'node:crypto';
import axios from 'axios';
import { LoginError, serviceRecovery } from './login-recovery.js';
import { ACCOUNT_API_BASE, OAUTH_CALLBACK_PORT, OAUTH_CLIENT_ID, OAUTH_SCOPE, SCAN_SERVICE_ID } from './constants.js';
import { exchangeCodeForCredentials } from './token-exchange.js';
import { configPathHint, credentialCommand } from '../install/auth-hint.js';

const SCAN_PATH = '/account/api/v1/scanlogin';
const REDIRECT_URI = `http://127.0.0.1:${OAUTH_CALLBACK_PORT}/callback`;

export interface ScanChallenge {
  qrContent: string;
  qrToken: string;
  expiresAt: number;
  pollMs: number;
}

function pollInterval(seconds: unknown, fallback = 2_000): number {
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0
    ? Math.max(1_000, seconds * 1_000)
    : fallback;
}

async function request(
  path: string,
  signal: AbortSignal,
  options: { data?: Record<string, unknown>; params?: Record<string, string>; token?: string } = {},
): Promise<Record<string, unknown>> {
  const { data, params, token } = options;
  const stage = path.endsWith('/qrcode') ? 'challenge' : path.endsWith('/status') ? 'poll' : 'exchange';
  let network = false;
  try {
    const response = await axios.request<{ statusCode?: number; body?: Record<string, unknown> }>({
      url: `${ACCOUNT_API_BASE}${path}`,
      method: data ? 'POST' : 'GET', data, params, signal,
      headers: token ? { Authorization: token } : undefined,
      maxRedirects: 0, timeout: 12_000,
    });
    if (response.data?.statusCode === 100 && response.data.body) return response.data.body;
  } catch (err) {
    network = axios.isAxiosError(err) && !err.response;
    // Axios errors can include authentication headers, request bodies and query values.
  }
  throw new LoginError(`SwitchBot scan login request failed. ${configPathHint()}For browser sign-in use \`${credentialCommand()} auth login --method browser\` in a private terminal.`,
    serviceRecovery(stage, network));
}

export async function createScanChallenge(signal: AbortSignal): Promise<ScanChallenge> {
  const startedAt = Date.now();
  const body = await request(`${SCAN_PATH}/qrcode`, signal, { data: { serviceID: SCAN_SERVICE_ID } });
  const { qrContent, qrToken, expiresIn } = body;
  if (typeof qrContent !== 'string' || !qrContent || qrContent.length > 2_048 ||
      typeof qrToken !== 'string' || !qrToken ||
      typeof expiresIn !== 'number' || !Number.isInteger(expiresIn) || expiresIn <= 0 || expiresIn > 86_400) {
    throw new LoginError('SwitchBot returned an invalid QR login session.', serviceRecovery('challenge'));
  }
  return { qrContent, qrToken, expiresAt: startedAt + expiresIn * 1_000, pollMs: pollInterval(body.pollInterval) };
}

export async function pollScanChallenge(challenge: ScanChallenge, signal: AbortSignal) {
  const body = await request(`${SCAN_PATH}/status`, signal, { params: { qrToken: challenge.qrToken } });
  const pollMs = pollInterval(body.pollInterval, challenge.pollMs);
  switch (body.status) {
    case 1: return { state: 'waiting_scan', pollMs } as const;
    case 2: return { state: 'waiting_app', pollMs } as const;
    case 3:
      if (typeof body.authCode === 'string' && body.authCode) {
        return { state: 'awaiting_confirmation', authCode: body.authCode } as const;
      }
      break;
    case 4: case 6: case 7: return { state: 'expired' } as const;
    case 5: return { state: 'cancelled' } as const;
  }
  throw new LoginError('SwitchBot could not complete App scan confirmation.', serviceRecovery('poll'));
}

export async function redeemScanChallenge(authCode: string, signal: AbortSignal) {
  const account = await request(`${SCAN_PATH}/token`, signal, { data: { serviceID: SCAN_SERVICE_ID, authCode } });
  const token = account.accessToken ?? account.access_token;
  if (typeof token !== 'string' || !token) throw new LoginError('SwitchBot did not issue a scan login token.', serviceRecovery('exchange'));
  const merchant = await request('/merchant/v1/oauth/code', signal, {
    token,
    data: {
      clientId: OAUTH_CLIENT_ID,
      redirectUri: REDIRECT_URI,
      responseType: 'code',
      scope: OAUTH_SCOPE,
      state: randomBytes(32).toString('hex'),
      deviceId: randomUUID(),
      model: 'SwitchBot CLI',
      deviceName: 'SwitchBot CLI',
    },
  });
  if (typeof merchant.code !== 'string' || !merchant.code) throw new LoginError('SwitchBot did not issue an OpenAPI authorization code.', serviceRecovery('exchange'));
  signal.throwIfAborted();
  try {
    return await exchangeCodeForCredentials(merchant.code, REDIRECT_URI);
  } catch (error) {
    if (error instanceof LoginError) throw error;
    throw new LoginError('SwitchBot OpenAPI credential exchange failed.', serviceRecovery('exchange'));
  }
}
