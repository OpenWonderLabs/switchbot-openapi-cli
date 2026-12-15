import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { escapeHtml, SECURITY_HEADERS } from './utils.js';
import { LOGIN_TIMEOUT_MS, OAUTH_CALLBACK_PORT } from './constants.js';

export interface CallbackResult {
  code: string;
}

export interface CallbackHandle {
  /** The loopback port the server is listening on. */
  port: number;
  /** Resolves with the OAuth code once the browser redirects here. */
  wait(): Promise<CallbackResult>;
  /** Immediately close the server and release the port. */
  close(): void;
}

function successHtml(message?: string): string {
  const heading = message ? 'Browser sign-in received' : 'Login successful';
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<title>SwitchBot CLI — ${heading}</title>
<style>body{font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;
height:100vh;margin:0;background:#f0fdf4}
.card{background:#fff;border-radius:12px;padding:40px 48px;text-align:center;
box-shadow:0 4px 24px rgba(0,0,0,.08)}
h1{color:#16a34a;margin:0 0 12px}p{color:#374151;margin:0}</style>
</head><body><div class="card">
<h1>${heading}</h1>
<p>${escapeHtml(message ?? 'You can close this tab and return to your terminal.')}</p>
</div></body></html>`;
}

function errorHtml(detail: string): string {
  const escaped = escapeHtml(detail);
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<title>SwitchBot CLI — Login failed</title>
<style>body{font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;
height:100vh;margin:0;background:#fef2f2}
.card{background:#fff;border-radius:12px;padding:40px 48px;text-align:center;
box-shadow:0 4px 24px rgba(0,0,0,.08)}
h1{color:#dc2626;margin:0 0 12px}p{color:#374151;margin:0;font-size:.9rem}</style>
</head><body><div class="card">
<h1>Login failed</h1>
<p>${escaped}</p>
</div></body></html>`;
}

export async function bindCallbackServer(
  expectedState: string,
  timeoutMs = LOGIN_TIMEOUT_MS,
  port = OAUTH_CALLBACK_PORT,
  successMessage?: string,
): Promise<CallbackHandle> {
  let resolveResult!: (r: CallbackResult) => void;
  let rejectResult!: (e: Error) => void;
  const resultPromise = new Promise<CallbackResult>((res, rej) => {
    resolveResult = res;
    rejectResult = rej;
  });

  let finished = false;
  let timer!: ReturnType<typeof setTimeout>;

  const shutdown = (err: Error) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    server.close();
    server.closeAllConnections();
    rejectResult(err);
  };

  const server = http.createServer((req, res) => {
    const path = req.url ?? '/';
    if (req.method !== 'GET' || (path !== '/callback' && !path.startsWith('/callback?'))) {
      res.writeHead(404, { 'Content-Type': 'text/plain', ...SECURITY_HEADERS });
      res.end('Not found');
      return;
    }

    const params = new URLSearchParams(path.slice('/callback'.length));
    const code = params.get('code');
    const state = params.get('state');
    const error = params.get('error');
    const errorDesc = params.get('error_description') ?? '';

    const finish = (statusCode: number, body: string, err?: Error) => {
      if (finished) return;
      finished = true;
      res.writeHead(statusCode, {
        ...SECURITY_HEADERS, 'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
      });
      // Release the one-shot port now, but let this response drain. `close`
      // also fires if the browser disconnects before the response finishes.
      server.close();
      res.once('close', () => server.closeAllConnections());
      res.end(body);
      clearTimeout(timer);
      if (err) rejectResult(err); else resolveResult({ code: code! });
    };

    if (error) {
      finish(400, errorHtml(`${error}${errorDesc ? ': ' + errorDesc : ''}`),
        new Error(`OAuth error: ${error}${errorDesc ? ' — ' + errorDesc : ''}`));
      return;
    }

    if (state !== expectedState) {
      finish(400, errorHtml('State mismatch — possible CSRF. Please try again.'),
        new Error('OAuth state mismatch'));
      return;
    }

    if (!code) {
      finish(400, errorHtml('Missing authorization code in callback.'),
        new Error('Missing authorization code'));
      return;
    }

    finish(200, successHtml(successMessage));
  });

  const actualPort = await new Promise<number>((resolve, reject) => {
    server.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        reject(new Error(
          `Port ${port} is already in use. Close any other switchbot login session and try again.`,
        ));
      } else {
        reject(err);
      }
    });
    server.listen(port, '127.0.0.1', () => {
      resolve((server.address() as AddressInfo).port);
    });
  });

  timer = setTimeout(() => {
    shutdown(new Error('Login timed out. Please run `switchbot auth login` again.'));
  }, timeoutMs);

  return { port: actualPort, wait: () => resultPromise, close: () => shutdown(new Error('Login cancelled')) };
}
