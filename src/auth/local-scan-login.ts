import { randomBytes } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { finished } from 'node:stream/promises';
import { launchLoginPage, qrLoginHint } from './login-launcher.js';
import QRCode from 'qrcode';
import { createScanSession, type LocalScanLogin, type LocalScanStatus, type ScanLoginOptions, type ScanSession } from './scan-session.js';
import { SECURITY_HEADERS } from './utils.js';
import { renderScanPage } from './scan-page.js';
import { attachScanOAuth } from './scan-oauth.js';

/** Keep the QR and the human confirmation out of CLI JSON and MCP traffic. */
export async function startLocalScanLogin(options: ScanLoginOptions & {
  onLaunchFailure?: (url: string) => void;
}): Promise<LocalScanLogin> {
  const session = await createScanSession(options);
  const content = session.takeQrContent();
  if (!content) throw new Error(session.status().message);
  const fallback = qrLoginHint('terminal');
  const viewer = await startScanViewer(session, content, options.configPath);
  if (!viewer) {
    session.close();
    throw new Error(`Could not start the private QR page. ${fallback}`);
  }
  let handled = false;
  const launchFailed = () => {
    if (handled || viewer.viewed) return;
    handled = true;
    if (options.onLaunchFailure) options.onLaunchFailure(viewer.url);
    else session.fail(`Could not open the private QR page. ${fallback}`);
  };
  if (options.onLaunchFailure) {
    // Some launchers exit successfully without opening a tab. Only a private
    // terminal can offer the same live page if the browser never reaches it.
    const timer = setTimeout(launchFailed, 5_000);
    void session.wait().then(() => {
      handled = true;
      clearTimeout(timer);
    });
  }
  await launchLoginPage(viewer.url, launchFailed);

  const withLaunchHint = (result: LocalScanStatus): LocalScanStatus => {
    if (viewer.viewed || (result.state !== 'waiting_scan' && result.state !== 'expired')) return result;
    const cancel = options.owner === 'mcp' && result.state === 'waiting_scan'
      ? 'First use action=cancel on this connection and wait for cancelled. ' : '';
    return { ...result, message: `${result.message} If no page opened: ${cancel}${fallback}` };
  };
  return {
    status: () => withLaunchHint(session.status()),
    close: session.close,
    async wait() { return withLaunchHint(await viewer.wait()); },
  };
}

export interface QrReplay {
  image: () => Promise<Buffer | undefined>;
  link: () => string | undefined;
  viewed: () => void;
}

export async function startScanViewer(session: ScanSession, source: string | QrReplay, configPath?: string) {
  const replay = typeof source === 'string' ? undefined : source;
  let content = typeof source === 'string' ? source : '';
  const route = `/${randomBytes(24).toString('base64url')}`;
  let origin: string;
  let actionResponse: Promise<void> | undefined;
  let viewed = false;
  let image: Promise<string> | undefined;
  let verificationUrl = replay ? undefined : await attachScanOAuth(session, {
    returnTo: 'page',
    onUnavailable() { verificationUrl = undefined; },
  });
  void session.waitForApproval().then(() => {
    content = '';
    image = undefined;
    verificationUrl = undefined;
  });

  async function render(res: ServerResponse, httpStatus = 200) {
    let png = '';
    let status = session.status();
    if (replay && status.state === 'waiting_scan') {
      const original = await replay.image();
      if (!original) { res.writeHead(410).end(); return; }
      png = 'data:image/png;base64,' + original.toString('base64');
      replay.viewed();
    } else if (status.state === 'waiting_scan') {
      // Terminal-only logins never need a PNG. Reuse it across page refreshes.
      try {
        image ??= QRCode.toDataURL(content, { margin: 4, width: 600 });
        png = await image;
      } catch {
        session.fail('Could not render the login QR code.');
      }
      status = session.status();
    }
    const nonce = randomBytes(18).toString('base64');
    res.writeHead(httpStatus, {
      ...SECURITY_HEADERS,
      'Content-Security-Policy': `default-src 'none'; img-src data:; connect-src 'self'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
      'Cache-Control': 'no-store',
      // no-referrer makes Chromium send Origin: null even for this same-origin POST.
      'Referrer-Policy': 'same-origin',
      'Content-Type': 'text/html; charset=utf-8',
    });
    res.end(renderScanPage(status, route, png, nonce, configPath, replay ? replay.link() : verificationUrl, !!replay));
  }

  const server = createServer(async (req, res) => {
    if (`http://${req.headers.host}` !== origin) { res.writeHead(403).end(); return; }
    if (req.method === 'GET' && req.url === route) {
      viewed = true;
      render(res);
      return;
    }
    if (req.method === 'GET' && req.url === `${route}/status`) {
      const { state, message } = session.status();
      res.writeHead(200, {
        'Cache-Control': 'no-store', 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff',
      }).end(JSON.stringify({ state, message, ...(state === 'waiting_scan' && !(replay ? replay.link() : verificationUrl) && { linkUnavailable: true }) }));
      return;
    }
    if (replay || req.method !== 'POST' || (req.url !== `${route}/confirm` && req.url !== `${route}/cancel`)) {
      res.writeHead(404).end(); return;
    }
    if (req.headers.origin !== origin) { res.writeHead(403).end(); return; }
    req.resume();
    const { state } = session.status();
    if (state === 'expired') { render(res, 410); return; }
    const cancel = req.url === `${route}/cancel`;
    if (cancel
      ? !['waiting_scan', 'waiting_app', 'awaiting_confirmation'].includes(state)
      : state !== 'awaiting_confirmation') {
      render(res, 409); return;
    }
    // CLI exit can terminate the socket before the local user sees the result.
    // A browser that has already closed does not change the login outcome.
    actionResponse = finished(res).catch(() => {});
    if (cancel) { session.close(); render(res); return; }
    const result = await session.confirm();
    render(res, result.state === 'connected' || result.state === 'saved_unsynced' ? 200 : result.state === 'expired' ? 410 : 502);
  });

  const bound = await new Promise<boolean>((resolve) => {
    const unavailable = () => resolve(false);
    server.once('error', unavailable);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', unavailable);
      resolve(true);
    });
  });
  if (!bound) return;
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  server.on('error', () => { if (!replay) session.fail('The private QR viewer stopped.'); });
  void session.wait().then(() => {
    // Give open pages time for one final status poll.
    if (!viewed && !actionResponse) {
      server.close();
      return;
    }
    const shutdown = setTimeout(() => {
      server.close();
      server.closeAllConnections?.();
    }, 2_500);
    shutdown.unref();
    if (actionResponse) server.unref();
  });
  return {
    url: `${origin}${route}`,
    get viewed() { return viewed; },
    async wait() {
      const result = await session.wait();
      await actionResponse;
      return result;
    },
  };
}
