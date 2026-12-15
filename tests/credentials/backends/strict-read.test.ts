import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createLinuxBackend } from '../../../src/credentials/backends/linux.js';
import { createMacOsBackend } from '../../../src/credentials/backends/macos.js';
import { createWindowsBackend } from '../../../src/credentials/backends/windows.js';

const spawn = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ spawn }));
function reply(code: number | null, stdout = '', stderr = '') {
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: { write: vi.fn(), end: vi.fn() } });
  queueMicrotask(() => {
    child.stdout.emit('data', Buffer.from(stdout));
    child.stderr.emit('data', Buffer.from(stderr));
    child.emit('close', code);
  });
  return child;
}
beforeEach(() => { spawn.mockReset(); });

// Subprocess protocol unit tests, not native platform validation.
describe.each([
  ['linux', createLinuxBackend, 1], ['macos', createMacOsBackend, 44], ['windows', createWindowsBackend, 2],
] as const)('%s strict field reads (mock helper)', (platform, create, missing) => {
  const encode = (text: string) => platform === 'windows' ? Buffer.from(text).toString('base64') : text;
  const unreadable = Symbol('unreadable');
  type Outcome = string | null | typeof unreadable;

  // Route by the actual lookup, not call order: reading the token twice must
  // not simulate a successful secret read. Record any mutation separately.
  function mockFields(fields: { token: Outcome; secret: Outcome }) {
    const calls: string[] = [];
    spawn.mockImplementation((command, args, options) => {
      let account: string | undefined;
      if (command === 'secret-tool' && args[0] === 'lookup') account = args[args.indexOf('account') + 1];
      if (command === 'security' && args[0] === 'find-generic-password') account = args[args.indexOf('-a') + 1];
      if (command === 'powershell.exe' && Buffer.from(args.at(-1), 'base64').toString('utf16le').includes('::CredReadW($target')) {
        account = options.env.SWITCHBOT_CRED_TARGET.replace(/^com\.openclaw\.switchbot:/, '');
      }
      if (account !== 'work:token' && account !== 'work:secret') {
        calls.push('unexpected helper operation');
        return reply(5);
      }
      const field = account === 'work:token' ? 'token' : 'secret';
      calls.push(field);
      const value = fields[field];
      if (value === unreadable) return reply(5, 'PRIVATE stdout', 'PRIVATE stderr');
      return value === null ? reply(missing) : reply(0, encode(value));
    });
    return calls;
  }

  describe.each(['fixture-token', '', null])('with token %j', token => {
    it.each(['fixture-secret', '', null])('distinguishes secret %j from missing or empty', async secret => {
      mockFields({ token, secret });
      expect(await create().read('work')).toEqual({ token, secret });
    });
  });

  it.each(['token', 'secret'] as const)('rejects an unreadable %s without exposing helper output or starting writes', async field => {
    const calls = mockFields({ token: 'fixture-token', secret: 'fixture-secret', [field]: unreadable });
    const reads = field === 'token' ? ['token'] : ['token', 'secret'];
    const store = create();
    const read = store.read('work');
    await expect(read).rejects.toThrow(/^Cannot read the credential destination/);
    await expect(read).rejects.not.toThrow(/PRIVATE|fixture-token/);
    expect(calls).toEqual(reads);

    calls.length = 0;
    const write = store.set('work', { token: 'next', secret: 'next' });
    await expect(write).rejects.toThrow(/^Cannot read the credential destination/);
    await expect(write).rejects.not.toThrow(/PRIVATE|fixture-token/);
    expect(calls).toEqual(reads);
  });
  it('rejects a helper terminated without an exit code', async () => {
    spawn.mockImplementation(() => reply(null));
    await expect(create().read('work')).rejects.toThrow(/Cannot read/);
    await expect(create().delete('work')).rejects.toThrow(/delete failed/);
    await expect(create().set('work', { token: 'next', secret: 'next' }, { token: null, secret: null })).rejects.toThrow(/set failed/);
  });
  it('writes without another asynchronous read when passed the lock-validated snapshot', async () => {
    spawn.mockImplementation(() => reply(0));
    await create().set('work', { token: 'next', secret: 'next' }, { token: null, secret: null });
    expect(spawn).toHaveBeenCalledTimes(2);
  });
});

it('does not classify a Linux helper error with exit 1 as a missing field', async () => {
  spawn.mockImplementation(() => reply(1, '', 'service locked'));
  await expect(createLinuxBackend().read('work')).rejects.toThrow(/Cannot read/);
});
it('uses Windows ERROR_NOT_FOUND as the only missing-entry exit', async () => {
  spawn.mockImplementation(() => reply(2));
  await createWindowsBackend().read('work');
  const script = Buffer.from(spawn.mock.calls[0][1].at(-1), 'base64').toString('utf16le');
  expect(script).toContain('if ($errno -eq 1168) { exit 2 }');
  expect(script).toContain('exit 5');
});
