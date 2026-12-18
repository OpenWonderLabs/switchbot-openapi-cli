import { prepareBrowserLogin } from './browser-login.js';
import type { ScanSession } from './scan-session.js';
import { LoginError, serviceRecovery } from './login-recovery.js';
import { exchangeCodeForCredentials } from './token-exchange.js';

const instructions = {
  agent: 'Return to your agent. Confirm that you signed in and want to save credentials to the selected destination.',
  page: 'Return to the original private sign-in page and confirm there to save your credentials.',
  terminal: 'Return to your terminal to finish signing in.',
};

/** Add a one-shot browser alternative without making QR login depend on loopback access. */
export async function attachScanOAuth(session: ScanSession, {
  returnTo = 'agent', onUnavailable,
}: {
  returnTo?: keyof typeof instructions;
  onUnavailable?: () => void;
} = {}): Promise<string | undefined> {
  const remaining = Date.parse(session.status().expiresAt) - Date.now();
  if (remaining <= 0) return;
  const login = await prepareBrowserLogin(remaining, instructions[returnTo]).catch(() => undefined);
  if (!login) return;

  // App approval and every terminal state settle this promise, even before confirmation.
  void session.waitForApproval().then(login.close);
  void login.wait().then(({ code }) => {
    // The session chooses the first approval; only confirmation may redeem the code.
    session.requestConfirmation(async () => {
      try {
        return await exchangeCodeForCredentials(code, login.redirectUri);
      } catch (error) {
        if (error instanceof LoginError) throw error;
        throw new LoginError('SwitchBot could not complete browser authorization. Please sign in again.', serviceRecovery('exchange'));
      }
    });
  }, () => {
    const { state } = session.status();
    if (state === 'waiting_scan' || state === 'waiting_app') onUnavailable?.();
  });
  return login.loginUrl;
}
