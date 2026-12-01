import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';

const apiMock = vi.hoisted(() => {
  const instance = { get: vi.fn(), post: vi.fn() };
  class DryRunSignal extends Error {
    constructor(public readonly method: string, public readonly url: string) {
      super('dry-run');
      this.name = 'DryRunSignal';
    }
  }
  return { createClient: vi.fn(() => instance), __instance: instance, DryRunSignal };
});

vi.mock('../../src/api/client.js', () => ({
  createClient: apiMock.createClient,
  ApiError: class ApiError extends Error {
    constructor(message: string, public readonly code: number) { super(message); this.name = 'ApiError'; }
  },
  DryRunSignal: apiMock.DryRunSignal,
}));

import { registerDevicesCommand } from '../../src/commands/devices.js';
import { runCli } from '../helpers/cli.js';
import { updateCacheFromDeviceList, resetListCache } from '../../src/devices/cache.js';
import { expectJsonEnvelopeContainingKeys } from '../helpers/contracts.js';

const AC_ID = 'AC-001';
const CURTAIN_ID = 'CURTAIN-001';
const BLIND_ID = 'BLIND-001';
const RELAY_ID = 'RELAY-001';
const BULB_ID = 'BULB-001';
const BOT_ID = 'BOT-001';
const LAMP_ID = 'LAMP-001';
const STRIP_ID = 'STRIP-001';
const CEILING_ID = 'CEILING-001';

const sampleBody = {
  deviceList: [
    { deviceId: CURTAIN_ID, deviceName: 'Living Curtain', deviceType: 'Curtain', hubDeviceId: 'H1', enableCloudService: true },
    { deviceId: BLIND_ID,   deviceName: 'Bedroom Blind',  deviceType: 'Blind Tilt', hubDeviceId: 'H1', enableCloudService: true },
    { deviceId: RELAY_ID,   deviceName: 'Kitchen Switch', deviceType: 'Relay Switch 2PM', hubDeviceId: 'H1', enableCloudService: true },
    { deviceId: 'RELAY-1', deviceName: 'Single Relay', deviceType: 'Relay Switch 1' },
    { deviceId: 'RELAY-1PM', deviceName: 'Metered Relay', deviceType: 'Relay Switch 1PM' },
    { deviceId: BULB_ID,    deviceName: 'Bedroom Bulb',   deviceType: 'Color Bulb',   hubDeviceId: 'H1', enableCloudService: true },
    { deviceId: BOT_ID,     deviceName: 'Door Bot',       deviceType: 'Bot',          hubDeviceId: 'H1', enableCloudService: true },
    { deviceId: LAMP_ID,    deviceName: 'Desk Lamp',      deviceType: 'Floor Lamp',   hubDeviceId: 'H1', enableCloudService: true },
    { deviceId: STRIP_ID,   deviceName: 'TV Strip',       deviceType: 'Light Strip',  hubDeviceId: 'H1', enableCloudService: true },
    { deviceId: CEILING_ID, deviceName: 'Living Ceiling', deviceType: 'Ceiling Light', hubDeviceId: 'H1', enableCloudService: true },
  ],
  infraredRemoteList: [
    { deviceId: AC_ID, deviceName: 'Living AC', remoteType: 'Air Conditioner', hubDeviceId: 'H1', controlType: 'Air Conditioner' },
  ],
};

describe('devices expand', () => {
  let tmpHome: string;

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(`${os.tmpdir()}/sbcli-expand-`);
    vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
    resetListCache();
    apiMock.__instance.get.mockReset();
    apiMock.__instance.post.mockReset();
    apiMock.createClient.mockReset();
    apiMock.createClient.mockImplementation(() => {
      // Mirror the production client's dry-run interceptor: when --dry-run is
      // in argv, mutating calls throw DryRunSignal without touching the
      // underlying spy (matching the test's expectation that post is never
      // *called through* to the transport in dry-run mode).
      if (process.argv.includes('--dry-run')) {
        return {
          get: apiMock.__instance.get,
          post: async (url: string) => {
            throw new apiMock.DryRunSignal('POST', url);
          },
        };
      }
      return apiMock.__instance;
    });
    apiMock.__instance.post.mockResolvedValue({ data: { body: {} } });
    updateCacheFromDeviceList(sampleBody);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetListCache();
    try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* */ }
  });

  it('translates AC setAll semantic flags to wire format', async () => {
    const res = await runCli(registerDevicesCommand, [
      'devices', 'expand', AC_ID, 'setAll',
      '--temp', '26', '--mode', 'cool', '--fan', 'low', '--power', 'on',
    ]);
    expect(res.exitCode).toBe(null);
    expect(apiMock.__instance.post).toHaveBeenCalledWith(
      `/v1.1/devices/${AC_ID}/commands`,
      { command: 'setAll', parameter: '26,2,2,on', commandType: 'command' }
    );
  });

  it('AC: maps all modes correctly', async () => {
    for (const [mode, int] of [['auto','1'],['cool','2'],['dry','3'],['fan','4'],['heat','5']]) {
      apiMock.__instance.post.mockClear();
      await runCli(registerDevicesCommand, [
        'devices', 'expand', AC_ID, 'setAll',
        '--temp', '22', '--mode', mode, '--fan', 'auto', '--power', 'on',
      ]);
      expect(apiMock.__instance.post).toHaveBeenCalledWith(
        `/v1.1/devices/${AC_ID}/commands`,
        { command: 'setAll', parameter: `22,${int},1,on`, commandType: 'command' }
      );
    }
  });

  it('AC: rejects out-of-range temp', async () => {
    const res = await runCli(registerDevicesCommand, [
      'devices', 'expand', AC_ID, 'setAll',
      '--temp', '99', '--mode', 'cool', '--fan', 'low', '--power', 'on',
    ]);
    expect(res.exitCode).toBe(2);
    expect(res.stderr.join('\n')).toMatch(/--temp.*(<= 30|between 16 and 30)/i);
  });

  it('AC: rejects unknown mode', async () => {
    const res = await runCli(registerDevicesCommand, [
      'devices', 'expand', AC_ID, 'setAll',
      '--temp', '22', '--mode', 'turbo', '--fan', 'low', '--power', 'on',
    ]);
    expect(res.exitCode).toBe(2);
    expect(res.stderr.join('\n')).toContain('cool');
  });

  it('translates Curtain setPosition to wire format', async () => {
    const res = await runCli(registerDevicesCommand, [
      'devices', 'expand', CURTAIN_ID, 'setPosition',
      '--position', '50', '--mode', 'silent',
    ]);
    expect(res.exitCode).toBe(null);
    expect(apiMock.__instance.post).toHaveBeenCalledWith(
      `/v1.1/devices/${CURTAIN_ID}/commands`,
      { command: 'setPosition', parameter: '0,1,50', commandType: 'command' }
    );
  });

  it('Curtain: default mode uses ff', async () => {
    await runCli(registerDevicesCommand, [
      'devices', 'expand', CURTAIN_ID, 'setPosition', '--position', '30',
    ]);
    expect(apiMock.__instance.post).toHaveBeenCalledWith(
      `/v1.1/devices/${CURTAIN_ID}/commands`,
      { command: 'setPosition', parameter: '0,ff,30', commandType: 'command' }
    );
  });

  it('translates Blind Tilt setPosition to wire format', async () => {
    const res = await runCli(registerDevicesCommand, [
      'devices', 'expand', BLIND_ID, 'setPosition',
      '--direction', 'up', '--angle', '50',
    ]);
    expect(res.exitCode).toBe(null);
    expect(apiMock.__instance.post).toHaveBeenCalledWith(
      `/v1.1/devices/${BLIND_ID}/commands`,
      { command: 'setPosition', parameter: 'up;50', commandType: 'command' }
    );
  });

  it('Blind Tilt: rejects invalid direction', async () => {
    const res = await runCli(registerDevicesCommand, [
      'devices', 'expand', BLIND_ID, 'setPosition',
      '--direction', 'left', '--angle', '50',
    ]);
    expect(res.exitCode).toBe(2);
    expect(res.stderr.join('\n')).toContain('up');
  });

  it('translates Relay Switch 2PM setMode to wire format', async () => {
    const res = await runCli(registerDevicesCommand, [
      'devices', 'expand', RELAY_ID, 'setMode',
      '--channel', '2', '--mode', 'momentary',
    ]);
    expect(res.exitCode).toBe(null);
    expect(apiMock.__instance.post).toHaveBeenCalledWith(
      `/v1.1/devices/${RELAY_ID}/commands`,
      { command: 'setMode', parameter: '2;3', commandType: 'command' }
    );
  });

  it.each([
    ['RELAY-1', 'toggle', '0', []],
    ['RELAY-1', 'edge', '1', []],
    ['RELAY-1PM', 'edge', '1', []],
    ['RELAY-1PM', 'detached', '2', ['--channel', '1']],
    ['RELAY-1PM', 'momentary', '3', []],
  ])('sends %s mode %s as a scalar', async (id, mode, parameter, extraFlags) => {
    const result = await runCli(registerDevicesCommand, [
      'devices', 'expand', id, 'setMode', '--mode', mode, ...extraFlags,
    ]);
    expect(result.exitCode).toBeNull();
    expect(apiMock.__instance.post).toHaveBeenCalledWith(
      `/v1.1/devices/${id}/commands`, { command: 'setMode', parameter, commandType: 'command' },
    );
  });

  it.each([
    ['RELAY-1', ['--mode', 'edge', '--channel', '2'], '--channel'],
    ['RELAY-1PM', ['--mode', 'unknown'], '--mode'],
    [RELAY_ID, ['--mode', 'edge'], '--channel'],
    ['UNKNOWN-RELAY', ['--mode', 'edge'], 'devices list'],
  ])('rejects invalid Relay setMode options on %s', async (id, flags, error) => {
    const result = await runCli(registerDevicesCommand, ['devices', 'expand', id, 'setMode', ...flags]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr.join('\n')).toContain(error);
    expect(apiMock.__instance.post).not.toHaveBeenCalled();
  });

  it('Relay: rejects invalid channel', async () => {
    const res = await runCli(registerDevicesCommand, [
      'devices', 'expand', RELAY_ID, 'setMode',
      '--channel', '3', '--mode', 'edge',
    ]);
    expect(res.exitCode).toBe(2);
    expect(res.stderr.join('\n')).toMatch(/--channel.*(<= 2|1 or 2)/i);
  });

  it('dry-run does not send the command', async () => {
    await runCli(registerDevicesCommand, [
      'devices', 'expand', CURTAIN_ID, 'setPosition',
      '--position', '50', '--dry-run',
    ]);
    expect(apiMock.__instance.post).not.toHaveBeenCalled();
  });

  it('IR device annotates response with ir-no-feedback in JSON mode', async () => {
    const res = await runCli(registerDevicesCommand, [
      'devices', 'expand', AC_ID, 'setAll',
      '--temp', '26', '--mode', 'cool', '--fan', 'low', '--power', 'on', '--json',
    ]);
    const out = JSON.parse(res.stdout.join('\n')) as Record<string, unknown>;
    const data = expectJsonEnvelopeContainingKeys(out, ['ok', 'deviceId', 'command', 'parameter', 'subKind']);
    expect(data.subKind).toBe('ir-no-feedback');
  });

  it('rejects unsupported command', async () => {
    const res = await runCli(registerDevicesCommand, [
      'devices', 'expand', CURTAIN_ID, 'turnOn',
    ]);
    expect(res.exitCode).toBe(2);
    expect(res.stderr.join('\n')).toContain("'expand' does not support");
  });

  it('--name resolves device by fuzzy name', async () => {
    const res = await runCli(registerDevicesCommand, [
      'devices', 'expand', '--name', 'Curtain', 'setPosition',
      '--position', '50',
    ]);
    expect(res.exitCode).toBe(null);
    expect(apiMock.__instance.post).toHaveBeenCalledWith(
      `/v1.1/devices/${CURTAIN_ID}/commands`,
      expect.objectContaining({ command: 'setPosition' })
    );
  });

  it('--name-category and --name-room are forwarded to name resolution', async () => {
    updateCacheFromDeviceList({
      deviceList: [
        { deviceId: 'CURTAIN-LR', deviceName: 'Curtain', deviceType: 'Curtain', hubDeviceId: 'H1', enableCloudService: true, roomName: 'Living Room' },
        { deviceId: 'CURTAIN-BR', deviceName: 'Curtain', deviceType: 'Curtain', hubDeviceId: 'H1', enableCloudService: true, roomName: 'Bedroom' },
      ],
      infraredRemoteList: [],
    });

    const res = await runCli(registerDevicesCommand, [
      'devices', 'expand', '--name', 'Curtain', '--name-category', 'physical', '--name-room', 'Bed', 'setPosition',
      '--position', '50',
    ]);
    expect(res.exitCode).toBe(null);
    expect(apiMock.__instance.post).toHaveBeenCalledWith(
      '/v1.1/devices/CURTAIN-BR/commands',
      expect.objectContaining({ command: 'setPosition' }),
    );
  });

  it('setBrightness on Color Bulb sends correct parameter', async () => {
    const res = await runCli(registerDevicesCommand, [
      'devices', 'expand', BULB_ID, 'setBrightness', '--brightness', '50',
    ]);
    expect(res.exitCode).toBe(null);
    expect(apiMock.__instance.post).toHaveBeenCalledWith(
      `/v1.1/devices/${BULB_ID}/commands`,
      { command: 'setBrightness', parameter: '50', commandType: 'command' },
    );
  });

  it('setColor on Color Bulb sends correct parameter', async () => {
    const res = await runCli(registerDevicesCommand, [
      'devices', 'expand', BULB_ID, 'setColor', '--color', '255:0:0',
    ]);
    expect(res.exitCode).toBe(null);
    expect(apiMock.__instance.post).toHaveBeenCalledWith(
      `/v1.1/devices/${BULB_ID}/commands`,
      { command: 'setColor', parameter: '255:0:0', commandType: 'command' },
    );
  });

  it('setColorTemperature on Color Bulb sends correct parameter', async () => {
    const res = await runCli(registerDevicesCommand, [
      'devices', 'expand', BULB_ID, 'setColorTemperature', '--color-temp', '4000',
    ]);
    expect(res.exitCode).toBe(null);
    expect(apiMock.__instance.post).toHaveBeenCalledWith(
      `/v1.1/devices/${BULB_ID}/commands`,
      { command: 'setColorTemperature', parameter: '4000', commandType: 'command' },
    );
  });

  it('setBrightness on unsupported type (Bot) → UsageError', async () => {
    const res = await runCli(registerDevicesCommand, [
      'devices', 'expand', BOT_ID, 'setBrightness', '--brightness', '50',
    ]);
    expect(res.exitCode).toBe(2);
    expect(res.stderr.join('\n')).toMatch(/Bot.*does not support setBrightness/);
  });

  it('setColor on unsupported type (Curtain) → UsageError', async () => {
    const res = await runCli(registerDevicesCommand, [
      'devices', 'expand', CURTAIN_ID, 'setColor', '--color', '255:0:0',
    ]);
    expect(res.exitCode).toBe(2);
    expect(res.stderr.join('\n')).toMatch(/Curtain.*does not support setColor/);
  });

  it('setBrightness on uncached device ID → UsageError asking to run devices list', async () => {
    const res = await runCli(registerDevicesCommand, [
      'devices', 'expand', 'UNKNOWN-999', 'setBrightness', '--brightness', '50',
    ]);
    expect(res.exitCode).toBe(2);
    expect(res.stderr.join('\n')).toMatch(/not in the local cache/);
  });

  it('setBrightness on Color Bulb emits valid JSON envelope in --json mode', async () => {
    const res = await runCli(registerDevicesCommand, [
      'devices', 'expand', BULB_ID, 'setBrightness', '--brightness', '75', '--json',
    ]);
    expect(res.exitCode).toBe(null);
    const parsed = JSON.parse(res.stdout.join('\n')) as Record<string, unknown>;
    const data = parsed.data as Record<string, unknown>;
    expect(data.ok).toBe(true);
    expect(data.command).toBe('setBrightness');
    expect(data.parameter).toBe('75');
    expect(data.deviceId).toBe(BULB_ID);
  });

  it('setBrightness on Floor Lamp (not in catalog, supported by validator) succeeds', async () => {
    const res = await runCli(registerDevicesCommand, [
      'devices', 'expand', LAMP_ID, 'setBrightness', '--brightness', '40',
    ]);
    expect(res.exitCode).toBe(null);
    expect(apiMock.__instance.post).toHaveBeenCalledWith(
      `/v1.1/devices/${LAMP_ID}/commands`,
      { command: 'setBrightness', parameter: '40', commandType: 'command' },
    );
  });

  it('setColor on Light Strip (not in catalog, supported by validator) succeeds', async () => {
    const res = await runCli(registerDevicesCommand, [
      'devices', 'expand', STRIP_ID, 'setColor', '--color', '0:255:0',
    ]);
    expect(res.exitCode).toBe(null);
    expect(apiMock.__instance.post).toHaveBeenCalledWith(
      `/v1.1/devices/${STRIP_ID}/commands`,
      { command: 'setColor', parameter: '0:255:0', commandType: 'command' },
    );
  });

  it('setColor on Ceiling Light (in catalog, no RGB) → UsageError', async () => {
    const res = await runCli(registerDevicesCommand, [
      'devices', 'expand', CEILING_ID, 'setColor', '--color', '255:0:0',
    ]);
    expect(res.exitCode).toBe(2);
    const err = res.stderr.join('\n');
    expect(err).toMatch(/Ceiling Light.*does not support setColor/);
    expect(err).not.toMatch(/Supported on: .*Ceiling Light/);
  });

  it('setBrightness on Ceiling Light (in catalog, supports it) → succeeds', async () => {
    const res = await runCli(registerDevicesCommand, [
      'devices', 'expand', CEILING_ID, 'setBrightness', '--brightness', '60',
    ]);
    expect(res.exitCode).toBe(null);
    expect(apiMock.__instance.post).toHaveBeenCalledWith(
      `/v1.1/devices/${CEILING_ID}/commands`,
      { command: 'setBrightness', parameter: '60', commandType: 'command' },
    );
  });

  it('setAll on non-AC device (Bot) → UsageError', async () => {
    const res = await runCli(registerDevicesCommand, [
      'devices', 'expand', BOT_ID, 'setAll',
      '--temp', '26', '--mode', 'cool', '--fan', 'low', '--power', 'on',
    ]);
    expect(res.exitCode).toBe(2);
    expect(res.stderr.join('\n')).toMatch(/only supported on Air Conditioner/);
  });

  it('setPosition on non-Curtain/Blind device (Bot) → UsageError', async () => {
    const res = await runCli(registerDevicesCommand, [
      'devices', 'expand', BOT_ID, 'setPosition', '--position', '50',
    ]);
    expect(res.exitCode).toBe(2);
    expect(res.stderr.join('\n')).toMatch(/only supported on Curtain/);
  });
});
