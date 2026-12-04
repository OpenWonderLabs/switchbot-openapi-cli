import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { registerDevicesCommand } from '../../src/commands/devices.js';
import { runCli } from '../helpers/cli.js';

const { fetchDeviceListMock } = vi.hoisted(() => ({
  fetchDeviceListMock: vi.fn(),
}));

vi.mock('../../src/lib/devices.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/lib/devices.js')>(
    '../../src/lib/devices.js',
  );
  return {
    ...actual,
    fetchDeviceList: (...args: unknown[]) => fetchDeviceListMock(...args),
  };
});

vi.mock('../../src/devices/cache.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/devices/cache.js')>(
    '../../src/devices/cache.js',
  );
  return { ...actual, isListCacheFresh: vi.fn().mockReturnValue(false) };
});

let tmpHome: string;

beforeEach(() => {
  fetchDeviceListMock.mockReset();
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sbcli-devjson-'));
  vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
});

afterEach(() => {
  vi.restoreAllMocks();
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* ignore */ }
});

// Frozen at e1ad414. See docs/json-contract.md and docs/schema-versioning.md.
describe('compiled CLI JSON', () => {
  function run(...args: string[]) {
    return spawnSync(process.execPath, ['dist/index.js', '--json', ...args], {
      encoding: 'utf8',
      timeout: 4000,
      env: { HOME: tmpHome, USERPROFILE: tmpHome, XDG_CONFIG_HOME: tmpHome },
    });
  }

  it('keeps the successful S30 schema export versions', () => {
    expect.assertions(4);
    const result = run('schema', 'export', '--type', 'S30');
    expect(result.status, result.stderr).toBe(0);
    const document = JSON.parse(result.stdout);
    expect(document).toMatchObject({ schemaVersion: '1.2', data: { version: '2.0', resources: { version: '2.0' } } });
    expect(document).not.toHaveProperty('error');
    expect(document.data.types).toMatchObject([{ type: 'Robot Vacuum Cleaner S30' }]);
  });

  it('returns a single usage envelope when devices status lacks an ID', () => {
    expect.assertions(3);
    const result = run('devices', 'status');
    expect(result.status, result.stderr).toBe(2);
    const document = JSON.parse(result.stdout);
    expect(document).toMatchObject({
      schemaVersion: '1.2', error: { kind: 'usage', code: 2, message: expect.any(String) },
    });
    expect(document).not.toHaveProperty('data');
  });
});

// v3.11.1 retains explicit cloud values. CLI projection uses null for an unknown cell.
describe('devices list --json --fields cloud', () => {
  it('projects physical cloud values as booleans or null', async () => {
    expect.assertions(9);
    fetchDeviceListMock.mockResolvedValue({
      deviceList: [
        { deviceId: 'DEV1', deviceName: 'Bot', deviceType: 'Bot', enableCloudService: true, hubDeviceId: '' },
        { deviceId: 'DEV2', deviceName: 'Plug', deviceType: 'Plug Mini (US)', enableCloudService: false, hubDeviceId: '' },
        { deviceId: 'DEV3', deviceName: 'Clip', deviceType: 'AI MindClip' },
      ],
      infraredRemoteList: [],
    });

    const res = await runCli(registerDevicesCommand, [
      '--json', '--fields', 'deviceId,cloud',
      'devices', 'list',
    ]);

    expect(res.exitCode).toBeNull();
    const parsed = JSON.parse(res.stdout.join('\n')) as Record<string, unknown>;
    expect(parsed).toHaveProperty('schemaVersion', '1.2');
    expect(parsed).not.toHaveProperty('error');
    expect(parsed).toHaveProperty('data.deviceList', expect.any(Array));
    const { deviceList: list } = parsed.data as { deviceList: { cloud: unknown }[] };
    expect(list).toHaveLength(3);
    // cloud must be boolean, not string
    expect(list[0].cloud).toBe(true);
    expect(list[1].cloud).toBe(false);
    expect(list[2].cloud).toBeNull();
    expect(typeof list[0].cloud).toBe('boolean');
  });

  it('projects the IR cloud cell as null', async () => {
    expect.assertions(6);
    fetchDeviceListMock.mockResolvedValue({
      deviceList: [],
      infraredRemoteList: [
        { deviceId: 'IR1', deviceName: 'TV', remoteType: 'TV', hubDeviceId: 'HUB1', controlType: 'TV' },
      ],
    });

    const res = await runCli(registerDevicesCommand, [
      '--json', '--fields', 'deviceId,cloud',
      'devices', 'list',
    ]);

    expect(res.exitCode).toBeNull();
    const parsed = JSON.parse(res.stdout.join('\n')) as Record<string, unknown>;
    expect(parsed).toHaveProperty('schemaVersion', '1.2');
    expect(parsed).not.toHaveProperty('error');
    expect(parsed).toHaveProperty('data.infraredRemoteList', expect.any(Array));
    const { infraredRemoteList: irList } = parsed.data as { infraredRemoteList: { cloud: unknown }[] };
    expect(irList).toHaveLength(1);
    // cloud must be null for IR remotes, not '—'
    expect(irList[0].cloud).toBeNull();
  });
});
