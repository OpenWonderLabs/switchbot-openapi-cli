import axios from 'axios';
import { buildAuthHeaders } from '../auth.js';
import type { CredentialBundle } from '../credentials/keychain.js';
import { serviceRecovery, type LoginRecovery } from './login-recovery.js';

export type VerifyResult = { ok: true } | { ok: false; reason: string; recovery?: LoginRecovery };

export async function verifyCredentials(creds: CredentialBundle): Promise<VerifyResult> {
  try {
    const resp = await axios.get<{ statusCode: number }>(
      'https://api.switch-bot.com/v1.1/devices',
      { headers: buildAuthHeaders(creds.token, creds.secret), timeout: 10_000 },
    );
    if (resp.data?.statusCode === 100) return { ok: true };
    return { ok: false, reason: `API returned statusCode ${resp.data?.statusCode}` };
  } catch (err) {
    if (axios.isAxiosError(err)) {
      if (err.response?.status === 401) {
        return { ok: false, recovery: { reason: 'AUTH_INVALID', action: 'check_credentials', stage: 'verify' }, reason: 'API rejected the credentials (401). The decrypted token or secret may be wrong.' };
      }
      return { ok: false, reason: 'Could not verify credentials.', recovery: serviceRecovery('verify', !err.response) };
    }
    return { ok: false, reason: String(err) };
  }
}
