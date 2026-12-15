import { launchLoginPage, qrLoginHint } from './login-launcher.js';
import { generateState } from './csrf.js';
import { bindCallbackServer } from './oauth-callback.js';
import { exchangeCodeForCredentials, type ExchangeResult } from './token-exchange.js';
import { SP_OAUTH_LOGIN_URL, OAUTH_CALLBACK_PORT, OAUTH_CLIENT_ID, OAUTH_SCOPE, LOGIN_TIMEOUT_MS } from './constants.js';

export interface BrowserLoginOptions {
  /** When true, print the login URL instead of opening the browser. */
  noOpen?: boolean;
  /** Override the default timeout in milliseconds. */
  timeoutMs?: number;
  /** Status message sink (defaults to console.log). */
  log?: (msg: string) => void;
}

/** Prepare an OAuth link and its one-shot callback without opening a browser. */
export async function prepareBrowserLogin(timeoutMs: number, successMessage?: string) {
  const state = generateState();
  const { port, wait, close } = await bindCallbackServer(state, timeoutMs, OAUTH_CALLBACK_PORT, successMessage);
  const redirectUri = `http://127.0.0.1:${port}/callback`;
  return { loginUrl: buildLoginUrl({ redirectUri, state }), redirectUri, wait, close };
}

/**
 * Browser-based login flow.
 *
 *   1. Bind a one-shot local callback server.
 *   2. Open sp.oauth.switchbot.net/login with client_id, redirect_uri, state.
 *   3. User logs in (email/password or social — all handled by the hosted page).
 *   4. Hosted page redirects back with code → exchange for credentials.
 */
export async function browserLogin(options: BrowserLoginOptions = {}): Promise<ExchangeResult> {
  const {
    noOpen = false,
    timeoutMs = LOGIN_TIMEOUT_MS,
    log = console.log,
  } = options;

  const { loginUrl, redirectUri, wait, close } = await prepareBrowserLogin(timeoutMs).catch(() => {
    throw new Error(`Could not bind OAuth callback port ${OAUTH_CALLBACK_PORT}. ${qrLoginHint('terminal')}`);
  });

  let waiting = true;
  if (noOpen) {
    log(`Open this URL in your browser to sign in:\n\n  ${loginUrl}\n`);
  } else {
    log('Opening SwitchBot login page in your browser…');
    await launchLoginPage(loginUrl, () => {
      if (!waiting) return;
      const isWsl = process.platform === 'linux' && process.env.WSL_DISTRO_NAME !== undefined;
      const hint = isWsl ? ' (WSL detected — open the URL in your Windows browser)' : '';
      log(`Could not open browser automatically${hint}. Open this URL in your browser to sign in:\n\n  ${loginUrl}\nOr cancel with Ctrl+C. ${qrLoginHint('terminal')}`);
    });
  }

  log('Waiting for browser login to complete…');
  const deadline = Date.now() + timeoutMs;
  const countdown = startCountdown(deadline);
  try {
    const { code } = await wait();
    waiting = false;
    countdown.stop();
    log('Exchanging authorization code for credentials…');
    return exchangeCodeForCredentials(code, redirectUri);
  } catch (err) {
    waiting = false;
    countdown.stop();
    close();
    throw err;
  }
}

function buildLoginUrl(params: { redirectUri: string; state: string }): string {
  const url = new URL(SP_OAUTH_LOGIN_URL);
  url.searchParams.set('client_id', OAUTH_CLIENT_ID);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', OAUTH_SCOPE);
  url.searchParams.set('redirect_uri', params.redirectUri);
  url.searchParams.set('state', params.state);
  return url.toString();
}

function startCountdown(deadline: number): { stop(): void } {
  if (!process.stderr.isTTY) return { stop() {} };

  const write = (s: string) => process.stderr.write(s);
  const tick = () => {
    const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
    write(`\r  ${remaining}s remaining…   `);
  };

  tick();
  const id = setInterval(tick, 1000);

  return {
    stop() {
      clearInterval(id);
      write('\r\x1b[K'); // erase countdown line
    },
  };
}
