import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import axios, { type AxiosAdapter } from 'axios';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerDevicesCommand } from '../../src/commands/devices.js';
import { createSwitchBotMcpServer } from '../../src/commands/mcp.js';
import { resetListCache, resetStatusCache, updateCacheFromDeviceList } from '../../src/devices/cache.js';
import { runCli } from '../helpers/cli.js';
import { parseErrorText } from '../helpers/mcp-test-utils.js';

// Frozen at e1ad414 against SwitchBotAPI 0db92c78. See docs/openapi-alignment-ambiguities.md.
// v3.11.1 makes enableCloudService optional. A missing value is unknown.
const doorbell = { deviceName: 'Doorbell', deviceType: 'Vision Doorbell' };
const inventory = {
  deviceList: [
    { ...doorbell, deviceId: 'LINKED', lockDeviceId: 'LOCK1', enableCloudService: true, familyName: 'Home' },
    { ...doorbell, deviceId: 'UNLINKED', lockDeviceId: null, enableCloudService: false, familyName: null },
    { ...doorbell, deviceId: 'UNKNOWN' },
  ],
  infraredRemoteList: [{ deviceId: 'IR1', deviceName: 'DVD', remoteType: 'DVD Player', hubDeviceId: 'HUB' }],
};

let home: string;
let requests: { method: string | undefined; url: string | undefined; body?: unknown }[];

beforeEach(() => {
  home = mkdtempSync(join(os.tmpdir(), 'switchbot-contracts-'));
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('SWITCHBOT_')) vi.stubEnv(key, undefined);
  }
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('XDG_CONFIG_HOME', home);
  vi.stubEnv('SWITCHBOT_TOKEN', 'offline-contract-token');
  vi.stubEnv('SWITCHBOT_SECRET', 'offline-contract-secret');
  resetListCache();
  resetStatusCache();
  requests = [];

  // Keep signing, API envelopes and JSON serialization on the real client path.
  const adapter: AxiosAdapter = async config => {
    const { method, url, data } = config;
    requests.push({ method, url, ...(data === undefined ? {} : { body: JSON.parse(data) }) });
    let body;
    if (method === 'get' && url === '/v1.1/devices') body = inventory;
    else if (method === 'get' && url === '/v1.1/devices/HUB/status') body = { deviceId: 'HUB', deviceType: 'Hub 4', temperature: 24 };
    else if (method === 'post' && url?.endsWith('/commands')) body = {};
    else throw new Error(`Unexpected fixture request: ${method} ${url}`);
    return { config, status: 200, statusText: 'OK', headers: {}, data: { statusCode: 100, body } };
  };
  const create = axios.create.bind(axios);
  vi.spyOn(axios, 'create').mockImplementation(config => create({ ...config, adapter }));
});

afterEach(() => {
  resetListCache();
  resetStatusCache();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

async function withMcp(check: (client: Client) => Promise<void>) {
  const server = createSwitchBotMcpServer({ toolProfile: 'all' });
  const client = new Client({ name: 'interface-contract-test', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    await check(client);
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
}

function seedDevices(specs: [string, string][]) {
  updateCacheFromDeviceList({
    deviceList: specs.map(([deviceId, deviceType]) => ({ deviceId, deviceType, deviceName: deviceId })),
    infraredRemoteList: [],
  });
}

function expectedCommand(id: string, command: string, parameter: string | number) {
  return { method: 'post', url: `/v1.1/devices/${id}/commands`, body: { command, parameter, commandType: 'command' } };
}

type ContractSchema = {
  required?: string[];
  properties?: Record<string, ContractSchema>;
  items?: ContractSchema;
  oneOf?: ContractSchema[];
};

function expectRequiredFields(schema: { required?: string[] } | undefined, fields: string[]) {
  expect(schema?.required?.slice().sort()).toEqual([...fields].sort());
}

describe('OpenAPI device contracts', () => {
  it('separates physical devices and IR remotes and retains lock bindings', async () => {
    expect.assertions(13);
    const argv = ['--json', '--cache', '5m', 'devices', 'list'];
    for (const cache of ['cold', 'warm']) {
      resetListCache();
      const result = await runCli(registerDevicesCommand, argv);
      expect(result.exitCode, result.stderr.join('\n')).toBeNull();
      const { deviceList, infraredRemoteList } = JSON.parse(result.stdout.join('\n')).data;
      expect(deviceList.map((item: { deviceId: string }) => item.deviceId), cache).toEqual(['LINKED', 'UNLINKED', 'UNKNOWN']);
      expect(deviceList[0].lockDeviceId).toBe('LOCK1');
      expect(deviceList[1].lockDeviceId).toBeNull();
      expect(deviceList[2]).not.toHaveProperty('lockDeviceId');
      expect(infraredRemoteList).toMatchObject([{ deviceId: 'IR1', remoteType: 'DVD Player' }]);
    }
    expect(requests).toEqual([{ method: 'get', url: '/v1.1/devices' }]);
  });

  it('preserves Hub 4 status through cold reads and conflicting inventory', async () => {
    expect.assertions(5);
    const argv = ['--json', '--cache', '5m', 'devices', 'status', 'HUB'];
    const cold = await runCli(registerDevicesCommand, argv);
    seedDevices([['HUB', 'Meter']]);
    const warm = await runCli(registerDevicesCommand, argv);
    for (const result of [cold, warm]) {
      expect(result.exitCode).toBeNull();
      expect(JSON.parse(result.stdout.join('\n')).data).toMatchObject({ deviceId: 'HUB', deviceType: 'Hub 4' });
    }
    expect(requests).toEqual([{ method: 'get', url: '/v1.1/devices/HUB/status' }]);
  });

  it('preserves Relay setMode and S-series selfClean wire types', async () => {
    expect.assertions(6);
    seedDevices([
      ['REL1', 'Relay Switch 1'], ['REL1PM', 'Relay Switch 1PM'], ['REL2PM', 'Relay Switch 2PM'],
      ['S30', 'Robot Vacuum Cleaner S30'], ['S10', 'Robot Vacuum Cleaner S10'],
    ]);
    for (const id of ['REL1', 'REL1PM']) {
      const result = await runCli(registerDevicesCommand, ['devices', 'expand', id, 'setMode', '--mode', 'edge']);
      expect(result.exitCode, result.stderr.join('\n')).toBeNull();
    }
    const dual = await runCli(registerDevicesCommand, [
      'devices', 'expand', 'REL2PM', 'setMode', '--channel', '2', '--mode', 'momentary',
    ]);
    expect(dual.exitCode, dual.stderr.join('\n')).toBeNull();
    for (const [id, mode] of [['S30', '4'], ['S10', '3']]) {
      const result = await runCli(registerDevicesCommand, ['devices', 'command', id, 'selfClean', mode]);
      expect(result.exitCode, result.stderr.join('\n')).toBeNull();
    }
    expect(requests).toEqual([
      expectedCommand('REL1', 'setMode', '1'), expectedCommand('REL1PM', 'setMode', '1'),
      expectedCommand('REL2PM', 'setMode', '2;3'),
      expectedCommand('S30', 'selfClean', 4), expectedCommand('S10', 'selfClean', '3'),
    ]);
  });
});

describe('MCP wire contracts', () => {
  it('discovers inventory and command schemas and retains all cloud states', async () => withMcp(async client => {
    expect.assertions(13);
    const { tools } = await client.listTools();
    const inventorySchema = tools.find(tool => tool.name === 'list_devices')?.outputSchema as ContractSchema | undefined;
    const success = inventorySchema?.oneOf?.find(branch => branch.properties?.deviceList);
    expectRequiredFields(success, ['deviceList', 'infraredRemoteList']);
    expect(inventorySchema?.properties).toMatchObject({ deviceList: { type: 'array' }, infraredRemoteList: { type: 'array' } });
    const physical = inventorySchema?.properties?.deviceList?.items;
    expectRequiredFields(physical, ['deviceId', 'deviceName']);
    expect(physical?.properties).toMatchObject({
      deviceId: { type: 'string' }, deviceName: { type: 'string' }, enableCloudService: { type: 'boolean' }, familyName: { type: 'string' },
    });
    const infrared = inventorySchema?.properties?.infraredRemoteList?.items;
    expectRequiredFields(infrared, ['deviceId', 'deviceName', 'remoteType']);
    expect(infrared?.properties).toMatchObject({
      deviceId: { type: 'string' }, deviceName: { type: 'string' }, remoteType: { type: 'string' },
    });
    const command = tools.find(tool => tool.name === 'send_command')?.inputSchema;
    expectRequiredFields(command, ['deviceId', 'command']);
    expect(command?.properties).toMatchObject({ deviceId: { type: 'string' }, command: { type: 'string' } });

    const result = await client.callTool({ name: 'list_devices', arguments: {} });
    expect(result.isError).toBeFalsy();
    const { deviceList, infraredRemoteList } = JSON.parse(JSON.stringify(result.structuredContent));
    expect(deviceList).toMatchObject([
      inventory.deviceList[0],
      { ...doorbell, deviceId: 'UNLINKED', lockDeviceId: null, enableCloudService: false },
      inventory.deviceList[2],
    ]);
    expect(deviceList[1]).not.toHaveProperty('familyName');
    expect(deviceList[2]).not.toHaveProperty('enableCloudService');
    expect(infraredRemoteList).toMatchObject(inventory.infraredRemoteList);
  }));

  it('keeps WeatherStation default text and rejects native values before POST', async () => withMcp(async client => {
    expect.assertions(28);
    seedDevices([['WEATHER', 'WeatherStation']]);
    for (const command of ['customPage', 'customQuote']) {
      for (const parameter of [[1, 2], { note: 'text' }, false, 123]) {
        const invalid = await client.callTool({ name: 'send_command', arguments: { deviceId: 'WEATHER', command, parameter } });
        expect(invalid.isError).toBe(true);
        expect(invalid.structuredContent).toMatchObject({ error: { kind: 'usage', code: 2, message: expect.any(String) } });
        const content = invalid.content as { text: string }[];
        expect(parseErrorText(content[0].text).error).toEqual(invalid.structuredContent?.error);
      }
    }
    expect(requests.filter(request => request.method === 'post')).toEqual([]);
    for (const command of ['customPage', 'customQuote']) {
      const valid = await client.callTool({ name: 'send_command', arguments: { deviceId: 'WEATHER', command, parameter: 'default' } });
      expect(valid.isError).toBeFalsy();
    }
    expect(requests.filter(request => request.method === 'post')).toEqual([
      expectedCommand('WEATHER', 'customPage', 'default'), expectedCommand('WEATHER', 'customQuote', 'default'),
    ]);
  }));

  // v3.8.0 retained this callable alias for existing clients. See CHANGELOG.md.
  it('keeps get_device_history equivalent to device_history raw mode', async () => withMcp(async client => {
    expect.assertions(10);
    const deviceId = 'HISTORY-METER';
    const history = [
      { t: '2026-11-20T08:02:00.000Z', topic: 'fixture/meter', deviceType: 'Meter', payload: { temperature: 24 } },
      { t: '2026-11-20T08:01:00.000Z', topic: 'fixture/meter', deviceType: 'Meter', payload: { temperature: 23 } },
      { t: '2026-11-20T08:00:00.000Z', topic: 'fixture/meter', deviceType: 'Meter', payload: { temperature: 22 } },
    ];
    const latest = history[0];
    const historyDir = join(home, '.switchbot', 'device-history');
    mkdirSync(historyDir, { recursive: true });
    writeFileSync(join(historyDir, deviceId + '.json'), JSON.stringify({ latest, history }));

    const { tools } = await client.listTools();
    expect(tools.find(tool => tool.name === 'get_device_history')?._meta).toMatchObject({
      deprecated: true, replacement: 'device_history',
    });
    for (const [args, expectedHistory] of [
      [{ deviceId }, history],
      [{ deviceId, limit: 2 }, history.slice(0, 2)],
    ] as const) {
      const alias = await client.callTool({ name: 'get_device_history', arguments: args });
      const raw = await client.callTool({ name: 'device_history', arguments: { ...args, mode: 'raw' } });
      for (const result of [alias, raw]) {
        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toMatchObject({ deviceId, latest, history: expectedHistory });
      }
    }
    expect(requests).toEqual([]);
  }));
});
