import { describe, it, expect, vi, beforeEach } from 'vitest';

const apiMock = vi.hoisted(() => {
  const instance = { get: vi.fn(), post: vi.fn() };
  return {
    createClient: vi.fn(() => instance),
    __instance: instance,
    DryRunSignal: class DryRunSignal extends Error {
      constructor(public readonly method: string, public readonly url: string) {
        super('dry-run');
        this.name = 'DryRunSignal';
      }
    },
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

// Cache: keep deterministic across tests.
const cacheMock = vi.hoisted(() => ({
  map: new Map<string, { type: string; name: string; category: 'physical' | 'ir' }>(),
  statusMap: new Map<string, { fetchedAt: string; body: Record<string, unknown> }>(),
  getCachedDevice: vi.fn((id: string) => cacheMock.map.get(id) ?? null),
  getCachedTypeMap: vi.fn((ids?: Iterable<string>) => {
    const out = new Map<string, string>();
    if (!ids) return out;
    for (const id of ids) {
      const entry = cacheMock.map.get(id);
      if (entry?.type) out.set(id, entry.type);
    }
    return out;
  }),
  updateCacheFromDeviceList: vi.fn((body: {
    deviceList: Array<{ deviceId: string; deviceName: string; deviceType?: string }>;
    infraredRemoteList: Array<{ deviceId: string; deviceName: string; remoteType: string }>;
  }) => {
    for (const device of body.deviceList) {
      if (device.deviceType) {
        cacheMock.map.set(device.deviceId, { type: device.deviceType, name: device.deviceName, category: 'physical' });
      }
    }
    for (const device of body.infraredRemoteList) {
      cacheMock.map.set(device.deviceId, { type: device.remoteType, name: device.deviceName, category: 'ir' });
    }
  }),
  loadStatusCache: vi.fn(() => ({ entries: Object.fromEntries(cacheMock.statusMap) })),
}));
vi.mock('../../src/devices/cache.js', () => ({
  getCachedDevice: cacheMock.getCachedDevice,
  getCachedTypeMap: cacheMock.getCachedTypeMap,
  updateCacheFromDeviceList: cacheMock.updateCacheFromDeviceList,
  loadCache: vi.fn(() => null),
  clearCache: vi.fn(),
  isListCacheFresh: vi.fn(() => false),
  listCacheAgeMs: vi.fn(() => null),
  getCachedStatus: vi.fn(() => null),
  setCachedStatus: vi.fn(),
  clearStatusCache: vi.fn(),
  resetStatusCache: vi.fn(),
  loadStatusCache: cacheMock.loadStatusCache,
  describeCache: vi.fn(() => ({
    list: { path: '', exists: false },
    status: { path: '', exists: false, entryCount: 0 },
  })),
}));

// Flags: dryRun toggleable per test.
const flagsMock = vi.hoisted(() => ({
  dryRun: false,
  isDryRun: vi.fn(() => flagsMock.dryRun),
  isVerbose: vi.fn(() => false),
  getTimeout: vi.fn(() => 30000),
  getConfigPath: vi.fn(() => undefined),
  getProfile: vi.fn(() => undefined),
  getAuditLog: vi.fn(() => null),
  getCacheMode: vi.fn(() => ({ listTtlMs: 0, statusTtlMs: 0 })),
  getFormat: vi.fn(() => undefined),
  getFields: vi.fn(() => undefined),
}));
vi.mock('../../src/utils/flags.js', () => flagsMock);

import { registerDevicesCommand } from '../../src/commands/devices.js';
import { validatePlan } from '../../src/commands/plan.js';
import { runCli } from '../helpers/cli.js';
import { expectJsonEnvelopeContainingKeys } from '../helpers/contracts.js';

const DEVICE_LIST_BODY = {
  deviceList: [
    {
      deviceId: 'BOT1',
      deviceName: 'Kitchen',
      deviceType: 'Bot',
      familyName: 'Home',
      roomName: 'Kitchen',
      enableCloudService: true,
      hubDeviceId: 'HUB1',
    },
    {
      deviceId: 'BOT2',
      deviceName: 'Office',
      deviceType: 'Bot',
      familyName: 'Home',
      roomName: 'Office',
      enableCloudService: true,
      hubDeviceId: 'HUB1',
    },
    {
      deviceId: 'LOCK1',
      deviceName: 'Front',
      deviceType: 'Smart Lock',
      familyName: 'Home',
      roomName: 'Entry',
      enableCloudService: true,
      hubDeviceId: 'HUB1',
    },
  ],
  infraredRemoteList: [],
};

describe('devices batch', () => {
  beforeEach(() => {
    apiMock.__instance.get.mockReset();
    apiMock.__instance.post.mockReset();
    apiMock.createClient.mockClear();
    cacheMock.map.clear();
    cacheMock.statusMap.clear();
    cacheMock.getCachedDevice.mockClear();
    cacheMock.getCachedTypeMap.mockClear();
    flagsMock.dryRun = false;
  });

  it('refuses to run without --ids / --filter / stdin', async () => {
    const result = await runCli(registerDevicesCommand, ['devices', 'batch', 'turnOn']);
    expect(result.exitCode).toBe(2);
    expect(result.stderr.join('\n')).toMatch(/No target devices/);
  });

  it('rejects an unknown filter key', async () => {
    apiMock.__instance.get.mockResolvedValue({ data: { statusCode: 100, body: DEVICE_LIST_BODY } });
    const result = await runCli(registerDevicesCommand, [
      'devices',
      'batch',
      'turnOn',
      '--filter',
      'color=red',
    ]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr.join('\n')).toMatch(/Unknown filter key/);
  });

  it('dispatches turnOn to every device selected by --filter', async () => {
    apiMock.__instance.get.mockResolvedValue({ data: { statusCode: 100, body: DEVICE_LIST_BODY } });
    apiMock.__instance.post.mockResolvedValue({ data: { statusCode: 100, body: {} } });

    const result = await runCli(registerDevicesCommand, [
      '--json',
      'devices',
      'batch',
      'turnOn',
      '--filter',
      'type=Bot',
    ]);

    expect(result.exitCode).toBeNull();
    expect(apiMock.__instance.post).toHaveBeenCalledTimes(2);
    const parsed = JSON.parse(result.stdout[0]) as Record<string, unknown>;
    const data = expectJsonEnvelopeContainingKeys(parsed, ['summary', 'succeeded', 'failed']) as {
      summary: { ok: number; failed: number };
      succeeded: Array<{ deviceId: string }>;
    };
    expect(data.summary.ok).toBe(2);
    expect(data.summary.failed).toBe(0);
    expect(data.succeeded.map((s) => s.deviceId).sort()).toEqual(['BOT1', 'BOT2']);
  });

  it('preserves WeatherStation JSON-looking text in batch dispatch', async () => {
    apiMock.__instance.get.mockResolvedValue({ data: { body: {
      deviceList: [{ deviceId: 'WEATHER', deviceName: 'Weather', deviceType: 'WeatherStation' }],
      infraredRemoteList: [],
    } } });
    apiMock.__instance.post.mockResolvedValue({ data: { body: {} } });
    const parameter = '[1,2]';
    const result = await runCli(registerDevicesCommand, ['devices', 'batch', 'customQuote', parameter, '--ids', 'WEATHER']);
    expect(result.exitCode).toBeNull();
    expect(apiMock.__instance.post).toHaveBeenCalledWith('/v1.1/devices/WEATHER/commands', {
      command: 'customQuote', commandType: 'command', parameter,
    });
  });

  it('dispatches by --ids (intersected with --filter when both are set)', async () => {
    apiMock.__instance.get.mockResolvedValue({ data: { statusCode: 100, body: DEVICE_LIST_BODY } });
    apiMock.__instance.post.mockResolvedValue({ data: { statusCode: 100, body: {} } });

    const result = await runCli(registerDevicesCommand, [
      '--json',
      'devices',
      'batch',
      'turnOn',
      '--ids',
      'BOT1,BOT2,LOCK1',
      '--filter',
      'type=Bot',
    ]);

    expect(result.exitCode).toBeNull();
    // Only BOT1 and BOT2 pass the filter — LOCK1 is excluded.
    expect(apiMock.__instance.post).toHaveBeenCalledTimes(2);
    const parsed = JSON.parse(result.stdout[0]) as Record<string, unknown>;
    const data = expectJsonEnvelopeContainingKeys(parsed, ['summary']) as { summary: { total: number } };
    expect(data.summary.total).toBe(2);
  });

  it('uses cached type info for --ids without fetching the device list', async () => {
    cacheMock.map.set('BOT1', { type: 'Bot', name: 'Kitchen', category: 'physical' });
    cacheMock.map.set('BOT2', { type: 'Bot', name: 'Office', category: 'physical' });
    apiMock.__instance.post.mockResolvedValue({ data: { statusCode: 100, body: {} } });

    const result = await runCli(registerDevicesCommand, [
      '--json',
      'devices',
      'batch',
      'turnOn',
      '--ids',
      'BOT1,BOT2',
    ]);

    expect(result.exitCode).toBeNull();
    expect(apiMock.__instance.get).not.toHaveBeenCalled();
    expect(apiMock.createClient).toHaveBeenCalledTimes(1);
    expect(apiMock.__instance.post).toHaveBeenCalledTimes(2);
  });

  it('surfaces partial failures in the failed[] array and exits 1', async () => {
    apiMock.__instance.get.mockResolvedValue({ data: { statusCode: 100, body: DEVICE_LIST_BODY } });
    // BOT1 succeeds, BOT2 fails.
    apiMock.__instance.post
      .mockResolvedValueOnce({ data: { statusCode: 100, body: {} } })
      .mockRejectedValueOnce(new Error('timeout'));

    const result = await runCli(registerDevicesCommand, [
      '--json',
      'devices',
      'batch',
      'turnOn',
      '--ids',
      'BOT1,BOT2',
    ]);

    expect(result.exitCode).toBe(1);
    const parsed = JSON.parse(result.stdout[0]) as Record<string, unknown>;
    const data = expectJsonEnvelopeContainingKeys(parsed, ['summary', 'failed']) as {
      summary: { ok: number; failed: number };
      failed: Array<{ deviceId: string; error: { message: string } }>;
    };
    expect(data.summary.ok).toBe(1);
    expect(data.summary.failed).toBe(1);
    expect(data.failed[0].deviceId).toBe('BOT2');
    expect(data.failed[0].error.message).toMatch(/timeout/);
  });

  it('refuses destructive commands without --yes', async () => {
    apiMock.__instance.get.mockResolvedValue({ data: { statusCode: 100, body: DEVICE_LIST_BODY } });

    const result = await runCli(registerDevicesCommand, [
      'devices',
      'batch',
      'unlock',
      '--ids',
      'LOCK1',
    ]);

    expect(result.exitCode).toBe(2);
    expect(apiMock.__instance.post).not.toHaveBeenCalled();
    expect(result.stderr.join('\n')).toMatch(/destructive/);
  });

  it('blocks default-profile destructive commands even when --yes is passed', async () => {
    apiMock.__instance.get.mockResolvedValue({ data: { statusCode: 100, body: DEVICE_LIST_BODY } });
    apiMock.__instance.post.mockResolvedValue({ data: { statusCode: 100, body: {} } });

    const result = await runCli(registerDevicesCommand, [
      '--json',
      'devices',
      'batch',
      'unlock',
      '--ids',
      'LOCK1',
      '--yes',
    ]);

    expect(result.exitCode).toBe(2);
    expect(apiMock.__instance.post).not.toHaveBeenCalled();
    const parsed = JSON.parse(result.stdout[0]);
    expect(parsed.error.kind).toBe('guard');
    expect(parsed.error.context.requiredWorkflow).toBe('plan-approval');
  });

  it('validates every target before dispatching any batch command', async () => {
    cacheMock.map.set('BOT1', { type: 'Bot', name: 'Kitchen', category: 'physical' });
    cacheMock.map.set('METER1', { type: 'Meter', name: 'Office Meter', category: 'physical' });
    apiMock.__instance.post.mockResolvedValue({ data: { statusCode: 100, body: {} } });

    const result = await runCli(registerDevicesCommand, [
      '--json',
      'devices',
      'batch',
      'turnOn',
      '--ids',
      'BOT1,METER1',
    ]);

    expect(result.exitCode).toBe(2);
    expect(apiMock.__instance.post).not.toHaveBeenCalled();
    const parsed = JSON.parse(result.stdout[0]);
    expect(parsed.error.context.validationKind).toBe('read-only-device');
  });

  it('--dry-run does not send POSTs and marks all as skipped', async () => {
    flagsMock.dryRun = true;
    apiMock.__instance.get.mockResolvedValue({ data: { statusCode: 100, body: DEVICE_LIST_BODY } });
    // The real DryRunSignal would be raised by the axios interceptor at request
    // time; from the batch layer's perspective, our mocked `post` simulates
    // the throw.
    apiMock.__instance.post.mockImplementation(async () => {
      throw new apiMock.DryRunSignal('POST', '/v1.1/devices/BOT1/commands');
    });

    const result = await runCli(registerDevicesCommand, [
      '--json',
      'devices',
      'batch',
      'turnOn',
      '--ids',
      'BOT1,BOT2',
    ]);

    expect(result.exitCode).toBeNull();
    const parsed = JSON.parse(result.stdout[0]);
    expect(parsed.data.summary.ok).toBe(0);
    expect(parsed.data.summary.failed).toBe(0);
    expect(parsed.data.summary.skipped).toBe(2);
    expect(parsed.data.summary.dryRun).toBe(true);
  });

  it('prints a human summary line when not in JSON mode', async () => {
    apiMock.__instance.get.mockResolvedValue({ data: { statusCode: 100, body: DEVICE_LIST_BODY } });
    apiMock.__instance.post.mockResolvedValue({ data: { statusCode: 100, body: {} } });

    const result = await runCli(registerDevicesCommand, [
      'devices',
      'batch',
      'turnOn',
      '--filter',
      'type=Bot',
    ]);

    expect(result.exitCode).toBeNull();
    const combined = result.stdout.join('\n');
    expect(combined).toMatch(/\[1\/2\] ✓ BOT1/);
    expect(combined).toMatch(/\[2\/2\] ✓ BOT2/);
    expect(combined).toMatch(/Summary: 2 ok, 0 failed/);
  });

  it('human output includes [n/total] progress prefix', async () => {
    cacheMock.map.set('D1', { type: 'Bot', name: 'Device1', category: 'physical' });
    cacheMock.map.set('D2', { type: 'Bot', name: 'Device2', category: 'physical' });
    apiMock.__instance.post.mockResolvedValue({ data: { statusCode: 100, body: {} } });

    const result = await runCli(registerDevicesCommand, [
      'devices',
      'batch',
      'turnOn',
      '--ids',
      'D1,D2',
    ]);

    expect(result.exitCode).toBeNull();
    const combined = result.stdout.join('\n');
    expect(combined).toMatch(/\[1\/2\]/);
    expect(combined).toMatch(/\[2\/2\]/);
  });

  it('JSON output does not include [n/total] progress prefix', async () => {
    cacheMock.map.set('D1', { type: 'Bot', name: 'Device1', category: 'physical' });
    apiMock.__instance.post.mockResolvedValue({ data: { statusCode: 100, body: {} } });

    const result = await runCli(registerDevicesCommand, [
      '--json',
      'devices',
      'batch',
      'turnOn',
      '--ids',
      'D1',
    ]);

    expect(result.exitCode).toBeNull();
    const combined = result.stdout.join('\n');
    expect(combined).not.toMatch(/\[\d+\/\d+\]/);
  });

  it('reports zero matches without calling POST', async () => {
    apiMock.__instance.get.mockResolvedValue({ data: { statusCode: 100, body: DEVICE_LIST_BODY } });
    const result = await runCli(registerDevicesCommand, [
      '--json',
      'devices',
      'batch',
      'turnOn',
      '--filter',
      'type=Unicorn',
    ]);
    expect(result.exitCode).toBeNull();
    const parsed = JSON.parse(result.stdout[0]);
    expect(parsed.data.summary.total).toBe(0);
    expect(apiMock.__instance.post).not.toHaveBeenCalled();
  });

  it('C3: each step carries startedAt / finishedAt / durationMs timings', async () => {
    apiMock.__instance.get.mockResolvedValue({ data: { statusCode: 100, body: DEVICE_LIST_BODY } });
    apiMock.__instance.post.mockResolvedValue({ data: { statusCode: 100, body: {} } });

    const result = await runCli(registerDevicesCommand, [
      '--json',
      'devices',
      'batch',
      'turnOn',
      '--filter',
      'type=Bot',
    ]);

    expect(result.exitCode).toBeNull();
    const parsed = JSON.parse(result.stdout[0]);
    expect(parsed.data.summary.maxConcurrent).toBeGreaterThan(0);
    expect(parsed.data.summary.staggerMs).toBe(0);
    for (const s of parsed.data.succeeded) {
      expect(typeof s.startedAt).toBe('string');
      expect(typeof s.finishedAt).toBe('string');
      expect(typeof s.durationMs).toBe('number');
      expect(s.durationMs).toBeGreaterThanOrEqual(0);
    }
  });

  it('C3: --max-concurrent overrides --concurrency and is reported in summary', async () => {
    apiMock.__instance.get.mockResolvedValue({ data: { statusCode: 100, body: DEVICE_LIST_BODY } });
    apiMock.__instance.post.mockResolvedValue({ data: { statusCode: 100, body: {} } });

    const result = await runCli(registerDevicesCommand, [
      '--json',
      'devices',
      'batch',
      'turnOn',
      '--filter',
      'type=Bot',
      '--concurrency',
      '5',
      '--max-concurrent',
      '2',
    ]);

    expect(result.exitCode).toBeNull();
    const parsed = JSON.parse(result.stdout[0]);
    expect(parsed.data.summary.maxConcurrent).toBe(2);
  });

  it('emits a schema-valid standard plan for destructive dry-run previews', async () => {
    flagsMock.dryRun = true;
    cacheMock.map.set('LOCK1', { type: 'Smart Lock', name: 'Front', category: 'physical' });

    const result = await runCli(registerDevicesCommand, [
      '--json',
      'devices',
      'batch',
      'unlock',
      '--ids',
      'LOCK1',
      '--emit-plan',
    ]);

    expect(result.exitCode).toBeNull();
    expect(apiMock.__instance.post).not.toHaveBeenCalled();
    const parsed = JSON.parse(result.stdout[0]);
    const validation = validatePlan(parsed.data.plan);
    expect(validation.ok).toBe(true);
    expect(parsed.data.plan.steps[0]).toMatchObject({
      type: 'command',
      deviceId: 'LOCK1',
      command: 'unlock',
      commandType: 'command',
    });
  });

  it('C3: --dry-run --plan emits a plan document and does not call POST', async () => {
    flagsMock.dryRun = true;
    apiMock.__instance.get.mockResolvedValue({ data: { statusCode: 100, body: DEVICE_LIST_BODY } });

    const result = await runCli(registerDevicesCommand, [
      '--json',
      'devices',
      'batch',
      'turnOn',
      '--filter',
      'type=Bot',
      '--plan',
      '--stagger',
      '250',
      '--max-concurrent',
      '3',
    ]);

    expect(result.exitCode).toBeNull();
    expect(apiMock.__instance.post).not.toHaveBeenCalled();
    const parsed = JSON.parse(result.stdout[0]);
    expect(parsed.data.dryRun).toBe(true);
    expect(parsed.data.schemaVersion).toBeUndefined();
    expect(parsed.data.plan.version).toBe('1.0');
    expect(parsed.data.batch.maxConcurrent).toBe(3);
    expect(parsed.data.batch.staggerMs).toBe(250);
    expect(parsed.data.batch.stepCount).toBe(2);
    expect(parsed.data.plan.steps.map((s: { deviceId: string }) => s.deviceId).sort()).toEqual(['BOT1', 'BOT2']);
  });

  it('P12: --dry-run --emit-plan emits the same plan doc as the legacy --plan', async () => {
    flagsMock.dryRun = true;
    apiMock.__instance.get.mockResolvedValue({ data: { statusCode: 100, body: DEVICE_LIST_BODY } });

    const result = await runCli(registerDevicesCommand, [
      '--json',
      'devices',
      'batch',
      'turnOn',
      '--filter',
      'type=Bot',
      '--emit-plan',
    ]);

    expect(result.exitCode).toBeNull();
    expect(apiMock.__instance.post).not.toHaveBeenCalled();
    const parsed = JSON.parse(result.stdout[0]);
    expect(parsed.data.schemaVersion).toBeUndefined();
    expect(parsed.data.plan.version).toBe('1.0');
    expect(parsed.data.batch.stepCount).toBe(2);
    // --emit-plan must not trigger the deprecation warning.
    expect(result.stderr.join('\n')).not.toMatch(/deprecated/i);
  });

  it('P12: legacy --plan still works but emits a deprecation warning on stderr', async () => {
    flagsMock.dryRun = true;
    apiMock.__instance.get.mockResolvedValue({ data: { statusCode: 100, body: DEVICE_LIST_BODY } });

    const result = await runCli(registerDevicesCommand, [
      '--json',
      'devices',
      'batch',
      'turnOn',
      '--filter',
      'type=Bot',
      '--plan',
    ]);

    expect(result.exitCode).toBeNull();
    // Plan JSON still emitted on stdout (contract unchanged).
    const parsed = JSON.parse(result.stdout[0]);
    expect(parsed.data.plan.version).toBe('1.0');
    // Deprecation warning lands on stderr, not stdout.
    expect(result.stderr.join('\n')).toMatch(/--plan is deprecated/);
    expect(result.stderr.join('\n')).toMatch(/--emit-plan/);
  });

  it('P12: supplying both --plan and --emit-plan is a usage error', async () => {
    flagsMock.dryRun = true;
    apiMock.__instance.get.mockResolvedValue({ data: { statusCode: 100, body: DEVICE_LIST_BODY } });

    const result = await runCli(registerDevicesCommand, [
      'devices',
      'batch',
      'turnOn',
      '--filter',
      'type=Bot',
      '--plan',
      '--emit-plan',
    ]);

    expect(result.exitCode).toBe(2);
    expect(result.stderr.join('\n')).toMatch(/--plan is deprecated.*cannot be combined|--emit-plan/i);
  });

  it('--idempotency-key alias sets the same prefix as --idempotency-key-prefix', async () => {
    flagsMock.dryRun = true;
    apiMock.__instance.get.mockResolvedValue({ data: { statusCode: 100, body: DEVICE_LIST_BODY } });

    const result = await runCli(registerDevicesCommand, [
      '--json',
      'devices',
      'batch',
      'turnOn',
      '--filter',
      'type=Bot',
      '--plan',
      '--idempotency-key',
      'foo',
    ]);

    expect(result.exitCode).toBeNull();
    const parsed = JSON.parse(result.stdout[0]);
    const keys = Object.values(parsed.data.batch.idempotencyKeys).sort();
    expect(keys).toEqual(['foo-BOT1', 'foo-BOT2']);
  });

  it('rejects when both --idempotency-key and --idempotency-key-prefix are supplied', async () => {
    flagsMock.dryRun = true;
    apiMock.__instance.get.mockResolvedValue({ data: { statusCode: 100, body: DEVICE_LIST_BODY } });

    const result = await runCli(registerDevicesCommand, [
      'devices',
      'batch',
      'turnOn',
      '--filter',
      'type=Bot',
      '--plan',
      '--idempotency-key',
      'foo',
      '--idempotency-key-prefix',
      'bar',
    ]);

    expect(result.exitCode).toBe(2);
    expect(result.stderr.join('\n')).toMatch(/either --idempotency-key or --idempotency-key-prefix/);
  });

  it('--skip-offline skips devices whose cached status is offline', async () => {
    cacheMock.map.set('BOT1', { type: 'Bot', name: 'Kitchen', category: 'physical' });
    cacheMock.map.set('BOT2', { type: 'Bot', name: 'Office', category: 'physical' });
    cacheMock.statusMap.set('BOT2', {
      fetchedAt: new Date().toISOString(),
      body: { onlineStatus: 'offline', power: 'off' },
    });
    apiMock.__instance.post.mockResolvedValue({ data: { statusCode: 100, body: {} } });

    const result = await runCli(registerDevicesCommand, [
      '--json',
      'devices',
      'batch',
      'turnOn',
      '--ids',
      'BOT1,BOT2',
      '--skip-offline',
    ]);

    expect(result.exitCode).toBeNull();
    expect(apiMock.__instance.post).toHaveBeenCalledTimes(1);
    const parsed = JSON.parse(result.stdout[0]);
    expect(parsed.data.summary.ok).toBe(1);
    expect(parsed.data.summary.total).toBe(2);
    expect(parsed.data.summary.skipped).toBe(1);
    expect(parsed.data.summary.schemaVersion).toBeUndefined();
    expect(parsed.data.skipped).toEqual([{ deviceId: 'BOT2', reason: 'offline' }]);
    expect(parsed.data.succeeded[0].deviceId).toBe('BOT1');
  });

  it('without --skip-offline, offline-cached devices are still sent', async () => {
    cacheMock.map.set('BOT1', { type: 'Bot', name: 'Kitchen', category: 'physical' });
    cacheMock.map.set('BOT2', { type: 'Bot', name: 'Office', category: 'physical' });
    cacheMock.statusMap.set('BOT2', {
      fetchedAt: new Date().toISOString(),
      body: { onlineStatus: 'offline', power: 'off' },
    });
    apiMock.__instance.post.mockResolvedValue({ data: { statusCode: 100, body: {} } });

    const result = await runCli(registerDevicesCommand, [
      '--json',
      'devices',
      'batch',
      'turnOn',
      '--ids',
      'BOT1,BOT2',
    ]);

    expect(result.exitCode).toBeNull();
    expect(apiMock.__instance.post).toHaveBeenCalledTimes(2);
    const parsed = JSON.parse(result.stdout[0]);
    expect(parsed.data.skipped).toBeUndefined();
  });

  it('--skip-offline --dry-run human output separates "Planned (dry-run)" from "Skipped (offline)"', async () => {
    flagsMock.dryRun = true;
    cacheMock.map.set('BOT1', { type: 'Bot', name: 'Kitchen', category: 'physical' });
    cacheMock.map.set('BOT2', { type: 'Bot', name: 'Office', category: 'physical' });
    cacheMock.statusMap.set('BOT2', {
      fetchedAt: new Date().toISOString(),
      body: { onlineStatus: 'offline', power: 'off' },
    });
    // In dry-run, the axios interceptor throws DryRunSignal before any real
    // request goes out; simulate that here so the inner loop records the
    // dry-run outcome for BOT1 (BOT2 is filtered out by --skip-offline).
    apiMock.__instance.post.mockImplementation(async () => {
      throw new apiMock.DryRunSignal('POST', '/v1.1/devices/BOT1/commands');
    });

    const result = await runCli(registerDevicesCommand, [
      'devices',
      'batch',
      'turnOn',
      '--ids',
      'BOT1,BOT2',
      '--skip-offline',
    ]);

    expect(result.exitCode).toBeNull();
    // Only BOT1 reaches the post path; BOT2 was pre-filtered.
    expect(apiMock.__instance.post).toHaveBeenCalledTimes(1);
    const out = result.stdout.join('\n');
    const err = result.stderr.join('\n');
    expect(err).toContain('Planned (dry-run): 1 device(s)');
    expect(err).toContain('- BOT1');
    expect(out).toContain('Skipped (offline): 1 device(s)');
    expect(out).toContain('- BOT2');
    // BOT2 must never show up in a dry-run POST log.
    expect(err).not.toMatch(/Would POST.*BOT2/);
    // Summary line now includes both "planned" and "skipped_offline" counts.
    expect(out).toMatch(/Summary:.*1 planned.*1 skipped_offline/);
  });

  it('bug28: batch over IR devices attaches subKind + verification and sets summary.unverifiableCount', async () => {
    cacheMock.map.set('IR1', { type: 'Air Conditioner', name: 'Living Room AC', category: 'ir' });
    cacheMock.map.set('IR2', { type: 'Air Conditioner', name: 'Bedroom AC', category: 'ir' });
    apiMock.__instance.post.mockResolvedValue({ data: { statusCode: 100, body: {} } });

    const result = await runCli(registerDevicesCommand, [
      '--json',
      'devices',
      'batch',
      'turnOff',
      '--ids',
      'IR1,IR2',
    ]);

    expect(result.exitCode).toBeNull();
    const parsed = JSON.parse(result.stdout[0]);
    expect(parsed.data.summary.ok).toBe(2);
    expect(parsed.data.summary.unverifiableCount).toBe(2);

    for (const s of parsed.data.succeeded) {
      expect(s.subKind).toBe('ir-no-feedback');
      expect(s.verification).toBeDefined();
      expect(s.verification.verifiable).toBe(false);
      expect(s.verification.reason).toBe(
        'IR transmission is unidirectional; no receipt acknowledgment is possible.'
      );
      expect(s.verification.suggestedFollowup).toBe(
        'Confirm visible change manually or via a paired state sensor.'
      );
    }
  });

  it('bug28: batch over physical devices does NOT attach subKind/verification and unverifiableCount is 0', async () => {
    cacheMock.map.set('BOT1', { type: 'Bot', name: 'Kitchen', category: 'physical' });
    cacheMock.map.set('BOT2', { type: 'Bot', name: 'Office', category: 'physical' });
    apiMock.__instance.post.mockResolvedValue({ data: { statusCode: 100, body: {} } });

    const result = await runCli(registerDevicesCommand, [
      '--json',
      'devices',
      'batch',
      'turnOn',
      '--ids',
      'BOT1,BOT2',
    ]);

    expect(result.exitCode).toBeNull();
    const parsed = JSON.parse(result.stdout[0]);
    expect(parsed.data.summary.ok).toBe(2);
    expect(parsed.data.summary.unverifiableCount).toBe(0);

    for (const s of parsed.data.succeeded) {
      expect(s.subKind).toBeUndefined();
      expect(s.verification).toBeUndefined();
    }
  });
});
