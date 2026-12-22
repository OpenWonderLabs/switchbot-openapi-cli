import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';

const spawnMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ spawn: spawnMock }));
import {
  accountFor,
  CREDENTIAL_FIELDS,
  CREDENTIAL_SERVICE,
  KeychainError,
  selectCredentialStore,
} from '../../src/credentials/keychain.js';

// Keep the real selector and availability checks, but never start OS helpers in
// a unit test. Real native storage is exercised separately by smoke:keychain.
function probeResult({ stdout = '', code = 0, error }: {
  stdout?: string;
  code?: number | null;
  error?: NodeJS.ErrnoException;
} = {}) {
  const proc = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    stdin: { end: vi.fn() },
  });
  queueMicrotask(() => {
    if (error) proc.emit('error', error);
    if (stdout) proc.stdout.emit('data', Buffer.from(stdout));
    proc.emit('close', error ? null : code);
  });
  return proc;
}

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
beforeEach(() => {
  spawnMock.mockReset().mockImplementation(() => {
    throw new Error('Unexpected native helper in selector unit test');
  });
});
afterEach(() => {
  Object.defineProperty(process, 'platform', originalPlatform);
});

const nativePlatforms = [
  { platform: 'darwin', backend: 'keychain', command: 'which', args: ['security'], executable: '/usr/bin/security\n' },
  { platform: 'linux', backend: 'secret-service', command: 'which', args: ['secret-tool'], executable: '/usr/bin/secret-tool\n' },
  { platform: 'win32', backend: 'credman', command: 'where', args: ['powershell.exe'], executable: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe\r\n' },
] as const;

describe('keychain constants', () => {
  it('uses the shared service identifier across backends', () => {
    expect(CREDENTIAL_SERVICE).toBe('com.openclaw.switchbot');
  });

  it('defines exactly the token and secret fields', () => {
    expect([...CREDENTIAL_FIELDS]).toEqual(['token', 'secret']);
  });
});

describe('accountFor', () => {
  it('joins profile and field with a colon', () => {
    expect(accountFor('default', 'token')).toBe('default:token');
    expect(accountFor('prod', 'secret')).toBe('prod:secret');
  });

  it('preserves case and non-ASCII profile names verbatim', () => {
    expect(accountFor('Work-Home', 'token')).toBe('Work-Home:token');
  });
});

describe('KeychainError', () => {
  it('never includes the input material in the message', () => {
    const e = new KeychainError('keychain', 'set', 'underlying driver exit 5');
    expect(e.message).toBe('[keychain] set failed: underlying driver exit 5');
    expect(e.backend).toBe('keychain');
    expect(e.operation).toBe('set');
    expect(e.name).toBe('KeychainError');
  });

  it('is an instance of Error so callers can catch it generically', () => {
    const e = new KeychainError('file', 'get', 'disk I/O');
    expect(e).toBeInstanceOf(Error);
  });
});

describe('selectCredentialStore', () => {
  it('returns a store whose describe() reports a writable backend', async () => {
    const store = await selectCredentialStore({ preferFile: true });
    const desc = store.describe();
    expect(desc.writable).toBe(true);
    expect(typeof desc.backend).toBe('string');
    expect(desc.backend.length).toBeGreaterThan(0);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('falls back to file on an unsupported platform without probing', async () => {
    Object.defineProperty(process, 'platform', { value: 'freebsd' });
    const store = await selectCredentialStore();
    expect(store.name).toBe('file');
    expect(store.describe().tag).toBe('file');
    expect(spawnMock).not.toHaveBeenCalled();
  });

  describe.each(nativePlatforms)('$platform', ({ platform, backend, command, args, executable }) => {
    beforeEach(() => {
      Object.defineProperty(process, 'platform', { value: platform });
    });

    function available() {
      spawnMock.mockImplementationOnce(() => probeResult({ stdout: executable }));
      if (platform === 'linux') spawnMock.mockImplementationOnce(() => probeResult());
    }

    it('returns file without probing when preferFile is true', async () => {
      const store = await selectCredentialStore({ preferFile: true });
      expect(store.name).toBe('file');
      expect(store.describe().tag).toBe('file');
      expect(spawnMock).not.toHaveBeenCalled();
    });

    it('selects the native backend after a successful capability probe', async () => {
      available();
      const store = await selectCredentialStore();
      expect(store.name).toBe(backend);
      expect(store.describe()).toMatchObject({ tag: backend, writable: true });
      expect(spawnMock.mock.calls.map(([cmd, parameters]) => [cmd, parameters])).toEqual([
        [command, args],
        ...(platform === 'linux' ? [['secret-tool', ['search', 'service', expect.stringMatching(/^switchbot-probe-[a-f0-9-]{36}$/)]]] : []),
      ]);
    });

    it.each([
      { label: 'missing executable', stdout: '', code: 1 },
      { label: 'empty successful lookup', stdout: ' \r\n', code: 0 },
      { label: 'failed lookup with output', stdout: 'partial output', code: 1 },
      { label: 'terminated lookup', stdout: 'partial output', code: null },
    ])('falls back to file after $label', async ({ stdout, code }) => {
      spawnMock.mockImplementationOnce(() => probeResult({ stdout, code }));
      const store = await selectCredentialStore();
      expect(store.name).toBe('file');
      expect(store.describe().tag).toBe('file');
      expect(spawnMock).toHaveBeenCalledTimes(1);
      expect(spawnMock).toHaveBeenCalledWith(command, args, expect.any(Object));
    });

    it.each(['ENOENT', 'EACCES', 'ETIMEDOUT'])('falls back to file after a reported %s probe error', async (code) => {
      // Model a helper-reported error; this does not assert a production deadline.
      const error = Object.assign(new Error('Fictional capability probe failure'), { code });
      spawnMock.mockImplementationOnce(() => probeResult({ error }));
      const store = await selectCredentialStore();
      expect(store.name).toBe('file');
      expect(spawnMock).toHaveBeenCalledTimes(1);
      expect(spawnMock).toHaveBeenCalledWith(command, args, expect.any(Object));
    });

    it('rechecks availability on each call and returns fresh stores', async () => {
      available();
      const first = await selectCredentialStore();
      available();
      const second = await selectCredentialStore();
      spawnMock.mockImplementationOnce(() => probeResult({ code: 1 }));
      const fallback = await selectCredentialStore();
      expect(first.name).toBe(backend);
      expect(second.name).toBe(backend);
      expect(second).not.toBe(first);
      expect(fallback.name).toBe('file');
      expect(spawnMock).toHaveBeenCalledTimes(platform === 'linux' ? 5 : 3);
    });
  });

  it('falls back to file when the Linux secret-service probe fails after helper discovery', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    spawnMock
      .mockImplementationOnce(() => probeResult({ stdout: '/usr/bin/secret-tool\n' }))
      .mockImplementationOnce(() => probeResult({ code: 127 }));
    expect((await selectCredentialStore()).name).toBe('file');
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });
});
