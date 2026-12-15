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
  it('distinguishes a present token from a missing secret', async () => {
    spawn.mockImplementationOnce(() => reply(0, encode('fixture-token'))).mockImplementationOnce(() => reply(missing));
    expect(await create().read('work')).toEqual({ token: 'fixture-token', secret: null });
  });
  it('retains a present empty field, distinct from missing', async () => {
    spawn.mockImplementationOnce(() => reply(0)).mockImplementationOnce(() => reply(missing));
    expect(await create().read('work')).toEqual({ token: '', secret: null });
  });
  it('rejects read errors without including backend output', async () => {
    spawn.mockImplementation(() => reply(5, '', 'PRIVATE backend payload'));
    await expect(create().read('work')).rejects.toThrow(/^Cannot read the credential destination/);
  });
  it('does not begin a native write after an unreadable snapshot', async () => {
    spawn.mockImplementation(() => reply(5));
    await expect(create().set('work', { token: 'next', secret: 'next' })).rejects.toThrow(/Cannot read/);
    expect(spawn).toHaveBeenCalledOnce();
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
