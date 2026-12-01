import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createSwitchBotMcpServer } from '../../src/commands/mcp.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { expectJsonEnvelopeContainingKeys } from '../helpers/contracts.js';

const clientInstance = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
}));

const apiMock = vi.hoisted(() => {
  const instance = { get: vi.fn(), post: vi.fn() };
  class DryRunSignal extends Error {
    constructor(public readonly method: string, public readonly url: string) {
      super('dry-run');
      this.name = 'DryRunSignal';
    }
  }
  return {
    createClient: vi.fn(() => instance),
    __instance: instance,
    DryRunSignal,
  };
});

vi.mock('../../src/api/client.js', () => ({
  createClient: apiMock.createClient,
  ApiError: class ApiError extends Error {
    constructor(message: string, public readonly code: number) {
      super(message);
      this.name = 'ApiError';
    }
  },
  DryRunSignal: apiMock.DryRunSignal,
}));

import { registerDevicesCommand } from '../../src/commands/devices.js';
import { ApiError } from '../../src/api/client.js';
import { runCli } from '../helpers/cli.js';
import { getCachedDevice, getCachedStatusEntry, updateCacheFromDeviceList, resetListCache, setCachedStatus, resetStatusCache } from '../../src/devices/cache.js';
import { resetCatalogOverlayCache } from '../../src/devices/catalog.js';

// ---- Helpers -----------------------------------------------------------
const DID = 'DEV-ID';

// v2.6.0: unknown deviceId now exits 2 by default (B-3). The top-level describe
// exercises generic command wiring for a device we deliberately *don't* seed in
// the cache — append --allow-unknown-device so those tests keep exercising the
// pass-through path. Tests that specifically assert the new strict behavior
// call runCli directly without this helper.
async function runCmd(...extra: string[]) {
  return runCli(registerDevicesCommand, [
    'devices',
    'command',
    DID,
    ...extra,
    '--allow-unknown-device',
  ]);
}

function expectPost(command: string, parameter: unknown, commandType = 'command') {
  expect(apiMock.__instance.post).toHaveBeenCalledWith(
    `/v1.1/devices/${DID}/commands`,
    { command, parameter, commandType }
  );
}

// ---- Sample data for list/status ---------------------------------------
const sampleBody = {
  deviceList: [
    {
      deviceId: 'ABC123',
      deviceName: 'Living Lamp',
      deviceType: 'Color Bulb',
      hubDeviceId: 'HUB-1',
      enableCloudService: true,
      roomID: 'R-LIVING',
      roomName: 'Living Room',
      familyName: 'Home',
      controlType: 'Light',
    },
    {
      deviceId: 'BLE-001',
      deviceName: 'Kitchen Bot',
      deviceType: 'Bot',
      hubDeviceId: '000000000000',
      enableCloudService: false,
      roomID: 'defaultRoom',
      roomName: null,
      familyName: 'Home',
      controlType: 'Bot',
    },
    {
      deviceId: 'NOHUB-1',
      deviceName: 'Strip Light',
      deviceType: 'Strip Light 3',
      hubDeviceId: '',
      enableCloudService: true,
      roomID: 'R-LIVING',
      roomName: 'Living Room',
      familyName: 'Home',
      controlType: 'Light',
    },
  ],
  infraredRemoteList: [
    {
      deviceId: 'IR-001',
      deviceName: 'TV',
      remoteType: 'TV',
      hubDeviceId: 'HUB-1',
      controlType: 'TV',
    },
  ],
};

describe('devices command', () => {
  let tmpHome: string;
  beforeEach(() => {
    // Redirect the cache dir to an ephemeral tmp path so the new 1h default
    // list-cache TTL doesn't short-circuit the mocked HTTP client using a
    // real ~/.switchbot/devices.json that might exist on the dev machine.
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sbcli-devtest-'));
    vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
    resetListCache();
    apiMock.__instance.get.mockReset();
    apiMock.__instance.post.mockReset();
    apiMock.createClient.mockReset();
    apiMock.createClient.mockImplementation(() => apiMock.__instance);
    apiMock.__instance.post.mockResolvedValue({ data: { body: {} } });
  });

  afterEach(() => {
    resetCatalogOverlayCache();
    vi.restoreAllMocks();
    resetListCache();
    resetStatusCache();
    try {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  it.each(['DVD Player', 'DVD', 'Projector', 'Camera', 'Air Purifier', 'Water Heater', 'Robot Vacuum Cleaner'])(
    'discovers %s from inventory and sends built-in power with no feedback', async remoteType => {
      updateCacheFromDeviceList({
        deviceList: [],
        infraredRemoteList: [{ deviceId: 'IR-REMOTE', deviceName: 'Remote', remoteType }],
      });
      const description = await runCli(registerDevicesCommand, ['--json', 'devices', 'describe', 'IR-REMOTE']);
      const { data } = JSON.parse(description.stdout.join('\n'));
      expect(data.device.remoteType).toBe(remoteType);
      expect(data.capabilities.commands).toContainEqual(expect.objectContaining({
        command: 'turnOn', safetyTier: 'ir-fire-forget',
      }));
      const commands = await runCli(registerDevicesCommand, ['--json', 'devices', 'commands', remoteType]);
      expect(JSON.parse(commands.stdout.join('\n')).data[0].commands).toContainEqual(expect.objectContaining({
        command: 'turnOff', safetyTier: 'ir-fire-forget',
      }));
      const result = await runCli(registerDevicesCommand, ['--json', 'devices', 'command', 'IR-REMOTE', 'turnOn']);
      expect(JSON.parse(result.stdout.join('\n')).data).toMatchObject({
        subKind: 'ir-no-feedback', verification: { verifiable: false },
      });
      expect(apiMock.__instance.post).toHaveBeenCalledWith('/v1.1/devices/IR-REMOTE/commands', {
        command: 'turnOn', commandType: 'command', parameter: 'default',
      });
    },
  );

  // =====================================================================
  // list
  // =====================================================================
  describe('list', () => {
    it('keeps cloud service unknown in old metadata without a cloud flag', async () => {
      const body = {
        deviceList: [{ deviceId: 'CLIP', deviceName: 'MindClip', deviceType: 'AI MindClip' }],
        infraredRemoteList: [],
      };
      updateCacheFromDeviceList(body);
      const cachePath = path.join(tmpHome, '.switchbot', 'devices.json');
      const legacy = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      delete legacy.inventoryComplete;
      fs.writeFileSync(cachePath, JSON.stringify(legacy));
      resetListCache();
      const result = await runCli(registerDevicesCommand, ['--cache', '5m', 'devices', 'list', '--json']);
      expect(JSON.parse(result.stdout.join('\n')).data.deviceList).toStrictEqual(body.deviceList);
      expect(apiMock.__instance.get).not.toHaveBeenCalled();
    });

    it('preserves Curtain and optional metadata across warm reads and disk reloads', async () => {
      const body = {
        deviceList: [
          { deviceId: 'CLIP', deviceName: 'MindClip', deviceType: 'AI MindClip' },
          { deviceId: 'KATA', deviceName: 'Kata', deviceType: 'Kata Friends' },
          { deviceId: 'CURTAIN', deviceName: 'Curtain', deviceType: 'Curtain 4', enableCloudService: false,
            curtainDevicesIds: [], calibrate: false, group: false, master: false, openDirection: null, hubDeviceId: null },
          { deviceId: 'KEYPAD', deviceName: 'Keypad', deviceType: 'Keypad', lockDeviceId: null },
        ],
        infraredRemoteList: [],
      };
      apiMock.__instance.get.mockResolvedValueOnce({ data: { body } });
      for (const stage of ['cold', 'warm', 'reload']) {
        if (stage === 'reload') resetListCache();
        const result = await runCli(registerDevicesCommand, ['--cache', '5m', 'devices', 'list', '--json']);
        expect(JSON.parse(result.stdout.join('\n')).data.deviceList, stage).toStrictEqual(body.deviceList);
      }
      expect(apiMock.__instance.get).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['legacy', 'Keypad'],
      ['fresh', 'Keypad'],
      ['legacy', 'Lock Vision'],
      ['legacy', 'Lock Vision Pro'],
    ])('refreshes a %s snapshot to restore the full %s inventory', async (snapshot, deviceType) => {
      const keypad = {
        deviceId: 'KEYPAD', deviceName: 'Security Device', deviceType, lockDeviceId: 'LOCK',
        keyList: [{ id: 123, password: 'fake-encrypted-passcode', iv: 'fake-iv' }],
      };
      const inventoryResponse = { data: { body: { deviceList: [keypad], infraredRemoteList: [] } } };
      const cachePath = path.join(tmpHome, '.switchbot', 'devices.json');
      updateCacheFromDeviceList(inventoryResponse.data.body);
      if (snapshot === 'legacy') {
        const legacy = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
        delete legacy.inventoryComplete;
        delete legacy.devices.KEYPAD.lockDeviceId;
        fs.writeFileSync(cachePath, JSON.stringify(legacy));
      }
      resetListCache();
      expect(getCachedDevice('KEYPAD')?.type).toBe(deviceType);
      apiMock.__instance.get.mockResolvedValueOnce(inventoryResponse);
      const result = await runCli(registerDevicesCommand, ['--cache', '5m', 'devices', 'list', '--json']);
      expect(JSON.parse(result.stdout.join('\n')).data.deviceList).toStrictEqual([keypad]);
      expect(apiMock.__instance.get.mock.calls).toEqual([['/v1.1/devices']]);
      const disk = fs.readFileSync(cachePath, 'utf8');
      expect(disk).not.toMatch(/keyList|fake-encrypted-passcode|fake-iv/);
      expect(JSON.parse(disk)).toMatchObject({ inventoryComplete: false, devices: { KEYPAD: { lockDeviceId: 'LOCK' } } });

      apiMock.__instance.get.mockRejectedValueOnce(new ApiError('inventory failed', 190));
      const failed = await runCli(registerDevicesCommand, ['--cache', '5m', 'devices', 'list', '--json']);
      expect(failed.exitCode).not.toBeNull();
      expect(JSON.parse(failed.stdout.join('\n')).error.message).toContain('inventory failed');
    });

    it('makes one live inventory request when describe misses in an account with a key list', async () => {
      const body = {
        deviceList: [{
          deviceId: 'LOCK', deviceName: 'Lock', deviceType: 'Lock Vision',
          keyList: [{ id: 123, password: 'fake-encrypted-passcode', iv: 'fake-iv' }],
        }],
        infraredRemoteList: [],
      };
      updateCacheFromDeviceList(body);
      apiMock.__instance.get.mockResolvedValue({ data: { body } });

      const result = await runCli(registerDevicesCommand, ['--cache', '5m', '--json', 'devices', 'describe', 'MISSING']);
      expect(result.exitCode).not.toBeNull();
      expect(JSON.parse(result.stdout.join('\n')).error.message).toContain('MISSING');
      expect(apiMock.__instance.get.mock.calls).toEqual([['/v1.1/devices']]);
    });

    it('preserves Vision Doorbell lock bindings in cold and warm JSON inventory', async () => {
      const doorbell = { deviceName: 'Doorbell', deviceType: 'Vision Doorbell', hubDeviceId: '000000000000', enableCloudService: true };
      const deviceList = [
        { ...doorbell, deviceId: 'A', lockDeviceId: '112233445566' },
        { ...doorbell, deviceId: 'B', lockDeviceId: null },
        { ...doorbell, deviceId: 'C' },
      ];
      apiMock.__instance.get.mockResolvedValueOnce({ data: { body: { deviceList, infraredRemoteList: [] } } });
      for (const cacheState of ['cold', 'warm']) {
        resetListCache();
        const result = await runCli(registerDevicesCommand, ['--cache', '5m', 'devices', 'list', '--json']);
        expect(JSON.parse(result.stdout.join('\n')).data.deviceList, cacheState).toStrictEqual(deviceList);
      }
      expect(apiMock.__instance.get).toHaveBeenCalledTimes(1);

      const server = createSwitchBotMcpServer();
      const client = new Client({ name: 'inventory-test', version: '1' });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      vi.stubEnv('SWITCHBOT_TOKEN', 'offline-test');
      vi.stubEnv('SWITCHBOT_SECRET', 'offline-test');
      try {
        await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
        const tools = await client.listTools();
        expect(tools.tools.find(tool => tool.name === 'list_devices')?.outputSchema)
          .toHaveProperty('properties.deviceList.items.properties.lockDeviceId');
        const list = await client.callTool({ name: 'list_devices', arguments: {} });
        expect(list.isError).toBeFalsy();
        expect(JSON.parse(JSON.stringify(list.structuredContent?.deviceList))).toStrictEqual(deviceList);
        for (const expected of deviceList) {
          const description = await client.callTool({ name: 'describe_device', arguments: { deviceId: expected.deviceId } });
          expect(description.isError).toBeFalsy();
          expect(description.structuredContent?.device).toHaveProperty('device', expected);
        }
        expect(apiMock.__instance.get).toHaveBeenCalledTimes(1);
      } finally {
        vi.unstubAllEnvs();
        await Promise.all([client.close(), server.close()]);
      }
    });

    it('selects lockDeviceId in both JSON inventory field projections', async () => {
      const deviceList = [
        { deviceId: 'A', deviceName: 'Doorbell', deviceType: 'Vision Doorbell', lockDeviceId: '112233445566' },
        { deviceId: 'B', deviceName: 'Meter', deviceType: 'Meter' },
      ];
      const expected = [{ lockDeviceId: '112233445566' }, { lockDeviceId: null }];
      apiMock.__instance.get.mockResolvedValueOnce({ data: { body: { deviceList, infraredRemoteList: [] } } });
      for (const flags of [['--json'], ['--format', 'json']]) {
        const result = await runCli(registerDevicesCommand, [...flags, '--fields', 'lockDeviceId', 'devices', 'list']);
        expect(result.exitCode).toBeNull();
        const { data } = JSON.parse(result.stdout.join('\n'));
        expect(flags[0] === '--json' ? data.deviceList : data).toEqual(expected);
      }
    });

    it('renders a table with physical + IR devices in default mode', async () => {
      apiMock.__instance.get.mockResolvedValue({ data: { body: sampleBody } });
      const res = await runCli(registerDevicesCommand, ['devices', 'list']);
      const out = res.stdout.join('\n');
      expect(apiMock.__instance.get).toHaveBeenCalledWith('/v1.1/devices');
      expect(out).toContain('ABC123');
      expect(out).toContain('Living Lamp');
      // IR type shown without [IR] prefix; category column shows 'ir'
      expect(out).toContain('TV');
      expect(out).toContain('ir');
      expect(out).not.toContain('[IR]');
      expect(out).toContain('3 physical device');
      expect(out).toContain('1 IR remote');
    });

    it('accepts the "ls" alias and behaves like "list"', async () => {
      apiMock.__instance.get.mockResolvedValue({ data: { body: sampleBody } });
      const res = await runCli(registerDevicesCommand, ['devices', 'ls']);
      expect(apiMock.__instance.get).toHaveBeenCalledWith('/v1.1/devices');
      expect(res.stdout.join('\n')).toContain('ABC123');
    });

    it('shows family and room columns with --wide', async () => {
      apiMock.__instance.get.mockResolvedValue({ data: { body: sampleBody } });
      const res = await runCli(registerDevicesCommand, ['devices', 'list', '--wide']);
      const out = res.stdout.join('\n');
      expect(out).toContain('family');
      expect(out).toContain('room');
      expect(out).toContain('Home');
      expect(out).toContain('Living Room');
    });

    it('renders controlType column for physical and IR devices with --wide', async () => {
      apiMock.__instance.get.mockResolvedValue({ data: { body: sampleBody } });
      const res = await runCli(registerDevicesCommand, ['devices', 'list', '--wide']);
      const out = res.stdout.join('\n');
      expect(out).toContain('controlType');
      // physical row: 'Light' from controlType
      const lampRow = out.split('\n').find((l) => l.includes('ABC123'));
      expect(lampRow).toContain('Light');
      // IR row also surfaces controlType
      const tvRow = out.split('\n').find((l) => l.includes('IR-001'));
      expect(tvRow).toContain('TV');
    });

    it('renders missing controlType as em-dash with --wide', async () => {
      apiMock.__instance.get.mockResolvedValue({
        data: {
          body: {
            deviceList: [
              {
                deviceId: 'NO-CTYPE',
                deviceName: 'Legacy',
                deviceType: 'Bot',
                hubDeviceId: 'HUB',
                enableCloudService: true,
              },
            ],
            infraredRemoteList: [],
          },
        },
      });
      const res = await runCli(registerDevicesCommand, ['devices', 'list', '--wide']);
      const row = res.stdout.join('\n').split('\n').find((l) => l.includes('NO-CTYPE'));
      expect(row).toContain('—');
    });

    it('renders empty-string controlType and missing deviceType as em-dash with --wide', async () => {
      apiMock.__instance.get.mockResolvedValue({
        data: {
          body: {
            deviceList: [
              {
                deviceId: 'AI-DEV',
                deviceName: 'AI MindClip',
                hubDeviceId: '',
                enableCloudService: true,
                familyName: 'Home',
                roomID: 'R1',
                roomName: 'Office',
                controlType: '',
              },
            ],
            infraredRemoteList: [],
          },
        },
      });
      const res = await runCli(registerDevicesCommand, ['devices', 'list', '--wide']);
      const row = res.stdout.join('\n').split('\n').find((l) => l.includes('AI-DEV'));
      expect(row).toBeDefined();
      expect(row).not.toContain('undefined');
      // type column shows 'Unknown Device' when both deviceType and controlType are empty
      expect(row).toContain('Unknown Device');
      // controlType column (position 5) should render as em-dash
      expect(row!.match(/—/g)?.length).toBeGreaterThanOrEqual(1);
    });

    it('cache hit in --json keeps physical devices whose deviceType is missing', async () => {
      apiMock.__instance.get.mockResolvedValueOnce({
        data: {
          body: {
            deviceList: [
              {
                deviceId: 'AI-DEV',
                deviceName: 'AI MindClip',
                hubDeviceId: '',
                enableCloudService: true,
                familyName: 'Home',
                roomID: 'R1',
                roomName: 'Office',
                controlType: '',
              },
            ],
            infraredRemoteList: [],
          },
        },
      });

      const first = await runCli(registerDevicesCommand, ['--json', 'devices', 'list']);
      expect(first.exitCode).toBeNull();
      const firstParsed = JSON.parse(first.stdout.join('\n'));
      expect(firstParsed.data.deviceList).toHaveLength(1);
      expect(firstParsed.data.deviceList[0].deviceId).toBe('AI-DEV');
      expect(apiMock.__instance.get).toHaveBeenCalledTimes(1);

      const second = await runCli(registerDevicesCommand, ['--json', 'devices', 'list']);
      expect(second.exitCode).toBeNull();
      const secondParsed = JSON.parse(second.stdout.join('\n'));
      expect(secondParsed.data.deviceList).toHaveLength(1);
      expect(secondParsed.data.deviceList[0].deviceId).toBe('AI-DEV');
      expect(secondParsed.data.deviceList[0].deviceType).toBeUndefined();
      expect(apiMock.__instance.get).toHaveBeenCalledTimes(1);
    });

    it('cached controlType fallback remains a fallback for describe warnings', async () => {
      apiMock.__instance.get.mockResolvedValueOnce({
        data: {
          body: {
            deviceList: [
              {
                deviceId: 'AI-FALLBACK',
                deviceName: 'AI MindClip',
                hubDeviceId: '',
                enableCloudService: true,
                controlType: 'MindClip',
              },
            ],
            infraredRemoteList: [],
          },
        },
      });

      const first = await runCli(registerDevicesCommand, ['--json', 'devices', 'list']);
      expect(first.exitCode).toBeNull();
      expect(apiMock.__instance.get).toHaveBeenCalledTimes(1);

      const second = await runCli(registerDevicesCommand, ['devices', 'describe', 'AI-FALLBACK']);
      expect(second.exitCode).toBeNull();
      expect(second.stderr.join('\n')).toContain('deviceType not reported by API');
      expect(second.stdout.join('\n')).toContain('MindClip');
      expect(apiMock.__instance.get).toHaveBeenCalledTimes(1);
    });

    it('renders roomID column for physical devices with --wide', async () => {
      apiMock.__instance.get.mockResolvedValue({ data: { body: sampleBody } });
      const res = await runCli(registerDevicesCommand, ['devices', 'list', '--wide']);
      const out = res.stdout.join('\n');
      expect(out).toContain('roomID');
      const lampRow = out.split('\n').find((l) => l.includes('ABC123'));
      expect(lampRow).toContain('R-LIVING');
    });

    it('renders null roomName as em-dash with --wide', async () => {
      apiMock.__instance.get.mockResolvedValue({
        data: {
          body: {
            deviceList: [
              {
                deviceId: 'X',
                deviceName: 'N',
                deviceType: 'T',
                hubDeviceId: 'HUB',
                enableCloudService: true,
                familyName: 'F',
                roomName: null,
              },
            ],
            infraredRemoteList: [],
          },
        },
      });
      const res = await runCli(registerDevicesCommand, ['devices', 'list', '--wide']);
      expect(res.stdout.join('\n')).toContain('—');
    });

    it('renders empty-string hubDeviceId as em-dash with --wide', async () => {
      apiMock.__instance.get.mockResolvedValue({
        data: {
          body: {
            deviceList: [
              {
                deviceId: 'EMPTY-HUB',
                deviceName: 'Gadget',
                deviceType: 'Strip Light 3',
                hubDeviceId: '',
                enableCloudService: true,
                familyName: 'Home',
                roomName: 'Bedroom',
              },
            ],
            infraredRemoteList: [],
          },
        },
      });
      const res = await runCli(registerDevicesCommand, ['devices', 'list', '--wide']);
      const out = res.stdout.join('\n');
      expect(out).toContain('EMPTY-HUB');
      expect(out).toContain('—');
    });

    it('in --json mode, outputs raw body and skips the table', async () => {
      apiMock.__instance.get.mockResolvedValue({ data: { body: sampleBody } });
      const res = await runCli(registerDevicesCommand, ['devices', 'list', '--json']);
      const out = res.stdout.join('\n');
      expect(out).toContain('"deviceList"');
      expect(out).toContain('"infraredRemoteList"');
      expect(out).not.toContain('| deviceName');
    });

    it('applies --fields projection even when --json shorthand is used', async () => {
      apiMock.__instance.get.mockResolvedValue({ data: { body: sampleBody } });
      const result = await runCli(
        registerDevicesCommand,
        ['--json', '--fields', 'deviceId,deviceName', 'devices', 'list'],
      );
      expect(result.exitCode).toBeNull();
      const parsed = JSON.parse(result.stdout.join('\n')) as Record<string, unknown>;
      const data = (parsed.data ?? parsed) as Record<string, unknown>;
      const deviceList = data.deviceList as Array<Record<string, unknown>>;
      expect(deviceList).toHaveLength(3);
      expect(deviceList[0]).toHaveProperty('deviceId');
      expect(deviceList[0]).toHaveProperty('deviceName');
      // Must NOT contain deviceType or hubDeviceId
      expect(deviceList[0]).not.toHaveProperty('deviceType');
      expect(deviceList[0]).not.toHaveProperty('hubDeviceId');
    });

    it('--json --fields id,name resolves alias inputs to canonical output keys', async () => {
      // Stable schema: response keys must be canonical regardless of whether
      // the user passed an alias (id/name) or the canonical name (deviceId/
      // deviceName). Tools that consume --json should not have to know which
      // form the caller used.
      apiMock.__instance.get.mockResolvedValue({ data: { body: sampleBody } });
      const result = await runCli(
        registerDevicesCommand,
        ['--json', '--fields', 'id,name', 'devices', 'list'],
      );
      expect(result.exitCode).toBeNull();
      const parsed = JSON.parse(result.stdout.join('\n')) as Record<string, unknown>;
      const data = (parsed.data ?? parsed) as Record<string, unknown>;
      const deviceList = data.deviceList as Array<Record<string, unknown>>;
      expect(deviceList[0]).toHaveProperty('deviceId');
      expect(deviceList[0]).toHaveProperty('deviceName');
      // Aliases must NOT leak into the output schema.
      expect(deviceList[0]).not.toHaveProperty('id');
      expect(deviceList[0]).not.toHaveProperty('name');
    });

    it('prints "No devices found" when both lists are empty', async () => {
      apiMock.__instance.get.mockResolvedValue({
        data: { body: { deviceList: [], infraredRemoteList: [] } },
      });
      const res = await runCli(registerDevicesCommand, ['devices', 'list']);
      expect(res.stdout.join('\n')).toContain('No devices found');
    });

    it('invokes handleError (exit 1) when the client throws', async () => {
      apiMock.__instance.get.mockRejectedValue(new Error('network down'));
      const res = await runCli(registerDevicesCommand, ['devices', 'list']);
      expect(res.exitCode).toBe(1);
      expect(res.stderr.join('\n')).toContain('network down');
    });

    it('IR remotes inherit family/room/roomID from their bound Hub', async () => {
      apiMock.__instance.get.mockResolvedValue({
        data: {
          body: {
            deviceList: [
              {
                deviceId: 'HUB-MAIN',
                deviceName: 'Living Room Hub',
                deviceType: 'Hub 2',
                hubDeviceId: '',
                enableCloudService: true,
                familyName: 'HomeA',
                roomID: 'R-HUB-ROOM',
                roomName: 'Living Room',
              },
            ],
            infraredRemoteList: [
              {
                deviceId: 'IR-TV',
                deviceName: 'TV',
                remoteType: 'TV',
                hubDeviceId: 'HUB-MAIN',
              },
              {
                deviceId: 'IR-ORPHAN',
                deviceName: 'Orphan',
                remoteType: 'Fan',
                hubDeviceId: 'HUB-MISSING',
              },
            ],
          },
        },
      });
      const res = await runCli(registerDevicesCommand, ['devices', 'list', '--wide']);
      const out = res.stdout.join('\n');
      // Row for IR-TV should show HomeA / R-HUB-ROOM / Living Room inherited from HUB-MAIN
      const irTvRow = out.split('\n').find((l) => l.includes('IR-TV'));
      expect(irTvRow).toBeDefined();
      expect(irTvRow).toContain('HomeA');
      expect(irTvRow).toContain('R-HUB-ROOM');
      expect(irTvRow).toContain('Living Room');
      // Row for IR-ORPHAN points at a missing hub → both columns fall back to —
      const orphanRow = out.split('\n').find((l) => l.includes('IR-ORPHAN'));
      expect(orphanRow).toBeDefined();
      expect(orphanRow).not.toContain('HomeA');
    });
  });

  describe('list --format', () => {
    it('--format=tsv outputs tab-separated data', async () => {
      apiMock.__instance.get.mockResolvedValue({ data: { body: sampleBody } });
      const res = await runCli(registerDevicesCommand, ['devices', 'list', '--format', 'tsv']);
      const lines = res.stdout.join('\n').split('\n');
      expect(lines[0]).toContain('deviceId\t');
      expect(lines[0]).toContain('deviceName');
      expect(lines[1]).toContain('ABC123\t');
      expect(lines[1]).toContain('Living Lamp');
    });

    it('--format=tsv --fields=deviceId,type shows only those columns', async () => {
      apiMock.__instance.get.mockResolvedValue({ data: { body: sampleBody } });
      const res = await runCli(registerDevicesCommand, ['devices', 'list', '--format', 'tsv', '--fields', 'deviceId,type']);
      const lines = res.stdout.join('\n').split('\n');
      expect(lines[0]).toBe('deviceId\ttype');
      expect(lines[1]).toContain('ABC123');
      expect(lines[1]).not.toContain('Living Lamp');
    });

    it('--fields id,name aliases resolve to deviceId/deviceName columns (bug #22)', async () => {
      apiMock.__instance.get.mockResolvedValue({ data: { body: sampleBody } });
      const res = await runCli(registerDevicesCommand, ['devices', 'list', '--format', 'tsv', '--fields', 'id,name']);
      const lines = res.stdout.join('\n').split('\n');
      // Header row must show the resolved canonical column names
      expect(lines[0]).toBe('deviceId\tdeviceName');
      // Data rows must contain the device id and name values
      expect(lines[1]).toBe('ABC123\tLiving Lamp');
    });

    it('--fields roomName resolves to the room column (API canonical alias)', async () => {
      apiMock.__instance.get.mockResolvedValue({ data: { body: sampleBody } });
      const res = await runCli(registerDevicesCommand, ['devices', 'list', '--format', 'tsv', '--fields', 'roomName']);
      const lines = res.stdout.join('\n').split('\n');
      expect(lines[0]).toBe('room');
      expect(lines).toContain('Living Room');
    });

    it('--format=id outputs one deviceId per line', async () => {
      apiMock.__instance.get.mockResolvedValue({ data: { body: sampleBody } });
      const res = await runCli(registerDevicesCommand, ['devices', 'list', '--format', 'id']);
      const lines = res.stdout.join('\n').split('\n').filter(Boolean);
      expect(lines).toContain('ABC123');
      expect(lines).toContain('BLE-001');
      expect(lines.every((l) => !l.includes('\t'))).toBe(true);
    });

    it('--format=jsonl outputs one JSON object per line', async () => {
      apiMock.__instance.get.mockResolvedValue({ data: { body: sampleBody } });
      const res = await runCli(registerDevicesCommand, ['devices', 'list', '--format', 'jsonl']);
      const lines = res.stdout.join('\n').split('\n').filter(Boolean);
      const first = JSON.parse(lines[0]);
      expect(first.deviceId).toBe('ABC123');
      expect(first.deviceName).toBe('Living Lamp');
    });

    it('--format=yaml outputs YAML documents', async () => {
      apiMock.__instance.get.mockResolvedValue({ data: { body: sampleBody } });
      const res = await runCli(registerDevicesCommand, ['devices', 'list', '--format', 'yaml']);
      const out = res.stdout.join('\n');
      expect(out).toContain('---');
      expect(out).toContain('deviceId: ABC123');
      expect(out).toContain('deviceName: Living Lamp');
    });

    it('--format=table still shows the footer summary', async () => {
      apiMock.__instance.get.mockResolvedValue({ data: { body: sampleBody } });
      const res = await runCli(registerDevicesCommand, ['devices', 'list', '--format', 'table']);
      const out = res.stdout.join('\n');
      expect(out).toContain('3 physical device');
      expect(out).toContain('1 IR remote');
    });

    it('--format=tsv suppresses the footer summary', async () => {
      apiMock.__instance.get.mockResolvedValue({ data: { body: sampleBody } });
      const res = await runCli(registerDevicesCommand, ['devices', 'list', '--format', 'tsv']);
      const out = res.stdout.join('\n');
      expect(out).not.toContain('physical device');
    });

    it('--filter category=physical shows only physical devices in table mode', async () => {
      apiMock.__instance.get.mockResolvedValue({ data: { body: sampleBody } });
      const res = await runCli(registerDevicesCommand, ['devices', 'list', '--filter', 'category=physical']);
      const out = res.stdout.join('\n');
      expect(out).toContain('BLE-001');
      expect(out).not.toContain('IR-001');
    });

    it('--filter category=ir shows only IR remotes in table mode', async () => {
      apiMock.__instance.get.mockResolvedValue({ data: { body: sampleBody } });
      const res = await runCli(registerDevicesCommand, ['devices', 'list', '--filter', 'category=ir']);
      const out = res.stdout.join('\n');
      expect(out).not.toContain('BLE-001');
      expect(out).toContain('IR-001');
    });

    it('--filter deviceType=Color Bulb accepts API canonical field name', async () => {
      apiMock.__instance.get.mockResolvedValue({ data: { body: sampleBody } });
      const res = await runCli(registerDevicesCommand, ['devices', 'list', '--filter', 'deviceType=Color Bulb', '--json']);
      const out = JSON.parse(res.stdout.join('\n'));
      expect(out.data.deviceList).toHaveLength(1);
      expect(out.data.deviceList[0].deviceId).toBe('ABC123');
    });

    it('--filter deviceName=Kitchen accepts API canonical field name', async () => {
      apiMock.__instance.get.mockResolvedValue({ data: { body: sampleBody } });
      const res = await runCli(registerDevicesCommand, ['devices', 'list', '--filter', 'deviceName=Kitchen', '--json']);
      const out = JSON.parse(res.stdout.join('\n'));
      expect(out.data.deviceList).toHaveLength(1);
      expect(out.data.deviceList[0].deviceId).toBe('BLE-001');
    });

    it('--filter deviceId=ABC123 matches by id', async () => {
      apiMock.__instance.get.mockResolvedValue({ data: { body: sampleBody } });
      const res = await runCli(registerDevicesCommand, ['devices', 'list', '--filter', 'deviceId=ABC123', '--json']);
      const out = JSON.parse(res.stdout.join('\n'));
      expect(out.data.deviceList).toHaveLength(1);
      expect(out.data.deviceList[0].deviceId).toBe('ABC123');
    });

    it('--filter --json applies filter to JSON output', async () => {
      apiMock.__instance.get.mockResolvedValue({ data: { body: sampleBody } });
      const res = await runCli(registerDevicesCommand, ['devices', 'list', '--filter', 'category=physical', '--json']);
      const out = JSON.parse(res.stdout.join('\n'));
      expect(out.data.deviceList).toHaveLength(3);
      expect(out.data.infraredRemoteList).toHaveLength(0);
    });

    it('--filter name~Kitchen uses substring match (bug #39)', async () => {
      apiMock.__instance.get.mockResolvedValue({ data: { body: sampleBody } });
      const res = await runCli(registerDevicesCommand, ['devices', 'list', '--filter', 'name~Kitchen', '--json']);
      const out = JSON.parse(res.stdout.join('\n'));
      expect(out.data.deviceList).toHaveLength(1);
      expect(out.data.deviceList[0].deviceId).toBe('BLE-001');
    });

    it('--filter type=/regex/ uses case-insensitive regex (bug #39)', async () => {
      apiMock.__instance.get.mockResolvedValue({ data: { body: sampleBody } });
      const res = await runCli(registerDevicesCommand, ['devices', 'list', '--filter', 'type=/^Strip.*/', '--json']);
      const out = JSON.parse(res.stdout.join('\n'));
      expect(out.data.deviceList).toHaveLength(1);
      expect(out.data.deviceList[0].deviceId).toBe('NOHUB-1');
    });

    it('--filter with invalid regex exits 2 with UsageError (bug #39)', async () => {
      apiMock.__instance.get.mockResolvedValue({ data: { body: sampleBody } });
      const res = await runCli(registerDevicesCommand, ['devices', 'list', '--filter', 'name=/[unterminated/']);
      expect(res.exitCode).toBe(2);
      expect(res.stderr.join('\n')).toMatch(/Invalid regex/i);
    });

    it('--filter combines AND clauses across ops (bug #39)', async () => {
      apiMock.__instance.get.mockResolvedValue({ data: { body: sampleBody } });
      const res = await runCli(registerDevicesCommand, [
        'devices', 'list', '--filter', 'category=physical,name~Lamp', '--json',
      ]);
      const out = JSON.parse(res.stdout.join('\n'));
      expect(out.data.deviceList).toHaveLength(1);
      expect(out.data.deviceList[0].deviceId).toBe('ABC123');
    });

    it('--filter controlType=Bot filters by controlType', async () => {
      apiMock.__instance.get.mockResolvedValue({ data: { body: sampleBody } });
      const res = await runCli(registerDevicesCommand, ['devices', 'list', '--filter', 'controlType=Bot', '--json']);
      const out = JSON.parse(res.stdout.join('\n'));
      expect(out.data.deviceList).toHaveLength(1);
      expect(out.data.deviceList[0].deviceId).toBe('BLE-001');
    });

    it('--filter roomName=Living filters by roomName (API canonical name)', async () => {
      apiMock.__instance.get.mockResolvedValue({ data: { body: sampleBody } });
      const res = await runCli(registerDevicesCommand, ['devices', 'list', '--filter', 'roomName=Living', '--json']);
      const out = JSON.parse(res.stdout.join('\n'));
      // ABC123 and NOHUB-1 both have roomName='Living Room'; BLE-001 has null
      expect(out.data.deviceList).toHaveLength(2);
      expect(out.data.deviceList.map((d: { deviceId: string }) => d.deviceId)).not.toContain('BLE-001');
    });

    it('--filter family=Home filters by familyName', async () => {
      apiMock.__instance.get.mockResolvedValue({ data: { body: sampleBody } });
      const res = await runCli(registerDevicesCommand, ['devices', 'list', '--filter', 'family=Home', '--json']);
      const out = JSON.parse(res.stdout.join('\n'));
      expect(out.data.deviceList).toHaveLength(3);
    });

    it('--filter hub=HUB-1 filters by hubDeviceId', async () => {
      apiMock.__instance.get.mockResolvedValue({ data: { body: sampleBody } });
      const res = await runCli(registerDevicesCommand, ['devices', 'list', '--filter', 'hub=HUB-1', '--json']);
      const out = JSON.parse(res.stdout.join('\n'));
      expect(out.data.deviceList).toHaveLength(1);
      expect(out.data.deviceList[0].deviceId).toBe('ABC123');
    });

    it('--filter cloud=true filters by enableCloudService', async () => {
      apiMock.__instance.get.mockResolvedValue({ data: { body: sampleBody } });
      const res = await runCli(registerDevicesCommand, ['devices', 'list', '--filter', 'cloud=true', '--json']);
      const out = JSON.parse(res.stdout.join('\n'));
      // ABC123 (true) and NOHUB-1 (true); BLE-001 (false) excluded
      expect(out.data.deviceList).toHaveLength(2);
      expect(out.data.deviceList.map((d: { deviceId: string }) => d.deviceId)).not.toContain('BLE-001');
    });

    it('--filter roomID=R-LIVING filters by roomID', async () => {
      apiMock.__instance.get.mockResolvedValue({ data: { body: sampleBody } });
      const res = await runCli(registerDevicesCommand, ['devices', 'list', '--filter', 'roomID=R-LIVING', '--json']);
      const out = JSON.parse(res.stdout.join('\n'));
      expect(out.data.deviceList).toHaveLength(2);
      expect(out.data.deviceList.map((d: { deviceId: string }) => d.deviceId)).not.toContain('BLE-001');
    });
  });

  // =====================================================================
  // status
  // =====================================================================
  describe('status', () => {
    it('key-value prints every field in the response body', async () => {
      apiMock.__instance.get.mockResolvedValue({
        data: { body: { power: 'on', battery: 87 } },
      });
      const res = await runCli(registerDevicesCommand, ['devices', 'status', 'ABC']);
      expect(apiMock.__instance.get).toHaveBeenCalledWith('/v1.1/devices/ABC/status');
      const out = res.stdout.join('\n');
      expect(out).toContain('power');
      expect(out).toContain('on');
      expect(out).toContain('battery');
      expect(out).toContain('87');
    });

    it('in --json mode, outputs the raw body as JSON', async () => {
      apiMock.__instance.get.mockResolvedValue({
        data: { body: { power: 'off' } },
      });
      const res = await runCli(registerDevicesCommand, ['devices', 'status', 'XYZ', '--json']);
      expect(res.stdout.join('\n')).toContain('"power"');
      expect(JSON.parse(res.stdout.join('\n')).data.deviceType).toBe('');
    });

    it('annotates empty status bodies as unsupported in --json mode', async () => {
      updateCacheFromDeviceList({
        deviceList: [{
          deviceId: 'AI-EMPTY',
          deviceName: 'AI MindClip',
          enableCloudService: true,
          hubDeviceId: '',
        }],
        infraredRemoteList: [],
      });
      apiMock.__instance.get.mockResolvedValue({
        data: { body: {} },
      });
      const res = await runCli(registerDevicesCommand, ['devices', 'status', 'AI-EMPTY', '--json']);
      const out = JSON.parse(res.stdout.join('\n'));
      expect(out.data.supported).toBe(false);
      expect(out.data.note).toMatch(/does not expose cloud status/i);
    });

    it('adds a stale-reading hint for zeroed Meter status without onlineStatus', async () => {
      updateCacheFromDeviceList({
        deviceList: [{
          deviceId: 'METER-D9',
          deviceName: 'Dead Meter',
          deviceType: 'Meter',
          enableCloudService: true,
          hubDeviceId: 'HUB-1',
        }],
        infraredRemoteList: [],
      });
      apiMock.__instance.get.mockResolvedValue({
        data: { body: { battery: 0, temperature: 0, humidity: 0 } },
      });
      const res = await runCli(registerDevicesCommand, ['devices', 'status', 'METER-D9', '--json']);
      const out = JSON.parse(res.stdout.join('\n'));
      expect(out.data.hint).toMatch(/stale/i);
      expect(out.data.hint).toMatch(/batteries|hub connectivity/i);
    });

    // P2 — identity injection
    describe('identity injection (P2)', () => {
      it('preserves the status type without a list cache and when the cache conflicts', async () => {
        apiMock.__instance.get.mockResolvedValue({
          data: { body: { deviceId: 'API-ID', deviceType: 'Hub 4', temperature: 24 } },
        });
        const cold = await runCli(registerDevicesCommand, ['--cache', '5m', '--json', 'devices', 'status', 'HUB']);
        const coldStatus = JSON.parse(cold.stdout.join('\n')).data;
        expect(coldStatus).toMatchObject({ deviceId: 'HUB', deviceType: 'Hub 4' });
        const cached = getCachedStatusEntry('HUB', 5 * 60_000);
        expect(cached).not.toBeNull();

        updateCacheFromDeviceList({
          deviceList: [{ deviceId: 'HUB', deviceName: 'Hub', deviceType: 'Meter' }],
          infraredRemoteList: [],
        });
        const warm = await runCli(registerDevicesCommand, ['--cache', '5m', '--json', 'devices', 'status', 'HUB']);
        expect(JSON.parse(warm.stdout.join('\n')).data).toMatchObject({
          deviceId: 'HUB', deviceType: 'Hub 4', fetchedAt: cached?.fetchedAt,
        });
        expect(apiMock.__instance.get.mock.calls).toEqual([['/v1.1/devices/HUB/status']]);
      });

      it('injects deviceId and deviceType into unsupported (empty body) status response', async () => {
        updateCacheFromDeviceList({
          deviceList: [{
            deviceId: 'IR-FAKE',
            deviceName: 'Fake IR',
            deviceType: 'DIY IR Remote',
            enableCloudService: true,
            hubDeviceId: 'HUB-1',
          }],
          infraredRemoteList: [],
        });
        apiMock.__instance.get.mockResolvedValue({
          data: { body: {} },
        });
        const res = await runCli(registerDevicesCommand, ['devices', 'status', 'IR-FAKE', '--json']);
        const out = JSON.parse(res.stdout.join('\n'));
        expect(out.data.deviceId).toBe('IR-FAKE');
        expect(out.data.deviceType).toBe('DIY IR Remote');
        expect(out.data.supported).toBe(false);
      });

      it('injects deviceId and deviceType into a normal (supported) status response', async () => {
        updateCacheFromDeviceList({
          deviceList: [{
            deviceId: 'BULB-01',
            deviceName: 'Office Bulb',
            deviceType: 'Color Bulb',
            enableCloudService: true,
            hubDeviceId: '',
          }],
          infraredRemoteList: [],
        });
        apiMock.__instance.get.mockResolvedValue({
          data: { body: { power: 'on', brightness: 80 } },
        });
        const res = await runCli(registerDevicesCommand, ['devices', 'status', 'BULB-01', '--json']);
        const out = JSON.parse(res.stdout.join('\n'));
        expect(out.data.deviceId).toBe('BULB-01');
        expect(out.data.deviceType).toBe('Color Bulb');
        expect(out.data.power).toBe('on');
        expect(out.data.brightness).toBe(80);
      });

      it('keeps injected status identity authoritative over raw API fields', async () => {
        updateCacheFromDeviceList({
          deviceList: [{
            deviceId: 'FALLBACK-01',
            deviceName: 'MindClip',
            controlType: 'MindClip',
            enableCloudService: true,
            hubDeviceId: '',
          }],
          infraredRemoteList: [],
        });
        apiMock.__instance.get.mockResolvedValue({
          data: { body: { deviceId: 'STALE-ID', deviceType: '', power: 'on' } },
        });

        const res = await runCli(registerDevicesCommand, ['devices', 'status', 'FALLBACK-01', '--json']);
        const out = JSON.parse(res.stdout.join('\n'));
        expect(out.data.deviceId).toBe('FALLBACK-01');
        expect(out.data.deviceType).toBe('MindClip');
        expect(out.data.power).toBe('on');
      });
    });

    it('exits 1 when the API throws', async () => {
      apiMock.__instance.get.mockRejectedValue(new Error('device offline'));
      const res = await runCli(registerDevicesCommand, ['devices', 'status', 'BLE']);
      expect(res.exitCode).toBe(1);
      expect(res.stderr.join('\n')).toContain('device offline');
    });

    describe('batch mode / --strict', () => {
      it('keeps exit 0 on partial failures by default', async () => {
        apiMock.__instance.get.mockImplementation((url: string) => {
          if (url === '/v1.1/devices/BATCH-OK/status') {
            return Promise.resolve({ data: { body: { power: 'on' } } });
          }
          if (url === '/v1.1/devices/BATCH-FAIL/status') {
            return Promise.reject(new Error('device offline'));
          }
          throw new Error(`unexpected url: ${url}`);
        });

        const res = await runCli(registerDevicesCommand, [
          '--json', 'devices', 'status', '--ids', 'BATCH-OK,BATCH-FAIL',
        ]);

        expect(res.exitCode).toBeNull();
        const parsed = JSON.parse(res.stdout.find((line) => line.trim().startsWith('{')) ?? '');
        expect(parsed.data).toHaveLength(2);
        expect(parsed.data[0]).toMatchObject({ deviceId: 'BATCH-OK', ok: true, power: 'on' });
        expect(parsed.data[1]).toMatchObject({ deviceId: 'BATCH-FAIL', ok: false, error: 'device offline' });
      });

      it('exits 1 on partial failures when --strict is set', async () => {
        apiMock.__instance.get.mockImplementation((url: string) => {
          if (url === '/v1.1/devices/BATCH-OK/status') {
            return Promise.resolve({ data: { body: { deviceType: 'Hub 4', battery: 80 } } });
          }
          if (url === '/v1.1/devices/BATCH-FAIL/status') {
            return Promise.reject(new Error('timeout'));
          }
          throw new Error(`unexpected url: ${url}`);
        });

        const res = await runCli(registerDevicesCommand, [
          '--json', 'devices', 'status', '--ids', 'BATCH-OK,BATCH-FAIL', '--strict',
        ]);

        expect(res.exitCode).toBe(1);
        const parsed = JSON.parse(res.stdout.find((line) => line.trim().startsWith('{')) ?? '');
        expect(parsed.data).toHaveLength(2);
        expect(parsed.data[0]).toMatchObject({ deviceId: 'BATCH-OK', ok: true, deviceType: 'Hub 4', battery: 80 });
        expect(parsed.data[1]).toMatchObject({ deviceId: 'BATCH-FAIL', ok: false, error: 'timeout' });
      });

      it('exits 1 with --strict when every batch status fails', async () => {
        apiMock.__instance.get.mockRejectedValue(new Error('offline'));

        const res = await runCli(registerDevicesCommand, [
          '--json', 'devices', 'status', '--ids', 'FAIL-1,FAIL-2', '--strict',
        ]);

        expect(res.exitCode).toBe(1);
        const parsed = JSON.parse(res.stdout.find((line) => line.trim().startsWith('{')) ?? '');
        expect(parsed.data).toHaveLength(2);
        expect(parsed.data[0]).toMatchObject({ deviceId: 'FAIL-1', ok: false, error: 'offline' });
        expect(parsed.data[1]).toMatchObject({ deviceId: 'FAIL-2', ok: false, error: 'offline' });
      });

      it('keeps exit 0 with --strict when every batch status succeeds', async () => {
        apiMock.__instance.get.mockImplementation((url: string) => {
          if (url === '/v1.1/devices/BATCH-1/status') {
            return Promise.resolve({ data: { body: { power: 'on' } } });
          }
          if (url === '/v1.1/devices/BATCH-2/status') {
            return Promise.resolve({ data: { body: { power: 'off' } } });
          }
          throw new Error(`unexpected url: ${url}`);
        });

        const res = await runCli(registerDevicesCommand, [
          '--json', 'devices', 'status', '--ids', 'BATCH-1,BATCH-2', '--strict',
        ]);

        expect(res.exitCode).toBeNull();
        const parsed = JSON.parse(res.stdout.find((line) => line.trim().startsWith('{')) ?? '');
        expect(parsed.data).toHaveLength(2);
        expect(parsed.data[0]).toMatchObject({ deviceId: 'BATCH-1', ok: true, power: 'on' });
        expect(parsed.data[1]).toMatchObject({ deviceId: 'BATCH-2', ok: true, power: 'off' });
      });

      it('warns on stderr when --strict is used with a single device ID', async () => {
        apiMock.__instance.get.mockResolvedValue({
          data: { body: { power: 'on' } },
        });

        const res = await runCli(registerDevicesCommand, [
          'devices', 'status', 'SINGLE-DEV', '--strict',
        ]);

        expect(res.exitCode).toBeNull();
        expect(res.stderr.join('\n')).toMatch(/--strict.*(no effect|batch)/i);
      });
    });

    it('supports --format=tsv', async () => {
      apiMock.__instance.get.mockResolvedValue({
        data: { body: { power: 'on', battery: 87, temperature: 22 } },
      });
      const res = await runCli(registerDevicesCommand, [
        'devices', 'status', 'ABC', '--format', 'tsv',
      ]);
      const out = res.stdout.join('\n');
      expect(out).toContain('power\tbattery\ttemperature');
      expect(out).toContain('on\t87\t22');
    });

    it('--format id outputs the injected deviceId', async () => {
      apiMock.__instance.get.mockResolvedValue({
        data: { body: { power: 'on', battery: 87 } },
      });
      const res = await runCli(registerDevicesCommand, [
        'devices', 'status', 'DEV123', '--format', 'id',
      ]);
      expect(res.exitCode).toBeNull();
      expect(res.stdout.join('\n')).toContain('DEV123');
    });

    it('supports --format json (array of objects)', async () => {
      apiMock.__instance.get.mockResolvedValue({
        data: { body: { power: 'off', battery: 50 } },
      });
      const res = await runCli(registerDevicesCommand, [
        'devices', 'status', 'ABC', '--format', 'json',
      ]);
      const parsed = JSON.parse(res.stdout.join('\n'));
      expect(Array.isArray(parsed.data)).toBe(true);
      // fetchedAt is added by the CLI; verify other fields are present
      expect(parsed.data[0].power).toBe('off');
      expect(parsed.data[0].battery).toBe(50);
      expect(parsed.data[0].fetchedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });

    it('serializes nested objects to JSON strings in tsv output', async () => {
      apiMock.__instance.get.mockResolvedValue({
        data: {
          body: {
            power: 'on',
            calibration: { min: 0, max: 100 },
            tags: ['living', 'main'],
            battery: 90,
          },
        },
      });
      const res = await runCli(registerDevicesCommand, [
        'devices', 'status', 'DEV1', '--format', 'tsv',
      ]);
      const lines = res.stdout.join('\n').split('\n');
      // Headers
      expect(lines[0]).toContain('calibration');
      expect(lines[0]).toContain('tags');
      // Values: nested object and array are JSON-stringified
      expect(lines[1]).toContain('{"min":0,"max":100}');
      expect(lines[1]).toContain('["living","main"]');
    });

    it('preserves nested objects as real values in --format json', async () => {
      apiMock.__instance.get.mockResolvedValue({
        data: {
          body: {
            power: 'on',
            motion: { x: 1, y: 2 },
            modes: ['eco', 'turbo'],
          },
        },
      });
      const res = await runCli(registerDevicesCommand, [
        'devices', 'status', 'DEV2', '--format', 'json',
      ]);
      const parsed = JSON.parse(res.stdout.join('\n'));
      expect(parsed.data[0].power).toBe('on');
      // Nested object/array fields come through as real JS values.
      expect(parsed.data[0].motion).toEqual({ x: 1, y: 2 });
      expect(parsed.data[0].modes).toEqual(['eco', 'turbo']);
    });

    it('null status fields appear as empty string in tsv', async () => {
      apiMock.__instance.get.mockResolvedValue({
        data: { body: { power: 'on', battery: null } },
      });
      const res = await runCli(registerDevicesCommand, [
        'devices', 'status', 'DEV3', '--format', 'tsv',
      ]);
      const lines = res.stdout.join('\n').split('\n');
      // deviceId and deviceType are now injected before the body fields
      // null maps to empty string in cellToString; fetchedAt column is also present
      expect(lines[0]).toContain('deviceId\tdeviceType\tpower\tbattery');
      expect(lines[1]).toContain('DEV3\t\ton\t');
    });

    // P1 — FIELD_ALIASES dispatch on --fields
    describe('--fields alias resolution (P1)', () => {
      it('resolves "batt" → battery, "humid" → humidity (tsv)', async () => {
        apiMock.__instance.get.mockResolvedValue({
          data: { body: { power: 'on', battery: 87, humidity: 42, temperature: 22 } },
        });
        const res = await runCli(registerDevicesCommand, [
          'devices', 'status', 'D1', '--format', 'tsv', '--fields', 'batt,humid',
        ]);
        const lines = res.stdout.join('\n').split('\n');
        expect(lines[0]).toBe('battery\thumidity');
        expect(lines[1]).toBe('87\t42');
      });

      it('resolves "temp" → temperature (not colorTemperature) even when both are present', async () => {
        apiMock.__instance.get.mockResolvedValue({
          data: { body: { temperature: 24, colorTemperature: 4000, battery: 50 } },
        });
        const res = await runCli(registerDevicesCommand, [
          'devices', 'status', 'D1', '--format', 'tsv', '--fields', 'temp',
        ]);
        const lines = res.stdout.join('\n').split('\n');
        expect(lines[0]).toBe('temperature');
        expect(lines[1]).toBe('24');
      });

      it('resolves "kelvin" → colorTemperature', async () => {
        apiMock.__instance.get.mockResolvedValue({
          data: { body: { temperature: 24, colorTemperature: 4000 } },
        });
        const res = await runCli(registerDevicesCommand, [
          'devices', 'status', 'D1', '--format', 'tsv', '--fields', 'kelvin',
        ]);
        const lines = res.stdout.join('\n').split('\n');
        expect(lines[0]).toBe('colorTemperature');
        expect(lines[1]).toBe('4000');
      });

      it('is case-insensitive (BATT, Battery, BaTt all resolve the same way)', async () => {
        apiMock.__instance.get.mockResolvedValue({
          data: { body: { battery: 77 } },
        });
        for (const f of ['BATT', 'Battery', 'BaTt']) {
          apiMock.__instance.get.mockResolvedValueOnce({ data: { body: { battery: 77 } } });
          const res = await runCli(registerDevicesCommand, [
            'devices', 'status', 'D1', '--format', 'tsv', '--fields', f,
          ]);
          expect(res.stdout.join('\n').split('\n')[0]).toBe('battery');
        }
      });

      it('passes canonical names through unchanged', async () => {
        apiMock.__instance.get.mockResolvedValue({
          data: { body: { power: 'on', battery: 90 } },
        });
        const res = await runCli(registerDevicesCommand, [
          'devices', 'status', 'D1', '--format', 'tsv', '--fields', 'power,battery',
        ]);
        expect(res.stdout.join('\n').split('\n')[0]).toBe('power\tbattery');
      });

      it('exits 2 with candidate list on unknown field', async () => {
        apiMock.__instance.get.mockResolvedValue({
          data: { body: { power: 'on', battery: 80 } },
        });
        const res = await runCli(registerDevicesCommand, [
          'devices', 'status', 'D1', '--format', 'tsv', '--fields', 'zombie',
        ]);
        expect(res.exitCode).toBe(2);
        const err = res.stderr.join('\n');
        expect(err).toMatch(/zombie/);
        expect(err).toMatch(/Supported|power|battery/i);
      });

      it('preserves user input order in output', async () => {
        apiMock.__instance.get.mockResolvedValue({
          data: { body: { power: 'on', battery: 80, humidity: 40 } },
        });
        const res = await runCli(registerDevicesCommand, [
          'devices', 'status', 'D1', '--format', 'tsv', '--fields', 'humid,power,batt',
        ]);
        expect(res.stdout.join('\n').split('\n')[0]).toBe('humidity\tpower\tbattery');
      });
    });

    describe('fetchedAt from cache (C-1)', () => {
      it('fetchedAt reflects stored cache timestamp, not render time', async () => {
        // Use a timestamp in the past but within the 1h TTL window
        const storedDate = new Date(Date.now() - 5 * 60 * 1000); // 5 minutes ago
        const storedTime = storedDate.toISOString();
        const cachedBody = { power: 'on', battery: 90 };
        // Seed the in-memory status cache with a fixed past timestamp
        setCachedStatus('CACHED-DEV', cachedBody, storedDate);

        // No HTTP call should be needed; the cache should be used
        const res = await runCli(registerDevicesCommand, [
          '--cache', '1h',
          'devices', 'status', 'CACHED-DEV', '--json',
        ]);
        expect(apiMock.__instance.get).not.toHaveBeenCalledWith(
          '/v1.1/devices/CACHED-DEV/status'
        );
        const out = JSON.parse(res.stdout.join('\n'));
        const data: Record<string, unknown> = out.data ?? out;
        expect(data.fetchedAt).toBe(storedTime);
      });

      it('falls back to live API when cached entry is older than the TTL', async () => {
        // Seed an entry that is 10 minutes old with a 5-minute TTL → stale
        const staleDate = new Date(Date.now() - 10 * 60 * 1000);
        setCachedStatus('STALE-DEV', { power: 'on' }, staleDate);

        apiMock.__instance.get.mockResolvedValue({
          data: { statusCode: 100, body: { power: 'off', battery: 70 } },
        });

        const res = await runCli(registerDevicesCommand, [
          '--cache', '5m',
          'devices', 'status', 'STALE-DEV', '--json',
        ]);

        expect(apiMock.__instance.get).toHaveBeenCalledWith('/v1.1/devices/STALE-DEV/status');
        const out = JSON.parse(res.stdout.join('\n'));
        const data: Record<string, unknown> = out.data ?? out;
        expect(data.power).toBe('off');
      });
    });
  });

  // =====================================================================
  // command — generic behavior (parameter parsing, flags, error paths)
  // =====================================================================
  describe('command — generic behavior', () => {
    it('does not treat an unrecognized IR type as permission for a built-in command', async () => {
      updateCacheFromDeviceList({
        deviceList: [],
        infraredRemoteList: [{ deviceId: 'REMOTE', deviceName: 'Remote', remoteType: 'Unlisted IR model' }],
      });
      const builtin = await runCli(registerDevicesCommand, ['--json', 'devices', 'command', 'REMOTE', 'unlock']);
      expect(builtin.exitCode).toBe(2);
      expect(JSON.parse(builtin.stdout.join('\n')).error.context.validationKind).toBe('unknown-device-type');
      expect(apiMock.__instance.post).not.toHaveBeenCalled();
      const custom = await runCli(registerDevicesCommand, ['devices', 'command', 'REMOTE', 'unlock', '--type', 'customize']);
      expect(custom.exitCode).toBeNull();
      expect(apiMock.__instance.post).toHaveBeenCalledTimes(1);
    });

    it('honors persisted catalog restrictions during executable preflight, including custom IR', async () => {
      updateCacheFromDeviceList({
        deviceList: [
          { deviceId: 'FRAME', deviceName: 'Gallery', deviceType: 'AI Art Frame 2' },
          { deviceId: 'UNKNOWN', deviceName: 'Unknown', deviceType: 'Art Frame Lum' },
        ],
        infraredRemoteList: [{ deviceId: 'REMOTE', deviceName: 'Remote', remoteType: 'TV' }],
      });
      const dir = path.join(tmpHome, '.switchbot');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'catalog.json'), JSON.stringify([
        { type: 'AI Art Frame Luma', readOnly: true }, { type: 'TV', readOnly: true },
      ]));
      resetCatalogOverlayCache();
      for (const [id, cmd, flags, validationKind] of [
        ['FRAME', 'next', [], 'read-only-device'],
        ['REMOTE', 'MyButton', ['--type', 'customize'], 'read-only-device'],
        ['UNKNOWN', 'next', [], 'unknown-device-type'],
      ] as const) {
        const result = await runCli(registerDevicesCommand, ['--json', 'devices', 'command', id, cmd, ...flags]);
        expect(result.exitCode, id).toBe(2);
        expect(JSON.parse(result.stdout.join('\n')).error.context.validationKind).toBe(validationKind);
      }
      fs.writeFileSync(path.join(dir, 'catalog.json'), JSON.stringify([{ type: 'AI Art Frame Luma', remove: true }]));
      resetCatalogOverlayCache();
      const removed = await runCli(registerDevicesCommand, ['--json', 'devices', 'command', 'FRAME', 'next']);
      expect(JSON.parse(removed.stdout.join('\n')).error.context.validationKind).toBe('unknown-device-type');
      expect(apiMock.__instance.post).not.toHaveBeenCalled();
    });

    it('requires a known target before permitting image deletion', async () => {
      for (const flags of [[], ['--allow-unknown-device'], ['--allow-unknown-device', '--type', 'customize']]) {
        const res = await runCli(registerDevicesCommand, [
          '--json', 'devices', 'command', DID, 'DeLeTeImAgE', 'oldest', '--yes', ...flags,
        ]);
        expect(res.exitCode).toBe(2);
        expect(JSON.parse(res.stdout.join('\n')).error).toMatchObject({
          kind: 'guard', context: { deviceId: DID }, hint: expect.stringContaining('switchbot --no-cache devices list'),
        });
      }
      apiMock.__instance.get.mockResolvedValue({ data: { body: {
        deviceList: [{ deviceId: DID, deviceName: 'Gallery', deviceType: 'AI Art Frame 2' }], infraredRemoteList: [],
      } } });
      await runCli(registerDevicesCommand, ['--no-cache', 'devices', 'list']);
      const preview = await runCli(registerDevicesCommand, ['--json', 'devices', 'command', DID, 'deleteImage', 'oldest', '--explain']);
      expect(JSON.parse(preview.stdout.join('\n')).data).toMatchObject({
        deviceType: 'AI Art Frame 2', requiresConfirmation: true, recommendedMode: 'review-before-execute',
      });
      expect(apiMock.__instance.post).not.toHaveBeenCalled();
    });

    it('explains repeat safety for a frame deletion, a plug command and an unknown IR action without sending them', async () => {
      updateCacheFromDeviceList({
        deviceList: [
          { deviceId: 'FRAME', deviceName: 'Gallery', deviceType: 'AI Art Frame 2' },
          { deviceId: 'PLUG', deviceName: 'Socket', deviceType: 'Plug Mini (IT)' },
        ],
        infraredRemoteList: [{ deviceId: 'IR', deviceName: 'Remote', remoteType: 'TV', hubDeviceId: 'HUB' }],
      });
      for (const [id, cmd, args, idempotent, recommendedMode, riskLevel] of [
        ['FRAME', 'DeleteImage', ['oldest'], false, 'review-before-execute', 'high'],
        ['PLUG', 'turnOn', [], true, 'plan', 'medium'],
        ['PLUG', 'toggle', [], false, 'plan', 'medium'],
        ['IR', 'turnOn', ['--type', 'customize'], null, 'plan', 'medium'],
      ] as const) {
        const res = await runCli(registerDevicesCommand, ['--json', 'devices', 'command', id, cmd, ...args, '--explain']);
        expect(JSON.parse(res.stdout.join('\n')).data).toMatchObject({ idempotent, recommendedMode, riskLevel });
      }
      expect(apiMock.__instance.post).not.toHaveBeenCalled();
    });

    it('defaults parameter to "default" and commandType to "command" when none given', async () => {
      await runCmd('turnOn');
      expectPost('turnOn', 'default');
    });

    it('passes plain-string parameter through unchanged', async () => {
      await runCmd('setColor', '255:0:0');
      expectPost('setColor', '255:0:0');
    });

    it('parses JSON-object parameter into an object', async () => {
      await runCmd('startClean', '{"action":"sweep","param":{"fanLevel":2}}');
      expectPost('startClean', { action: 'sweep', param: { fanLevel: 2 } });
    });

    it('keeps malformed JSON parameter as a plain string (no throw)', async () => {
      await runCmd('setAll', 'not json {');
      expectPost('setAll', 'not json {');
    });

    it('passes --type customize through as commandType', async () => {
      await runCmd('MyButton', '--type', 'customize');
      expectPost('MyButton', 'default', 'customize');
    });

    it('prints a success line in default output mode', async () => {
      const res = await runCmd('turnOn');
      expect(res.stdout.join('\n')).toContain('Command sent: turnOn');
    });

    it('prints key-value extras when response body has fields', async () => {
      apiMock.__instance.post.mockResolvedValue({
        data: { body: { commandId: 'cmd-xyz' } },
      });
      const res = await runCmd('turnOn');
      const out = res.stdout.join('\n');
      expect(out).toContain('commandId');
      expect(out).toContain('cmd-xyz');
    });

    it('does not try to print key-value when body is empty', async () => {
      const res = await runCmd('turnOn');
      expect(res.stdout.length).toBe(1);
    });

    it('in --json mode, outputs raw body and skips success line', async () => {
      apiMock.__instance.post.mockResolvedValue({
        data: { body: { commandId: 'cmd-json' } },
      });
      const res = await runCmd('turnOn', '--json');
      const out = res.stdout.join('\n');
      expect(out).toContain('"commandId": "cmd-json"');
      expect(out).not.toContain('Command sent');
    });

    it('exits 1 when the API throws (e.g. 161 device offline)', async () => {
      apiMock.__instance.post.mockRejectedValue(
        new Error('Device offline (check Wi-Fi / Bluetooth connection)')
      );
      const res = await runCmd('turnOn');
      expect(res.exitCode).toBe(1);
      expect(res.stderr.join('\n')).toContain('Device offline');
    });

    it('exits 2 when deviceId is not in the local cache (B-3, 2.6.0)', async () => {
      const res = await runCli(registerDevicesCommand, [
        'devices', 'command', DID, 'turnOn',
      ]);
      expect(res.exitCode).toBe(2);
      expect(res.stderr.join('\n')).toMatch(/not in local cache/i);
      expect(apiMock.__instance.post).not.toHaveBeenCalled();
    });

    it('passes through with a soft note when --allow-unknown-device is set', async () => {
      const res = await runCli(registerDevicesCommand, [
        'devices', 'command', DID, 'turnOn', '--allow-unknown-device',
      ]);
      expect(res.exitCode).toBeNull();
      expect(res.stderr.join('\n')).toMatch(
        /not in the local cache.*switchbot devices list/i,
      );
      expect(apiMock.__instance.post).toHaveBeenCalled();
    });

    it('does not print the cache-miss hint when the device is in the local cache', async () => {
      updateCacheFromDeviceList({
        deviceList: [
          { deviceId: DID, deviceName: 'Cached Bot', deviceType: 'Bot', hubDeviceId: 'HUB-1', enableCloudService: true },
        ],
        infraredRemoteList: [],
      });
      const res = await runCli(registerDevicesCommand, [
        'devices', 'command', DID, 'turnOn',
      ]);
      expect(res.stderr.join('\n')).not.toMatch(/not in the local cache/i);
    });
  });

  // =====================================================================
  // Physical devices — by type
  // =====================================================================

  describe('device: Bot', () => {
    it('turnOn', async () => {
      await runCmd('turnOn');
      expectPost('turnOn', 'default');
    });
    it('turnOff', async () => {
      await runCmd('turnOff');
      expectPost('turnOff', 'default');
    });
    it('press', async () => {
      await runCmd('press');
      expectPost('press', 'default');
    });
  });

  describe('device: Curtain / Curtain 3', () => {
    it('turnOn opens the curtain', async () => {
      await runCmd('turnOn');
      expectPost('turnOn', 'default');
    });
    it('turnOff closes the curtain', async () => {
      await runCmd('turnOff');
      expectPost('turnOff', 'default');
    });
    it('pause', async () => {
      await runCmd('pause');
      expectPost('pause', 'default');
    });
    it('setPosition with "index,mode,position" string', async () => {
      await runCmd('setPosition', '0,ff,80');
      expectPost('setPosition', '0,ff,80');
    });
  });

  describe('device: Lock / Lock Pro / Lock Ultra', () => {
    it('lock', async () => {
      await runCmd('lock');
      expectPost('lock', 'default');
    });
    it('unlock', async () => {
      await runCmd('unlock');
      expectPost('unlock', 'default');
    });
    it('deadbolt (release latch)', async () => {
      await runCmd('deadbolt');
      expectPost('deadbolt', 'default');
    });
  });

  describe('device: Lock Lite', () => {
    it('lock', async () => {
      await runCmd('lock');
      expectPost('lock', 'default');
    });
    it('unlock', async () => {
      await runCmd('unlock');
      expectPost('unlock', 'default');
    });
  });

  describe('device: Plug / Plug Mini', () => {
    it('turnOn', async () => {
      await runCmd('turnOn');
      expectPost('turnOn', 'default');
    });
    it('turnOff', async () => {
      await runCmd('turnOff');
      expectPost('turnOff', 'default');
    });
    it('toggle (Plug Mini)', async () => {
      await runCmd('toggle');
      expectPost('toggle', 'default');
    });
  });

  describe('device: Relay Switch 1 / 1PM', () => {
    it('turnOn', async () => {
      await runCmd('turnOn');
      expectPost('turnOn', 'default');
    });
    it('turnOff', async () => {
      await runCmd('turnOff');
      expectPost('turnOff', 'default');
    });
    it('toggle', async () => {
      await runCmd('toggle');
      expectPost('toggle', 'default');
    });
    it('setMode 0 (toggle)', async () => {
      await runCmd('setMode', '0');
      expectPost('setMode', '0');
    });
    it('setMode 3 (momentary)', async () => {
      await runCmd('setMode', '3');
      expectPost('setMode', '3');
    });
  });

  describe('device: Relay Switch 2PM (dual-channel)', () => {
    it('turnOn channel 1', async () => {
      await runCmd('turnOn', '1');
      expectPost('turnOn', '1');
    });
    it('turnOff channel 2', async () => {
      await runCmd('turnOff', '2');
      expectPost('turnOff', '2');
    });
    it('toggle channel 1', async () => {
      await runCmd('toggle', '1');
      expectPost('toggle', '1');
    });
    it('setMode "1;0" (channel;mode)', async () => {
      await runCmd('setMode', '1;0');
      expectPost('setMode', '1;0');
    });
    it('setPosition 50 (roller percent)', async () => {
      await runCmd('setPosition', '50');
      expectPost('setPosition', '50');
    });
  });

  describe('device: Humidifier', () => {
    it('turnOn', async () => {
      await runCmd('turnOn');
      expectPost('turnOn', 'default');
    });
    it('setMode auto', async () => {
      await runCmd('setMode', 'auto');
      expectPost('setMode', 'auto');
    });
    it('setMode preset 101 (34%)', async () => {
      await runCmd('setMode', '101');
      expectPost('setMode', '101');
    });
    it('setMode preset 103 (100%)', async () => {
      await runCmd('setMode', '103');
      expectPost('setMode', '103');
    });
    it('setMode with custom humidity 55', async () => {
      await runCmd('setMode', '55');
      expectPost('setMode', '55');
    });
  });

  describe('device: Evaporative Humidifier', () => {
    it('setMode with JSON object {mode, targetHumidify}', async () => {
      await runCmd('setMode', '{"mode":7,"targetHumidify":50}');
      expectPost('setMode', { mode: 7, targetHumidify: 50 });
    });
    it('setChildLock true', async () => {
      await runCmd('setChildLock', 'true');
      expectPost('setChildLock', 'true');
    });
    it('setChildLock false', async () => {
      await runCmd('setChildLock', 'false');
      expectPost('setChildLock', 'false');
    });
  });

  describe('device: Air Purifier VOC / PM2.5', () => {
    it('setMode JSON with mode + fanGear', async () => {
      await runCmd('setMode', '{"mode":2,"fanGear":3}');
      expectPost('setMode', { mode: 2, fanGear: 3 });
    });
    it('setChildLock "1"', async () => {
      await runCmd('setChildLock', '1');
      expectPost('setChildLock', '1');
    });
  });

  describe('device: Color Bulb', () => {
    it('turnOn', async () => {
      await runCmd('turnOn');
      expectPost('turnOn', 'default');
    });
    it('toggle', async () => {
      await runCmd('toggle');
      expectPost('toggle', 'default');
    });
    it('setBrightness mid-range', async () => {
      await runCmd('setBrightness', '75');
      expectPost('setBrightness', '75');
    });
    it('setColor R:G:B', async () => {
      await runCmd('setColor', '122:80:20');
      expectPost('setColor', '122:80:20');
    });
    it('setColorTemperature 2700', async () => {
      await runCmd('setColorTemperature', '2700');
      expectPost('setColorTemperature', '2700');
    });
    it('setColorTemperature 6500', async () => {
      await runCmd('setColorTemperature', '6500');
      expectPost('setColorTemperature', '6500');
    });
  });

  describe('device: Strip Light', () => {
    it('setBrightness', async () => {
      await runCmd('setBrightness', '30');
      expectPost('setBrightness', '30');
    });
    it('setColor', async () => {
      await runCmd('setColor', '0:255:0');
      expectPost('setColor', '0:255:0');
    });
  });

  describe('device: Ceiling Light / Ceiling Light Pro', () => {
    it('setBrightness 1 (min)', async () => {
      await runCmd('setBrightness', '1');
      expectPost('setBrightness', '1');
    });
    it('setBrightness 100 (max)', async () => {
      await runCmd('setBrightness', '100');
      expectPost('setBrightness', '100');
    });
    it('setBrightness -1 (negative positional parameter reaches validation)', async () => {
      // Regression for bug #53: Commander used to swallow "-1" as an unknown
      // option token. With allowUnknownOption on the `command` subcommand
      // negative numbers are now treated as the parameter positional and
      // reach the API (the device then returns 190 for out-of-range values,
      // but that's a device-layer concern, not a CLI parsing failure).
      await runCmd('setBrightness', '-1');
      expectPost('setBrightness', '-1');
    });
    it('setColorTemperature', async () => {
      await runCmd('setColorTemperature', '4000');
      expectPost('setColorTemperature', '4000');
    });
  });

  describe('device: Smart Radiator Thermostat', () => {
    it('turnOn / turnOff', async () => {
      await runCmd('turnOff');
      expectPost('turnOff', 'default');
    });
    it('setMode 4 (comfort)', async () => {
      await runCmd('setMode', '4');
      expectPost('setMode', '4');
    });
    it('setManualModeTemperature 22', async () => {
      await runCmd('setManualModeTemperature', '22');
      expectPost('setManualModeTemperature', '22');
    });
  });

  describe('device: Robot Vacuum S1 / S1 Plus / K10+', () => {
    it('start', async () => {
      await runCmd('start');
      expectPost('start', 'default');
    });
    it('stop', async () => {
      await runCmd('stop');
      expectPost('stop', 'default');
    });
    it('dock (return to charging)', async () => {
      await runCmd('dock');
      expectPost('dock', 'default');
    });
    it('PowLevel 3 (max suction)', async () => {
      await runCmd('PowLevel', '3');
      expectPost('PowLevel', '3');
    });
  });

  describe('device: Robot Vacuum K10+ Pro Combo / K20+ Pro', () => {
    it('startClean JSON with sweep action', async () => {
      await runCmd('startClean', '{"action":"sweep","param":{"fanLevel":2,"times":1}}');
      expectPost('startClean', {
        action: 'sweep',
        param: { fanLevel: 2, times: 1 },
      });
    });
    it('startClean JSON with mop action', async () => {
      await runCmd('startClean', '{"action":"mop","param":{"fanLevel":4,"times":2}}');
      expectPost('startClean', {
        action: 'mop',
        param: { fanLevel: 4, times: 2 },
      });
    });
    it('pause', async () => {
      await runCmd('pause');
      expectPost('pause', 'default');
    });
    it('setVolume', async () => {
      await runCmd('setVolume', '60');
      expectPost('setVolume', '60');
    });
    it('changeParam', async () => {
      await runCmd('changeParam', '{"fanLevel":3,"waterLevel":2,"times":1}');
      expectPost('changeParam', { fanLevel: 3, waterLevel: 2, times: 1 });
    });
  });

  describe('device: Floor Cleaning Robot S10 / S20', () => {
    it('startClean with sweep_mop action', async () => {
      await runCmd(
        'startClean',
        '{"action":"sweep_mop","param":{"fanLevel":3,"waterLevel":2,"times":1}}'
      );
      expectPost('startClean', {
        action: 'sweep_mop',
        param: { fanLevel: 3, waterLevel: 2, times: 1 },
      });
    });
    it('addWaterForHumi', async () => {
      await runCmd('addWaterForHumi');
      expectPost('addWaterForHumi', 'default');
    });
    it('selfClean 1 (wash mop)', async () => {
      await runCmd('selfClean', '1');
      expectPost('selfClean', '1');
    });
    it('selfClean 2 (dry)', async () => {
      await runCmd('selfClean', '2');
      expectPost('selfClean', '2');
    });
    it('selfClean 3 (terminate)', async () => {
      await runCmd('selfClean', '3');
      expectPost('selfClean', '3');
    });
  });

  it('sends S30 dust collection as a number without changing S10 self-clean encoding', async () => {
    for (const [deviceType, input, wire] of [
      ['Robot Vacuum Cleaner S30', '4', 4],
      ['Robot Vacuum Cleaner S10', '3', '3'],
    ] as const) {
      updateCacheFromDeviceList({ deviceList: [{ deviceId: DID, deviceName: 'Vacuum', deviceType }], infraredRemoteList: [] });
      await runCli(registerDevicesCommand, ['devices', 'command', DID, 'selfClean', input]);
      expectPost('selfClean', wire);
      apiMock.__instance.post.mockClear();
    }
  });

  describe('device: Battery Circulator Fan / Circulator Fan', () => {
    it('setNightLightMode off', async () => {
      await runCmd('setNightLightMode', 'off');
      expectPost('setNightLightMode', 'off');
    });
    it('setWindMode natural', async () => {
      await runCmd('setWindMode', 'natural');
      expectPost('setWindMode', 'natural');
    });
    it('setWindMode baby', async () => {
      await runCmd('setWindMode', 'baby');
      expectPost('setWindMode', 'baby');
    });
    it('setWindSpeed 50', async () => {
      await runCmd('setWindSpeed', '50');
      expectPost('setWindSpeed', '50');
    });
    it('closeDelay 600 (seconds)', async () => {
      await runCmd('closeDelay', '600');
      expectPost('closeDelay', '600');
    });
  });

  describe('device: Blind Tilt', () => {
    it('setPosition up;60', async () => {
      await runCmd('setPosition', 'up;60');
      expectPost('setPosition', 'up;60');
    });
    it('setPosition down;40', async () => {
      await runCmd('setPosition', 'down;40');
      expectPost('setPosition', 'down;40');
    });
    it('fullyOpen', async () => {
      await runCmd('fullyOpen');
      expectPost('fullyOpen', 'default');
    });
    it('closeUp', async () => {
      await runCmd('closeUp');
      expectPost('closeUp', 'default');
    });
    it('closeDown', async () => {
      await runCmd('closeDown');
      expectPost('closeDown', 'default');
    });
  });

  describe('device: Roller Shade', () => {
    it('setPosition 0 (open)', async () => {
      await runCmd('setPosition', '0');
      expectPost('setPosition', '0');
    });
    it('setPosition 100 (closed)', async () => {
      await runCmd('setPosition', '100');
      expectPost('setPosition', '100');
    });
  });

  describe('device: Garage Door Opener', () => {
    it('turnOn (open)', async () => {
      await runCmd('turnOn');
      expectPost('turnOn', 'default');
    });
    it('turnOff (close)', async () => {
      await runCmd('turnOff');
      expectPost('turnOff', 'default');
    });
  });

  describe('device: Video Doorbell', () => {
    it('enableMotionDetection', async () => {
      await runCmd('enableMotionDetection');
      expectPost('enableMotionDetection', 'default');
    });
    it('disableMotionDetection', async () => {
      await runCmd('disableMotionDetection');
      expectPost('disableMotionDetection', 'default');
    });
  });

  describe('device: Keypad / Keypad Touch', () => {
    it('createKey with JSON object (permanent)', async () => {
      await runCmd(
        'createKey',
        '{"name":"Guest","type":"permanent","password":"12345678"}'
      );
      expectPost('createKey', {
        name: 'Guest',
        type: 'permanent',
        password: '12345678',
      });
    });
    it('createKey timeLimit with start/end timestamps', async () => {
      await runCmd(
        'createKey',
        '{"name":"Temp","type":"timeLimit","password":"87654321","startTime":1700000000,"endTime":1700600000}'
      );
      expectPost('createKey', {
        name: 'Temp',
        type: 'timeLimit',
        password: '87654321',
        startTime: 1700000000,
        endTime: 1700600000,
      });
    });
    it('deleteKey with JSON id', async () => {
      await runCmd('deleteKey', '{"id":42}');
      expectPost('deleteKey', { id: 42 });
    });
  });

  describe('device: Candle Warmer Lamp', () => {
    it('turnOn / toggle / setBrightness / setColorTemperature', async () => {
      await runCmd('setBrightness', '80');
      expectPost('setBrightness', '80');
    });
  });

  // =====================================================================
  // Virtual IR remotes — by device class
  // =====================================================================

  describe('IR remote: common (all types)', () => {
    it('turnOn', async () => {
      await runCmd('turnOn');
      expectPost('turnOn', 'default');
    });
    it('turnOff', async () => {
      await runCmd('turnOff');
      expectPost('turnOff', 'default');
    });
  });

  describe('IR remote: Air Conditioner', () => {
    it('setAll "temperature,mode,fanSpeed,power" (cool 26°C, mid fan, on)', async () => {
      await runCmd('setAll', '26,2,3,on');
      expectPost('setAll', '26,2,3,on');
    });
    it('setAll for heat mode', async () => {
      await runCmd('setAll', '22,5,2,on');
      expectPost('setAll', '22,5,2,on');
    });
    it('setAll off', async () => {
      await runCmd('setAll', '26,1,3,off');
      expectPost('setAll', '26,1,3,off');
    });
  });

  describe('IR remote: TV / IPTV / Set Top Box', () => {
    it('SetChannel', async () => {
      await runCmd('SetChannel', '15');
      expectPost('SetChannel', '15');
    });
    it('volumeAdd', async () => {
      await runCmd('volumeAdd');
      expectPost('volumeAdd', 'default');
    });
    it('volumeSub', async () => {
      await runCmd('volumeSub');
      expectPost('volumeSub', 'default');
    });
    it('channelAdd', async () => {
      await runCmd('channelAdd');
      expectPost('channelAdd', 'default');
    });
    it('channelSub', async () => {
      await runCmd('channelSub');
      expectPost('channelSub', 'default');
    });
  });

  describe('IR remote: DVD / Speaker', () => {
    it('setMute', async () => {
      await runCmd('setMute');
      expectPost('setMute', 'default');
    });
    it('FastForward', async () => {
      await runCmd('FastForward');
      expectPost('FastForward', 'default');
    });
    it('Rewind', async () => {
      await runCmd('Rewind');
      expectPost('Rewind', 'default');
    });
    it('Next', async () => {
      await runCmd('Next');
      expectPost('Next', 'default');
    });
    it('Previous', async () => {
      await runCmd('Previous');
      expectPost('Previous', 'default');
    });
    it('Pause', async () => {
      await runCmd('Pause');
      expectPost('Pause', 'default');
    });
    it('Play', async () => {
      await runCmd('Play');
      expectPost('Play', 'default');
    });
    it('Stop', async () => {
      await runCmd('Stop');
      expectPost('Stop', 'default');
    });
  });

  describe('IR remote: Fan', () => {
    it('swing', async () => {
      await runCmd('swing');
      expectPost('swing', 'default');
    });
    it('timer', async () => {
      await runCmd('timer');
      expectPost('timer', 'default');
    });
    it('lowSpeed / middleSpeed / highSpeed', async () => {
      await runCmd('highSpeed');
      expectPost('highSpeed', 'default');
    });
  });

  describe('IR remote: Light', () => {
    it('brightnessUp', async () => {
      await runCmd('brightnessUp');
      expectPost('brightnessUp', 'default');
    });
    it('brightnessDown', async () => {
      await runCmd('brightnessDown');
      expectPost('brightnessDown', 'default');
    });
  });

  describe('IR remote: Others (custom button)', () => {
    it('sends custom button name with commandType=customize', async () => {
      await runCmd('NightMode', '--type', 'customize');
      expectPost('NightMode', 'default', 'customize');
    });
    it('custom button with a plain-string parameter and customize type', async () => {
      await runCmd('MyScene', 'extra', '--type', 'customize');
      expectPost('MyScene', 'extra', 'customize');
    });
  });

  // =====================================================================
  // devices types / commands — offline catalog lookups (no API calls)
  // =====================================================================

  describe('types (catalog listing)', () => {
    it('prints a table of known device types', async () => {
      const res = await runCli(registerDevicesCommand, ['devices', 'types']);
      const out = res.stdout.join('\n');
      expect(out).toContain('Bot');
      expect(out).toContain('Curtain');
      expect(out).toContain('Air Conditioner');
      expect(out).toMatch(/Total: \d+ device type/);
      expect(apiMock.__instance.get).not.toHaveBeenCalled();
      expect(apiMock.__instance.post).not.toHaveBeenCalled();
    });

    it('with --json, outputs the raw catalog array', async () => {
      const res = await runCli(registerDevicesCommand, ['devices', 'types', '--json']);
      const out = res.stdout.join('\n');
      expect(out).toContain('"type"');
      expect(out).toContain('"category"');
      expect(out).toContain('"Bot"');
    });

    it('--format=tsv outputs tab-separated catalog rows', async () => {
      const res = await runCli(registerDevicesCommand, ['devices', 'types', '--format', 'tsv']);
      const lines = res.stdout.join('\n').split('\n');
      expect(lines[0]).toBe('type\trole\tcategory\tcommands\taliases');
      expect(lines.find((l) => l.startsWith('Bot\t'))).toBeDefined();
    });

    it('--format=id exits 2 (types has no deviceId column)', async () => {
      const res = await runCli(registerDevicesCommand, ['devices', 'types', '--format', 'id']);
      expect(res.exitCode).toBe(2);
    });
  });

  describe('commands <type> (catalog lookup)', () => {
    it('prints commands and status fields for an exact match', async () => {
      const res = await runCli(registerDevicesCommand, ['devices', 'commands', 'Bot']);
      const out = res.stdout.join('\n');
      expect(out).toContain('Type:');
      expect(out).toContain('Bot');
      expect(out).toContain('turnOn');
      expect(out).toContain('press');
      expect(out).toContain('Status fields');
      expect(out).toContain('battery');
    });

    it('matches aliases', async () => {
      const res = await runCli(registerDevicesCommand, ['devices', 'commands', 'Curtain 3']);
      const out = res.stdout.join('\n');
      expect(out).toContain('Type:');
      expect(out).toContain('Curtain');
      expect(out).toContain('setPosition');
    });

    it('matches case-insensitively and by substring', async () => {
      const res = await runCli(registerDevicesCommand, ['devices', 'commands', 'blind']);
      expect(res.stdout.join('\n')).toContain('Blind Tilt');
    });

    it('accepts multi-word type without quoting (variadic joining)', async () => {
      const res = await runCli(registerDevicesCommand, ['devices', 'commands', 'Air', 'Conditioner']);
      const out = res.stdout.join('\n');
      expect(res.stderr.join('\n')).toBe('');
      expect(out).toContain('Type:');
      expect(out).toContain('Air Conditioner');
      expect(out).toContain('setAll');
    });

    it('accepts quoted multi-word type (single argument form still works)', async () => {
      const res = await runCli(registerDevicesCommand, ['devices', 'commands', 'Smart Lock']);
      const out = res.stdout.join('\n');
      expect(out).toContain('Smart Lock');
      expect(out).toContain('lock');
      expect(out).toContain('unlock');
    });

    it('lists disambiguation when the query matches multiple types', async () => {
      const res = await runCli(registerDevicesCommand, ['devices', 'commands', 'Robot']);
      expect(res.exitCode).toBe(2);
      const err = res.stderr.join('\n');
      expect(err).toContain('matches multiple types');
      expect(err).toContain('Robot Vacuum Cleaner S1');
    });

    it('exits 2 with guidance when the type is unknown', async () => {
      const res = await runCli(registerDevicesCommand, ['devices', 'commands', 'Nonexistent']);
      expect(res.exitCode).toBe(2);
      const err = res.stderr.join('\n');
      expect(err).toContain('No device type matches');
      expect(err).toContain('switchbot devices types');
    });

    it('notes "status-only" devices with no commands', async () => {
      const res = await runCli(registerDevicesCommand, ['devices', 'commands', 'Motion Sensor']);
      const out = res.stdout.join('\n');
      expect(out).toContain('status-only');
      expect(out).toContain('moveDetected');
    });

    it('recognizes official GitHub-documented device types observed in the real account', async () => {
      const cases = [
        ['Pan/Tilt Cam Plus 3K', 'Pan/Tilt Cam Plus'],
        ['Presence Sensor', 'detected'],
        ['Remote', 'Wireless Remote'],
      ];

      for (const [type, expected] of cases) {
        const res = await runCli(registerDevicesCommand, ['devices', 'commands', type]);
        const out = res.stdout.join('\n');
        expect(res.exitCode, type).toBeNull();
        expect(res.stderr.join('\n'), type).toBe('');
        expect(out).toContain(type);
        expect(out).toContain('Commands: (none');
        expect(out).toContain(expected);
      }
    });

    it('--json mode outputs the catalog entry as JSON', async () => {
      const res = await runCli(registerDevicesCommand, ['devices', 'commands', 'Bot', '--json']);
      const out = res.stdout.join('\n');
      expect(out).toContain('"type": "Bot"');
      expect(out).toContain('"commands"');
    });

    it('fails when <type> is missing (commander error)', async () => {
      const res = await runCli(registerDevicesCommand, ['devices', 'commands']);
      expect(res.stderr.join('\n').toLowerCase()).toContain('missing required');
    });
  });

  describe('describe <deviceId>', () => {
    it('prints metadata + catalog entry for a physical device in the catalog', async () => {
      apiMock.__instance.get.mockResolvedValue({ data: { body: sampleBody } });
      const res = await runCli(registerDevicesCommand, ['devices', 'describe', 'BLE-001']);

      expect(apiMock.__instance.get).toHaveBeenCalledWith('/v1.1/devices');
      expect(apiMock.__instance.get).toHaveBeenCalledTimes(1);

      const out = res.stdout.join('\n');
      // metadata
      expect(out).toContain('BLE-001');
      expect(out).toContain('Kitchen Bot');
      expect(out).toContain('Bot');
      // catalog
      expect(out).toContain('turnOn');
      expect(out).toContain('press');
      expect(out).toContain('Status fields');
    });

    it('prints metadata + catalog for an IR remote with known remoteType', async () => {
      apiMock.__instance.get.mockResolvedValue({ data: { body: sampleBody } });
      const res = await runCli(registerDevicesCommand, ['devices', 'describe', 'IR-001']);
      const out = res.stdout.join('\n');
      expect(out).toContain('IR-001');
      expect(out).toContain('remoteType');
      expect(out).toContain('TV');
      expect(out).toContain('SetChannel');
    });

    it('IR remote inherits family/room from its bound Hub in describe output', async () => {
      apiMock.__instance.get.mockResolvedValue({
        data: {
          body: {
            deviceList: [
              {
                deviceId: 'HUB-LR',
                deviceName: 'Living Hub',
                deviceType: 'Hub 2',
                hubDeviceId: '',
                enableCloudService: true,
                familyName: 'MyHome',
                roomName: 'Living Room',
              },
            ],
            infraredRemoteList: [
              { deviceId: 'IR-Z', deviceName: 'Fan', remoteType: 'Fan', hubDeviceId: 'HUB-LR' },
            ],
          },
        },
      });
      const res = await runCli(registerDevicesCommand, ['devices', 'describe', 'IR-Z']);
      const out = res.stdout.join('\n');
      expect(out).toContain('MyHome');
      expect(out).toContain('Living Room');
    });

    it('shows metadata + status hint when the physical deviceType is not in the catalog', async () => {
      const body = {
        deviceList: [{
          deviceId: 'FB-X',
          deviceName: 'Fingerbot',
          deviceType: 'Fingerbot Plus',
          hubDeviceId: '',
          enableCloudService: true,
        }],
        infraredRemoteList: [],
      };
      apiMock.__instance.get.mockResolvedValue({ data: { body } });
      const res = await runCli(registerDevicesCommand, ['devices', 'describe', 'FB-X']);
      const out = res.stdout.join('\n');
      expect(out).toContain('Fingerbot Plus');
      expect(out).toContain('not in the built-in catalog');
      // Physical unknown → recommend 'devices status', not --type customize.
      expect(out).toContain('switchbot devices status FB-X');
      expect(out).not.toContain('--type customize');
    });

    it('shows metadata + customize hint when an IR remoteType is not in the catalog', async () => {
      const body = {
        deviceList: [],
        infraredRemoteList: [{
          deviceId: 'IR-ODD',
          deviceName: 'Game Console',
          remoteType: 'UnknownRemote',
          hubDeviceId: 'HUB-1',
        }],
      };
      apiMock.__instance.get.mockResolvedValue({ data: { body } });
      const res = await runCli(registerDevicesCommand, ['devices', 'describe', 'IR-ODD']);
      const out = res.stdout.join('\n');
      expect(out).toContain('UnknownRemote');
      expect(out).toContain('not in the built-in catalog');
      expect(out).toContain('--type customize');
    });

    it('describe falls back to a live device-list fetch when the cached inventory misses the device', async () => {
      updateCacheFromDeviceList({
        deviceList: [
          { deviceId: 'OTHER-1', deviceName: 'Other', deviceType: 'Bot' },
        ],
        infraredRemoteList: [],
      });
      apiMock.__instance.get.mockResolvedValueOnce({
        data: {
          body: {
            deviceList: [
              {
                deviceId: 'AI-DEV',
                deviceName: 'AI MindClip',
                hubDeviceId: '',
                enableCloudService: true,
                familyName: 'Home',
                roomID: 'R1',
                roomName: 'Office',
                controlType: '',
              },
            ],
            infraredRemoteList: [],
          },
        },
      });

      const res = await runCli(registerDevicesCommand, ['--json', 'devices', 'describe', 'AI-DEV']);
      expect(res.exitCode).toBeNull();
      const parsed = JSON.parse(res.stdout.join('\n'));
      expect(parsed.data.device.deviceId).toBe('AI-DEV');
      expect(parsed.data.device.deviceType).toBeUndefined();
      expect(parsed.data.catalog).toBeNull();
      expect(parsed.data.catalogNote).toMatch(/No built-in catalog entry/);
      expect(apiMock.__instance.get).toHaveBeenCalledTimes(1);
    });

    it('--json includes warnings when a physical device points at a missing hubDeviceId', async () => {
      const body = {
        deviceList: [{
          deviceId: 'METER-X',
          deviceName: 'Bedroom Meter',
          deviceType: 'Meter',
          hubDeviceId: 'HUB-MISSING',
          enableCloudService: true,
        }],
        infraredRemoteList: [],
      };
      apiMock.__instance.get.mockResolvedValue({ data: { body } });
      const res = await runCli(registerDevicesCommand, ['devices', 'describe', 'METER-X', '--json']);
      const parsed = JSON.parse(res.stdout.join('\n'));
      expect(parsed.data.warnings).toEqual([
        'hubDeviceId HUB-MISSING is not present in the current inventory',
      ]);
    });

    it('exits 1 with guidance when the deviceId is unknown', async () => {
      apiMock.__instance.get.mockResolvedValue({ data: { body: sampleBody } });
      const res = await runCli(registerDevicesCommand, ['devices', 'describe', 'UNKNOWN-ID']);
      expect(res.exitCode).toBe(1);
      const err = res.stderr.join('\n');
      expect(err).toContain('No device with id "UNKNOWN-ID"');
      expect(err).toContain('switchbot devices list');
    });

    it('--json mode outputs {device, controlType, catalog}', async () => {
      apiMock.__instance.get.mockResolvedValue({ data: { body: sampleBody } });
      const res = await runCli(registerDevicesCommand, ['devices', 'describe', 'BLE-001', '--json']);
      const parsed = JSON.parse(res.stdout.join('\n'));
      const data = expectJsonEnvelopeContainingKeys(parsed as Record<string, unknown>, [
        'device',
        'controlType',
        'catalog',
        'capabilities',
        'source',
        'suggestedActions',
      ]);
      expect(data).toHaveProperty('device');
      expect(data).toHaveProperty('controlType', 'Bot');
      expect(data).toHaveProperty('catalog');
      expect((data.catalog as { type: string }).type).toBe('Bot');
      expect(data).not.toHaveProperty('category');
    });

    it('--json for IR remote surfaces controlType from the device', async () => {
      apiMock.__instance.get.mockResolvedValue({ data: { body: sampleBody } });
      const res = await runCli(registerDevicesCommand, ['devices', 'describe', 'IR-001', '--json']);
      const parsed = JSON.parse(res.stdout.join('\n'));
      expect(parsed.data).toHaveProperty('controlType', 'TV');
      expect(parsed.data).not.toHaveProperty('category');
    });

    it('--json includes capabilities, source=catalog, and suggestedActions', async () => {
      apiMock.__instance.get.mockResolvedValue({ data: { body: sampleBody } });
      const res = await runCli(registerDevicesCommand, [
        'devices',
        'describe',
        'BLE-001',
        '--json',
      ]);
      const parsed = JSON.parse(res.stdout.join('\n'));
      expect(parsed.data.source).toBe('catalog');
      expect(parsed.data.capabilities).toBeDefined();
      expect(parsed.data.capabilities.role).toBe('other');
      expect(parsed.data.capabilities.readOnly).toBe(false);
      expect(Array.isArray(parsed.data.capabilities.commands)).toBe(true);
      expect(parsed.data.capabilities.statusFields).toContain('battery');
      expect(Array.isArray(parsed.data.suggestedActions)).toBe(true);
      // turnOn is the first idempotent pick for a Bot
      expect(parsed.data.suggestedActions[0].command).toBe('turnOn');
    });

    it('--json for a Smart Lock surfaces safetyTier on unlock', async () => {
      const lockBody = {
        deviceList: [{
          deviceId: 'LOCK-1',
          deviceName: 'Front Door',
          deviceType: 'Smart Lock',
          hubDeviceId: 'HUB-1',
          enableCloudService: true,
        }],
        infraredRemoteList: [],
      };
      apiMock.__instance.get.mockResolvedValue({ data: { body: lockBody } });
      const res = await runCli(registerDevicesCommand, [
        'devices',
        'describe',
        'LOCK-1',
        '--json',
      ]);
      const parsed = JSON.parse(res.stdout.join('\n'));
      const unlock = parsed.data.capabilities.commands.find(
        (c: { command: string }) => c.command === 'unlock'
      );
      expect(unlock).toBeDefined();
      expect(unlock.safetyTier).toBe('destructive');
      expect(unlock.idempotent).toBe(true);
      // suggestedActions must NOT include the destructive unlock
      expect(
        parsed.data.suggestedActions.find((a: { command: string }) => a.command === 'unlock')
      ).toBeUndefined();
    });

    it('--json for Meter does not over-promise CO2 in advisory statusFields', async () => {
      const meterBody = {
        deviceList: [{
          deviceId: 'METER-1',
          deviceName: 'Bedroom Meter',
          deviceType: 'Meter',
          hubDeviceId: 'HUB-1',
          enableCloudService: true,
        }],
        infraredRemoteList: [],
      };
      apiMock.__instance.get.mockResolvedValue({ data: { body: meterBody } });
      const res = await runCli(registerDevicesCommand, ['devices', 'describe', 'METER-1', '--json']);
      const parsed = JSON.parse(res.stdout.join('\n'));
      expect(parsed.data.capabilities.statusFields).toEqual([
        'temperature',
        'humidity',
        'battery',
        'version',
      ]);
      expect(parsed.data.capabilities.statusFields).not.toContain('CO2');
    });

    it('--json for Home Climate Panel includes the fuller advisory statusFields set', async () => {
      const panelBody = {
        deviceList: [{
          deviceId: 'CLIMATE-1',
          deviceName: 'Hall Panel',
          deviceType: 'Home Climate Panel',
          hubDeviceId: 'HUB-1',
          enableCloudService: true,
        }],
        infraredRemoteList: [],
      };
      apiMock.__instance.get.mockResolvedValue({ data: { body: panelBody } });
      const res = await runCli(registerDevicesCommand, ['devices', 'describe', 'CLIMATE-1', '--json']);
      const parsed = JSON.parse(res.stdout.join('\n'));
      expect(parsed.data.capabilities.statusFields).toEqual([
        'battery',
        'brightness',
        'moveDetected',
        'humidity',
        'temperature',
        'version',
      ]);
    });

    it('human output marks destructive commands in the command table', async () => {
      const lockBody = {
        deviceList: [{
          deviceId: 'LOCK-1',
          deviceName: 'Front Door',
          deviceType: 'Smart Lock',
          hubDeviceId: 'HUB-1',
          enableCloudService: true,
        }],
        infraredRemoteList: [],
      };
      apiMock.__instance.get.mockResolvedValue({ data: { body: lockBody } });
      const res = await runCli(registerDevicesCommand, ['devices', 'describe', 'LOCK-1']);
      const out = res.stdout.join('\n');
      expect(out).toContain('Role:');
      expect(out).toContain('security');
      // The unlock row should carry the destructive badge
      const unlockLine = out.split('\n').find((l) => l.includes('unlock'));
      expect(unlockLine).toContain('!destructive');
    });

    it('human output shows ReadOnly for sensor devices', async () => {
      const meterBody = {
        deviceList: [{
          deviceId: 'METER-1',
          deviceName: 'Bedroom Meter',
          deviceType: 'Meter',
          hubDeviceId: 'HUB-1',
          enableCloudService: true,
        }],
        infraredRemoteList: [],
      };
      apiMock.__instance.get.mockResolvedValue({ data: { body: meterBody } });
      const res = await runCli(registerDevicesCommand, ['devices', 'describe', 'METER-1']);
      const out = res.stdout.join('\n');
      expect(out).toContain('ReadOnly: yes');
      expect(out).toContain('status-only device');
    });

    it('--live fetches /status and merges it under capabilities.liveStatus', async () => {
      apiMock.__instance.get
        .mockResolvedValueOnce({ data: { body: sampleBody } })
        .mockResolvedValueOnce({ data: { body: { power: 'on', battery: 87 } } });
      const res = await runCli(registerDevicesCommand, [
        'devices',
        'describe',
        'BLE-001',
        '--live',
        '--json',
      ]);
      expect(apiMock.__instance.get).toHaveBeenCalledTimes(2);
      expect(apiMock.__instance.get).toHaveBeenNthCalledWith(1, '/v1.1/devices');
      expect(apiMock.__instance.get).toHaveBeenNthCalledWith(2, '/v1.1/devices/BLE-001/status');
      const parsed = JSON.parse(res.stdout.join('\n'));
      expect(parsed.data.source).toBe('catalog+live');
      expect(parsed.data.capabilities.liveStatus).toEqual({ power: 'on', battery: 87 });
    });

    it('--live on an IR remote does NOT make a second API call (IR has no status)', async () => {
      apiMock.__instance.get.mockResolvedValue({ data: { body: sampleBody } });
      const res = await runCli(registerDevicesCommand, [
        'devices',
        'describe',
        'IR-001',
        '--live',
        '--json',
      ]);
      expect(apiMock.__instance.get).toHaveBeenCalledTimes(1);
      const parsed = JSON.parse(res.stdout.join('\n'));
      expect(parsed.data.source).toBe('catalog');
      expect(parsed.data.capabilities.liveStatus).toBeUndefined();
    });

    it('--live survives a /status failure (records the error)', async () => {
      apiMock.__instance.get
        .mockResolvedValueOnce({ data: { body: sampleBody } })
        .mockRejectedValueOnce(new Error('device offline'));
      const res = await runCli(registerDevicesCommand, [
        'devices',
        'describe',
        'BLE-001',
        '--live',
        '--json',
      ]);
      expect(res.exitCode).toBeNull(); // not a fatal exit
      const parsed = JSON.parse(res.stdout.join('\n'));
      expect(parsed.data.source).toBe('catalog+live');
      expect(parsed.data.capabilities.liveStatus).toHaveProperty('error', 'device offline');
    });

    it('returns source=none when device type is unknown and --live not set', async () => {
      const unknownTypeBody = {
        deviceList: [{
          deviceId: 'UNKNOWN-1',
          deviceName: 'Future Device',
          deviceType: 'UnknownDeviceType2025',
          hubDeviceId: 'HUB-1',
          enableCloudService: true,
        }],
        infraredRemoteList: [],
      };
      apiMock.__instance.get.mockResolvedValueOnce({ data: { body: unknownTypeBody } });
      const res = await runCli(registerDevicesCommand, [
        'devices',
        'describe',
        'UNKNOWN-1',
        '--json',
      ]);
      expect(res.exitCode).toBeNull();
      const parsed = JSON.parse(res.stdout.join('\n'));
      expect(parsed.data.source).toBe('none');
      expect(parsed.data.capabilities).toBeNull();
    });

    it('propagates API errors via handleError (exit 1)', async () => {
      apiMock.__instance.get.mockRejectedValue(new Error('boom'));
      const res = await runCli(registerDevicesCommand, ['devices', 'describe', 'BLE-001']);
      expect(res.exitCode).toBe(1);
      expect(res.stderr.join('\n')).toContain('boom');
    });

    it('fails when <deviceId> is missing (commander error)', async () => {
      const res = await runCli(registerDevicesCommand, ['devices', 'describe']);
      expect(res.stderr.join('\n').toLowerCase()).toContain('required');
    });
  });

  // =====================================================================
  // command — cache-backed validation
  // =====================================================================
  describe('command — cache-backed validation', () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbcli-cmd-validate-'));
      vi.spyOn(os, 'homedir').mockReturnValue(tmpDir);
      // Seed the cache: DID → Bot (commands: turnOn/turnOff/press, all param '—').
      updateCacheFromDeviceList({
        deviceList: [
          { deviceId: DID, deviceName: 'Living Bot', deviceType: 'Bot' },
          { deviceId: 'BULB-1', deviceName: 'Lamp', deviceType: 'Color Bulb' },
        ],
        infraredRemoteList: [
          { deviceId: 'IR-X', deviceName: 'Remote', remoteType: 'TV' },
        ],
      });
    });

    afterEach(() => {
      vi.restoreAllMocks();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('rejects an unsupported command with exit 2 and prints supported list', async () => {
      const res = await runCmd('doesNotExist');
      expect(res.exitCode).toBe(2);
      const err = res.stderr.join('\n');
      expect(err).toContain('"doesNotExist" is not a supported command');
      expect(err).toContain('Living Bot');
      expect(err).toContain('Bot');
      expect(err).toContain('Supported commands:');
      expect(err).toContain('turnOn');
      expect(err).toContain('press');
      expect(err).toContain("switchbot devices commands");
      expect(apiMock.__instance.post).not.toHaveBeenCalled();
    });

    it('rejects read-only device commands (meter) with exit 2', async () => {
      updateCacheFromDeviceList({
        deviceList: [
          { deviceId: DID, deviceName: 'Bedroom Meter', deviceType: 'Meter' },
        ],
        infraredRemoteList: [],
      });
      const res = await runCmd('turnOn');
      expect(res.exitCode).toBe(2);
      expect(res.stderr.join('\n')).toMatch(/read-only sensor/i);
      expect(apiMock.__instance.post).not.toHaveBeenCalled();
    });

    it('--allow-unknown-device does not bypass read-only rejection for cached devices', async () => {
      updateCacheFromDeviceList({
        deviceList: [
          { deviceId: DID, deviceName: 'Bedroom Meter', deviceType: 'Meter' },
        ],
        infraredRemoteList: [],
      });
      const res = await runCmd('turnOn', '--allow-unknown-device');
      expect(res.exitCode).toBe(2);
      expect(res.stderr.join('\n')).toMatch(/read-only sensor/i);
      expect(apiMock.__instance.post).not.toHaveBeenCalled();
    });

    it('rejects a parameter on a no-param command with exit 2', async () => {
      const res = await runCmd('turnOn', 'someparam');
      expect(res.exitCode).toBe(2);
      const err = res.stderr.join('\n');
      expect(err).toContain('"turnOn" takes no parameter');
      expect(err).toContain('someparam');
      expect(apiMock.__instance.post).not.toHaveBeenCalled();
    });

    it('allows a supported no-param command to pass through', async () => {
      const res = await runCmd('turnOn');
      expect(res.exitCode).toBeNull();
      expectPost('turnOn', 'default');
    });

    it('allows "default" literal as parameter on a no-param command', async () => {
      const res = await runCmd('turnOn', 'default');
      expect(res.exitCode).toBeNull();
      expectPost('turnOn', 'default');
    });

    it('rejects customize commands on cached physical devices', async () => {
      const res = await runCmd('AnyCustomName', 'extra', '--type', 'customize');
      expect(res.exitCode).toBe(2);
      expect(apiMock.__instance.post).not.toHaveBeenCalled();
    });

    it('validates against a parameterized command (Color Bulb setBrightness)', async () => {
      // For BULB-1 (Color Bulb), setBrightness takes a param — a numeric value is fine.
      const res = await runCli(registerDevicesCommand, [
        'devices', 'command', 'BULB-1', 'setBrightness', '50',
      ]);
      expect(res.exitCode).toBeNull();
      expect(apiMock.__instance.post).toHaveBeenCalledWith(
        '/v1.1/devices/BULB-1/commands',
        { command: 'setBrightness', parameter: '50', commandType: 'command' }
      );
    });

    it('rejects an unsupported command on an IR remote (TV) with exit 2', async () => {
      const res = await runCli(registerDevicesCommand, [
        'devices', 'command', 'IR-X', 'explode',
      ]);
      expect(res.exitCode).toBe(2);
      expect(res.stderr.join('\n')).toContain('is not a supported command');
      expect(apiMock.__instance.post).not.toHaveBeenCalled();
    });

    it('rejects devices not in the cache without --allow-unknown-device (B-3, 2.6.0)', async () => {
      const res = await runCli(registerDevicesCommand, [
        'devices', 'command', 'UNKNOWN-ID', 'anyCommand',
      ]);
      expect(res.exitCode).toBe(2);
      expect(res.stderr.join('\n')).toMatch(/not in local cache/i);
      expect(apiMock.__instance.post).not.toHaveBeenCalled();
    });

    it('passes through commands for unknown devices with --allow-unknown-device', async () => {
      const res = await runCli(registerDevicesCommand, [
        'devices', 'command', 'UNKNOWN-ID', 'anyCommand', '--allow-unknown-device',
      ]);
      expect(res.exitCode).toBeNull();
      expect(apiMock.__instance.post).toHaveBeenCalledWith(
        '/v1.1/devices/UNKNOWN-ID/commands',
        { command: 'anyCommand', parameter: 'default', commandType: 'command' }
      );
    });

    it('rejects a built-in command for a cached physical device with no catalog type', async () => {
      updateCacheFromDeviceList({
        deviceList: [
          { deviceId: DID, deviceName: 'New Device', deviceType: 'Uncatalogued Physical Device' },
        ],
        infraredRemoteList: [],
      });

      const res = await runCmd('turnOn');

      expect(res.exitCode).toBe(2);
      expect(res.stderr.join('\n')).toMatch(/cannot validate.*catalog/i);
      expect(apiMock.__instance.post).not.toHaveBeenCalled();
    });
  });

  // =====================================================================
  // command — destructive-command guard
  // =====================================================================
  describe('command — destructive guard', () => {
    let tmpDir: string;
    const LOCK_ID = 'LOCK-1';

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbcli-destructive-'));
      vi.spyOn(os, 'homedir').mockReturnValue(tmpDir);
      updateCacheFromDeviceList({
        deviceList: [
          { deviceId: LOCK_ID, deviceName: 'Front Door', deviceType: 'Smart Lock' },
          { deviceId: 'LOCK-LITE-1', deviceName: 'Back Door', deviceType: 'Lock Lite' },
          { deviceId: 'LOCK-ULTRA-1', deviceName: 'Garage Door', deviceType: 'Lock Ultra' },
          { deviceId: 'LOCK-PRO-1', deviceName: 'Side Door', deviceType: 'Lock Pro Matter Enabled' },
          { deviceId: 'BULB-1', deviceName: 'Lamp', deviceType: 'Color Bulb' },
        ],
        infraredRemoteList: [{ deviceId: 'IR-LOCK', deviceName: 'Remote', remoteType: 'TV' }],
      });
    });

    afterEach(() => {
      vi.restoreAllMocks();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('blocks Smart Lock unlock without --yes (exit 2, no POST)', async () => {
      const res = await runCli(registerDevicesCommand, [
        'devices', 'command', LOCK_ID, 'unlock',
      ]);
      expect(res.exitCode).toBe(2);
      expect(apiMock.__instance.post).not.toHaveBeenCalled();
      expect(res.stderr.join('\n')).toMatch(/destructive command "unlock"/);
      expect(res.stderr.join('\n')).toMatch(/plan/);
    });

    it.each([
      ["Lock", LOCK_ID],
      ["Lock Lite", "LOCK-LITE-1"],
      ["Lock Ultra", "LOCK-ULTRA-1"],
      ["Lock Pro Matter Enabled", "LOCK-PRO-1"],
    ])("blocks deadbolt through the destructive approval gate for %s", async (deviceType, deviceId) => {
      const res = await runCli(registerDevicesCommand, [
        "devices", "command", deviceId, "deadbolt",
      ]);
      expect(res.exitCode).toBe(2);
      expect(apiMock.__instance.post).not.toHaveBeenCalled();
      expect(res.stderr.join("\n")).toMatch(/destructive command "deadbolt"/);
      expect(res.stderr.join("\n")).toContain(deviceType);
    });

    it('blocks Smart Lock unlock with --yes under the default profile', async () => {
      const res = await runCli(registerDevicesCommand, [
        'devices', 'command', LOCK_ID, 'unlock', '--yes',
      ]);
      expect(res.exitCode).toBe(2);
      expect(res.stderr.join('\n')).toMatch(/direct destructive execution disabled/i);
      expect(apiMock.__instance.post).not.toHaveBeenCalled();
    });

    it('allows --dry-run without --yes (guard yields to dry-run preview)', async () => {
      apiMock.__instance.post.mockImplementation(async () => {
        throw new apiMock.DryRunSignal('POST', `/v1.1/devices/${LOCK_ID}/commands`);
      });
      const res = await runCli(registerDevicesCommand, [
        '--dry-run', 'devices', 'command', LOCK_ID, 'unlock',
      ]);
      // The guard must NOT block with exit 2 — dry-run is always allowed. The
      // stderr must not carry the destructive-block message either.
      expect(res.exitCode).not.toBe(2);
      expect(res.stderr.join('\n')).not.toMatch(/destructive command "unlock"/);
    });

    it('does not guard non-destructive commands (turnOn on a Bulb)', async () => {
      apiMock.__instance.post.mockResolvedValue({
        data: { statusCode: 100, body: {} },
      });
      const res = await runCli(registerDevicesCommand, [
        'devices', 'command', 'BULB-1', 'turnOn',
      ]);
      expect(res.exitCode).toBeNull();
      expect(apiMock.__instance.post).toHaveBeenCalledTimes(1);
    });

    it('emits JSON error shape when --json is set and command is blocked', async () => {
      const res = await runCli(registerDevicesCommand, [
        '--json', 'devices', 'command', LOCK_ID, 'unlock',
      ]);
      expect(res.exitCode).toBe(2);
      // Bug #SYS-1: --json errors now go to stdout so piped consumers can
      // decode them the same way as success envelopes.
      const parsed = JSON.parse(res.stdout.join('\n'));
      expect(parsed.error.kind).toBe('guard');
      expect(parsed.error.code).toBe(2);
      expect(parsed.error.context.deviceId).toBe(LOCK_ID);
      expect(parsed.error.context.command).toBe('unlock');
      expect(parsed.error.context.deviceType).toBe('Smart Lock');
    });

    it('does not guard --type customize (user-defined IR buttons)', async () => {
      apiMock.__instance.post.mockResolvedValue({
        data: { statusCode: 100, body: {} },
      });
      // Even if the button name happens to collide with a destructive command,
      // customize IR buttons are opaque to the catalog and always allowed.
      const res = await runCli(registerDevicesCommand, [
        'devices', 'command', 'IR-LOCK', 'unlock', '--type', 'customize',
      ]);
      expect(res.exitCode).toBeNull();
      expect(apiMock.__instance.post).toHaveBeenCalledTimes(1);
    });
  });

  // =====================================================================
  // command — raw-parameter validation (setAll / setPosition / setMode)
  // =====================================================================
  describe('command — raw-parameter validation', () => {
    let tmpDir: string;
    const AC_ID = 'AC-VAL';
    const CURTAIN_ID = 'CURTAIN-VAL';
    const BLIND_ID = 'BLIND-VAL';
    const FAN_ID = "FAN-VAL";
    const ART_FRAME_ID = "ART-FRAME-VAL";
    const K10_ID = "K10-VAL";
    const K11_ID = "K11-VAL";
    const K20_ID = "K20-VAL";
    const KATA_ID = "KATA-VAL";
    const RGBIC_CEILING_ID = "RGBIC-CEILING-VAL";
    const KEYPAD_ID = "KEYPAD-VAL";
    const KEYPAD_VISION_ID = "KEYPAD-VISION-VAL";
    const RELAY_ID = 'RELAY-VAL';

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbcli-param-validate-'));
      vi.spyOn(os, 'homedir').mockReturnValue(tmpDir);
      updateCacheFromDeviceList({
        deviceList: [
          { deviceId: CURTAIN_ID, deviceName: 'Living Curtain', deviceType: 'Curtain' },
          { deviceId: BLIND_ID, deviceName: 'Bedroom Blind', deviceType: 'Blind Tilt' },
          { deviceId: FAN_ID, deviceName: 'Desk Fan', deviceType: 'Standing Fan' },
          { deviceId: ART_FRAME_ID, deviceName: 'Gallery', deviceType: 'AI Art Frame' },
          { deviceId: K10_ID, deviceName: 'K10', deviceType: 'Robot Vacuum Cleaner K10+ Pro Combo' },
          { deviceId: K11_ID, deviceName: 'K11', deviceType: 'Robot Vacuum Cleaner K11+' },
          { deviceId: K20_ID, deviceName: 'K20', deviceType: 'Robot Vacuum Cleaner K20 Plus Pro' },
          { deviceId: KATA_ID, deviceName: 'Kata', deviceType: 'Kata Friends' },
          { deviceId: 'WEATHER', deviceName: 'Weather', deviceType: 'WeatherStation' },
          { deviceId: RGBIC_CEILING_ID, deviceName: 'Ceiling', deviceType: 'RGBICWW Ceiling Light' },
          { deviceId: KEYPAD_ID, deviceName: 'Keypad', deviceType: 'Keypad' },
          { deviceId: KEYPAD_VISION_ID, deviceName: 'Vision', deviceType: 'Keypad Vision' },
          { deviceId: RELAY_ID, deviceName: 'Relay', deviceType: 'Relay Switch 2PM' },
        ],
        infraredRemoteList: [
          { deviceId: AC_ID, deviceName: 'Living AC', remoteType: 'Air Conditioner' },
        ],
      });
    });

    afterEach(() => {
      vi.restoreAllMocks();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it.each([
      ['customQuote', '[1,2]'],
      ['customPage', '{"note":"text"}'],
      ['customQuote', '今天晴朗'],
      ['customPage', 'default'],
    ])('sends WeatherStation %s with a text parameter', async (command, parameter) => {
      const result = await runCli(registerDevicesCommand, ['devices', 'command', 'WEATHER', command, parameter]);
      expect(result.exitCode).toBeNull();
      expect(apiMock.__instance.post).toHaveBeenCalledWith('/v1.1/devices/WEATHER/commands', {
        command, commandType: 'command', parameter,
      });
    });

    it.each([
      ["rejects a scalar URL", "https://example.com/art.jpg", false],
      ["sends an imageUrl object", "{\"imageUrl\":\"https://example.com/art.jpg\"}", true],
      ["sends an imageBase64 object", "{\"imageBase64\":\"data:image/png;base64,AAAA\"}", true],
    ])("uploadImage %s", async (_label, parameter, accepted) => {
      const res = await runCli(registerDevicesCommand, [
        "devices", "command", ART_FRAME_ID, "uploadImage", parameter,
      ]);
      if (accepted) {
        expect(res.exitCode).toBeNull();
        expect(apiMock.__instance.post).toHaveBeenCalledWith(
          `/v1.1/devices/${ART_FRAME_ID}/commands`,
          { command: "uploadImage", parameter: JSON.parse(parameter), commandType: "command" },
        );
        return;
      }
      expect(res.exitCode).toBe(2);
      expect(apiMock.__instance.post).not.toHaveBeenCalled();
    });

    it.each([
      ["accepts K11 waterLevel 1", K11_ID, 1, true],
      ["accepts K20 waterLevel 2", K20_ID, 2, true],
      ["rejects K11 waterLevel 0", K11_ID, 0, false],
      ["rejects K20 waterLevel 3", K20_ID, 3, false],
      ["rejects K10 waterLevel 1", K10_ID, 1, false],
    ] as const)("changeParam %s", async (_label, deviceId, waterLevel, accepted) => {
      const res = await runCli(registerDevicesCommand, [
        "devices", "command", deviceId, "changeParam", JSON.stringify({ waterLevel }),
      ]);
      if (accepted) {
        expect(res.exitCode).toBeNull();
        expect(apiMock.__instance.post).toHaveBeenCalledWith(
          `/v1.1/devices/${deviceId}/commands`,
          { command: "changeParam", parameter: { waterLevel }, commandType: "command" },
        );
        return;
      }
      expect(res.exitCode).toBe(2);
      expect(apiMock.__instance.post).not.toHaveBeenCalled();
    });

    it.each([
      ["accepts main color temperature 2700", "setMainLightColorTemp", "2700", true],
      ["rejects main color temperature 2699", "setMainLightColorTemp", "2699", false],
      ["accepts color-light brightness 1", "setColorLightBrightness", "1", true],
      ["rejects color-light brightness 101", "setColorLightBrightness", "101", false],
      ["accepts RGB component boundaries", "setColorLightRGB", "0:255:10", true],
      ["rejects RGB component overflow", "setColorLightRGB", "0:256:10", false],
    ] as const)("validates RGBICWW Ceiling Light boundaries: %s", async (_label, command, parameter, accepted) => {
      const res = await runCli(registerDevicesCommand, [
        "devices", "command", RGBIC_CEILING_ID, command, parameter,
      ]);
      if (accepted) {
        expect(res.exitCode).toBeNull();
        expect(apiMock.__instance.post).toHaveBeenCalledWith(
          `/v1.1/devices/${RGBIC_CEILING_ID}/commands`,
          { command, parameter, commandType: "command" },
        );
        return;
      }
      expect(res.exitCode).toBe(2);
      expect(apiMock.__instance.post).not.toHaveBeenCalled();
    });

    it.each([
      ["rejects lowercase Kata mode", KATA_ID, "mode", "normal", false],
      ["accepts canonical Kata mode", KATA_ID, "mode", "Normal", true],
      ["rejects uppercase Kata child lock", KATA_ID, "childLock", "ON", false],
      ["accepts canonical Kata child lock", KATA_ID, "childLock", "on", true],
      ["accepts Kata camera toggle", KATA_ID, "pictureTaking", "off", true],
      ["rejects invalid Kata snapshots toggle", KATA_ID, "snapshots", "enabled", false],
      ["rejects invalid Kata talk toggle", KATA_ID, "talk", "true", false],
      ["rejects zero RGBICWW main-light brightness", RGBIC_CEILING_ID, "setMainLightBrightness", "0", false],
      ["accepts RGBICWW main-light brightness 100", RGBIC_CEILING_ID, "setMainLightBrightness", "100", true],
    ] as const)("validates Kata and RGBICWW command parameters: %s", async (_label, deviceId, command, parameter, accepted) => {
      const res = await runCli(registerDevicesCommand, [
        "devices", "command", deviceId, command, parameter,
      ]);
      if (accepted) {
        expect(res.exitCode).toBeNull();
        expect(apiMock.__instance.post).toHaveBeenCalledWith(
          `/v1.1/devices/${deviceId}/commands`,
          { command, parameter, commandType: "command" },
        );
        return;
      }
      expect(res.exitCode).toBe(2);
      expect(apiMock.__instance.post).not.toHaveBeenCalled();
    });

    it.each([
      ["rejects a time-limit code without timestamps", KEYPAD_ID, { name: "Temp", type: "timeLimit", password: "123456" }, false],
      ["rejects a disposable code with millisecond timestamps", KEYPAD_ID, { name: "Guest", type: "disposable", password: "123456", startTime: 1700000000000, endTime: 1700003600000 }, false],
      ["rejects reversed Keypad timestamps", KEYPAD_ID, { name: "Temp", type: "timeLimit", password: "123456", startTime: 1700003600, endTime: 1700000000 }, false],
      ["accepts a disposable code with second timestamps", KEYPAD_ID, { name: "Guest", type: "disposable", password: "123456", startTime: 1700000000, endTime: 1700003600 }, true],
      ["rejects a scheduled Vision code without timestamps", KEYPAD_VISION_ID, { name: "Vision", type: "timeLimit", password: "123456" }, false],
      ["accepts a scheduled Vision code with second timestamps", KEYPAD_VISION_ID, { name: "Vision", type: "timeLimit", password: "123456", startTime: 1700000000, endTime: 1700003600 }, true],
    ] as const)("validates Keypad scheduled passcodes: %s", async (_label, deviceId, payload, accepted) => {
      const res = await runCli(registerDevicesCommand, [
        "--dry-run", "devices", "command", deviceId, "createKey", JSON.stringify(payload),
      ]);
      if (accepted) {
        expect(res.exitCode).toBeNull();
        expect(apiMock.__instance.post).toHaveBeenCalledWith(
          `/v1.1/devices/${deviceId}/commands`,
          { command: "createKey", parameter: payload, commandType: "command" },
        );
        return;
      }
      expect(res.exitCode).toBe(2);
      expect(apiMock.__instance.post).not.toHaveBeenCalled();
    });

    it("accepts raw Air Conditioner auto mode 0", async () => {
      const res = await runCli(registerDevicesCommand, [
        "devices", "command", AC_ID, "setAll", "26,0,1,on",
      ]);
      expect(res.exitCode).toBeNull();
      expect(apiMock.__instance.post).toHaveBeenCalledWith(
        `/v1.1/devices/${AC_ID}/commands`,
        { command: "setAll", parameter: "26,0,1,on", commandType: "command" },
      );
    });

    it("rejects Standing Fan setWindSpeed 0 before POST", async () => {
      const res = await runCli(registerDevicesCommand, [
        "devices", "command", FAN_ID, "setWindSpeed", "0",
      ]);
      expect(res.exitCode).toBe(2);
      expect(res.stderr.join("\n")).toMatch(/1.*100/);
      expect(apiMock.__instance.post).not.toHaveBeenCalled();
    });

    it('rejects malformed setAll ("on,2,2,30") before POST', async () => {
      const res = await runCli(registerDevicesCommand, [
        'devices', 'command', AC_ID, 'setAll', 'on,2,2,30',
      ]);
      expect(res.exitCode).toBe(2);
      expect(res.stderr.join('\n')).toMatch(/temp.*16-30/i);
      expect(apiMock.__instance.post).not.toHaveBeenCalled();
    });

    it('rejects empty setAll parameter', async () => {
      const res = await runCli(registerDevicesCommand, [
        'devices', 'command', AC_ID, 'setAll', '',
      ]);
      expect(res.exitCode).toBe(2);
      expect(res.stderr.join('\n')).toMatch(/requires a parameter/);
      expect(apiMock.__instance.post).not.toHaveBeenCalled();
    });

    it('rejects JSON-shaped setAll parameter', async () => {
      const res = await runCli(registerDevicesCommand, [
        'devices', 'command', AC_ID, 'setAll', '{"temp":30}',
      ]);
      expect(res.exitCode).toBe(2);
      expect(res.stderr.join('\n')).toMatch(/CSV string/);
      expect(apiMock.__instance.post).not.toHaveBeenCalled();
    });

    it('rejects setAll with wrong field count', async () => {
      const res = await runCli(registerDevicesCommand, [
        'devices', 'command', AC_ID, 'setAll', '30',
      ]);
      expect(res.exitCode).toBe(2);
      expect(res.stderr.join('\n')).toMatch(/4 comma-separated/);
      expect(apiMock.__instance.post).not.toHaveBeenCalled();
    });

    it('accepts valid setAll CSV', async () => {
      const res = await runCli(registerDevicesCommand, [
        'devices', 'command', AC_ID, 'setAll', '26,2,2,on',
      ]);
      expect(res.exitCode).toBeNull();
      expect(apiMock.__instance.post).toHaveBeenCalledWith(
        `/v1.1/devices/${AC_ID}/commands`,
        { command: 'setAll', parameter: '26,2,2,on', commandType: 'command' }
      );
    });

    it('accepts Curtain setPosition single-value form', async () => {
      const res = await runCli(registerDevicesCommand, [
        'devices', 'command', CURTAIN_ID, 'setPosition', '50',
      ]);
      expect(res.exitCode).toBeNull();
      expect(apiMock.__instance.post).toHaveBeenCalledWith(
        `/v1.1/devices/${CURTAIN_ID}/commands`,
        { command: 'setPosition', parameter: '50', commandType: 'command' }
      );
    });

    it('accepts Curtain setPosition tuple form', async () => {
      const res = await runCli(registerDevicesCommand, [
        'devices', 'command', CURTAIN_ID, 'setPosition', '0,ff,50',
      ]);
      expect(res.exitCode).toBeNull();
      expect(apiMock.__instance.post).toHaveBeenCalledWith(
        `/v1.1/devices/${CURTAIN_ID}/commands`,
        { command: 'setPosition', parameter: '0,ff,50', commandType: 'command' }
      );
    });

    it('rejects Blind Tilt setPosition with bad direction', async () => {
      const res = await runCli(registerDevicesCommand, [
        'devices', 'command', BLIND_ID, 'setPosition', 'left;50',
      ]);
      expect(res.exitCode).toBe(2);
      expect(res.stderr.join('\n')).toMatch(/up.*down/);
      expect(apiMock.__instance.post).not.toHaveBeenCalled();
    });

    it('rejects Relay Switch setMode with bad channel', async () => {
      const res = await runCli(registerDevicesCommand, [
        'devices', 'command', RELAY_ID, 'setMode', '3;1',
      ]);
      expect(res.exitCode).toBe(2);
      expect(res.stderr.join('\n')).toMatch(/1 or 2/);
      expect(apiMock.__instance.post).not.toHaveBeenCalled();
    });
  });

  it.each([
    ["MeterPro(CO2)", "CO2", null],
    ["Garage Door Opener", "doorStatus", "switchStatus"],
    ["Relay Switch 2PM", "switch1Voltage", "voltage"],
  ] as const)("exports isolated status metadata for %s", async (deviceType, expected, absent) => {
    const res = await runCli(registerDevicesCommand, [
      "--json", "devices", "commands", deviceType,
    ]);
    expect(res.exitCode).toBeNull();
    const parsed = JSON.parse(res.stdout.join("\n"));
    expect(parsed.data[0].statusFields).toContain(expected);
    if (absent !== null) expect(parsed.data[0].statusFields).not.toContain(absent);
  });

  // =====================================================================
  // command — case-insensitive command name normalization
  // =====================================================================
  describe('command — case normalization', () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbcli-case-'));
      vi.spyOn(os, 'homedir').mockReturnValue(tmpDir);
      updateCacheFromDeviceList({
        deviceList: [
          { deviceId: DID, deviceName: 'Living Bot', deviceType: 'Bot' },
        ],
        infraredRemoteList: [],
      });
    });

    afterEach(() => {
      vi.restoreAllMocks();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('normalizes "turnon" to "turnOn" and POSTs canonical name', async () => {
      const res = await runCmd('turnon');
      expect(res.exitCode).toBeNull();
      expect(res.stderr.join('\n')).toMatch(/'turnon' normalized to 'turnOn'/);
      expectPost('turnOn', 'default');
    });

    it('normalizes "TurnOn" to "turnOn"', async () => {
      const res = await runCmd('TurnOn');
      expect(res.exitCode).toBeNull();
      expect(res.stderr.join('\n')).toMatch(/'TurnOn' normalized to 'turnOn'/);
      expectPost('turnOn', 'default');
    });

    it('--json output uses the canonical command name', async () => {
      const res = await runCmd('turnon', '--json');
      expect(res.exitCode).toBeNull();
      const parsed = JSON.parse(res.stdout.join('\n'));
      expect(parsed.data.command).toBe('turnOn');
    });

    it('still rejects genuinely unknown commands with exit 2', async () => {
      const res = await runCmd('foobar');
      expect(res.exitCode).toBe(2);
      expect(res.stderr.join('\n')).toMatch(/is not a supported command/);
      expect(apiMock.__instance.post).not.toHaveBeenCalled();
    });
  });

  // =====================================================================
  // command — --name resolver + positional args
  // =====================================================================
  describe('command — --name + positional shift', () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbcli-name-'));
      vi.spyOn(os, 'homedir').mockReturnValue(tmpDir);
      updateCacheFromDeviceList({
        deviceList: [
          { deviceId: 'BOT-FUZZY', deviceName: 'Kitchen Bot', deviceType: 'Bot' },
        ],
        infraredRemoteList: [{ deviceId: 'AC-FUZZY', deviceName: 'Living Room AC', remoteType: 'Air Conditioner' }],
      });
    });

    afterEach(() => {
      vi.restoreAllMocks();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('resolves --name + bare command (no parameter)', async () => {
      const res = await runCli(registerDevicesCommand, [
        'devices', 'command', '--name', 'Kitchen', 'turnOn',
      ]);
      expect(res.exitCode).toBeNull();
      expect(apiMock.__instance.post).toHaveBeenCalledWith(
        '/v1.1/devices/BOT-FUZZY/commands',
        { command: 'turnOn', parameter: 'default', commandType: 'command' }
      );
    });

    it('resolves --name + command + parameter (positional shift)', async () => {
      const res = await runCli(registerDevicesCommand, [
        'devices', 'command', '--name', 'Living Room', 'setAll', '26,2,2,on',
      ]);
      expect(res.exitCode).toBeNull();
      expect(apiMock.__instance.post).toHaveBeenCalledWith(
        '/v1.1/devices/AC-FUZZY/commands',
        { command: 'setAll', parameter: '26,2,2,on', commandType: 'command' }
      );
    });

    it('resolves --name + command + color parameter with colons', async () => {
      updateCacheFromDeviceList({
        deviceList: [
          { deviceId: 'BULB-FUZZY', deviceName: 'Desk Lamp', deviceType: 'Color Bulb' },
        ],
        infraredRemoteList: [],
      });
      const res = await runCli(registerDevicesCommand, [
        'devices', 'command', '--name', 'Desk', 'setColor', '255:0:0',
      ]);
      expect(res.exitCode).toBeNull();
      expect(apiMock.__instance.post).toHaveBeenCalledWith(
        '/v1.1/devices/BULB-FUZZY/commands',
        { command: 'setColor', parameter: '255:0:0', commandType: 'command' }
      );
    });
  });

  // =====================================================================
  // command — dry-run structured output (bug #36)
  // =====================================================================
  describe('command — dry-run output', () => {
    const DRY_ID = 'DRY-DEV-1';

    beforeEach(() => {
      // Seed DRY_ID so B-3's unknown-device gate doesn't shadow the dry-run
      // plumbing we're actually testing here.
      updateCacheFromDeviceList({
        deviceList: [
          { deviceId: DRY_ID, deviceName: 'Dry Run Bot', deviceType: 'Bot', hubDeviceId: 'HUB-1', enableCloudService: true },
        ],
        infraredRemoteList: [],
      });
      // Make post throw DryRunSignal (simulates --dry-run interceptor)
      apiMock.__instance.post.mockImplementation(async () => {
        throw new apiMock.DryRunSignal('POST', `/v1.1/devices/${DRY_ID}/commands`);
      });
    });

    it('emits structured JSON with dryRun:true when --dry-run --json', async () => {
      const res = await runCli(registerDevicesCommand, [
        '--dry-run', '--json', 'devices', 'command', DRY_ID, 'turnOff',
      ]);
      expect(res.exitCode).toBeNull();
      // post was called (and threw DryRunSignal — that's the mechanism), but the API
      // result was never used; we verify the structured output instead.
      expect(apiMock.__instance.post).toHaveBeenCalledTimes(1);
      // stdout must have valid JSON
      const out = res.stdout.join('\n');
      expect(out).toBeTruthy();
      const parsed = JSON.parse(out);
      expect(parsed.schemaVersion).toBe('1.2');
      expect(parsed.data.dryRun).toBe(true);
      expect(parsed.data.wouldSend.deviceId).toBe(DRY_ID);
      expect(parsed.data.wouldSend.command).toBe('turnOff');
      expect(parsed.data.wouldSend.commandType).toBe('command');
    });

    it('emits human-readable dry-run message to stderr when --dry-run (no --json)', async () => {
      const res = await runCli(registerDevicesCommand, [
        '--dry-run', 'devices', 'command', DRY_ID, 'turnOn',
      ]);
      expect(res.exitCode).toBeNull();
      const err = res.stderr.join('\n');
      expect(err).toMatch(/dry-run/i);
      expect(err).toContain(DRY_ID);
      expect(err).not.toMatch(/Would POST/i);
    });
  });

  // =====================================================================
  // --help --json
  // =====================================================================
  describe('--help --json', () => {
    it('devices list --help --json returns structured JSON', async () => {
      const res = await runCli(registerDevicesCommand, ['--json', 'devices', 'list', '--help']);
      expect(res.exitCode).toBe(0);
      const parsed = JSON.parse(res.stdout.join('\n'));
      expect(parsed.schemaVersion).toBe('1.2');
      expect(parsed.data.name).toBe('list');
      expect(Array.isArray(parsed.data.options)).toBe(true);
      expect(Array.isArray(parsed.data.arguments)).toBe(true);
      expect(parsed.data.options.some((o: { flags: string }) => o.flags.includes('--filter'))).toBe(true);
    });

    it('devices command --help --json includes arguments', async () => {
      const res = await runCli(registerDevicesCommand, ['--json', 'devices', 'command', '--help']);
      expect(res.exitCode).toBe(0);
      const parsed = JSON.parse(res.stdout.join('\n'));
      expect(parsed.data.name).toBe('command');
      expect(parsed.data.arguments.length).toBeGreaterThan(0);
    });
  });

  // =====================================================================
  // safetyTier normalization
  // =====================================================================
  describe('devices commands --json safetyTier normalization', () => {
    it('every command in Bot catalog has explicit safetyTier string', async () => {
      const res = await runCli(registerDevicesCommand, ['--json', 'devices', 'commands', 'Bot']);
      expect(res.exitCode).toBeNull();
      const parsed = JSON.parse(res.stdout.join('\n'));
      const cmds: Array<{ safetyTier?: string }> = parsed.data[0].commands;
      expect(cmds.length).toBeGreaterThan(0);
      for (const c of cmds) {
        expect(typeof c.safetyTier).toBe('string');
      }
    });

    it('Smart Lock unlock has safetyTier:"destructive", lock has safetyTier:"mutation"', async () => {
      const res = await runCli(registerDevicesCommand, ['--json', 'devices', 'commands', 'Smart Lock']);
      expect(res.exitCode).toBeNull();
      const parsed = JSON.parse(res.stdout.join('\n'));
      const cmds: Array<{ command: string; safetyTier: string }> = parsed.data[0].commands;
      const unlock = cmds.find((c) => c.command === 'unlock');
      const lock = cmds.find((c) => c.command === 'lock');
      expect(unlock?.safetyTier).toBe('destructive');
      expect(lock?.safetyTier).toBe('mutation');
    });
  });

  // =====================================================================
  // API error exit codes (P0 regression guard)
  // =====================================================================
  describe('devices status — API error exit codes', () => {
    beforeEach(() => {
      apiMock.__instance.get.mockReset();
      apiMock.__instance.post.mockReset();
    });

    it('exits 1 when API returns code 190 in human mode', async () => {
      apiMock.__instance.get.mockRejectedValue(
        new ApiError('Device internal error', 190),
      );
      const res = await runCli(registerDevicesCommand, ['devices', 'status', 'BOGUS123']);
      expect(res.exitCode).toBe(1);
      expect(res.stderr.join('')).toMatch(/190/);
    });

    it('exits 1 when API returns code 190 in JSON mode', async () => {
      apiMock.__instance.get.mockRejectedValue(
        new ApiError('Device internal error', 190),
      );
      const res = await runCli(registerDevicesCommand, ['--json', 'devices', 'status', 'BOGUS123']);
      expect(res.exitCode).toBe(1);
      const out = res.stdout.join('');
      const parsed = JSON.parse(out) as { error?: { code: number } };
      expect(parsed).toHaveProperty('error');
      expect(parsed.error?.code).toBe(190);
    });

    it('exits 0 for a successful status call', async () => {
      apiMock.__instance.get.mockResolvedValue({
        data: { statusCode: 100, body: { power: 'on', battery: 90 } },
      });
      const res = await runCli(registerDevicesCommand, ['devices', 'status', 'DEVICE123']);
      expect(res.exitCode).toBeNull();
    });

    it('fails fast on ambiguous --name within IR devices instead of calling the API', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbcli-status-ambiguous-'));
      vi.spyOn(os, 'homedir').mockReturnValue(tmpDir);
      updateCacheFromDeviceList({
        deviceList: [],
        infraredRemoteList: [
          { deviceId: 'IR-AC-1', deviceName: '客厅空调', remoteType: 'Air Conditioner', hubDeviceId: 'H1' },
          { deviceId: 'IR-AC-2', deviceName: '主卧空调', remoteType: 'Air Conditioner', hubDeviceId: 'H1' },
          { deviceId: 'IR-AC-3', deviceName: '书房空调', remoteType: 'Air Conditioner', hubDeviceId: 'H1' },
        ],
      });

      const res = await runCli(registerDevicesCommand, [
        'devices', 'status', '--name', '空调', '--name-category', 'ir',
      ]);
      expect(res.exitCode).toBe(2);
      expect(res.stderr.join('\n')).toMatch(/ambiguous/i);
      expect(res.stderr.join('\n')).toMatch(/IR-AC-1|IR-AC-2|IR-AC-3/);
      expect(apiMock.__instance.get).not.toHaveBeenCalled();

      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
  });

  // =====================================================================
  // E-1: validation failures must exit 2
  // =====================================================================
  describe('E-1 exit code — validation failures must exit 2', () => {
    it('devices status with empty deviceId exits 2', async () => {
      const result = await runCli(registerDevicesCommand, ['devices', 'status', '']);
      expect(result.exitCode).toBe(2);
    });

    it('devices command with unsupported command (setColor on Relay Switch) exits 2', async () => {
      updateCacheFromDeviceList({
        deviceList: [
          { deviceId: 'RELAY1', deviceName: 'relay', deviceType: 'Relay Switch 1PM', hubDeviceId: 'HUB-1', enableCloudService: true },
        ],
        infraredRemoteList: [],
      });
      const result = await runCli(registerDevicesCommand,
        ['devices', 'command', 'RELAY1', 'setColor', '255:0:0']);
      expect(result.exitCode).toBe(2);
    });

    it('devices command setBrightness with missing parameter exits 2', async () => {
      updateCacheFromDeviceList({
        deviceList: [
          { deviceId: 'BULB1', deviceName: 'bulb', deviceType: 'Color Bulb', hubDeviceId: 'HUB-1', enableCloudService: true },
        ],
        infraredRemoteList: [],
      });
      const result = await runCli(registerDevicesCommand,
        ['devices', 'command', 'BULB1', 'setBrightness']);
      expect(result.exitCode).toBe(2);
    });
  });
});
