import { describe, it, expect, vi } from 'vitest';
import http from 'node:http';
import net from 'node:net';
import { bindCallbackServer } from '../../src/auth/oauth-callback.js';

async function get(port: number, path: string) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`);
  const body = await res.text();
  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => { headers[k] = v; });
  return { status: res.status, body, headers };
}

// Use port 0 so the OS assigns a random free port — avoids conflicts in concurrent tests.
const RAND = 0;

describe('bindCallbackServer — routing', () => {
  it('returns 404 for paths other than /callback', async () => {
    const handle = await bindCallbackServer('state-x', 30_000, RAND);
    const waitP = handle.wait().catch(() => {});
    const resp = await get(handle.port, '/');
    expect(resp.status).toBe(404);
    await get(handle.port, '/callback?error=abort');
    await waitP;
  });
});

describe('bindCallbackServer — security headers', () => {
  it('sends X-Content-Type-Options and X-Frame-Options on all responses', async () => {
    const handle = await bindCallbackServer('hdr-state', 30_000, RAND);
    const waitP = handle.wait().catch(() => {});
    const resp = await get(handle.port, '/callback?error=test');
    expect(resp.headers['x-content-type-options']).toBe('nosniff');
    expect(resp.headers['x-frame-options']).toBe('DENY');
    await waitP;
  });
});

describe('bindCallbackServer — OAuth error param', () => {
  it('returns 400 and rejects wait() with the error', async () => {
    const handle = await bindCallbackServer('state-err', 30_000, RAND);
    const waitP = handle.wait();
    void waitP.catch(() => {}); // prevent unhandled rejection
    const resp = await get(handle.port, '/callback?error=access_denied&error_description=User+denied');
    expect(resp.status).toBe(400);
    await expect(waitP).rejects.toThrow('access_denied');
  });

  it('HTML-escapes error_description to prevent XSS', async () => {
    const handle = await bindCallbackServer('xss-state', 30_000, RAND);
    const waitP = handle.wait().catch(() => {});
    const payload = encodeURIComponent('<script>alert(1)</script>');
    const resp = await get(handle.port, `/callback?error=e&error_description=${payload}`);
    expect(resp.body).not.toContain('<script>');
    expect(resp.body).toContain('&lt;script&gt;');
    await waitP;
  });
});

describe('bindCallbackServer — state mismatch', () => {
  it('returns 400 and rejects wait() on wrong state', async () => {
    const handle = await bindCallbackServer('correct', 30_000, RAND);
    const waitP = handle.wait();
    void waitP.catch(() => {}); // prevent unhandled rejection
    const resp = await get(handle.port, '/callback?code=abc&state=wrong');
    expect(resp.status).toBe(400);
    await expect(waitP).rejects.toThrow('state mismatch');
  });
});

describe('bindCallbackServer — missing code', () => {
  it('returns 400 and rejects when code is absent', async () => {
    const handle = await bindCallbackServer('nc-state', 30_000, RAND);
    const waitP = handle.wait();
    void waitP.catch(() => {}); // prevent unhandled rejection
    await get(handle.port, '/callback?state=nc-state');
    await expect(waitP).rejects.toThrow('Missing authorization code');
  });
});

describe('bindCallbackServer — happy path', () => {
  it('returns 200 and resolves wait() with the authorization code', async () => {
    const handle = await bindCallbackServer('good', 30_000, RAND);
    const resp = await get(handle.port, '/callback?code=my-code&state=good');
    expect(resp.status).toBe(200);
    expect(resp.headers['cache-control']).toBe('no-store');
    expect(resp.headers['referrer-policy']).toBe('no-referrer');
    expect(resp.body).toContain('return to your terminal');
    expect(resp.body).not.toContain('my-code');
    const result = await handle.wait();
    expect(result.code).toBe('my-code');
  });
});

describe('bindCallbackServer — timeout', () => {
  it('rejects wait() when its deadline expires', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const handle = await bindCallbackServer('timeout-state', 5_000, RAND);
      const rejected = expect(handle.wait()).rejects.toBeInstanceOf(Error);
      await vi.advanceTimersByTimeAsync(5_000);
      await rejected;
    } finally {
      vi.useRealTimers();
    }
  });
});


// ── keep-alive connection teardown ────────────────────────────────────────────
//
// The real problem closeAllConnections() solves: a browser keeps its TCP
// connection alive after receiving the response, preventing the Node.js process
// from exiting (the event loop stays open). These tests open a raw TCP socket
// to simulate that scenario and verify the connection is destroyed promptly.

function openPersistentSocket(port: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(port, '127.0.0.1');
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
}

function waitForSocketClose(socket: net.Socket): Promise<void> {
  // ECONNRESET is a valid teardown outcome; observe close, not error or a guessed deadline.
  return new Promise((resolve) => socket.once('close', () => resolve()));
}


describe('bindCallbackServer — keep-alive teardown on success', () => {
  it('closes lingering TCP connections after a successful callback', async () => {
    const handle = await bindCallbackServer('ka-ok', 5_000, RAND);
    const socket = await openPersistentSocket(handle.port);
    const closed = waitForSocketClose(socket);

    await Promise.all([
      handle.wait(),
      get(handle.port, `/callback?code=c&state=ka-ok`),
    ]);

    await closed;
    expect(socket.destroyed).toBe(true);
  });
});

describe('bindCallbackServer — keep-alive teardown on OAuth error', () => {
  it('closes lingering TCP connections when the provider returns an error', async () => {
    const handle = await bindCallbackServer('ka-err', 5_000, RAND);
    const socket = await openPersistentSocket(handle.port);
    const closed = waitForSocketClose(socket);

    await Promise.allSettled([
      handle.wait(),
      get(handle.port, `/callback?error=access_denied&state=ka-err`),
    ]);

    await closed;
    expect(socket.destroyed).toBe(true);
  });
});

describe('bindCallbackServer — keep-alive teardown on timeout', () => {
  it('closes lingering TCP connections when the login times out', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const handle = await bindCallbackServer('ka-timeout', 5_000, RAND);
      const socket = await openPersistentSocket(handle.port);
      const closed = waitForSocketClose(socket);
      const rejected = expect(handle.wait()).rejects.toBeInstanceOf(Error);
      await vi.advanceTimersByTimeAsync(5_000);
      await rejected;
      await closed;
      expect(socket.destroyed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
