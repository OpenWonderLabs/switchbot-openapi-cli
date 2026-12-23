import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let isolatedHome: string;
beforeEach(() => {
  isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'switchbot-client-'));
  vi.spyOn(os, 'homedir').mockReturnValue(isolatedHome);
  vi.stubEnv('SWITCHBOT_TOKEN', 'fake-token');
  vi.stubEnv('SWITCHBOT_SECRET', 'fake-secret');
  vi.stubEnv('CODEX_THREAD_ID', undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(isolatedHome, { recursive: true, force: true });
});

type RequestFn = (config: { headers: Record<string, string> }) => unknown;
type ResponseOkFn = (response: unknown) => unknown;
type ResponseErrFn = (error: unknown) => unknown;

interface CapturedInterceptors {
  request: RequestFn | null;
  success: ResponseOkFn | null;
  failure: ResponseErrFn | null;
}

const captured: CapturedInterceptors = { request: null, success: null, failure: null };

const axiosMock = vi.hoisted(() => {
  const fakeInstance = {
    interceptors: {
      request: { use: vi.fn() },
      response: { use: vi.fn() },
    },
    request: vi.fn(),
  };
  return {
    default: {
      create: vi.fn(() => fakeInstance),
      isAxiosError: vi.fn(),
    },
    __instance: fakeInstance,
  };
});

vi.mock('axios', () => ({
  default: axiosMock.default,
  isAxiosError: axiosMock.default.isAxiosError,
}));

vi.mock('../../src/config.js', () => ({
  loadConfig: vi.fn(() => ({ token: 'fake-token', secret: 'fake-secret' })),
  readProfileMeta: vi.fn(() => null),
}));

vi.mock('../../src/auth.js', () => ({
  buildAuthHeaders: vi.fn(() => ({
    Authorization: 'fake-token',
    t: '1700000000000',
    sign: 'FAKE_SIGN',
    nonce: 'fake-nonce',
    'Content-Type': 'application/json',
  })),
}));

// Quota recording is best-effort file I/O — mock it out so tests don't
// touch the real home directory and so we can assert on recorded calls.
const quotaMock = vi.hoisted(() => ({
  recordRequest: vi.fn(),
}));
vi.mock('../../src/utils/quota.js', () => ({
  recordRequest: quotaMock.recordRequest,
  // The client doesn't import these, but export shims keep the module
  // surface stable if other tests import it transitively.
  loadQuota: vi.fn(),
  resetQuota: vi.fn(),
  todayUsage: vi.fn(),
  normaliseEndpoint: vi.fn(),
  DAILY_QUOTA: 10_000,
}));

import { createClient, ApiError, DryRunSignal, apiCircuitBreaker } from '../../src/api/client.js';

describe('createClient', () => {
  beforeEach(() => {
    apiCircuitBreaker.reset();
    captured.request = null;
    captured.success = null;
    captured.failure = null;
    axiosMock.__instance.interceptors.request.use.mockReset();
    axiosMock.__instance.interceptors.response.use.mockReset();
    axiosMock.default.isAxiosError.mockReset();
    axiosMock.default.isAxiosError.mockReturnValue(false);

    axiosMock.__instance.interceptors.request.use.mockImplementation((fn: RequestFn) => {
      captured.request = fn;
    });
    axiosMock.__instance.interceptors.response.use.mockImplementation(
      (ok: ResponseOkFn, err: ResponseErrFn) => {
        captured.success = ok;
        captured.failure = err;
      }
    );

    createClient();
  });


  describe('request interceptor', () => {

    it('preserves pre-existing headers (merge, not replace)', async () => {
      const config = { headers: { 'X-Custom': 'keep' } as Record<string, string> };
      const result = await captured.request!(config) as { headers: Record<string, string> };
      expect(result.headers['X-Custom']).toBe('keep');
      expect(result.headers.Authorization).toBe('fake-token');
    });
  });

  describe('response interceptor — success path', () => {
    it('returns the response unchanged when statusCode === 100', () => {
      const response = { data: { statusCode: 100, message: 'success', body: { ok: true } } };
      expect(captured.success!(response)).toBe(response);
    });

    it('returns the response unchanged when statusCode is undefined (non-standard response)', () => {
      const response = { data: { body: 'something' } };
      expect(captured.success!(response)).toBe(response);
    });
  });

  describe('response interceptor — mapped API error codes', () => {
    const cases: Array<[number, string]> = [
      [151, 'Device type does not support this command'],
      [152, 'Device ID does not exist'],
      [160, 'This device does not support this command'],
      [161, 'Device offline (check Wi-Fi / Bluetooth connection)'],
      [171, 'Hub device offline (BLE devices require a Hub to communicate)'],
      [190, 'Device internal error — often an invalid deviceId, unsupported parameter, or device busy'],
    ];

    it.each(cases)('throws ApiError with code %d and the expected English message', (code, msg) => {
      const response = { data: { statusCode: code, message: 'ignored' } };
      try {
        captured.success!(response);
        expect.fail('should have thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(ApiError);
        expect((err as ApiError).code).toBe(code);
        expect((err as ApiError).message).toBe(msg);
      }
    });

    it('falls back to the API message field for unmapped codes', () => {
      const response = { data: { statusCode: 999, message: 'Something the API said' } };
      try {
        captured.success!(response);
        expect.fail('should have thrown');
      } catch (err) {
        expect((err as ApiError).message).toBe('Something the API said');
        expect((err as ApiError).code).toBe(999);
      }
    });

    it('falls back to "API error code: N" when unmapped and no message', () => {
      const response = { data: { statusCode: 888 } };
      try {
        captured.success!(response);
        expect.fail('should have thrown');
      } catch (err) {
        expect((err as ApiError).message).toBe('API error code: 888');
        expect((err as ApiError).code).toBe(888);
      }
    });
  });

  describe('response interceptor — HTTP error handler', () => {
    function callFailure(input: unknown): unknown {
      try {
        captured.failure!(input);
      } catch (err) {
        return err;
      }
      throw new Error('failure handler did not throw');
    }

    it('maps HTTP 401 to an auth-failed ApiError', () => {
      axiosMock.default.isAxiosError.mockReturnValue(true);
      const thrown = callFailure({ response: { status: 401 }, message: 'Request failed' }) as ApiError;
      expect(thrown).toBeInstanceOf(ApiError);
      expect(thrown.code).toBe(401);
      expect(thrown.hint).toContain('host credential environment');
      expect(thrown.hint).toContain('private terminal');
      expect(thrown.hint).toContain('switchbot auth qr');
      expect(thrown.hint).toContain('official sign-in link below the countdown');
      expect(thrown.hint).toContain('trusted private chat');
      expect(thrown.hint).toContain('auth login --agent --json');
      expect(thrown.hint).toContain('Wait for an explicit request');
      expect(thrown.hint).toContain('local request count');
    });

    it('maps HTTP 429 to a rate-limit ApiError', () => {
      axiosMock.default.isAxiosError.mockReturnValue(true);
      const thrown = callFailure({ response: { status: 429 }, message: 'rate limited' }) as ApiError;
      expect(thrown.code).toBe(429);
    });

    it('formats other HTTP errors as "HTTP <status>: <msg>"', () => {
      axiosMock.default.isAxiosError.mockReturnValue(true);
      const thrown = callFailure({ response: { status: 500 }, message: 'boom' }) as ApiError;
      expect(thrown.code).toBe(500);
      expect(thrown.message).toBe('HTTP 500: boom');
    });

    it('handles missing response status (code 0, "?")', () => {
      axiosMock.default.isAxiosError.mockReturnValue(true);
      const thrown = callFailure({ message: 'ENOTFOUND' }) as ApiError;
      expect(thrown.code).toBe(0);
      expect(thrown.message).toBe('HTTP ?: ENOTFOUND');
    });

    it('re-throws non-axios errors unchanged', () => {
      axiosMock.default.isAxiosError.mockReturnValue(false);
      const raw = new Error('raw');
      expect(callFailure(raw)).toBe(raw);
    });
  });
});

describe('ApiError', () => {
  it('is an Error subclass and exposes .code and .name', () => {
    const e = new ApiError('msg', 42);
    expect(e).toBeInstanceOf(Error);
    expect(e).toBeInstanceOf(ApiError);
    expect(e.name).toBe('ApiError');
    expect(e.message).toBe('msg');
    expect(e.code).toBe(42);
  });
});

describe('DryRunSignal', () => {
  it('is an Error subclass carrying method and url', () => {
    const sig = new DryRunSignal('POST', 'https://example.com/x');
    expect(sig).toBeInstanceOf(Error);
    expect(sig).toBeInstanceOf(DryRunSignal);
    expect(sig.name).toBe('DryRunSignal');
    expect(sig.method).toBe('POST');
    expect(sig.url).toBe('https://example.com/x');
  });
});

describe('createClient — configurable globals', () => {
  const originalArgv = process.argv;
  let writeSpy: ReturnType<typeof vi.spyOn>;
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    captured.request = null;
    captured.success = null;
    captured.failure = null;
    axiosMock.__instance.interceptors.request.use.mockReset();
    axiosMock.__instance.interceptors.response.use.mockReset();
    axiosMock.default.create.mockClear();
    axiosMock.default.isAxiosError.mockReset();
    axiosMock.default.isAxiosError.mockReturnValue(false);

    axiosMock.__instance.interceptors.request.use.mockImplementation((fn: RequestFn) => {
      captured.request = fn;
    });
    axiosMock.__instance.interceptors.response.use.mockImplementation(
      (ok: ResponseOkFn, err: ResponseErrFn) => {
        captured.success = ok;
        captured.failure = err;
      }
    );

    writeSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    process.argv = originalArgv;
    writeSpy.mockRestore();
    logSpy.mockRestore();
  });


  it('with --verbose, logs outgoing requests to stderr', async () => {
    process.argv = ['node', 'cli', 'devices', 'list', '--verbose'];
    createClient();
    await captured.request!({
      headers: {} as Record<string, string>,
      method: 'get',
      baseURL: 'https://api.switch-bot.com',
      url: '/v1.1/devices',
    } as never);
    const combined = writeSpy.mock.calls.map((c) => String(c[0])).join('');
    expect(combined).toContain('[verbose]');
    expect(combined).toContain('GET');
    expect(combined).toContain('/v1.1/devices');
  });

  it('with --dry-run, short-circuits non-GET requests with a DryRunSignal and logs', async () => {
    process.argv = ['node', 'cli', 'devices', 'command', 'ABC', 'turnOn', '--dry-run'];
    createClient();
    await expect(
      captured.request!({
        headers: {} as Record<string, string>,
        method: 'post',
        baseURL: 'https://api.switch-bot.com',
        url: '/v1.1/devices/ABC/commands',
        data: { command: 'turnOn' },
      } as never)
    ).rejects.toThrow(DryRunSignal);

    const out = writeSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(out).toContain('[dry-run]');
    expect(out).toContain('POST');
    expect(out).toContain('/v1.1/devices/ABC/commands');
  });


  it('re-throws DryRunSignal from the response-error handler without wrapping', () => {
    process.argv = ['node', 'cli', 'devices', 'list'];
    createClient();
    const sig = new DryRunSignal('POST', 'https://x/y');
    try {
      captured.failure!(sig);
      expect.fail('should have thrown');
    } catch (err) {
      expect(err).toBe(sig);
    }
  });

  it('maps ECONNABORTED / ETIMEDOUT into a timeout ApiError', () => {
    process.argv = ['node', 'cli', 'devices', 'list', '--timeout', '2500'];
    createClient();
    axiosMock.default.isAxiosError.mockReturnValue(true);
    try {
      captured.failure!({ code: 'ECONNABORTED', message: 'timeout' });
      expect.fail('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).code).toBe(0);
      expect((err as ApiError).message).toContain('timed out');
      expect((err as ApiError).message).toContain('2500');
    }
  });
});

describe('createClient — 429 retry', () => {
  const originalArgv = process.argv;

  beforeEach(() => {
    apiCircuitBreaker.reset();
    captured.request = null;
    captured.success = null;
    captured.failure = null;
    axiosMock.__instance.interceptors.request.use.mockReset();
    axiosMock.__instance.interceptors.response.use.mockReset();
    axiosMock.__instance.request.mockReset();
    axiosMock.default.create.mockClear();
    axiosMock.default.isAxiosError.mockReset();
    axiosMock.default.isAxiosError.mockReturnValue(true);
    quotaMock.recordRequest.mockClear();

    axiosMock.__instance.interceptors.request.use.mockImplementation((fn: RequestFn) => {
      captured.request = fn;
    });
    axiosMock.__instance.interceptors.response.use.mockImplementation(
      (ok: ResponseOkFn, err: ResponseErrFn) => {
        captured.success = ok;
        captured.failure = err;
      }
    );
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    // Fast-forward setTimeout inside the retry delay.
    vi.useFakeTimers();
  });

  afterEach(() => {
    process.argv = originalArgv;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('retries a 429 response and resolves with the retried response', async () => {
    process.argv = ['node', 'cli', 'devices', 'list'];
    createClient();

    const retriedResponse = { data: { statusCode: 100, body: { ok: true } } };
    axiosMock.__instance.request.mockResolvedValue(retriedResponse);

    const config = {
      method: 'get',
      baseURL: 'https://api.switch-bot.com',
      url: '/v1.1/devices',
    };
    const error = {
      response: { status: 429, headers: {} },
      config,
      message: 'rate limited',
    };

    const pending = captured.failure!(error);
    // The retry scheduler sleeps 1000ms on first attempt (exponential base).
    await vi.advanceTimersByTimeAsync(1_000);
    const result = await pending;
    expect(result).toBe(retriedResponse);
    expect(axiosMock.__instance.request).toHaveBeenCalledTimes(1);
    expect(axiosMock.__instance.request).toHaveBeenCalledWith(
      expect.objectContaining({ url: '/v1.1/devices' })
    );
  });

  it.each([429, 503])('does not repeat or recommend retrying an image deletion after HTTP %i', async (status) => {
    process.argv = ['node', 'cli', '--retry-on-429', '2'];
    createClient();
    const config = {
      method: 'post', url: '/v1.1/devices/FRAME/commands',
      data: JSON.stringify({ command: 'deleteImage', commandType: 'command', parameter: 'oldest' }),
    };
    const result = Promise.resolve().then(() => captured.failure!({
      response: { status, headers: {} }, config, message: 'Request failed',
    })).catch(error => error);
    await vi.runAllTimersAsync();
    expect(axiosMock.__instance.request).not.toHaveBeenCalled();
    expect(await result).toMatchObject({ code: status, retryable: false });
  });

  it.each([429, 503])('does not repeat or recommend repeating a custom IR button after HTTP %i', async status => {
    process.argv = ['node', 'cli', '--retry-on-429', '2'];
    createClient();
    const config = { method: 'post', url: '/v1.1/devices/TV/commands',
      data: JSON.stringify({ command: 'turnOn', commandType: 'customize', parameter: 'default' }) };
    const result = Promise.resolve().then(() => captured.failure!({ response: { status }, config })).catch(error => error);
    await vi.runAllTimersAsync();
    expect(axiosMock.__instance.request).not.toHaveBeenCalled();
    expect(await result).toMatchObject({ code: status, retryable: false });
  });

  it('respects the server Retry-After header over the default backoff', async () => {
    process.argv = ['node', 'cli', 'devices', 'list'];
    createClient();

    axiosMock.__instance.request.mockResolvedValue({ data: { statusCode: 100, body: {} } });

    const config = {
      method: 'get',
      baseURL: 'https://api.switch-bot.com',
      url: '/v1.1/devices',
    };
    const error = {
      response: { status: 429, headers: { 'retry-after': '7' } },
      config,
      message: 'rate limited',
    };

    const pending = captured.failure!(error);
    // Retry-After=7 → should need >6000ms (not 1000ms).
    await vi.advanceTimersByTimeAsync(1_000);
    expect(axiosMock.__instance.request).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(6_000);
    await pending;
    expect(axiosMock.__instance.request).toHaveBeenCalledTimes(1);
  });

  it('gives up after --retry-on-429 attempts and throws a retryable ApiError', () => {
    process.argv = ['node', 'cli', 'devices', 'list', '--retry-on-429', '2'];
    createClient();

    // Simulate the request having already been retried up to the cap —
    // interceptor should skip the retry branch and throw the exhaustion
    // error directly. This avoids re-entrant mocking.
    const config = {
      method: 'get',
      baseURL: 'https://api.switch-bot.com',
      url: '/v1.1/devices',
      __retryCount: 2,
    };

    try {
      captured.failure!({
        response: { status: 429, headers: {} },
        config,
        message: 'rate limited',
      });
      expect.fail('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      if (!(err instanceof ApiError)) throw err;
      expect(err.code).toBe(429);
      expect(err.retryable).toBe(true);
    }
    expect(axiosMock.__instance.request).not.toHaveBeenCalled();
  });

  it('--no-retry disables retries entirely', () => {
    process.argv = ['node', 'cli', 'devices', 'list', '--no-retry'];
    createClient();

    const config = { method: 'get', baseURL: 'https://api.switch-bot.com', url: '/v1.1/devices' };
    try {
      captured.failure!({
        response: { status: 429, headers: {} },
        config,
        message: 'rate limited',
      });
      expect.fail('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).code).toBe(429);
    }
    expect(axiosMock.__instance.request).not.toHaveBeenCalled();
  });

  it('records a quota entry on every dispatched request (P8)', async () => {
    process.argv = ['node', 'cli', 'devices', 'list'];
    createClient();
    const config = {
      method: 'get',
      baseURL: 'https://api.switch-bot.com',
      url: '/v1.1/devices',
      headers: {},
    };
    // P8: quota is recorded in the request interceptor BEFORE dispatch so
    // that timeouts, DNS errors, 5xx responses, and aborted calls also
    // count against the daily cap.
    await captured.request!(config);
    expect(quotaMock.recordRequest).toHaveBeenCalledWith(
      'GET',
      'https://api.switch-bot.com/v1.1/devices'
    );
  });

  it('records quota even when the request ultimately 5xxs (P8)', async () => {
    process.argv = ['node', 'cli', 'devices', 'list'];
    createClient();
    const config = {
      method: 'get',
      baseURL: 'https://api.switch-bot.com',
      url: '/v1.1/devices',
      headers: {},
    };
    await captured.request!(config);
    expect(quotaMock.recordRequest).toHaveBeenCalledTimes(1);
    // The response interceptor no longer records — all bookkeeping is in
    // the request interceptor, so subsequent failure handling must not
    // bump the counter again.
    try {
      captured.failure!({
        response: { status: 500, headers: {} },
        config,
        message: 'server error',
      });
    } catch {
      /* ApiError expected */
    }
    expect(quotaMock.recordRequest).toHaveBeenCalledTimes(1);
  });

  it('records quota even when the request times out (P8)', async () => {
    process.argv = ['node', 'cli', 'devices', 'list', '--retry-on-5xx', '0'];
    createClient();
    const config = {
      method: 'get',
      baseURL: 'https://api.switch-bot.com',
      url: '/v1.1/devices',
      headers: {},
    };
    await captured.request!(config);
    expect(quotaMock.recordRequest).toHaveBeenCalledTimes(1);
    try {
      captured.failure!({
        code: 'ETIMEDOUT',
        config,
        message: 'timed out',
      });
    } catch {
      /* ApiError expected */
    }
    expect(quotaMock.recordRequest).toHaveBeenCalledTimes(1);
  });

  it('--no-quota skips quota recording (P8)', async () => {
    process.argv = ['node', 'cli', 'devices', 'list', '--no-quota'];
    createClient();
    const config = {
      method: 'get',
      baseURL: 'https://api.switch-bot.com',
      url: '/v1.1/devices',
      headers: {},
    };
    await captured.request!(config);
    expect(quotaMock.recordRequest).not.toHaveBeenCalled();
  });
});
