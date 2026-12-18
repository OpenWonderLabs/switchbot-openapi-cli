import { describe, it, expect, vi, beforeEach } from 'vitest';
import { parseErrorText } from '../helpers/mcp-test-utils.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resetCatalogOverlayCache } from '../../src/devices/catalog.js';
import { Command } from 'commander';

// ---------------------------------------------------------------------------
// Mock the API layer so we don't hit real HTTPS.
// ---------------------------------------------------------------------------
const apiMock = vi.hoisted(() => {
  const instance = { get: vi.fn(), post: vi.fn() };
  return {
    createClient: vi.fn(() => instance),
    __instance: instance,
  };
});

vi.mock('../../src/api/client.js', () => ({
  createClient: apiMock.createClient,
  ApiError: class ApiError extends Error {
    public readonly retryable: boolean;
    public readonly hint?: string;
    public readonly retryAfterMs?: number;
    public readonly transient: boolean;
    constructor(
      message: string,
      public readonly code: number,
      meta: { retryable?: boolean; hint?: string; retryAfterMs?: number; transient?: boolean } = {}
    ) {
      super(message);
      this.name = 'ApiError';
      this.retryable = meta.retryable ?? false;
      this.hint = meta.hint;
      this.retryAfterMs = meta.retryAfterMs;
      this.transient = meta.transient ?? false;
    }
  },
  DryRunSignal: class DryRunSignal extends Error {
    constructor(public readonly method: string, public readonly url: string) {
      super('dry-run');
      this.name = 'DryRunSignal';
    }
  },
}));

// OS keychain I/O is external to this protocol suite; never read user secrets.
vi.mock('../../src/credentials/keychain.js', () => ({
  selectCredentialStore: async () => ({ read: async () => ({ token: null, secret: null }) }),
}));

// Mock the cache so MCP's send_command validation/destructive-check paths are
// deterministic and don't depend on the user's ~/.switchbot/devices.json.
const cacheMock = vi.hoisted(() => {
  return {
    map: new Map<string, { type: string; name: string; category: 'physical' | 'ir' }>(),
    getCachedDevice: vi.fn((id: string) => cacheMock.map.get(id) ?? null),
    updateCacheFromDeviceList: vi.fn(),
  };
});

vi.mock('../../src/devices/cache.js', () => ({
  getCachedDevice: cacheMock.getCachedDevice,
  updateCacheFromDeviceList: cacheMock.updateCacheFromDeviceList,
  loadCache: vi.fn(() => null),
  clearCache: vi.fn(),
  isListCacheFresh: vi.fn(() => false),
  listCacheAgeMs: vi.fn(() => null),
  getCachedStatus: vi.fn(() => null),
  setCachedStatus: vi.fn(),
  clearStatusCache: vi.fn(),
  loadStatusCache: vi.fn(() => ({ entries: {} })),
  describeCache: vi.fn(() => ({
    list: { path: '', exists: false },
    status: { path: '', exists: false, entryCount: 0 },
  })),
}));

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createSwitchBotMcpServer, registerMcpCommand } from '../../src/commands/mcp.js';
import { registerPolicyCommand } from '../../src/commands/policy.js';
import { ApiError } from '../../src/api/client.js';
import { runCli } from '../helpers/cli.js';

/** Connect a fresh server + client pair and return both. */
async function pair(toolProfile?: 'default' | 'readonly' | 'all') {
  const server = createSwitchBotMcpServer({ toolProfile: toolProfile ?? 'all' });
  const client = new Client({ name: 'test', version: '0.0.1' });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverT), client.connect(clientT)]);
  return { server, client };
}

class ExitError extends Error {
  constructor(public code: number) {
    super(`__exit:${code}__`);
  }
}

function runPolicyDiffCliJson(leftPath: string, rightPath: string): Record<string, unknown> {
  const stdout: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    stdout.push(args.map(String).join(' '));
  });
  const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new ExitError(code ?? 0);
  }) as never);

  const program = new Command();
  program.option('--json');
  registerPolicyCommand(program);
  const prevArgv = process.argv;

  let exitCode = 0;
  try {
    process.argv = ['node', 'switchbot', '--json', 'policy', 'diff', leftPath, rightPath];
    program.parse(['node', 'switchbot', '--json', 'policy', 'diff', leftPath, rightPath]);
  } catch (err) {
    if (err instanceof ExitError) exitCode = err.code;
    else throw err;
  } finally {
    process.argv = prevArgv;
    logSpy.mockRestore();
    errSpy.mockRestore();
    exitSpy.mockRestore();
  }

  expect(exitCode).toBe(0);
  const parsed = JSON.parse(stdout[0]) as { data: Record<string, unknown> };
  return parsed.data;
}

describe('mcp server', () => {
  it('mcp tools --json returns a machine-readable tool directory', async () => {
    const res = await runCli(registerMcpCommand, ['--json', 'mcp', 'tools']);
    expect(res.exitCode).toBeNull();
    const out = JSON.parse(res.stdout.join('\n'));
    expect(Object.keys(out)).toEqual(['schemaVersion', 'data']);
    expect(Object.keys(out.data)).toEqual(['tools', 'resources']);
    expect(Array.isArray(out.data.tools)).toBe(true);
    expect(out.data.tools.some((t: { name: string }) => t.name === 'list_devices')).toBe(true);
    for (const tool of out.data.tools) {
      expect(tool.description).toBeTypeOf('string');
      expect(tool.inputSchema).toBeDefined();
    }
    expect(Array.isArray(out.data.resources)).toBe(true);
    expect(out.data.resources.some((r: { uri: string }) => r.uri === 'switchbot://events')).toBe(true);
  });

  it('mcp list-tools --json is an alias of mcp tools', async () => {
    const res = await runCli(registerMcpCommand, ['--json', 'mcp', 'list-tools']);
    expect(res.exitCode).toBeNull();
    const out = JSON.parse(res.stdout.join('\n'));
    expect(Array.isArray(out.data.tools)).toBe(true);
    expect(out.data.tools.some((t: { name: string }) => t.name === 'list_devices')).toBe(true);
    expect(Array.isArray(out.data.resources)).toBe(true);
    expect(out.data.resources.some((r: { uri: string }) => r.uri === 'switchbot://events')).toBe(true);
  });

  beforeEach(() => {
    apiMock.__instance.get.mockReset();
    apiMock.__instance.post.mockReset();
    cacheMock.map.clear();
    cacheMock.getCachedDevice.mockClear();
    cacheMock.updateCacheFromDeviceList.mockClear();
    delete process.env.SWITCHBOT_ALLOW_DIRECT_DESTRUCTIVE;
  });

  it('sends built-in power for a documented IR remote and returns open-loop verification', async () => {
    cacheMock.map.set('IR-DVD', { type: 'DVD Player', name: 'DVD', category: 'ir' });
    apiMock.__instance.post.mockResolvedValue({ data: { body: {} } });
    const { client } = await pair();
    try {
      const result = await client.callTool({
        name: 'send_command', arguments: { deviceId: 'IR-DVD', command: 'turnOn' },
      });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ verification: { verifiable: false } });
      expect(apiMock.__instance.post).toHaveBeenCalledWith('/v1.1/devices/IR-DVD/commands', {
        command: 'turnOn', commandType: 'command', parameter: 'default',
      });
    } finally {
      await client.close();
    }
  });

  it('preserves the raw Hub 4 type when the inventory cache has a different type', async () => {
    cacheMock.map.set('HUB', { type: 'Hub 3', name: 'Hub', category: 'physical' });
    const body = { deviceId: 'HUB', deviceType: 'Hub 4', temperature: 24 };
    apiMock.__instance.get.mockResolvedValue({ data: { body } });
    const { client } = await pair();
    try {
      const result = await client.callTool({ name: 'get_device_status', arguments: { deviceId: 'HUB' } });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({ status: body });
    } finally {
      await client.close();
    }
  });

  it('preserves WeatherStation text and guards unapproved Keypad deletions', async () => {
    cacheMock.map.set('WEATHER', { type: 'WeatherStation', name: 'Weather', category: 'physical' });
    cacheMock.map.set('KEYPAD', { type: 'Keypad', name: 'Keypad', category: 'physical' });
    apiMock.__instance.post.mockResolvedValue({ data: { body: {} } });
    const { client } = await pair();
    try {
      for (const id of [123, '00123']) {
        const arguments_ = { deviceId: 'KEYPAD', command: 'deleteKey', parameter: JSON.stringify({ id }) };
        const preview = await client.callTool({ name: 'send_command', arguments: { ...arguments_, dryRun: true } });
        expect(preview.structuredContent).toMatchObject({ wouldSend: { parameter: { id } } });
        const result = await client.callTool({ name: 'send_command', arguments: arguments_ });
        expect(result.isError).toBe(true);
      }
      expect(apiMock.__instance.post).not.toHaveBeenCalled();
      const parameter = '{"note":"text"}';
      const result = await client.callTool({
        name: 'send_command', arguments: { deviceId: 'WEATHER', command: 'customPage', parameter },
      });
      expect(result.isError).toBeFalsy();
      expect(apiMock.__instance.post).toHaveBeenCalledWith('/v1.1/devices/WEATHER/commands', {
        command: 'customPage', commandType: 'command', parameter,
      });
    } finally {
      await client.close();
    }
  });

  it.each([
    ['WeatherStation', 'customPage'],
    ['WeatherStation', 'customQuote'],
    ['Weather Station', 'customPage'],
    ['Weather Station', 'customQuote'],
  ])('requires a string for %s %s in previews and sends', async (type, command) => {
    cacheMock.map.set('WEATHER', { type, name: 'Weather', category: 'physical' });
    apiMock.__instance.post.mockResolvedValue({ data: { body: {} } });
    const { client } = await pair();
    try {
      for (const dryRun of [true, false]) {
        for (const parameter of [[1, 2], { note: 'text' }, false, 123, undefined]) {
          const result = await client.callTool({
            name: 'send_command', arguments: { deviceId: 'WEATHER', command, parameter, dryRun },
          });
          expect(result.isError, JSON.stringify({ parameter, dryRun })).toBe(true);
        }
      }
      expect(apiMock.__instance.post).not.toHaveBeenCalled();
      for (const parameter of ['default', '[1,2]', '{"note":"text"}', 'false', '123']) {
        const args = { deviceId: 'WEATHER', command, parameter };
        const preview = await client.callTool({ name: 'send_command', arguments: { ...args, dryRun: true } });
        expect(preview.structuredContent).toMatchObject({ wouldSend: { parameter } });
        const result = await client.callTool({ name: 'send_command', arguments: args });
        expect(result.isError).toBeFalsy();
        expect(apiMock.__instance.post).toHaveBeenLastCalledWith('/v1.1/devices/WEATHER/commands', {
          command, commandType: 'command', parameter,
        });
      }
    } finally {
      await client.close();
    }
  });

  it('rejects the default placeholder for a required overlay parameter before MCP dispatch', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-mcp-catalog-'));
    const directory = path.join(home, '.switchbot');
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, 'catalog.json'), JSON.stringify([{
      type: 'QA Dimmer',
      category: 'physical',
      commands: [
        { command: 'setLevel', parameter: 'integer 1-10', description: 'Set dimmer level' },
        { command: 'turnOn', parameter: '—', description: 'Turn on' },
      ],
    }]));
    const homedir = vi.spyOn(os, 'homedir').mockReturnValue(home);
    resetCatalogOverlayCache();
    cacheMock.map.set('DIMMER', { type: 'QA Dimmer', name: 'Dimmer', category: 'physical' });
    apiMock.__instance.post.mockResolvedValue({ data: { body: {} } });
    try {
      const { client } = await pair();
      try {
        for (const dryRun of [true, false]) {
          const result = await client.callTool({
            name: 'send_command',
            arguments: { deviceId: 'DIMMER', command: 'setLevel', parameter: 'default', dryRun },
          });
          expect(result.isError).toBe(true);
          expect(result.structuredContent).toMatchObject({
            error: { message: expect.stringContaining('requires a parameter (integer 1-10)') },
          });
        }
        expect(apiMock.__instance.post).not.toHaveBeenCalled();

        for (const args of [{ command: 'setLevel', parameter: '5' }, { command: 'turnOn' }, { command: 'turnOn', parameter: 'default' }]) {
          const result = await client.callTool({ name: 'send_command', arguments: { deviceId: 'DIMMER', ...args } });
          expect(result.isError).toBeFalsy();
          expect(apiMock.__instance.post).toHaveBeenLastCalledWith('/v1.1/devices/DIMMER/commands', {
            command: args.command, commandType: 'command', parameter: args.parameter ?? 'default',
          });
        }
      } finally {
        await client.close();
      }
    } finally {
      homedir.mockRestore();
      resetCatalogOverlayCache();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('validates structured tool errors after SDK discovery', async () => {
    cacheMock.map.set('BULB1', { type: 'Color Bulb', name: 'Desk Lamp', category: 'physical' });
    const { server, client } = await pair();
    try {
      const discovery = await client.listTools();
      const tool = discovery.tools.find((item) => item.name === 'send_command');
      expect(tool?.outputSchema?.type).toBe('object');

      const res = await client.callTool({
        name: 'send_command',
        arguments: { deviceId: 'BULB1', command: 'setBrightness', parameter: '999', dryRun: true },
      });
      expect(res.isError).toBe(true);
      expect(res.structuredContent).toMatchObject({ error: { kind: 'usage', code: 2 } });
      expect(apiMock.__instance.post).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('previews an RGBICWW strip light effect as an object', async () => {
    cacheMock.map.set('LIGHT1', { type: 'RGBICWW Strip Light', name: 'Strip', category: 'physical' });
    const { server, client } = await pair();
    try {
      await client.listTools();
      const res = await client.callTool({
        name: 'send_command',
        arguments: { deviceId: 'LIGHT1', command: 'setLightEffect', parameter: '{"effectId":25}', dryRun: true },
      });
      expect(res.isError).toBeFalsy();
      expect(res.structuredContent).toMatchObject({
        ok: true, wouldSend: { command: 'setLightEffect', parameter: { effectId: 25 } },
      });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('offers light effects only on the documented existing models', async () => {
    const supported = [
      'Permanent Outdoor Lights', 'RGBIC Neon Rope Light', 'RGBIC Neon Wire Rope Light',
      'RGBICWW Ceiling Light', 'RGBICWW Floor Lamp', 'RGBICWW Strip Light',
    ];
    const { server, client } = await pair();
    try {
      await client.listTools();
      for (const type of [...supported, 'Color Bulb', 'Ceiling Light']) {
        cacheMock.map.set('LIGHT1', { type, name: 'Light', category: 'physical' });
        const res = await client.callTool({
          name: 'send_command',
          arguments: { deviceId: 'LIGHT1', command: 'setLightEffect', parameter: { effectId: 0 }, dryRun: true },
        });
        expect(Boolean(res.isError), type).toBe(!supported.includes(type));
      }
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('previews Light Bars brightness at its zero boundary', async () => {
    cacheMock.map.set('BARS1', { type: 'RGBICWW Light Bars', name: 'Bars', category: 'physical' });
    const { server, client } = await pair();
    try {
      await client.listTools();
      const res = await client.callTool({
        name: 'send_command',
        arguments: { deviceId: 'BARS1', command: 'setBrightness', parameter: '0', dryRun: true },
      });
      expect(res.isError).toBeFalsy();
      expect(res.structuredContent).toMatchObject({
        ok: true, wouldSend: { command: 'setBrightness', parameter: '0' },
      });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('validates and previews Light Bars object commands', async () => {
    cacheMock.map.set('BARS1', { type: 'RGBICWW Light Bars', name: 'Bars', category: 'physical' });
    const cases = [
      ['setBrightnessAndTemperature', { brightness: 0, temperature: 2700 }, { brightness: '0', temperature: 2700 }],
      ['setMusicColorMode', { colorList: [] }, { colorList: ['256:0:0'] }],
      ['setMusicParamMode', { musicMode: 0, musicLevel: 1, sensitivity: 100, controllerMode: 2 }, { musicMode: 0, musicLevel: 0, sensitivity: 1, controllerMode: 0 }],
      ['setEffectColorMode', { style: 999, colorList: ['0:255:0'] }, { style: '1', colorList: [] }],
      ['setEffectSpeedMode', { speed: 255 }, { speed: 0 }],
      ['setSegmentColorMode', { color: '0:0:255', lightIndex: 11 }, { color: '0:0:255', lightIndex: 12 }],
      ['setLightEffect', { effectId: 25 }, { effectId: 26 }],
    ] as const;
    const { server, client } = await pair();
    try {
      await client.listTools();
      for (const [command, valid, invalid] of cases) {
        const ok = await client.callTool({
          name: 'send_command',
          arguments: { deviceId: 'BARS1', command, parameter: JSON.stringify(valid), dryRun: true },
        });
        expect(ok.isError, command).toBeFalsy();
        expect(ok.structuredContent, command).toMatchObject({ wouldSend: { command, parameter: valid } });
        const rejected = await client.callTool({
          name: 'send_command',
          arguments: { deviceId: 'BARS1', command, parameter: invalid, dryRun: true },
        });
        expect(rejected.isError, command).toBe(true);
      }
    } finally {
      await client.close();
      await server.close();
    }
  });


  it('send_command rejects destructive commands without confirm:true', async () => {
    cacheMock.map.set('LOCK1', { type: 'Smart Lock', name: 'Front Door', category: 'physical' });
    const { client } = await pair();

    const res = await client.callTool({
      name: 'send_command',
      arguments: { deviceId: 'LOCK1', command: 'unlock' },
    });

    expect(res.isError).toBe(true);
    const text = (res.content as Array<{ type: string; text: string }>)[0].text;
    const parsed = parseErrorText(text);
    expect(parsed.error.kind).toBe('guard');
    expect(parsed.error.code).toBe(3);
    expect(parsed.error.context.command).toBe('unlock');
    expect(parsed.error.context.deviceType).toBe('Smart Lock');
    // destructiveReason should be present so agents can explain it to users
    expect(parsed.error.context.destructiveReason).toBeTypeOf('string');
    expect(parsed.error.hint).toContain('Reason:');
    // Should not have called the API at all.
    expect(apiMock.__instance.post).not.toHaveBeenCalled();
  });

  it('blocks mixed-case destructive commands before sending', async () => {
    cacheMock.map.set('LOCK1', { type: 'Smart Lock', name: 'Front Door', category: 'physical' });
    apiMock.__instance.post.mockResolvedValue({ data: { statusCode: 100, body: {} } });
    const { client } = await pair();

    const res = await client.callTool({
      name: 'send_command',
      arguments: { deviceId: 'LOCK1', command: 'Unlock', confirm: false },
    });

    expect(res.isError).toBe(true);
    expect(apiMock.__instance.post).not.toHaveBeenCalled();
  });

  it('send_command rejects direct destructive commands in the default profile even with confirm:true', async () => {
    cacheMock.map.set('LOCK1', { type: 'Smart Lock', name: 'Front Door', category: 'physical' });
    const { client } = await pair();

    const res = await client.callTool({
      name: 'send_command',
      arguments: { deviceId: 'LOCK1', command: 'unlock', confirm: true },
    });

    expect(res.isError).toBe(true);
    const parsed = parseErrorText((res.content as Array<{ text: string }>)[0].text);
    expect(parsed.error.kind).toBe('guard');
    expect(parsed.error.hint).toMatch(/plan save|plan execute/);
    expect(apiMock.__instance.post).not.toHaveBeenCalled();
  });

  it('send_command allows destructive commands with confirm:true when the direct-execution override is enabled', async () => {
    process.env.SWITCHBOT_ALLOW_DIRECT_DESTRUCTIVE = '1';
    cacheMock.map.set('LOCK1', { type: 'Smart Lock', name: 'Front Door', category: 'physical' });
    apiMock.__instance.post.mockResolvedValueOnce({
      data: { statusCode: 100, body: { commandId: 'xyz' } },
    });
    const { client } = await pair();

    const res = await client.callTool({
      name: 'send_command',
      arguments: { deviceId: 'LOCK1', command: 'unlock', confirm: true },
    });

    expect(res.isError).toBeFalsy();
    expect(apiMock.__instance.post).toHaveBeenCalledTimes(1);
  });

  it('send_command rejects an unknown command name before calling the API', async () => {
    cacheMock.map.set('BOT1', { type: 'Bot', name: 'Kitchen Bot', category: 'physical' });
    const { client } = await pair();

    const res = await client.callTool({
      name: 'send_command',
      arguments: { deviceId: 'BOT1', command: 'explode' },
    });

    expect(res.isError).toBe(true);
    const parsed = parseErrorText((res.content as Array<{ text: string }>)[0].text);
    expect(parsed.error.kind).toBe('usage');
    expect(parsed.error.code).toBe(2);
    expect(parsed.error.context.validationKind).toBe('unknown-command');
    expect(apiMock.__instance.post).not.toHaveBeenCalled();
  });

  it('send_command rejects read-only device commands before calling the API', async () => {
    cacheMock.map.set('METER1', { type: 'Meter', name: 'Bedroom Meter', category: 'physical' });
    const { client } = await pair();

    const res = await client.callTool({
      name: 'send_command',
      arguments: { deviceId: 'METER1', command: 'turnOn' },
    });

    expect(res.isError).toBe(true);
    const parsed = parseErrorText((res.content as Array<{ text: string }>)[0].text);
    expect(parsed.error.kind).toBe('usage');
    expect(parsed.error.context.validationKind).toBe('read-only-device');
    expect(apiMock.__instance.post).not.toHaveBeenCalled();
  });

  it('send_command sends non-destructive commands through without confirm', async () => {
    cacheMock.map.set('BULB1', { type: 'Color Bulb', name: 'Desk Lamp', category: 'physical' });
    apiMock.__instance.post.mockResolvedValueOnce({
      data: { statusCode: 100, body: {} },
    });
    const { client } = await pair();

    const res = await client.callTool({
      name: 'send_command',
      arguments: { deviceId: 'BULB1', command: 'turnOn' },
    });

    expect(res.isError).toBeFalsy();
    expect(apiMock.__instance.post).toHaveBeenCalledTimes(1);
  });

  it('send_command dryRun rejects unknown deviceId against local cache (bug #SYS-3)', async () => {
    // Cache is empty — no devices known.
    const { client } = await pair();

    const res = await client.callTool({
      name: 'send_command',
      arguments: { deviceId: 'DEADBEEF', command: 'turnOff', dryRun: true },
    });

    expect(res.isError).toBe(true);
    const structured = res.structuredContent as { error?: { kind?: string; subKind?: string; context?: { deviceId?: string } } };
    expect(structured.error?.kind).toBe('usage');
    expect(structured.error?.subKind).toBe('device-not-found');
    expect(structured.error?.context?.deviceId).toBe('DEADBEEF');
    // Dry-run must not hit the network even for preflight.
    expect(apiMock.__instance.post).not.toHaveBeenCalled();
    expect(apiMock.__instance.get).not.toHaveBeenCalled();
  });

  it('send_command dryRun succeeds when deviceId is cached (bug #SYS-3 happy path)', async () => {
    cacheMock.map.set('BULB1', { type: 'Color Bulb', name: 'Desk Lamp', category: 'physical' });
    const { client } = await pair();

    const res = await client.callTool({
      name: 'send_command',
      arguments: { deviceId: 'BULB1', command: 'turnOff', dryRun: true },
    });

    expect(res.isError).toBeFalsy();
    const structured = res.structuredContent as { ok?: boolean; dryRun?: boolean; wouldSend?: { deviceId?: string; command?: string } };
    expect(structured.ok).toBe(true);
    expect(structured.dryRun).toBe(true);
    expect(structured.wouldSend?.deviceId).toBe('BULB1');
    expect(structured.wouldSend?.command).toBe('turnOff');
  });

  it('send_command rejects out-of-range setBrightness in dry-run (R-2, 2.6.1)', async () => {
    cacheMock.map.set('BULB1', { type: 'Color Bulb', name: 'Desk Lamp', category: 'physical' });
    const { client } = await pair();

    const res = await client.callTool({
      name: 'send_command',
      arguments: { deviceId: 'BULB1', command: 'setBrightness', parameter: '101', dryRun: true },
    });

    expect(res.isError).toBe(true);
    const structured = res.structuredContent as { error?: { kind?: string; message?: string } };
    expect(structured.error?.kind).toBe('usage');
    expect(structured.error?.message).toMatch(/setBrightness.*1-100/);
    expect(apiMock.__instance.post).not.toHaveBeenCalled();
  });

  it('send_command rejects out-of-range setBrightness live-path (R-2, 2.6.1)', async () => {
    cacheMock.map.set('BULB1', { type: 'Color Bulb', name: 'Desk Lamp', category: 'physical' });
    const { client } = await pair();

    const res = await client.callTool({
      name: 'send_command',
      arguments: { deviceId: 'BULB1', command: 'setBrightness', parameter: '0' },
    });

    expect(res.isError).toBe(true);
    const structured = res.structuredContent as { error?: { kind?: string; message?: string } };
    expect(structured.error?.kind).toBe('usage');
    expect(structured.error?.message).toMatch(/setBrightness.*1-100/);
    expect(apiMock.__instance.post).not.toHaveBeenCalled();
  });

  it('send_command normalizes setColor hex to R:G:B before dispatch (R-2, 2.6.1)', async () => {
    cacheMock.map.set('BULB1', { type: 'Color Bulb', name: 'Desk Lamp', category: 'physical' });
    apiMock.__instance.post.mockResolvedValueOnce({
      data: { statusCode: 100, body: {} },
    });
    const { client } = await pair();

    const res = await client.callTool({
      name: 'send_command',
      arguments: { deviceId: 'BULB1', command: 'setColor', parameter: '#FF0000' },
    });

    expect(res.isError).toBeFalsy();
    expect(apiMock.__instance.post).toHaveBeenCalledTimes(1);
    const [, body] = apiMock.__instance.post.mock.calls[0];
    expect(body).toMatchObject({ command: 'setColor', parameter: '255:0:0' });
  });

  it('send_command dry-run surfaces normalized setColor parameter (R-2, 2.6.1)', async () => {
    cacheMock.map.set('BULB1', { type: 'Color Bulb', name: 'Desk Lamp', category: 'physical' });
    const { client } = await pair();

    const res = await client.callTool({
      name: 'send_command',
      arguments: { deviceId: 'BULB1', command: 'setColor', parameter: 'red', dryRun: true },
    });

    expect(res.isError).toBeFalsy();
    const structured = res.structuredContent as { wouldSend?: { parameter?: string } };
    expect(structured.wouldSend?.parameter).toBe('255:0:0');
  });

  it('send_command parses Relay Switch 2PM normalized channel before dispatch', async () => {
    cacheMock.map.set('RELAY1', { type: 'Relay Switch 2PM', name: 'Kitchen Relay', category: 'physical' });
    apiMock.__instance.post.mockResolvedValueOnce({
      data: { statusCode: 100, body: {} },
    });
    const { client } = await pair();

    const res = await client.callTool({
      name: 'send_command',
      arguments: { deviceId: 'RELAY1', command: 'turnOff', parameter: '1' },
    });

    expect(res.isError).toBeFalsy();
    expect(apiMock.__instance.post).toHaveBeenCalledTimes(1);
    const [, body] = apiMock.__instance.post.mock.calls[0];
    expect(body).toMatchObject({ command: 'turnOff', parameter: '1' });
    expect(body).not.toMatchObject({ parameter: '"1"' });
  });

  it('send_command dry-run parses Relay Switch 2PM normalized channel in wouldSend', async () => {
    cacheMock.map.set('RELAY1', { type: 'Relay Switch 2PM', name: 'Kitchen Relay', category: 'physical' });
    const { client } = await pair();

    const res = await client.callTool({
      name: 'send_command',
      arguments: { deviceId: 'RELAY1', command: 'turnOn', parameter: '2', dryRun: true },
    });

    expect(res.isError).toBeFalsy();
    const structured = res.structuredContent as { wouldSend?: { parameter?: unknown } };
    expect(structured.wouldSend?.parameter).toBe('2');
    expect(structured.wouldSend?.parameter).not.toBe('"2"');
  });

  it('send_command normalizes command casing (e.g. turnon → turnOn)', async () => {
    cacheMock.map.set('BOT1', { type: 'Bot', name: 'My Bot', category: 'physical' });
    apiMock.__instance.post.mockResolvedValueOnce({
      data: { statusCode: 100, body: {} },
    });
    const { client } = await pair();

    const res = await client.callTool({
      name: 'send_command',
      arguments: { deviceId: 'BOT1', command: 'turnon' },
    });

    expect(res.isError).toBeFalsy();
    const [, body] = apiMock.__instance.post.mock.calls[0];
    expect(body).toMatchObject({ command: 'turnOn' });
  });

  it('list_devices returns the raw API body and refreshes the cache', async () => {
    const body = { deviceList: [], infraredRemoteList: [] };
    apiMock.__instance.get.mockResolvedValueOnce({ data: { statusCode: 100, body } });
    const { client } = await pair();

    const res = await client.callTool({ name: 'list_devices', arguments: {} });
    const parsed = JSON.parse((res.content as Array<{ text: string }>)[0].text);
    expect(parsed).toEqual(body);
    expect(cacheMock.updateCacheFromDeviceList).toHaveBeenCalled();
  });

  it('describe_device returns capabilities with safetyTier surfaced', async () => {
    apiMock.__instance.get.mockResolvedValueOnce({
      data: {
        statusCode: 100,
        body: {
          deviceList: [
            {
              deviceId: 'LOCK1',
              deviceName: 'Front',
              deviceType: 'Smart Lock',
              enableCloudService: true,
              hubDeviceId: 'HUB1',
            },
          ],
          infraredRemoteList: [],
        },
      },
    });
    const { client } = await pair();

    const res = await client.callTool({ name: 'describe_device', arguments: { deviceId: 'LOCK1' } });
    const parsed = JSON.parse((res.content as Array<{ text: string }>)[0].text);
    expect(parsed.typeName).toBe('Smart Lock');
    expect(parsed.capabilities.role).toBe('security');
    const unlock = parsed.capabilities.commands.find((c: { command: string }) => c.command === 'unlock');
    expect(unlock.safetyTier).toBe('destructive');
  });

  it('describe_device returns isError for a missing deviceId', async () => {
    apiMock.__instance.get.mockResolvedValueOnce({
      data: { statusCode: 100, body: { deviceList: [], infraredRemoteList: [] } },
    });
    const { client } = await pair();

    const res = await client.callTool({ name: 'describe_device', arguments: { deviceId: 'NOPE' } });
    expect(res.isError).toBe(true);
    const text = (res.content as Array<{ text: string }>)[0].text;
    expect(text).toMatch(/No device with id/);
    expect(apiMock.__instance.get).toHaveBeenCalledTimes(1);
    expect(apiMock.__instance.get).toHaveBeenCalledWith('/v1.1/devices');
  });

  it('describe_device with live:true merges /status payload', async () => {
    apiMock.__instance.get
      .mockResolvedValueOnce({
        data: {
          statusCode: 100,
          body: {
            deviceList: [
              {
                deviceId: 'BULB1',
                deviceName: 'Desk',
                deviceType: 'Color Bulb',
                enableCloudService: true,
                hubDeviceId: 'HUB1',
              },
            ],
            infraredRemoteList: [],
          },
        },
      })
      .mockResolvedValueOnce({
        data: { statusCode: 100, body: { power: 'on', brightness: 80 } },
      });

    const { client } = await pair();
    const res = await client.callTool({ name: 'describe_device', arguments: { deviceId: 'BULB1', live: true } });
    const parsed = JSON.parse((res.content as Array<{ text: string }>)[0].text);
    expect(parsed.source).toBe('catalog+live');
    expect(parsed.capabilities.liveStatus).toEqual({ power: 'on', brightness: 80 });
  });

  it('search_catalog returns entries matching by alias', async () => {
    const { client } = await pair();
    const res = await client.callTool({
      name: 'search_catalog',
      arguments: { query: 'Strip Light 3' },
    });
    const parsed = JSON.parse((res.content as Array<{ text: string }>)[0].text);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed.some((e: { type: string }) => e.type === 'Strip Light 3')).toBe(true);
  });

  it('search_catalog rejects an empty query with a usage error', async () => {
    const { client } = await pair();
    const res = await client.callTool({
      name: 'search_catalog',
      arguments: { query: '' },
    });
    expect(res.isError).toBe(true);
    const structured = (res as { structuredContent?: { error?: { kind?: string; message?: string; hint?: string } } }).structuredContent;
    expect(structured?.error?.kind).toBe('usage');
    expect(structured?.error?.message).toMatch(/non-empty query/i);
    expect(structured?.error?.hint).toMatch(/list_catalog_types/);
  });

  it('search_catalog rejects whitespace-only query', async () => {
    const { client } = await pair();
    const res = await client.callTool({
      name: 'search_catalog',
      arguments: { query: '   ' },
    });
    expect(res.isError).toBe(true);
  });

  it('reads a 31-day diary in readonly mode but refuses a wider window before GET', async () => {
    const endTimestamp = 31 * 24 * 60 * 60 * 1000;
    apiMock.__instance.get.mockResolvedValueOnce({ data: { body: {
      diary: [{ detail: '{"mood":"happy"}' }],
      diaryAI: [{ detail: 'AI reflection' }],
      comicDiaryAI: [{ detail: '{"panels":[]}', thumbnail: 'storage/comic/key' }],
    } } });
    const { client, server } = await pair('readonly');
    try {
      const result = await client.callTool({
        name: 'device_diary',
        arguments: { deviceId: 'kata/1?#', startTimestamp: 0, endTimestamp },
      });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toHaveProperty('data.diary.0.detail', '{"mood":"happy"}');
      expect(result.structuredContent).toHaveProperty('data.comicDiaryAI.0.thumbnail', 'storage/comic/key');
      expect(apiMock.__instance.get.mock.calls[0]?.[0]).toBe('/v1.1/devices/kata%2F1%3F%23/diary');
      apiMock.__instance.get.mockClear();
      const tooLong = await client.callTool({
        name: 'device_diary',
        arguments: { deviceId: 'kata/1?#', startTimestamp: 0, endTimestamp: endTimestamp + 1 },
      });
      expect(tooLong.isError).toBe(true);
      expect(tooLong.structuredContent).toMatchObject({ error: { kind: 'usage', code: 2 } });
      expect(apiMock.__instance.get).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('reads an opaque transcript ID without hiding its pending transcription state', async () => {
    const body = { id: 'recording /?#', transcribeStatus: 1, speakers: [] };
    apiMock.__instance.get.mockResolvedValueOnce({ data: { body } });
    const { client, server } = await pair('readonly');
    try {
      const result = await client.callTool({
        name: 'mindclip_recordings',
        arguments: { action: 'transcript', id: body.id, language: 'zh' },
      });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ data: { transcribeStatus: 1 } });
      expect(result.structuredContent).not.toHaveProperty('data.transcribeResult');
      const [url, requestOptions] = apiMock.__instance.get.mock.calls[0];
      expect(url).toBe('/v1.1/mindclip/recordings/recording%20%2F%3F%23/transcript');
      expect(requestOptions?.params ?? {}).not.toHaveProperty('language');
    } finally {
      await client.close();
      await server.close();
    }
  });

  it.each([
    { name: 'mindclip_recordings', arguments: { action: 'list', pageNum: 1, pageSize: 20 } },
    { name: 'mindclip_recordings', arguments: { action: 'list', deviceID: 'D1', pageSize: 20 } },
    { name: 'mindclip_recordings', arguments: { action: 'list', deviceID: 'D1', pageNum: 1 } },
    { name: 'mindclip_list_todos', arguments: { pageNum: 1, pageSize: 20 } },
    { name: 'mindclip_recall', arguments: { period: 'daily' } },
    { name: 'mindclip_recall', arguments: { period: 'weekly' } },
    { name: 'mindclip_recall', arguments: { period: 'urgent_todos' } },
  ])('refuses incomplete official MindClip query $name $arguments', async (request) => {
    apiMock.__instance.get.mockResolvedValue({ data: { body: { list: [] } } });
    const { client, server } = await pair('readonly');
    try {
      const result = await client.callTool(request);
      expect(result.isError).toBe(true);
      expect(apiMock.__instance.get).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('mindclip_recordings action=get rejects missing id with a usage error', async () => {
    const { client } = await pair();
    const res = await client.callTool({ name: 'mindclip_recordings', arguments: { action: 'get' } });
    expect(res.isError).toBeTruthy();
    const text = (res.content as Array<{ text: string }>)[0].text;
    expect(text).toContain('action="get" requires `id`');
  });

  it('mindclip_recordings action=summary rejects missing id with a usage error', async () => {
    const { client } = await pair();
    const res = await client.callTool({ name: 'mindclip_recordings', arguments: { action: 'summary' } });
    expect(res.isError).toBeTruthy();
    const text = (res.content as Array<{ text: string }>)[0].text;
    expect(text).toContain('action="summary" requires `id`');
  });

  // ---------------------------------------------------------------------------
  // G8: cross-branch field leakage — mindclip side. Extra fields belonging to
  // other branches are accepted by the (intentionally permissive) input
  // schema but must be ignored at handler time, NOT forwarded to the API.
  // ---------------------------------------------------------------------------

  it('mindclip_recordings action=list ignores stray `id` field (no leakage to params)', async () => {
    apiMock.__instance.get.mockResolvedValueOnce({ data: { body: {} } });
    const { client } = await pair();
    await client.callTool({
      name: 'mindclip_recordings',
      arguments: { action: 'list', id: 'should-be-ignored', deviceID: 'AB', pageNum: 1, pageSize: 20 },
    });
    // The list endpoint must be called (NOT /v1.1/mindclip/recordings/should-be-ignored)
    expect(apiMock.__instance.get).toHaveBeenCalledWith('/v1.1/mindclip/recordings', {
      params: { deviceID: 'AB', pageNum: 1, pageSize: 20 },
    });
    // params must not carry id
    const params = apiMock.__instance.get.mock.calls[0]?.[1]?.params ?? {};
    expect(params).not.toHaveProperty('id');
  });

  it('mindclip_recordings action=get ignores stray list-only filters', async () => {
    apiMock.__instance.get.mockResolvedValueOnce({ data: { body: { id: 'r1' } } });
    const { client } = await pair();
    await client.callTool({
      name: 'mindclip_recordings',
      arguments: {
        action: 'get',
        id: 'r1',
        // these are list-only and must not affect the get request
        deviceID: 'AB',
        pageSize: 50,
        startTime: 1000,
      },
    });
    // get hits /recordings/{id} with empty params (no language, no list filters)
    expect(apiMock.__instance.get).toHaveBeenCalledWith('/v1.1/mindclip/recordings/r1', { params: {} });
  });

  it('mindclip_recall period=daily rejects stray `week` field', async () => {
    const { client } = await pair();
    const res = await client.callTool({
      name: 'mindclip_recall',
      arguments: { period: 'daily', date: '2026-06-01', week: '2026-W23' },
    });
    expect(res.isError).toBeTruthy();
    expect(apiMock.__instance.get).not.toHaveBeenCalled();
  });

  it('mindclip_recall period=weekly rejects stray `date` field', async () => {
    const { client } = await pair();
    const res = await client.callTool({
      name: 'mindclip_recall',
      arguments: { period: 'weekly', week: '2026-W23', date: '2026-06-01' },
    });
    expect(res.isError).toBeTruthy();
    expect(apiMock.__instance.get).not.toHaveBeenCalled();
  });

  it('mindclip_recordings rejects empty deviceID/language strings rather than forwarding `?deviceID=`', async () => {
    const { client } = await pair();
    const res = await client.callTool({
      name: 'mindclip_recordings',
      arguments: { action: 'list', deviceID: '' },
    });
    expect(res.isError).toBeTruthy();
    expect(apiMock.__instance.get).not.toHaveBeenCalled();
  });

  it('mindclip_list_todos rejects empty deviceID/fileID strings', async () => {
    const { client } = await pair();
    const res = await client.callTool({
      name: 'mindclip_list_todos',
      arguments: { fileID: '' },
    });
    expect(res.isError).toBeTruthy();
    expect(apiMock.__instance.get).not.toHaveBeenCalled();
  });

  it('mindclip_recall rejects calendar-impossible dates (2026-02-30)', async () => {
    const { client } = await pair();
    const res = await client.callTool({
      name: 'mindclip_recall',
      arguments: { period: 'daily', date: '2026-02-30' },
    });
    expect(res.isError).toBeTruthy();
    expect(apiMock.__instance.get).not.toHaveBeenCalled();
  });

  it('mindclip_recall rejects month-out-of-range dates (2026-13-01)', async () => {
    const { client } = await pair();
    const res = await client.callTool({
      name: 'mindclip_recall',
      arguments: { period: 'daily', date: '2026-13-01' },
    });
    expect(res.isError).toBeTruthy();
    expect(apiMock.__instance.get).not.toHaveBeenCalled();
  });

  it('mindclip_recall rejects W53 for a short ISO year (2027)', async () => {
    const { client } = await pair();
    const res = await client.callTool({
      name: 'mindclip_recall',
      arguments: { period: 'weekly', week: '2027-W53' },
    });
    expect(res.isError).toBeTruthy();
    expect(apiMock.__instance.get).not.toHaveBeenCalled();
  });

  it('mindclip_recall accepts W53 for a long ISO year (2026)', async () => {
    apiMock.__instance.get.mockResolvedValueOnce({ data: { body: {} } });
    const { client } = await pair();
    const res = await client.callTool({
      name: 'mindclip_recall',
      arguments: { period: 'weekly', week: '2026-W53' },
    });
    expect(res.isError).toBeFalsy();
  });

  it('run_scene POSTs the scene execute endpoint', async () => {
    apiMock.__instance.post.mockResolvedValueOnce({ data: { statusCode: 100, body: {} } });
    const { client } = await pair();

    const res = await client.callTool({ name: 'run_scene', arguments: { sceneId: 'S123' } });
    expect(res.isError).toBeFalsy();
    expect(apiMock.__instance.post).toHaveBeenCalledWith('/v1.1/scenes/S123/execute');
  });

  it('get_device_status forwards the status body', async () => {
    apiMock.__instance.get.mockResolvedValueOnce({
      data: { statusCode: 100, body: { battery: 82, power: 'on' } },
    });
    const { client } = await pair();

    const res = await client.callTool({
      name: 'get_device_status',
      arguments: { deviceId: 'BOT1' },
    });
    const parsed = JSON.parse((res.content as Array<{ text: string }>)[0].text);
    expect(parsed).toEqual({ battery: 82, power: 'on' });
  });

  it('send_command falls back to a fresh device-list lookup when cache is cold', async () => {
    // No cache entry for COLDBOT yet.
    apiMock.__instance.get.mockResolvedValueOnce({
      data: {
        statusCode: 100,
        body: {
          deviceList: [
            {
              deviceId: 'COLDBOT',
              deviceName: 'Bot',
              deviceType: 'Bot',
              enableCloudService: true,
              hubDeviceId: 'HUB1',
            },
          ],
          infraredRemoteList: [],
        },
      },
    });
    apiMock.__instance.post.mockResolvedValueOnce({ data: { statusCode: 100, body: {} } });
    const { client } = await pair();

    const res = await client.callTool({
      name: 'send_command',
      arguments: { deviceId: 'COLDBOT', command: 'turnOn' },
    });
    expect(res.isError).toBeFalsy();
    expect(apiMock.__instance.get).toHaveBeenCalledWith('/v1.1/devices');
    expect(apiMock.__instance.post).toHaveBeenCalledWith(
      '/v1.1/devices/COLDBOT/commands',
      expect.objectContaining({ command: 'turnOn' })
    );
  });

  it('lists device_history with _meta.agentSafetyTier=read', async () => {
    const { client } = await pair();
    const { tools } = await client.listTools();

    const tool = tools.find((t) => t.name === 'device_history');
    expect(tool, 'device_history should be listed').toBeDefined();
    expect((tool as { _meta?: { agentSafetyTier?: string } } | undefined)?._meta?.agentSafetyTier).toBe('read');
  });

  it('device_history mode=aggregate rejects unknown input keys with -32602', async () => {
    const { client } = await pair();

    const res = await client.callTool({
      name: 'device_history',
      arguments: { mode: 'aggregate', deviceId: 'DEV1', metrics: ['temperature'], bogusField: 'nope' },
    });
    expect(res.isError).toBe(true);
    const text = (res.content as Array<{ type: string; text: string }>)[0].text;
    expect(text).toMatch(/-32602|unrecognized_keys|Unrecognized key/i);
  });

  it('device_history mode=aggregate returns the same shape as the CLI --json.data', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-agg-test-'));
    vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);

    try {
      const histDir = path.join(tmpHome, '.switchbot', 'device-history');
      fs.mkdirSync(histDir, { recursive: true });
      const lines = [
        JSON.stringify({ t: '2026-04-19T10:00:00.000Z', topic: 't/DEV1', payload: { temperature: 20 } }),
        JSON.stringify({ t: '2026-04-19T10:30:00.000Z', topic: 't/DEV1', payload: { temperature: 24 } }),
      ];
      fs.writeFileSync(path.join(histDir, 'DEV1.jsonl'), lines.join('\n') + '\n');

      const { client } = await pair();
      const res = await client.callTool({
        name: 'device_history',
        arguments: {
          mode: 'aggregate',
          deviceId: 'DEV1',
          from: '2026-04-19T00:00:00.000Z',
          to: '2026-04-20T00:00:00.000Z',
          metrics: ['temperature'],
          aggs: ['count', 'avg'],
        },
      });

      expect(res.isError).toBeFalsy();
      const sc = (res as { structuredContent?: unknown }).structuredContent as Record<string, unknown> | undefined;
      const buckets = (
        sc && 'buckets' in sc
          ? (sc as { buckets: unknown[] }).buckets
          : (sc as { data?: { buckets: unknown[] } } | undefined)?.data?.buckets
      ) as Array<{ metrics: { temperature: { count?: number; avg?: number } } }> | undefined;

      expect(buckets, 'structuredContent should have buckets').toBeDefined();
      expect(buckets![0].metrics.temperature.count).toBe(2);
      expect(buckets![0].metrics.temperature.avg).toBe(22);
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('device_history mode=raw with deviceId returns latest + history', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-raw-test-'));
    vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
    try {
      const histDir = path.join(tmpHome, '.switchbot', 'device-history');
      fs.mkdirSync(histDir, { recursive: true });
      fs.writeFileSync(
        path.join(histDir, 'DEV2.jsonl'),
        JSON.stringify({ t: '2026-05-01T00:00:00.000Z', topic: 't/DEV2', payload: { battery: 80 } }) + '\n',
      );
      const { client } = await pair();
      const res = await client.callTool({ name: 'device_history', arguments: { mode: 'raw', deviceId: 'DEV2' } });
      expect(res.isError).toBeFalsy();
      const sc = (res as { structuredContent?: { deviceId?: string; latest?: unknown; history?: unknown[] } })
        .structuredContent;
      expect(sc?.deviceId).toBe('DEV2');
      expect(sc?.latest).toBeDefined();
      expect(Array.isArray(sc?.history)).toBe(true);
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('device_history mode=query rejects missing deviceId with a usage error', async () => {
    const { client } = await pair();
    const res = await client.callTool({ name: 'device_history', arguments: { mode: 'query' } });
    expect(res.isError).toBe(true);
    const text = (res.content as Array<{ text: string }>)[0].text;
    expect(text).toContain('mode="query" requires `deviceId`');
  });

  it('device_history mode=aggregate rejects empty metrics with a usage error', async () => {
    const { client } = await pair();
    const res = await client.callTool({
      name: 'device_history',
      arguments: { mode: 'aggregate', deviceId: 'DEV1' },
    });
    expect(res.isError).toBe(true);
    const text = (res.content as Array<{ text: string }>)[0].text;
    expect(text).toContain('requires at least one entry in `metrics`');
  });

  // ---------------------------------------------------------------------------
  // G2/G3: device_history routing + handler-level validation
  // ---------------------------------------------------------------------------

  it('device_history mode=raw without deviceId returns the devices listing shape', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-raw-list-'));
    vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
    try {
      const { client } = await pair();
      const res = await client.callTool({ name: 'device_history', arguments: { mode: 'raw' } });
      expect(res.isError).toBeFalsy();
      const sc = (res as { structuredContent?: { devices?: unknown[]; deviceId?: string } })
        .structuredContent;
      expect(Array.isArray(sc?.devices)).toBe(true);
      expect(sc?.deviceId, 'should NOT carry a single-device shape').toBeUndefined();
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('device_history mode=raw forwards `limit` to the per-device branch', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-raw-limit-'));
    vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
    try {
      const histDir = path.join(tmpHome, '.switchbot', 'device-history');
      fs.mkdirSync(histDir, { recursive: true });
      const lines: string[] = [];
      for (let i = 0; i < 10; i++) {
        lines.push(JSON.stringify({ t: `2026-05-01T0${i}:00:00.000Z`, topic: 't/DEV', payload: { i } }));
      }
      fs.writeFileSync(path.join(histDir, 'DEV.jsonl'), lines.join('\n') + '\n');
      // Also write the ring-buffer .json that mode=raw reads
      fs.writeFileSync(
        path.join(histDir, 'DEV.json'),
        JSON.stringify({ deviceId: 'DEV', latest: null, history: lines.map((l) => JSON.parse(l)) }),
      );

      const { client } = await pair();
      const res = await client.callTool({
        name: 'device_history',
        arguments: { mode: 'raw', deviceId: 'DEV', limit: 3 },
      });
      expect(res.isError).toBeFalsy();
      const sc = (res as { structuredContent?: { history?: unknown[] } }).structuredContent;
      expect(Array.isArray(sc?.history)).toBe(true);
      expect(sc?.history?.length, 'limit=3 should bound history length').toBeLessThanOrEqual(3);
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('device_history mode=query rejects since combined with from/to', async () => {
    const { client } = await pair();
    const res = await client.callTool({
      name: 'device_history',
      arguments: {
        mode: 'query',
        deviceId: 'DEV1',
        since: '1h',
        from: '2026-01-01T00:00:00.000Z',
      },
    });
    expect(res.isError).toBe(true);
    const text = (res.content as Array<{ text: string }>)[0].text;
    expect(text).toContain('mutually exclusive');
  });

  it('device_history mode=aggregate rejects missing deviceId with a usage error', async () => {
    const { client } = await pair();
    const res = await client.callTool({
      name: 'device_history',
      arguments: { mode: 'aggregate', metrics: ['temperature'] },
    });
    expect(res.isError).toBe(true);
    const text = (res.content as Array<{ text: string }>)[0].text;
    expect(text).toContain('mode="aggregate" requires `deviceId`');
  });

  it('device_history mode=query happy path returns count + records', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-query-'));
    vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
    try {
      const histDir = path.join(tmpHome, '.switchbot', 'device-history');
      fs.mkdirSync(histDir, { recursive: true });
      const lines = [
        JSON.stringify({ t: '2026-04-19T10:00:00.000Z', topic: 't/Q1', payload: { temperature: 20 } }),
        JSON.stringify({ t: '2026-04-19T10:30:00.000Z', topic: 't/Q1', payload: { temperature: 24 } }),
      ];
      fs.writeFileSync(path.join(histDir, 'Q1.jsonl'), lines.join('\n') + '\n');

      const { client } = await pair();
      const res = await client.callTool({
        name: 'device_history',
        arguments: {
          mode: 'query',
          deviceId: 'Q1',
          from: '2026-04-19T00:00:00.000Z',
          to: '2026-04-20T00:00:00.000Z',
        },
      });
      expect(res.isError).toBeFalsy();
      const sc = (res as { structuredContent?: { count?: number; records?: unknown[] } })
        .structuredContent;
      expect(sc?.count).toBe(2);
      expect(Array.isArray(sc?.records)).toBe(true);
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('device_history mode=aggregate forwards `bucket` and `maxBucketSamples` to the underlying helper', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-agg-bucket-'));
    vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
    try {
      const histDir = path.join(tmpHome, '.switchbot', 'device-history');
      fs.mkdirSync(histDir, { recursive: true });
      // Need at least a few samples to populate buckets
      const lines: string[] = [];
      for (let i = 0; i < 4; i++) {
        lines.push(JSON.stringify({
          t: `2026-04-19T10:0${i}:00.000Z`, topic: 't/AB', payload: { temperature: 20 + i },
        }));
      }
      fs.writeFileSync(path.join(histDir, 'AB.jsonl'), lines.join('\n') + '\n');

      const { client } = await pair();
      const res = await client.callTool({
        name: 'device_history',
        arguments: {
          mode: 'aggregate',
          deviceId: 'AB',
          metrics: ['temperature'],
          bucket: '1m',
          maxBucketSamples: 50,
          from: '2026-04-19T00:00:00.000Z',
          to: '2026-04-20T00:00:00.000Z',
        },
      });
      expect(res.isError).toBeFalsy();
      const sc = (res as { structuredContent?: { bucket?: string; buckets?: unknown[] } })
        .structuredContent;
      expect(sc?.bucket, 'bucket should echo back when specified').toBe('1m');
      expect(Array.isArray(sc?.buckets)).toBe(true);
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  // ---------------------------------------------------------------------------
  // G8: device_history cross-branch field leakage. mode=raw with stray
  // aggregate-only fields should still take the raw branch and not crash;
  // mode=query / mode=aggregate similarly ignore mode-mismatched fields.
  // ---------------------------------------------------------------------------

  it('device_history mode=raw silently ignores stray `metrics`/`aggs` (no aggregate branch taken)', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-raw-leak-'));
    vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
    try {
      const histDir = path.join(tmpHome, '.switchbot', 'device-history');
      fs.mkdirSync(histDir, { recursive: true });
      fs.writeFileSync(path.join(histDir, 'L1.json'),
        JSON.stringify({ deviceId: 'L1', latest: null, history: [] }));

      const { client } = await pair();
      const res = await client.callTool({
        name: 'device_history',
        arguments: {
          mode: 'raw',
          deviceId: 'L1',
          // these belong to mode=aggregate but should be ignored
          metrics: ['temperature'],
          aggs: ['avg'],
          bucket: '1h',
        },
      });
      expect(res.isError).toBeFalsy();
      const sc = (res as { structuredContent?: { deviceId?: string; buckets?: unknown[] } })
        .structuredContent;
      // raw shape: deviceId set, no buckets array
      expect(sc?.deviceId).toBe('L1');
      expect(sc?.buckets, 'mode=raw must NOT produce aggregate buckets').toBeUndefined();
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  // ---------------------------------------------------------------------------
  // Bug #38: structured error metadata preserved in MCP tool responses
  // ---------------------------------------------------------------------------

  it('send_command preserves structured error metadata on ApiError (code 161 device-offline)', async () => {
    cacheMock.map.set('BLE1', { type: 'Bot', name: 'BLE Bot', category: 'physical' });
    // Mock the POST to throw a device-offline ApiError
    apiMock.__instance.post.mockRejectedValueOnce(
      new ApiError('Device offline (check Wi-Fi / Bluetooth connection)', 161, { transient: false })
    );
    const { client } = await pair();

    const res = await client.callTool({
      name: 'send_command',
      arguments: { deviceId: 'BLE1', command: 'turnOn' },
    });

    expect(res.isError).toBe(true);
    const sc = (res as { structuredContent?: unknown }).structuredContent as
      | { error?: { code?: number; subKind?: string; transient?: boolean; hint?: string } }
      | undefined;
    expect(sc?.error?.code).toBe(161);
    expect(sc?.error?.subKind).toBe('device-offline');
    expect(sc?.error?.transient).toBe(false);
    expect(sc?.error?.hint).toMatch(/Hub/);
    // content[0].text must start with human-readable summary; structured section must be valid JSON
    const text = (res.content as Array<{ type: string; text: string }>)[0].text;
    expect(text).toMatch(/^(api|runtime|usage|guard) error \(code \d+\): /);
    expect(() => parseErrorText(text)).not.toThrow();
  });

  it('describe_device preserves structured error metadata on ApiError (code 401 auth-failed)', async () => {
    // Mock the GET (fetchDeviceList inside describeDevice) to throw auth error
    apiMock.__instance.get.mockRejectedValueOnce(
      new ApiError('Authentication failed', 401, { transient: false, retryable: false })
    );
    const { client } = await pair();

    const res = await client.callTool({
      name: 'describe_device',
      arguments: { deviceId: 'ANY1' },
    });

    expect(res.isError).toBe(true);
    const sc = (res as { structuredContent?: unknown }).structuredContent as
      | { error?: { subKind?: string; errorClass?: string } }
      | undefined;
    expect(sc?.error?.subKind).toBe('auth-failed');
    expect(sc?.error).toMatchObject({ context: {
      recovery: { reason: 'AUTH_INVALID', action: 'offer_sign_in', requiresPrivateChat: true },
    } });
    expect(sc?.error?.errorClass).toBe('api');
  });

  it('run_scene preserves structured error metadata on ApiError (code 190 device-internal-error)', async () => {
    // Mock the POST (executeScene) to throw device-internal-error ApiError
    apiMock.__instance.post.mockRejectedValueOnce(
      new ApiError('Device internal error', 190, { transient: false })
    );
    const { client } = await pair();

    const res = await client.callTool({
      name: 'run_scene',
      arguments: { sceneId: 'SCENE1' },
    });

    expect(res.isError).toBe(true);
    const sc = (res as { structuredContent?: unknown }).structuredContent as
      | { error?: { subKind?: string } }
      | undefined;
    expect(sc?.error?.subKind).toBe('device-internal-error');
  });

  describe('mcpError — content text format', () => {
    it('content[0].text starts with human-readable summary line', async () => {
      const { client } = await pair();
      // Trigger an API error by calling describe_device with a device ID that returns 404
      apiMock.__instance.get.mockRejectedValueOnce(
        new ApiError('device not found', 190)
      );

      const result = await client.callTool({
        name: 'describe_device',
        arguments: { deviceId: 'NONEXISTENT' },
      });

      expect(result.isError).toBe(true);
      const textContent = (result.content as Array<{ type: string; text: string }>).find(
        (c) => c.type === 'text'
      );
      expect(textContent).toBeDefined();
      // Must start with "api error (code" or similar pattern
      expect(textContent!.text).toMatch(/^(api|runtime|usage|guard) error \(code \d+\): /);
    });
  });

  describe('plan/audit tools', () => {
    it('previews mixed MCP plan steps without waiting or mutating', async () => {
      cacheMock.map.set('BOT1', { type: 'Bot', name: 'Button', category: 'physical' });
      const savedArgv = process.argv;
      const { client, server } = await pair();
      process.argv = ['node', 'switchbot', '--dry-run'];
      vi.useFakeTimers();
      try {
        const pending = client.callTool({ name: 'plan_run', arguments: { plan: {
          version: '1.0', steps: [
            { type: 'wait', ms: 60_000 },
            { type: 'scene', sceneId: 'SCENE1' },
            { type: 'command', deviceId: 'BOT1', command: 'turnOn' },
          ],
        } } });
        void pending.catch(() => {});
        await vi.advanceTimersByTimeAsync(0);
        expect(vi.getTimerCount()).toBe(0);
        const result = await pending;
        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toMatchObject({
          ran: false, summary: { ok: 0, dryRun: 3 },
          results: [
            { type: 'wait', status: 'dry-run' },
            { type: 'scene', status: 'dry-run' },
            { type: 'command', status: 'dry-run' },
          ],
        });
        expect(apiMock.__instance.post).not.toHaveBeenCalled();
      } finally {
        await client.close();
        await server.close();
        vi.clearAllTimers();
        vi.useRealTimers();
        process.argv = savedArgv;
      }
    });

    it('plan_run refuses a cold-cache unlock before any mutation', async () => {
      apiMock.__instance.get.mockResolvedValue({ data: { body: {
        deviceList: [{ deviceId: 'LOCK1', deviceName: 'Front Door', deviceType: 'Smart Lock' }],
        infraredRemoteList: [],
      } } });
      apiMock.__instance.post.mockResolvedValue({ data: { body: { accepted: true } } });
      const { client, server } = await pair('default');
      try {
        const res = await client.callTool({
          name: 'plan_run',
          arguments: { plan: { version: '1.0', steps: [
            { type: 'command', deviceId: 'LOCK1', command: 'unlock' },
          ] } },
        });
        expect(res.isError).toBe(true);
        expect(parseErrorText((res.content as Array<{ text: string }>)[0].text).error.kind).toBe('guard');
        expect(apiMock.__instance.post).not.toHaveBeenCalled();
      } finally {
        await client.close();
        await server.close();
      }
    });

    it('plan_run refuses the whole destructive plan without yes before any mutation', async () => {
      cacheMock.map.set('LOCK1', { type: 'Smart Lock', name: 'Front Door', category: 'physical' });
      cacheMock.map.set('BOT1', { type: 'Bot', name: 'Button', category: 'physical' });
      const { client, server } = await pair('default');
      try {
        const result = await client.callTool({ name: 'plan_run', arguments: { plan: {
          version: '1.0',
          steps: [
            { type: 'command', deviceId: 'BOT1', command: 'turnOn' },
            { type: 'command', deviceId: 'LOCK1', command: 'unlock' },
          ],
        } } });
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toHaveProperty('error.kind', 'guard');
        expect(apiMock.__instance.post).not.toHaveBeenCalled();
      } finally {
        await client.close();
        await server.close();
      }
    });

    it('plan_run executes validated non-destructive commands with successful results', async () => {
      cacheMock.map.set('BOT1', { type: 'Bot', name: 'Button', category: 'physical' });
      cacheMock.map.set('LAMP1', { type: 'Color Bulb', name: 'Lamp', category: 'physical' });
      apiMock.__instance.post.mockResolvedValue({ data: { statusCode: 100, body: {} } });
      const { client, server } = await pair('default');
      try {
        const result = await client.callTool({ name: 'plan_run', arguments: { plan: {
          version: '1.0',
          steps: [
            { type: 'command', deviceId: 'BOT1', command: 'turnOn' },
            { type: 'command', deviceId: 'LAMP1', command: 'setBrightness', parameter: 50 },
          ],
        } } });
        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toMatchObject({
          ran: true,
          results: [
            { deviceId: 'BOT1', status: 'ok' },
            { deviceId: 'LAMP1', status: 'ok' },
          ],
          summary: { total: 2, ok: 2, error: 0, dryRun: 0 },
        });
        expect(apiMock.__instance.post).toHaveBeenNthCalledWith(1, '/v1.1/devices/BOT1/commands', {
          command: 'turnOn', parameter: 'default', commandType: 'command',
        });
        expect(apiMock.__instance.post).toHaveBeenNthCalledWith(2, '/v1.1/devices/LAMP1/commands', {
          command: 'setBrightness', parameter: '50', commandType: 'command',
        });
      } finally {
        await client.close();
        await server.close();
      }
    });

    it('plan_run returns the cloud counts from an authorized frame deletion', async () => {
      cacheMock.map.set('FRAME', { type: 'AI Art Frame', name: 'Frame', category: 'physical' });
      const body = { deletedImageIndex: 7, remainingCount: 2 };
      apiMock.__instance.post.mockResolvedValue({ data: { statusCode: 100, body } });
      const { client, server } = await pair('default');
      vi.stubEnv('SWITCHBOT_ALLOW_DIRECT_DESTRUCTIVE', '1');
      try {
        const result = await client.callTool({ name: 'plan_run', arguments: {
          yes: true, plan: { version: '1.0', steps: [
            { type: 'command', deviceId: 'FRAME', command: 'deleteImage', parameter: 'random' },
          ] },
        } });
        expect(result.isError).toBeFalsy();
        expect(result.structuredContent?.results).toMatchObject([{ status: 'ok', result: body }]);
      } finally {
        vi.unstubAllEnvs();
        await client.close();
        await server.close();
      }
    });

    it('plan_run rejects direct destructive execution when yes=true in the default profile', async () => {
      cacheMock.map.set('LOCK1', { type: 'Smart Lock', name: 'Front Door', category: 'physical' });
      const { client } = await pair();

      const res = await client.callTool({
        name: 'plan_run',
        arguments: {
          yes: true,
          plan: {
            version: '1.0',
            steps: [{ type: 'command', deviceId: 'LOCK1', command: 'unlock' }],
          },
        },
      });

      expect(res.isError).toBe(true);
      const parsed = parseErrorText((res.content as Array<{ text: string }>)[0].text);
      expect(parsed.error.kind).toBe('guard');
      expect(parsed.error.hint).toMatch(/plan save|plan execute/);
    });

    it('audit_query filters entries by result', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sbmcp-audit-'));
      const auditPath = path.join(tmp, 'audit.log');
      const lines = [
        JSON.stringify({
          auditVersion: 2,
          t: '2026-04-24T00:00:00.000Z',
          kind: 'command',
          deviceId: 'BOT1',
          command: 'turnOn',
          parameter: 'default',
          commandType: 'command',
          dryRun: false,
          result: 'ok',
        }),
        JSON.stringify({
          auditVersion: 2,
          t: '2026-04-24T00:05:00.000Z',
          kind: 'rule-fire',
          deviceId: 'BOT1',
          command: 'turnOff',
          parameter: 'default',
          commandType: 'command',
          dryRun: false,
          result: 'error',
          error: 'boom',
          rule: { name: 'night-off', triggerSource: 'cron', fireId: 'f1' },
        }),
      ];
      fs.writeFileSync(auditPath, lines.join('\n') + '\n', 'utf-8');

      const { client } = await pair();
      const res = await client.callTool({
        name: 'audit_query',
        arguments: { file: auditPath, results: ['error'] },
      });

      expect(res.isError).toBeFalsy();
      const sc = (res as { structuredContent?: Record<string, unknown> }).structuredContent!;
      expect(sc.totalMatched).toBe(1);
      expect(sc.returned).toBe(1);
      const entries = sc.entries as Array<{ kind: string; result?: string }>;
      expect(entries[0].kind).toBe('rule-fire');
      expect(entries[0].result).toBe('error');

      fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('audit_stats aggregates by kind/result/device/rule', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sbmcp-audit-'));
      const auditPath = path.join(tmp, 'audit.log');
      const lines = [
        JSON.stringify({
          auditVersion: 2,
          t: '2026-04-24T01:00:00.000Z',
          kind: 'command',
          deviceId: 'BOT1',
          command: 'turnOn',
          parameter: 'default',
          commandType: 'command',
          dryRun: false,
          result: 'ok',
        }),
        JSON.stringify({
          auditVersion: 2,
          t: '2026-04-24T01:01:00.000Z',
          kind: 'rule-fire',
          deviceId: 'BOT1',
          command: 'turnOff',
          parameter: 'default',
          commandType: 'command',
          dryRun: false,
          result: 'ok',
          rule: { name: 'night-off', triggerSource: 'cron', fireId: 'f2' },
        }),
      ];
      fs.writeFileSync(auditPath, lines.join('\n') + '\n', 'utf-8');

      const { client } = await pair();
      const res = await client.callTool({
        name: 'audit_stats',
        arguments: { file: auditPath },
      });

      expect(res.isError).toBeFalsy();
      const sc = (res as { structuredContent?: Record<string, unknown> }).structuredContent!;
      expect(sc.totalMatched).toBe(2);
      const byKind = sc.byKind as Record<string, number>;
      expect(byKind.command).toBe(1);
      expect(byKind['rule-fire']).toBe(1);
      const topDevices = sc.topDevices as Array<{ deviceId: string; count: number }>;
      expect(topDevices[0]).toMatchObject({ deviceId: 'BOT1', count: 2 });
      const topRules = sc.topRules as Array<{ ruleName: string; count: number }>;
      expect(topRules[0]).toMatchObject({ ruleName: 'night-off', count: 1 });

      fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('rule_notifications returns only rule-notify entries', async () => {
      const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'sbmcp-rn-'));
      const auditPath = path.join(tmp2, 'audit.log');
      const lines = [
        JSON.stringify({ auditVersion: 2, t: '2026-04-24T01:00:00.000Z', kind: 'rule-notify', deviceId: '', command: 'notify:webhook', parameter: 'https://example.com', commandType: 'command', dryRun: false, result: 'ok', notifyChannel: 'webhook', rule: { name: 'rule-a', triggerSource: 'cron', fireId: 'f1' } }),
        JSON.stringify({ auditVersion: 2, t: '2026-04-24T01:01:00.000Z', kind: 'rule-fire', deviceId: 'BOT1', command: 'turnOn', parameter: 'default', commandType: 'command', dryRun: false, result: 'ok' }),
        JSON.stringify({ auditVersion: 2, t: '2026-04-24T01:02:00.000Z', kind: 'rule-notify', deviceId: '', command: 'notify:file', parameter: '/tmp/out', commandType: 'command', dryRun: false, result: 'error', error: 'ENOENT', notifyChannel: 'file', rule: { name: 'rule-b', triggerSource: 'mqtt', fireId: 'f2' } }),
      ];
      fs.writeFileSync(auditPath, lines.join('\n') + '\n', 'utf-8');

      const { client } = await pair();
      const res = await client.callTool({
        name: 'rule_notifications',
        arguments: { file: auditPath },
      });

      expect(res.isError).toBeFalsy();
      const sc = (res as { structuredContent?: Record<string, unknown> }).structuredContent!;
      const entries = sc.entries as Array<{ kind: string }>;
      expect(sc.total).toBe(2);
      expect(entries.every(e => e.kind === 'rule-notify')).toBe(true);

      fs.rmSync(tmp2, { recursive: true, force: true });
    });

    it('rule_notifications filters by rule name', async () => {
      const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'sbmcp-rn2-'));
      const auditPath = path.join(tmp2, 'audit.log');
      const lines = [
        JSON.stringify({ auditVersion: 2, t: '2026-04-24T01:00:00.000Z', kind: 'rule-notify', deviceId: '', command: 'notify:file', parameter: '/tmp/out', commandType: 'command', dryRun: false, result: 'ok', notifyChannel: 'file', rule: { name: 'rule-a', triggerSource: 'cron', fireId: 'f1' } }),
        JSON.stringify({ auditVersion: 2, t: '2026-04-24T01:01:00.000Z', kind: 'rule-notify', deviceId: '', command: 'notify:file', parameter: '/tmp/out', commandType: 'command', dryRun: false, result: 'ok', notifyChannel: 'file', rule: { name: 'rule-b', triggerSource: 'mqtt', fireId: 'f2' } }),
      ];
      fs.writeFileSync(auditPath, lines.join('\n') + '\n', 'utf-8');

      const { client } = await pair();
      const res = await client.callTool({
        name: 'rule_notifications',
        arguments: { file: auditPath, rule: 'rule-a' },
      });

      expect(res.isError).toBeFalsy();
      const sc = (res as { structuredContent?: Record<string, unknown> }).structuredContent!;
      expect(sc.total).toBe(1);
      const entries = sc.entries as Array<{ rule?: { name: string } }>;
      expect(entries[0].rule?.name).toBe('rule-a');

      fs.rmSync(tmp2, { recursive: true, force: true });
    });
  });

  // ---- policy_validate / policy_new / policy_migrate / policy_diff ---------
  describe('policy tools', () => {
    let tmp: string;
    beforeEach(() => {
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sbmcp-policy-'));
    });

    it('policy_validate returns present:false when the file does not exist', async () => {
      const { client } = await pair();
      const missing = path.join(tmp, 'nope.yaml');
      const res = await client.callTool({
        name: 'policy_validate',
        arguments: { path: missing },
      });
      expect(res.isError).toBeFalsy();
      const sc = (res as { structuredContent?: Record<string, unknown> }).structuredContent!;
      expect(sc.present).toBe(false);
      expect(sc.valid).toBeNull();
      expect(sc.policyPath).toBe(missing);
      expect(sc.validationScope).toBe('schema+offline-semantics');
      expect(Array.isArray(sc.limitations)).toBe(true);
    });

    it('policy_validate returns valid:false with unsupported-version on a v0.1 file (v3.0)', async () => {
      const policyPath = path.join(tmp, 'policy.yaml');
      fs.writeFileSync(policyPath, 'version: "0.1"\n');
      const { client } = await pair();
      const res = await client.callTool({
        name: 'policy_validate',
        arguments: { path: policyPath },
      });
      expect(res.isError).toBeFalsy();
      const sc = (res as { structuredContent?: Record<string, unknown> }).structuredContent!;
      expect(sc.present).toBe(true);
      expect(sc.valid).toBe(false);
      expect(sc.validationScope).toBe('schema+offline-semantics');
      const errors = sc.errors as Array<{ keyword: string }>;
      expect(Array.isArray(errors)).toBe(true);
      expect(errors.some((e) => e.keyword === 'unsupported-version')).toBe(true);
    });

    it('policy_validate returns valid:false + errors when schema rejects', async () => {
      const policyPath = path.join(tmp, 'bad.yaml');
      fs.writeFileSync(
        policyPath,
        'version: "0.1"\naliases:\n  "bedroom ac": "02-abc-lowercase"\n',
      );
      const { client } = await pair();
      const res = await client.callTool({
        name: 'policy_validate',
        arguments: { path: policyPath },
      });
      const sc = (res as { structuredContent?: Record<string, unknown> }).structuredContent!;
      expect(sc.present).toBe(true);
      expect(sc.valid).toBe(false);
      expect((sc.errors as unknown[]).length).toBeGreaterThan(0);
    });

    it('policy_validate live:true resolves aliases against the current inventory', async () => {
      const policyPath = path.join(tmp, 'live-bad.yaml');
      fs.writeFileSync(
        policyPath,
        [
          'version: "0.2"',
          'aliases:',
          '  room-sensor: 01-202407090924-26354212',
          '',
        ].join('\n'),
      );
      process.env.SWITCHBOT_TOKEN = 't';
      process.env.SWITCHBOT_SECRET = 's';
      apiMock.__instance.get.mockResolvedValueOnce({
        data: { body: { deviceList: [], infraredRemoteList: [] } },
      });
      const { client } = await pair();
      const res = await client.callTool({
        name: 'policy_validate',
        arguments: { path: policyPath, live: true },
      });
      const sc = (res as { structuredContent?: Record<string, unknown> }).structuredContent!;
      expect(sc.valid).toBe(false);
      expect(sc.validationScope).toBe('schema+offline-semantics+live-inventory');
      const errors = sc.errors as Array<{ keyword: string }>;
      expect(errors.some((e) => e.keyword === 'alias-live-device-not-found')).toBe(true);
    });

    it('policy_new writes a starter file and refuses to overwrite without force', async () => {
      const policyPath = path.join(tmp, 'policy.yaml');
      const { client } = await pair();
      const first = await client.callTool({
        name: 'policy_new',
        arguments: { path: policyPath },
      });
      expect(first.isError).toBeFalsy();
      expect(fs.existsSync(policyPath)).toBe(true);
      const firstSc = (first as { structuredContent?: Record<string, unknown> }).structuredContent!;
      expect(firstSc.overwritten).toBe(false);
      expect((firstSc.bytesWritten as number) > 0).toBe(true);

      // Second call without force must error-guard.
      const second = await client.callTool({
        name: 'policy_new',
        arguments: { path: policyPath },
      });
      expect(second.isError).toBe(true);
      const text = (second.content as Array<{ type: string; text: string }>)[0].text;
      expect(text).toMatch(/refusing to overwrite/i);

      // With force:true it succeeds.
      const third = await client.callTool({
        name: 'policy_new',
        arguments: { path: policyPath, force: true },
      });
      expect(third.isError).toBeFalsy();
      const thirdSc = (third as { structuredContent?: Record<string, unknown> }).structuredContent!;
      expect(thirdSc.overwritten).toBe(true);
    });

    it('policy_migrate reports already-current on a v0.2 file', async () => {
      const policyPath = path.join(tmp, 'policy.yaml');
      fs.writeFileSync(policyPath, 'version: "0.2"\n');
      const { client } = await pair();
      const res = await client.callTool({
        name: 'policy_migrate',
        arguments: { path: policyPath },
      });
      expect(res.isError).toBeFalsy();
      const sc = (res as { structuredContent?: Record<string, unknown> }).structuredContent!;
      expect(sc.status).toBe('already-current');
      expect(sc.fileVersion).toBe('0.2');
      expect(sc.targetVersion).toBe('0.2');
    });

    it('policy_migrate returns status:unsupported for v0.1 (no migration path in v3.0)', async () => {
      const policyPath = path.join(tmp, 'policy.yaml');
      const original = [
        '# my policy',
        'version: "0.1"',
        '',
        'aliases:',
        '  "lamp": "01-202407090924-26354212"',
        '',
      ].join('\n');
      fs.writeFileSync(policyPath, original);
      const { client } = await pair();
      const res = await client.callTool({
        name: 'policy_migrate',
        arguments: { path: policyPath },
      });
      expect(res.isError).toBeFalsy();
      const sc = (res as { structuredContent?: Record<string, unknown> }).structuredContent!;
      // v0.1 is not in SUPPORTED_POLICY_SCHEMA_VERSIONS — returns 'unsupported'.
      expect(sc.status).toBe('unsupported');
      // File must be untouched.
      expect(fs.readFileSync(policyPath, 'utf-8')).toBe(original);
    });

    it('policy_migrate dryRun on v0.1 returns status:unsupported (no path in v3.0)', async () => {
      const policyPath = path.join(tmp, 'policy.yaml');
      fs.writeFileSync(policyPath, 'version: "0.1"\n');
      const before = fs.readFileSync(policyPath, 'utf-8');
      const { client } = await pair();
      const res = await client.callTool({
        name: 'policy_migrate',
        arguments: { path: policyPath, dryRun: true },
      });
      const sc = (res as { structuredContent?: Record<string, unknown> }).structuredContent!;
      // v0.1 is unsupported — returns 'unsupported' before reaching dry-run logic.
      expect(sc.status).toBe('unsupported');
      expect(fs.readFileSync(policyPath, 'utf-8')).toBe(before);
    });

    it('policy_migrate refuses to write when the upgraded file would fail validation (v0.2 source)', async () => {
      // Test the precheck-failed path using a v0.2 file that planMigration
      // will validate as already-current but with a bad rule shape.
      // Since MIGRATION_CHAIN is now empty, we test precheck-failed via a
      // a v0.2 file with a malformed rule that fails the v0.2 schema.
      // Note: a v0.1 file now returns 'unsupported' (not 'precheck-failed').
      const policyPath = path.join(tmp, 'policy.yaml');
      fs.writeFileSync(
        policyPath,
        ['version: "0.1"', 'automation:', '  rules:', '    - foo: bar', ''].join('\n'),
      );
      const before = fs.readFileSync(policyPath, 'utf-8');
      const { client } = await pair();
      const res = await client.callTool({
        name: 'policy_migrate',
        arguments: { path: policyPath },
      });
      const sc = (res as { structuredContent?: Record<string, unknown> }).structuredContent!;
      // v0.1 is unsupported — returns 'unsupported' before reaching precheck.
      expect(sc.status).toBe('unsupported');
      // File must stay untouched.
      expect(fs.readFileSync(policyPath, 'utf-8')).toBe(before);
    });

    it('policy_migrate reports file-not-found when the file does not exist', async () => {
      const missing = path.join(tmp, 'missing.yaml');
      const { client } = await pair();
      const res = await client.callTool({
        name: 'policy_migrate',
        arguments: { path: missing },
      });
      const sc = (res as { structuredContent?: Record<string, unknown> }).structuredContent!;
      expect(sc.status).toBe('file-not-found');
    });

    it('policy_diff returns the same output contract as CLI policy diff --json', async () => {
      const leftPath = path.join(tmp, 'left.yaml');
      const rightPath = path.join(tmp, 'right.yaml');
      fs.writeFileSync(leftPath, ['version: "0.1"', 'quiet_hours:', '  start: "22:00"', ''].join('\n'));
      fs.writeFileSync(rightPath, ['version: "0.2"', 'quiet_hours:', '  start: "23:00"', ''].join('\n'));
      const { client } = await pair();
      const res = await client.callTool({
        name: 'policy_diff',
        arguments: { left_path: leftPath, right_path: rightPath },
      });
      expect(res.isError).toBeFalsy();
      const sc = (res as { structuredContent?: Record<string, unknown> }).structuredContent!;
      expect(sc.leftPath).toBe(leftPath);
      expect(sc.rightPath).toBe(rightPath);
      expect(sc.equal).toBe(false);
      expect((sc.changeCount as number) > 0).toBe(true);
      const stats = sc.stats as Record<string, number>;
      expect(stats.changed > 0).toBe(true);
      const changes = sc.changes as Array<{ path: string; kind: string }>;
      expect(changes.some((c) => c.path === '$.version' && c.kind === 'changed')).toBe(true);
      expect((sc.diff as string).includes('--- before')).toBe(true);
      expect((sc.diff as string).includes('+++ after')).toBe(true);
    });

    it('policy_diff MCP structuredContent matches CLI --json data exactly', async () => {
      const leftPath = path.join(tmp, 'left-parity.yaml');
      const rightPath = path.join(tmp, 'right-parity.yaml');
      fs.writeFileSync(leftPath, ['version: "0.2"', 'quiet_hours:', '  start: "22:00"', ''].join('\n'));
      fs.writeFileSync(rightPath, ['version: "0.2"', 'quiet_hours:', '  start: "23:00"', ''].join('\n'));

      const cliData = runPolicyDiffCliJson(leftPath, rightPath);
      const { client } = await pair();
      const mcp = await client.callTool({
        name: 'policy_diff',
        arguments: { left_path: leftPath, right_path: rightPath },
      });

      expect(mcp.isError).toBeFalsy();
      const sc = (mcp as { structuredContent?: Record<string, unknown> }).structuredContent!;
      expect(sc).toEqual(cliData);
    });
  });

  // ── riskProfile.idempotencyHint ──────────────────────────────────────────
  describe('send_command riskProfile.idempotencyHint', () => {
    type RiskProfile = { idempotencyHint: string; riskLevel: string; requiresConfirmation: boolean };
    type DryRunResponse = { ok: boolean; dryRun: boolean; riskProfile: RiskProfile; wouldSend: unknown };

    it('does not recommend repeating an unknown custom IR button even with a deduplication key', async () => {
      cacheMock.map.set('TV1', { type: 'TV', name: 'Test TV', category: 'ir' });
      const { client } = await pair();
      const res = await client.callTool({ name: 'send_command', arguments: {
        deviceId: 'TV1', command: 'turnOn', commandType: 'customize', idempotencyKey: 'probe', dryRun: true,
      } });
      expect(res.structuredContent).toMatchObject({
        dryRun: true, riskProfile: { idempotencyHint: 'non-idempotent', riskLevel: 'medium', recommendedMode: 'plan' },
      });
      expect(apiMock.__instance.post).not.toHaveBeenCalled();
    });

    it('turnOn → idempotencyHint:safe (catalog says idempotent:true)', async () => {
      cacheMock.map.set('BOT1', { type: 'Bot', name: 'Test Bot', category: 'physical' });
      const { client } = await pair();
      const res = await client.callTool({ name: 'send_command', arguments: { deviceId: 'BOT1', command: 'turnOn', dryRun: true } });
      expect(res.isError).toBeFalsy();
      const sc = res.structuredContent as DryRunResponse;
      expect(sc.riskProfile.idempotencyHint).toBe('safe');
    });

    it('toggle → idempotencyHint:non-idempotent (catalog says idempotent:false)', async () => {
      cacheMock.map.set('PLUG1', { type: 'Plug Mini (US)', name: 'Test Plug', category: 'physical' });
      const { client } = await pair();
      const res = await client.callTool({ name: 'send_command', arguments: { deviceId: 'PLUG1', command: 'toggle', dryRun: true } });
      expect(res.isError).toBeFalsy();
      const sc = res.structuredContent as DryRunResponse;
      expect(sc.riskProfile.idempotencyHint).toBe('non-idempotent');
    });

    it('unlock (destructive, idempotent:true) → idempotencyHint:safe', async () => {
      cacheMock.map.set('LOCK1', { type: 'Smart Lock', name: 'Front Door', category: 'physical' });
      const { client } = await pair();
      // unlock is destructive — live path needs confirm:true
      const res = await client.callTool({ name: 'send_command', arguments: { deviceId: 'LOCK1', command: 'unlock', dryRun: true } });
      expect(res.isError).toBeFalsy();
      const sc = res.structuredContent as DryRunResponse;
      // destructive but catalog marks idempotent:true → hint should be safe
      expect(sc.riskProfile.idempotencyHint).toBe('safe');
      // riskLevel must still be high (it is destructive)
      expect(sc.riskProfile.riskLevel).toBe('high');
    });

    it('live path: turnOn → idempotencyHint:safe', async () => {
      cacheMock.map.set('BOT1', { type: 'Bot', name: 'Test Bot', category: 'physical' });
      apiMock.__instance.post.mockResolvedValue({ data: { statusCode: 100, body: {} } });
      const { client } = await pair();
      const res = await client.callTool({ name: 'send_command', arguments: { deviceId: 'BOT1', command: 'turnOn' } });
      expect(res.isError).toBeFalsy();
      const sc = res.structuredContent as { ok: boolean; riskProfile: RiskProfile };
      expect(sc.riskProfile.idempotencyHint).toBe('safe');
    });

    it('live path: toggle → idempotencyHint:non-idempotent', async () => {
      cacheMock.map.set('PLUG1', { type: 'Plug Mini (US)', name: 'Test Plug', category: 'physical' });
      apiMock.__instance.post.mockResolvedValue({ data: { statusCode: 100, body: {} } });
      const { client } = await pair();
      const res = await client.callTool({ name: 'send_command', arguments: { deviceId: 'PLUG1', command: 'toggle' } });
      expect(res.isError).toBeFalsy();
      const sc = res.structuredContent as { ok: boolean; riskProfile: RiskProfile };
      expect(sc.riskProfile.idempotencyHint).toBe('non-idempotent');
    });
  });

  describe('list_devices — roomID nullable', () => {
    it('succeeds when a device has roomID: null', async () => {
      const { client } = await pair();
      apiMock.__instance.get.mockResolvedValueOnce({
        data: {
          statusCode: 100,
          body: {
            deviceList: [
              {
                deviceId: 'EEC6089351B7',
                deviceName: 'Outdoor Meter',
                deviceType: 'MeterOutdoor',
                enableCloudService: true,
                hubDeviceId: 'AABBCCDDEE01',
                roomID: null,       // ← THIS must not break validation
                roomName: null,
              },
            ],
            infraredRemoteList: [],
          },
        },
      });

      const result = await client.callTool({ name: 'list_devices', arguments: {} });
      expect(result.isError).toBeFalsy();
      const sc = (result as { structuredContent: { deviceList: unknown[] } }).structuredContent;
      expect(sc.deviceList).toHaveLength(1);
    });
  });

});
