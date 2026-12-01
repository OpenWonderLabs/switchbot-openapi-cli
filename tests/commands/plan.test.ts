import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resetCatalogOverlayCache } from '../../src/devices/catalog.js';
import { readAudit } from '../../src/utils/audit.js';

// The real private claim and receipt paths are bound when plan-store is imported.
const isolatedHome = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const home = mkdtempSync(`${tmpdir()}/plan-unit-home-`);
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  return home;
});
afterAll(() => { vi.unstubAllEnvs(); fs.rmSync(isolatedHome, { recursive: true, force: true }); });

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

const cacheMock = vi.hoisted(() => ({
  map: new Map<string, { type: string; name: string; category: 'physical' | 'ir' }>(),
  getCachedDevice: vi.fn((id: string) => cacheMock.map.get(id) ?? null),
  updateCacheFromDeviceList: vi.fn((body: { deviceList: Array<{ deviceId: string; deviceName: string; deviceType?: string }> }) => {
    for (const device of body.deviceList) {
      cacheMock.map.set(device.deviceId, {
        type: device.deviceType ?? 'Unknown Device',
        name: device.deviceName,
        category: 'physical',
      });
    }
  }),
}));
vi.mock('../../src/devices/cache.js', () => ({
  getCachedDevice: cacheMock.getCachedDevice,
  updateCacheFromDeviceList: cacheMock.updateCacheFromDeviceList,
  loadCache: vi.fn(() => ({ devices: Object.fromEntries(cacheMock.map) })),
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

const planStoreMock = vi.hoisted(() => ({
  savePlanRecord: vi.fn(),
  loadPlanRecord: vi.fn(() => null),
  updatePlanRecord: vi.fn(),
  listPlanRecords: vi.fn(() => []),
  PLANS_DIR: '/mock/.switchbot/plans',
}));

vi.mock('../../src/lib/plan-store.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/lib/plan-store.js')>();
  return {
    ...real,
    savePlanRecord: planStoreMock.savePlanRecord,
    loadPlanRecord: planStoreMock.loadPlanRecord,
    updatePlanRecord: planStoreMock.updatePlanRecord,
    listPlanRecords: planStoreMock.listPlanRecords,
    PLANS_DIR: planStoreMock.PLANS_DIR,
  };
});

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

import { registerPlanCommand, validatePlan } from '../../src/commands/plan.js';
import { currentPlanCredentialScope } from '../../src/lib/plan-store.js';
import { runCli } from '../helpers/cli.js';
import { expectJsonEnvelopeContainingKeys } from '../helpers/contracts.js';

describe('plan command', () => {
  let tmp: string;
  let auditFile: string;

  beforeEach(() => {
    fs.rmSync(path.join(isolatedHome, '.switchbot', 'plans'), { recursive: true, force: true });
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sbplan-'));
    auditFile = path.join(tmp, 'audit.log');
    apiMock.__instance.post.mockReset();
    apiMock.__instance.get.mockReset();
    apiMock.__instance.get.mockResolvedValue({
      data: {
        statusCode: 100,
        body: {
          deviceList: [
            { deviceId: 'BOT1', deviceName: 'Bot 1', deviceType: 'Bot' },
            { deviceId: 'BOT2', deviceName: 'Bot 2', deviceType: 'Bot' },
            { deviceId: 'DEV001', deviceName: 'Device 1', deviceType: 'Bot' },
            { deviceId: 'LOCK1', deviceName: 'Front', deviceType: 'Smart Lock' },
          ],
          infraredRemoteList: [],
        },
      },
    });
    cacheMock.map.clear();
    flagsMock.dryRun = false;
    flagsMock.getProfile.mockReturnValue(undefined);
    flagsMock.getAuditLog.mockReturnValue(null);
    planStoreMock.savePlanRecord.mockReset();
    planStoreMock.loadPlanRecord.mockReset().mockReturnValue(null);
    planStoreMock.updatePlanRecord.mockReset();
    planStoreMock.listPlanRecords.mockReset().mockReturnValue([]);
  });

  function writePlan(obj: unknown): string {
    const file = path.join(tmp, 'plan.json');
    fs.writeFileSync(file, JSON.stringify(obj));
    return file;
  }

  describe('validatePlan (unit)', () => {
    it('accepts a minimal valid plan', () => {
      const res = validatePlan({
        version: '1.0',
        steps: [{ type: 'command', deviceId: 'A', command: 'turnOn' }],
      });
      expect(res.ok).toBe(true);
    });

    it('rejects wrong version', () => {
      const res = validatePlan({ version: '2.0', steps: [] });
      if (res.ok) throw new Error('should have rejected');
      expect(res.issues.some((i) => i.path === 'version')).toBe(true);
    });

    it('rejects bad step types and captures the index', () => {
      const res = validatePlan({
        version: '1.0',
        steps: [
          { type: 'command', deviceId: 'A', command: 'turnOn' },
          { type: 'nope' },
        ],
      });
      if (res.ok) throw new Error('should have rejected');
      expect(res.issues.some((i) => i.path === 'steps[1].type')).toBe(true);
    });

    it('rejects a wait step with out-of-range ms', () => {
      const res = validatePlan({
        version: '1.0',
        steps: [{ type: 'wait', ms: 999999999 }],
      });
      if (res.ok) throw new Error('should have rejected');
      expect(res.issues.some((i) => i.path === 'steps[0].ms')).toBe(true);
    });
  });

  describe('plan schema', () => {
    it('prints the JSON Schema', async () => {
      const res = await runCli(registerPlanCommand, ['plan', 'schema']);
      const parsed = JSON.parse(res.stdout.filter((l) => l.trim().startsWith('{')).join('')).data;
      expect(parsed.$id).toMatch(/plan-1\.0/);
      expect(parsed.required).toContain('steps');
    });
  });

  describe('plan validate', () => {
    it('exits 0 for a valid plan and reports step count', async () => {
      const file = writePlan({
        version: '1.0',
        steps: [
          { type: 'command', deviceId: 'A', command: 'turnOn' },
          { type: 'wait', ms: 200 },
        ],
      });
      const res = await runCli(registerPlanCommand, ['plan', 'validate', file]);
      expect(res.exitCode).not.toBe(2);
      expect(res.stdout.join('\n')).toMatch(/2 steps/);
    });

    it('exits 2 with issue list for an invalid plan', async () => {
      const file = writePlan({ version: '9', steps: 'nope' });
      const res = await runCli(registerPlanCommand, ['plan', 'validate', file]);
      expect(res.exitCode).toBe(2);
      expect(res.stderr.join('\n')).toMatch(/version/);
    });

    it('reports a plan directory as a usage error', async () => {
      const directory = fs.mkdtempSync(path.join(tmp, 'plan-directory-'));

      const res = await runCli(registerPlanCommand, ['--json', 'plan', 'validate', directory]);

      expect(res.exitCode).toBe(2);
      const parsed = JSON.parse(res.stdout[0]);
      expect(parsed.error.kind).toBe('usage');
      expect(parsed.error.message).toMatch(/regular file/i);
    });

    it('rejects conflicting device ID and name before plan execution', async () => {
      const file = writePlan({
        version: '1.0',
        steps: [{ type: 'command', deviceId: 'BOT1', deviceName: 'Kitchen', command: 'turnOn' }],
      });

      const res = await runCli(registerPlanCommand, ['plan', 'run', file]);

      expect(res.exitCode).toBe(2);
      expect(apiMock.__instance.get).not.toHaveBeenCalled();
      expect(apiMock.__instance.post).not.toHaveBeenCalled();
    });

    it('rejects misspelled command-step properties without API side effects', async () => {
      const file = writePlan({
        version: '1.0',
        steps: [{ type: 'command', deviceId: 'BOT1', command: 'turnOn', commmand: 'turnOff' }],
      });

      const res = await runCli(registerPlanCommand, ['plan', 'validate', file]);

      expect(res.exitCode).toBe(2);
      expect(res.stderr.join('\n')).toMatch(/steps\[0\]\.commmand/);
      expect(apiMock.__instance.get).not.toHaveBeenCalled();
      expect(apiMock.__instance.post).not.toHaveBeenCalled();
    });

    it('emits structured JSON output when --json is set', async () => {
      const file = writePlan({
        version: '1.0',
        steps: [{ type: 'command', deviceId: 'A', command: 'turnOn' }],
      });
      const res = await runCli(registerPlanCommand, ['--json', 'plan', 'validate', file]);
      const out = JSON.parse(res.stdout.filter((l) => l.trim().startsWith('{')).join('')) as Record<string, unknown>;
      const data = expectJsonEnvelopeContainingKeys(out, ['valid', 'steps']) as { valid: boolean; steps: number };
      expect(data.valid).toBe(true);
      expect(data.steps).toBe(1);
    });

    it('--help output contains "structural only" (bug #32)', async () => {
      const res = await runCli(registerPlanCommand, ['plan', 'validate', '--help']);
      const all = [...res.stdout, ...res.stderr].join('\n');
      expect(all).toMatch(/structural only/);
    });
  });

  describe('plan run', () => {
    it.each([
      ['WeatherStation', 'customPage'],
      ['WeatherStation', 'customQuote'],
      ['Weather Station', 'customPage'],
      ['Weather Station', 'customQuote'],
    ])('requires %s %s text before preview or dispatch', async (type, command) => {
      cacheMock.map.set('WEATHER', { type, name: 'Weather', category: 'physical' });
      for (const flags of [[], ['--dry-run']]) {
        for (const parameter of [[1, 2], { note: 'text' }, false, 123, null, undefined]) {
          const file = writePlan({
            version: '1.0', steps: [{ type: 'command', deviceId: 'WEATHER', command, parameter }],
          });
          const result = await runCli(registerPlanCommand, ['plan', 'run', file, ...flags]);
          expect(result.exitCode, JSON.stringify({ parameter, flags })).toBe(2);
        }
      }
      expect(apiMock.__instance.post).not.toHaveBeenCalled();

      apiMock.__instance.post.mockResolvedValue({ data: { body: {} } });
      for (const parameter of ['default', '[1,2]', '{"note":"text"}']) {
        const file = writePlan({
          version: '1.0', steps: [{ type: 'command', deviceId: 'WEATHER', command, parameter }],
        });
        const result = await runCli(registerPlanCommand, ['plan', 'run', file]);
        expect(result.exitCode).toBeNull();
        expect(apiMock.__instance.post).toHaveBeenLastCalledWith('/v1.1/devices/WEATHER/commands', {
          command, commandType: 'command', parameter,
        });
      }
    });

    it('blocks the default placeholder for required overlay parameters before running a plan', async () => {
      const directory = path.join(tmp, '.switchbot');
      fs.mkdirSync(directory);
      const catalogPath = path.join(directory, 'catalog.json');
      fs.writeFileSync(catalogPath, JSON.stringify([{
        type: 'QA Dimmer',
        category: 'physical',
        commands: [
          { command: 'setLevel', parameter: 'integer 1-10', description: 'Set dimmer level' },
          { command: 'turnOn', parameter: '—', description: 'Turn on' },
        ],
      }]));
      const homedir = vi.spyOn(os, 'homedir').mockReturnValue(tmp);
      resetCatalogOverlayCache();
      cacheMock.map.set('DIMMER', { type: 'QA Dimmer', name: 'Dimmer', category: 'physical' });
      apiMock.__instance.post.mockResolvedValue({ data: { body: {} } });
      try {
        const invalidPlan = writePlan({
          version: '1.0',
          steps: [{ type: 'command', deviceId: 'DIMMER', command: 'setLevel', parameter: 'default' }],
        });
        for (const dryRun of [true, false]) {
          flagsMock.dryRun = dryRun;
          const result = await runCli(registerPlanCommand, ['plan', 'run', invalidPlan]);
          expect(result.exitCode).toBe(2);
          expect(result.stderr.join('\n')).toContain('requires a parameter (integer 1-10)');
        }
        expect(apiMock.__instance.post).not.toHaveBeenCalled();

        const validPlan = writePlan({
          version: '1.0',
          steps: [
            { type: 'command', deviceId: 'DIMMER', command: 'setLevel', parameter: '5' },
            { type: 'command', deviceId: 'DIMMER', command: 'turnOn' },
          ],
        });
        const result = await runCli(registerPlanCommand, ['plan', 'run', validPlan]);
        expect(result.exitCode).toBeNull();
        expect(apiMock.__instance.post.mock.calls).toEqual([
          ['/v1.1/devices/DIMMER/commands', { command: 'setLevel', commandType: 'command', parameter: '5' }],
          ['/v1.1/devices/DIMMER/commands', { command: 'turnOn', commandType: 'command', parameter: 'default' }],
        ]);
      } finally {
        homedir.mockRestore();
        resetCatalogOverlayCache();
        fs.rmSync(catalogPath, { force: true });
      }
    });

    it('blocks a non-integer Keypad deletion during preflight before any POST', async () => {
      cacheMock.map.set('KEYPAD', { type: 'Keypad', name: 'Keypad', category: 'physical' });
      const file = writePlan({
        version: '1.0',
        steps: [{ type: 'command', deviceId: 'KEYPAD', command: 'deleteKey', parameter: { id: 1.5 } }],
      });
      const result = await runCli(registerPlanCommand, ['plan', 'run', file]);
      expect(result.exitCode).toBe(2);
      expect(result.stderr.join('\n')).toContain('safe integer');
      expect(apiMock.__instance.post).not.toHaveBeenCalled();
    });

    it('executes commands + scenes + waits in order', async () => {
      const file = writePlan({
        version: '1.0',
        steps: [
          { type: 'command', deviceId: 'BOT1', command: 'turnOn' },
          { type: 'wait', ms: 0 },
          { type: 'scene', sceneId: 'S1' },
        ],
      });
      apiMock.__instance.post.mockResolvedValue({ data: { statusCode: 100, body: {} } });

      const res = await runCli(registerPlanCommand, ['plan', 'run', file]);
      expect(apiMock.__instance.post).toHaveBeenCalledTimes(2);
      const urls = apiMock.__instance.post.mock.calls.map(([u]) => u);
      expect(urls[0]).toBe('/v1.1/devices/BOT1/commands');
      expect(urls[1]).toBe('/v1.1/scenes/S1/execute');
      expect(res.stdout.join('\n')).toMatch(/ok=3/);
    });

    it('fails closed for a destructive command when the target is absent from cache', async () => {
      const file = writePlan({
        version: '1.0',
        steps: [{ type: 'command', deviceId: 'LOCK1', command: 'unlock' }],
      });
      apiMock.__instance.post.mockResolvedValue({ data: { statusCode: 100, body: {} } });

      const res = await runCli(registerPlanCommand, ['--json', 'plan', 'run', file]);

      expect(res.exitCode).toBe(2);
      expect(apiMock.__instance.post).not.toHaveBeenCalled();
      const parsed = JSON.parse(res.stdout[0]);
      expect(parsed.error.kind).toBe('guard');
      expect(parsed.error.context.requiredWorkflow).toBe('plan-approval');
    });

    it('rejects destructive commands without --yes through the reviewed plan flow', async () => {
      cacheMock.map.set('LOCK1', { type: 'Smart Lock', name: 'Front', category: 'physical' });
      const file = writePlan({
        version: '1.0',
        steps: [{ type: 'command', deviceId: 'LOCK1', command: 'unlock' }],
      });
      const res = await runCli(registerPlanCommand, ['plan', 'run', file]);
      expect(res.exitCode).toBe(2);
      expect(apiMock.__instance.post).not.toHaveBeenCalled();
      expect(res.stderr.join('\n')).toMatch(/reviewed plan workflow/);
    });

    it('rejects direct destructive commands when --yes is passed outside a dev profile', async () => {
      cacheMock.map.set('LOCK1', { type: 'Smart Lock', name: 'Front', category: 'physical' });
      const file = writePlan({
        version: '1.0',
        steps: [{ type: 'command', deviceId: 'LOCK1', command: 'unlock' }],
      });
      const res = await runCli(registerPlanCommand, ['plan', 'run', file, '--yes']);
      expect(apiMock.__instance.post).not.toHaveBeenCalled();
      expect(res.exitCode).toBe(2);
      expect(res.stderr.join('\n')).toMatch(/plan save|plan execute/);
    });

    it('allows direct destructive commands with --yes in a dev profile', async () => {
      flagsMock.getProfile.mockReturnValue('dev');
      cacheMock.map.set('LOCK1', { type: 'Smart Lock', name: 'Front', category: 'physical' });
      const file = writePlan({
        version: '1.0',
        steps: [{ type: 'command', deviceId: 'LOCK1', command: 'unlock' }],
      });
      apiMock.__instance.post.mockResolvedValue({ data: { statusCode: 100, body: {} } });
      const res = await runCli(registerPlanCommand, ['plan', 'run', file, '--yes']);
      expect(apiMock.__instance.post).toHaveBeenCalledTimes(1);
      expect(res.stdout.join('\n')).toMatch(/ok=1/);
    });

    it('stops at the first error by default and exits 1', async () => {
      const file = writePlan({
        version: '1.0',
        steps: [
          { type: 'command', deviceId: 'BOT1', command: 'turnOn' },
          { type: 'command', deviceId: 'BOT2', command: 'turnOn' },
        ],
      });
      apiMock.__instance.post
        .mockRejectedValueOnce(new Error('boom'))
        .mockResolvedValueOnce({ data: { statusCode: 100, body: {} } });
      const res = await runCli(registerPlanCommand, ['plan', 'run', file]);
      expect(apiMock.__instance.post).toHaveBeenCalledTimes(1);
      expect(res.exitCode).toBe(1);
    });

    it('--continue-on-error keeps running after a failed step', async () => {
      const file = writePlan({
        version: '1.0',
        steps: [
          { type: 'command', deviceId: 'BOT1', command: 'turnOn' },
          { type: 'command', deviceId: 'BOT2', command: 'turnOn' },
        ],
      });
      apiMock.__instance.post
        .mockRejectedValueOnce(new Error('boom'))
        .mockResolvedValueOnce({ data: { statusCode: 100, body: {} } });
      const res = await runCli(registerPlanCommand, [
        'plan', 'run', file, '--continue-on-error',
      ]);
      expect(apiMock.__instance.post).toHaveBeenCalledTimes(2);
      expect(res.exitCode).toBe(1);
    });

    it('emits a structured summary when --json is set', async () => {
      const file = writePlan({
        version: '1.0',
        steps: [{ type: 'command', deviceId: 'BOT1', command: 'turnOn' }],
      });
      apiMock.__instance.post.mockResolvedValue({ data: { statusCode: 100, body: {} } });
      const res = await runCli(registerPlanCommand, ['--json', 'plan', 'run', file]);
      const out = JSON.parse(res.stdout.filter((l) => l.trim().startsWith('{')).join('')) as Record<string, unknown>;
      const data = expectJsonEnvelopeContainingKeys(out, ['ran', 'planId', 'summary', 'results']) as {
        ran: boolean;
        summary: Record<string, number>;
      };
      expect(data.ran).toBe(true);
      expect(data.summary).toEqual({ total: 1, ok: 1, error: 0, skipped: 0, dryRun: 0 });
    });

    it('--dry-run reports command steps with status=dry-run instead of ok', async () => {
      flagsMock.dryRun = true;
      const file = writePlan({
        version: '1.0',
        steps: [{ type: 'command', deviceId: 'BOT1', command: 'turnOn' }],
      });
      apiMock.__instance.post.mockImplementation(async () => {
        throw new apiMock.DryRunSignal('POST', '/v1.1/devices/BOT1/commands');
      });

      const res = await runCli(registerPlanCommand, ['--json', '--dry-run', 'plan', 'run', file]);
      const out = JSON.parse(res.stdout.filter((l) => l.trim().startsWith('{')).join('')) as Record<string, unknown>;
      const data = expectJsonEnvelopeContainingKeys(out, ['ran', 'planId', 'summary', 'results']) as {
        ran: boolean;
        summary: Record<string, number>;
        results: Array<{ status: string }>;
      };

      expect(data.ran).toBe(false);
      expect(data.summary).toEqual({ total: 1, ok: 0, error: 0, skipped: 0, dryRun: 1 });
      expect(data.results[0].status).toBe('dry-run');
    });

    it('previews wait, scene, and command steps without sleeping or posting', async () => {
      flagsMock.dryRun = true;
      const file = writePlan({
        version: '1.0',
        steps: [
          { type: 'wait', ms: 60_000 },
          { type: 'scene', sceneId: 'S1' },
          { type: 'command', deviceId: 'BOT1', command: 'turnOn' },
        ],
      });
      vi.useFakeTimers();
      try {
        const pending = runCli(registerPlanCommand, ['--json', '--dry-run', 'plan', 'run', file]);
        await vi.advanceTimersByTimeAsync(0);
        expect(vi.getTimerCount()).toBe(0);
        const res = await pending;
        expect(res.exitCode).toBeNull();
        expect(apiMock.__instance.post).not.toHaveBeenCalled();
        const parsed = JSON.parse(res.stdout[0]);
        expect(parsed.data.summary.dryRun).toBe(3);
      } finally {
        await vi.runAllTimersAsync();
        vi.useRealTimers();
      }
    });

    it('writes audit entries tagged with the generated planId', async () => {
      flagsMock.getAuditLog.mockReturnValue(auditFile);
      const file = writePlan({
        version: '1.0',
        steps: [{ type: 'command', deviceId: 'BOT1', command: 'turnOn' }],
      });
      apiMock.__instance.post.mockResolvedValue({ data: { statusCode: 100, body: {} } });

      const res = await runCli(registerPlanCommand, ['--json', 'plan', 'run', file]);
      const out = JSON.parse(res.stdout.filter((l) => l.trim().startsWith('{')).join('')) as Record<string, unknown>;
      const data = expectJsonEnvelopeContainingKeys(out, ['ran', 'planId', 'summary', 'results']) as { planId: string };
      const entries = readAudit(auditFile);

      expect(entries).toHaveLength(1);
      expect(entries[0].deviceId).toBe('BOT1');
      expect(entries[0].result).toBe('ok');
      expect(entries[0].planId).toBe(data.planId);
    });

    it('--plan accepts inline JSON string', async () => {
      flagsMock.dryRun = true;
      apiMock.__instance.post.mockImplementation(async () => {
        throw new apiMock.DryRunSignal('POST', '/v1.1/devices/DEV001/commands');
      });
      const inlinePlan = JSON.stringify({
        version: '1.0',
        description: 'inline test',
        steps: [{ type: 'command', deviceId: 'DEV001', command: 'turnOn' }],
      });
      const res = await runCli(registerPlanCommand, ['--dry-run', 'plan', 'run', '--plan', inlinePlan]);
      expect(res.exitCode).toBeNull();
    });

    it('--plan and file argument are mutually exclusive', async () => {
      const res = await runCli(registerPlanCommand, ['plan', 'run', '--plan', '{}', 'somefile.json']);
      expect(res.exitCode).toBe(2);
    });

    it('--plan with invalid JSON produces error', async () => {
      const res = await runCli(registerPlanCommand, ['plan', 'run', '--plan', 'not-json']);
      expect(res.exitCode).toBe(2);
      expect(res.stderr.join('\n')).toContain('--plan is not valid JSON');
    });

    it('--plan with invalid JSON reports usage error in --json mode', async () => {
      const res = await runCli(registerPlanCommand, ['--json', 'plan', 'run', '--plan', 'not-json']);
      expect(res.exitCode).toBe(2);
      const parsed = JSON.parse(res.stdout.join('\n'));
      expect(parsed.error.kind).toBe('usage');
      expect(parsed.error.code).toBe(2);
      expect(parsed.error.message).toContain('--plan is not valid JSON');
    });
  });

  describe('plan suggest', () => {
    it('exits 2 for unsupported Chinese command intent instead of defaulting to turnOn', async () => {
      const res = await runCli(registerPlanCommand, [
        'plan', 'suggest', '--intent', '关掉所有灯', '--device', 'BOT1',
      ]);
      expect(res.exitCode).toBe(2);
      expect(res.stderr.join('\n')).toMatch(/cannot safely infer/i);
    });

    it('exits 2 when no --device is given', async () => {
      const res = await runCli(registerPlanCommand, [
        'plan', 'suggest', '--intent', 'turn off lights',
      ]);
      expect(res.exitCode).toBe(2);
      expect(res.stderr.join('\n')).toContain('at least one --device');
    });

    it('accepts --devices as alias for --device', async () => {
      cacheMock.map.set('BOT1', { type: 'Bot', name: 'My Bot', category: 'physical' });
      const res = await runCli(registerPlanCommand, [
        'plan', 'suggest', '--intent', 'turn on the bot', '--devices', 'BOT1',
      ]);
      expect(res.exitCode).toBeNull();
      expect(res.stdout.join('\n')).toContain('BOT1');
    });

    it('preserves argv order when --device and --devices use equals-sign syntax', async () => {
      cacheMock.map.set('LAMP-1', { type: 'Color Bulb', name: 'L1', category: 'physical' });
      cacheMock.map.set('LAMP-2', { type: 'Color Bulb', name: 'L2', category: 'physical' });
      cacheMock.map.set('BOT-1', { type: 'Bot', name: 'B1', category: 'physical' });
      const res = await runCli(registerPlanCommand, [
        'plan', 'suggest', '--intent', 'turn on',
        '--device=LAMP-1', '--devices=LAMP-2', '--device=BOT-1',
      ]);
      expect(res.exitCode).toBeNull();
      const plan = JSON.parse(res.stdout.join('\n')) as { steps: Array<{ deviceId: string }> };
      expect(plan.steps.map((s) => s.deviceId)).toEqual(['LAMP-1', 'LAMP-2', 'BOT-1']);
    });
  });

  describe('plan save / list / review / approve', () => {
    const MOCK_ID = '00000000-0000-4000-8000-000000000001';

    it('plan save writes a valid plan and prints planId', async () => {
      planStoreMock.savePlanRecord.mockReturnValue({
        planId: MOCK_ID,
        status: 'pending',
        credentialScope: { kind: 'profile', profile: 'default' },
        createdAt: '2024-01-01T00:00:00Z',
        plan: { version: '1.0', steps: [] },
      });
      const file = writePlan({ version: '1.0', steps: [] });
      const res = await runCli(registerPlanCommand, ['plan', 'save', file]);
      expect(res.exitCode).toBeNull();
      expect(res.stdout.join('\n')).toContain(MOCK_ID);
      expect(planStoreMock.savePlanRecord).toHaveBeenCalledOnce();
    });

    it('plan save --json returns saved:true with planId', async () => {
      planStoreMock.savePlanRecord.mockReturnValue({
        planId: MOCK_ID,
        status: 'pending',
        credentialScope: { kind: 'profile', profile: 'default' },
        createdAt: '2024-01-01T00:00:00Z',
        plan: { version: '1.0', steps: [] },
      });
      const file = writePlan({ version: '1.0', steps: [] });
      const res = await runCli(registerPlanCommand, ['--json', 'plan', 'save', file]);
      expect(res.exitCode).toBeNull();
      const out = JSON.parse(res.stdout.filter((l) => l.trim().startsWith('{')).join('')) as Record<string, unknown>;
      const data = expectJsonEnvelopeContainingKeys(out, ['saved', 'planId']) as { saved: boolean; planId: string };
      expect(data.saved).toBe(true);
      expect(data.planId).toBe(MOCK_ID);
    });

    it('plan list prints each plan on its own line', async () => {
      planStoreMock.listPlanRecords.mockReturnValue([
        { planId: MOCK_ID, status: 'pending', credentialScope: { kind: 'profile', profile: 'default' }, createdAt: '2024-01-01T00:00:00Z', plan: { version: '1.0', steps: [] } },
      ]);
      const res = await runCli(registerPlanCommand, ['plan', 'list']);
      expect(res.exitCode).toBeNull();
      expect(res.stdout.join('\n')).toContain(MOCK_ID.slice(0, 8));
    });

    it('plan list prints helpful message when no plans exist', async () => {
      planStoreMock.listPlanRecords.mockReturnValue([]);
      const res = await runCli(registerPlanCommand, ['plan', 'list']);
      expect(res.exitCode).toBeNull();
      expect(res.stdout.join('\n')).toMatch(/no saved plans/i);
    });

    it('plan list --json returns plans array', async () => {
      planStoreMock.listPlanRecords.mockReturnValue([
        { planId: MOCK_ID, status: 'pending', credentialScope: { kind: 'profile', profile: 'default' }, createdAt: '2024-01-01T00:00:00Z', plan: { version: '1.0', steps: [] } },
      ]);
      const res = await runCli(registerPlanCommand, ['--json', 'plan', 'list']);
      expect(res.exitCode).toBeNull();
      const out = JSON.parse(res.stdout.filter((l) => l.trim().startsWith('{')).join('')) as Record<string, unknown>;
      const data = expectJsonEnvelopeContainingKeys(out, ['plans']) as { plans: Array<{ planId: string }> };
      expect(data.plans[0].planId).toBe(MOCK_ID);
    });

    it('plan review prints plan details', async () => {
      planStoreMock.loadPlanRecord.mockReturnValue({
        planId: MOCK_ID,
        status: 'pending',
        credentialScope: { kind: 'profile', profile: 'default' },
        createdAt: '2024-01-01T00:00:00Z',
        plan: { version: '1.0', description: 'turn on lights', steps: [{ type: 'command', deviceId: 'D1', command: 'turnOn' }] },
      });
      const res = await runCli(registerPlanCommand, ['plan', 'review', MOCK_ID]);
      expect(res.exitCode).toBeNull();
      const out = res.stdout.join('\n');
      expect(out).toContain(MOCK_ID);
      expect(out).toContain('pending');
      expect(out).toContain('turn on lights');
    });

    it('reviews the actual selector and nested parameters without exposing credential or image data', async () => {
      const credentialScope = { kind: 'profile', profile: 'household-west' };
      const plan = { version: '1.0', steps: [
        { type: 'command', deviceId: 'FRAME', command: 'deleteImage', parameter: 'oldest' },
        { type: 'command', deviceId: 'LOCK', command: 'createKey', parameter: {
          name: 'guest', passcode: '579246', payload: [{ apiKey: 'private-api-key', level: 0 }],
          image: 'c2VjcmV0', source: 'https://example.invalid/private-token',
        } },
      ] };
      const record = { planId: MOCK_ID, status: 'pending', createdAt: '2024-01-01T00:00:00Z', credentialScope, plan };
      planStoreMock.loadPlanRecord.mockReturnValue(record);
      const review = await runCli(registerPlanCommand, ['plan', 'review', MOCK_ID]);
      const human = review.stdout.join('\n');
      expect(human).toMatch(/profile.*ho\*+st/);
      for (const detail of ['FRAME', 'deleteImage', 'oldest', 'LOCK', 'createKey', 'guest', 'level', '0']) {
        expect(human).toContain(detail);
      }
      for (const secret of ['household-west', '579246', 'private-api-key', 'c2VjcmV0', 'example.invalid']) {
        expect(human).not.toContain(secret);
      }
      const machine = await runCli(registerPlanCommand, ['--json', 'plan', 'review', MOCK_ID]);
      expect(JSON.parse(machine.stdout.join('\n')).data).toEqual(record);
    });

    it('plan review exits 2 when planId not found', async () => {
      planStoreMock.loadPlanRecord.mockReturnValue(null);
      const res = await runCli(registerPlanCommand, ['plan', 'review', MOCK_ID]);
      expect(res.exitCode).toBe(2);
      expect(res.stderr.join('\n')).toMatch(/not found/i);
    });

    it('plan approve transitions pending to approved', async () => {
      planStoreMock.loadPlanRecord.mockReturnValue({
        planId: MOCK_ID, status: 'pending', credentialScope: { kind: 'profile', profile: 'default' }, createdAt: '2024-01-01T00:00:00Z', plan: { version: '1.0', steps: [] },
      });
      planStoreMock.updatePlanRecord.mockReturnValue({
        planId: MOCK_ID, status: 'approved', credentialScope: { kind: 'profile', profile: 'default' }, createdAt: '2024-01-01T00:00:00Z', approvedAt: '2024-01-01T01:00:00Z', plan: { version: '1.0', steps: [] },
      });
      const res = await runCli(registerPlanCommand, ['plan', 'approve', MOCK_ID]);
      expect(res.exitCode).toBeNull();
      expect(planStoreMock.updatePlanRecord).toHaveBeenCalledWith(MOCK_ID, expect.objectContaining({ status: 'approved' }));
      expect(res.stdout.join('\n')).toMatch(/approved/i);
    });

    it('plan approve exits 2 when plan is already executed', async () => {
      planStoreMock.loadPlanRecord.mockReturnValue({
        planId: MOCK_ID, status: 'executed', credentialScope: { kind: 'profile', profile: 'default' }, createdAt: '2024-01-01T00:00:00Z', plan: { version: '1.0', steps: [] },
      });
      const res = await runCli(registerPlanCommand, ['plan', 'approve', MOCK_ID]);
      expect(res.exitCode).toBe(2);
      expect(res.stderr.join('\n')).toMatch(/already been executed/i);
    });

    it('plan approve exits 2 when plan was rejected', async () => {
      planStoreMock.loadPlanRecord.mockReturnValue({
        planId: MOCK_ID, status: 'rejected', credentialScope: { kind: 'profile', profile: 'default' }, createdAt: '2024-01-01T00:00:00Z', plan: { version: '1.0', steps: [] },
      });
      const res = await runCli(registerPlanCommand, ['plan', 'approve', MOCK_ID]);
      expect(res.exitCode).toBe(2);
      expect(res.stderr.join('\n')).toMatch(/was rejected/i);
    });

    it('plan approve --json returns ok:true', async () => {
      planStoreMock.loadPlanRecord.mockReturnValue({
        planId: MOCK_ID, status: 'pending', credentialScope: { kind: 'profile', profile: 'default' }, createdAt: '2024-01-01T00:00:00Z', plan: { version: '1.0', steps: [] },
      });
      planStoreMock.updatePlanRecord.mockReturnValue({
        planId: MOCK_ID, status: 'approved', credentialScope: { kind: 'profile', profile: 'default' }, createdAt: '2024-01-01T00:00:00Z', approvedAt: '2024-01-01T01:00:00Z', plan: { version: '1.0', steps: [] },
      });
      const res = await runCli(registerPlanCommand, ['--json', 'plan', 'approve', MOCK_ID]);
      expect(res.exitCode).toBeNull();
      const out = JSON.parse(res.stdout.filter((l) => l.trim().startsWith('{')).join('')) as Record<string, unknown>;
      const data = expectJsonEnvelopeContainingKeys(out, ['ok', 'planId', 'status']) as { ok: boolean };
      expect(data.ok).toBe(true);
    });
  });

  it('freezes a saved device name to its resolved ID before later execution', async () => {
    const planId = '00000000-0000-4000-8000-000000000003';
    let status = 'pending';
    const credentialScope = currentPlanCredentialScope();
    let storedPlan: unknown;
    cacheMock.map.set('LAMP1', { type: 'Color Bulb', name: 'Desk Lamp', category: 'physical' });
    planStoreMock.savePlanRecord.mockImplementation((plan) => {
      storedPlan = plan;
      return { planId, status, credentialScope, createdAt: '2024-01-01T00:00:00Z', plan };
    });
    planStoreMock.loadPlanRecord.mockImplementation(() => ({
      planId,
      status,
      credentialScope,
      createdAt: '2024-01-01T00:00:00Z',
      ...(status === 'approved' ? { approvedAt: '2024-01-01T01:00:00Z' } : {}),
      plan: storedPlan,
    }));
    planStoreMock.updatePlanRecord.mockImplementation((_id, updates) => {
      status = updates.status ?? status;
      return { planId, status, credentialScope, createdAt: '2024-01-01T00:00:00Z', plan: storedPlan };
    });
    const file = writePlan({
      version: '1.0',
      steps: [{ type: 'command', deviceName: 'Desk Lamp', command: 'turnOn' }],
    });

    const saved = await runCli(registerPlanCommand, ['plan', 'save', file]);
    expect(saved.exitCode).toBeNull();

    cacheMock.map.clear();
    cacheMock.map.set('LAMP1', { type: 'Color Bulb', name: 'Renamed Lamp', category: 'physical' });
    cacheMock.map.set('LAMP2', { type: 'Color Bulb', name: 'Desk Lamp', category: 'physical' });
    const approved = await runCli(registerPlanCommand, ['plan', 'approve', planId]);
    expect(approved.exitCode).toBeNull();
    apiMock.__instance.post.mockResolvedValue({ data: { statusCode: 100, body: {} } });

    const executed = await runCli(registerPlanCommand, ['plan', 'execute', planId]);
    expect(executed.exitCode).toBeNull();
    expect(apiMock.__instance.post).toHaveBeenCalledWith(
      '/v1.1/devices/LAMP1/commands',
      expect.anything(),
    );
  });

  describe('plan execute', () => {
    const MOCK_ID = '00000000-0000-4000-8000-000000000002';

    it('executes an approved plan and marks it executed', async () => {
      planStoreMock.loadPlanRecord.mockReturnValue({
        planId: MOCK_ID,
        status: 'approved',
        credentialScope: { kind: 'profile', profile: 'default' },
        createdAt: '2024-01-01T00:00:00Z',
        approvedAt: '2024-01-01T01:00:00Z',
        plan: { version: '1.0', steps: [{ type: 'command', deviceId: 'BOT1', command: 'turnOn' }] },
      });
      planStoreMock.updatePlanRecord.mockReturnValue({
        planId: MOCK_ID, status: 'executed', credentialScope: { kind: 'profile', profile: 'default' }, createdAt: '2024-01-01T00:00:00Z', plan: { version: '1.0', steps: [] },
      });
      apiMock.__instance.post.mockResolvedValue({ data: { statusCode: 100, body: {} } });

      expect((await runCli(registerPlanCommand, ['plan', 'approve', MOCK_ID])).exitCode).toBeNull();
      const res = await runCli(registerPlanCommand, ['plan', 'execute', MOCK_ID]);
      expect(res.exitCode).toBeNull();
      expect(planStoreMock.updatePlanRecord).toHaveBeenCalledWith(
        MOCK_ID,
        expect.objectContaining({ status: 'executed' }),
      );
    });

    it('keeps an approved plan approved after a dry-run execution', async () => {
      flagsMock.dryRun = true;
      let status = 'approved';
      const credentialScope = currentPlanCredentialScope();
      const plan = { version: '1.0', steps: [{ type: 'command', deviceId: 'BOT1', command: 'turnOn' }] };
      planStoreMock.loadPlanRecord.mockImplementation(() => ({
        planId: MOCK_ID,
        status,
        credentialScope,
        createdAt: '2024-01-01T00:00:00Z',
        approvedAt: '2024-01-01T01:00:00Z',
        plan,
      }));
      planStoreMock.updatePlanRecord.mockImplementation((_id, updates) => {
        status = updates.status ?? status;
        return { planId: MOCK_ID, status, credentialScope, createdAt: '2024-01-01T00:00:00Z', plan };
      });
      apiMock.__instance.post.mockImplementation(async () => {
        throw new apiMock.DryRunSignal('POST', '/v1.1/devices/BOT1/commands');
      });

      const res = await runCli(registerPlanCommand, ['--json', '--dry-run', 'plan', 'execute', MOCK_ID]);

      expect(res.exitCode).toBeNull();
      const parsed = JSON.parse(res.stdout[0]);
      expect(parsed.data.ran).toBe(false);
      expect(parsed.data.summary.dryRun).toBe(1);
      const review = await runCli(registerPlanCommand, ['--json', 'plan', 'review', MOCK_ID]);
      expect(JSON.parse(review.stdout[0]).data.status).toBe('approved');
    });

    it('refuses an approved plan saved under a different credential profile', async () => {
      flagsMock.getProfile.mockReturnValue('beta');
      planStoreMock.loadPlanRecord.mockReturnValue({
        planId: MOCK_ID,
        status: 'approved',
        createdAt: '2024-01-01T00:00:00Z',
        approvedAt: '2024-01-01T01:00:00Z',
        credentialScope: { kind: 'profile', profile: 'alpha' },
        plan: { version: '1.0', steps: [{ type: 'command', deviceId: 'BOT1', command: 'turnOn' }] },
      });
      apiMock.__instance.post.mockResolvedValue({ data: { statusCode: 100, body: {} } });

      const res = await runCli(registerPlanCommand, ['plan', 'execute', MOCK_ID]);

      expect(res.exitCode).toBe(2);
      expect(apiMock.__instance.post).not.toHaveBeenCalled();
      expect(res.stderr.join('\n')).toMatch(/credential profile/i);
    });

    it('exits 2 when plan is not in approved status', async () => {
      planStoreMock.loadPlanRecord.mockReturnValue({
        planId: MOCK_ID, status: 'pending', credentialScope: { kind: 'profile', profile: 'default' }, createdAt: '2024-01-01T00:00:00Z', plan: { version: '1.0', steps: [] },
      });
      const res = await runCli(registerPlanCommand, ['plan', 'execute', MOCK_ID]);
      expect(res.exitCode).toBe(2);
      expect(res.stderr.join('\n')).toMatch(/pending/i);
    });

    it('exits 2 when plan is not found', async () => {
      planStoreMock.loadPlanRecord.mockReturnValue(null);
      const res = await runCli(registerPlanCommand, ['plan', 'execute', MOCK_ID]);
      expect(res.exitCode).toBe(2);
      expect(res.stderr.join('\n')).toMatch(/not found/i);
    });

    it('marks plan as failed when execution errors', async () => {
      planStoreMock.loadPlanRecord.mockReturnValue({
        planId: MOCK_ID,
        status: 'approved',
        credentialScope: { kind: 'profile', profile: 'default' },
        createdAt: '2024-01-01T00:00:00Z',
        approvedAt: '2024-01-01T01:00:00Z',
        plan: { version: '1.0', steps: [{ type: 'command', deviceId: 'BOT1', command: 'turnOn' }] },
      });
      planStoreMock.updatePlanRecord.mockReturnValue({
        planId: MOCK_ID, status: 'failed', credentialScope: { kind: 'profile', profile: 'default' }, createdAt: '2024-01-01T00:00:00Z', plan: { version: '1.0', steps: [] },
      });
      apiMock.__instance.post.mockRejectedValue(new Error('network error'));

      expect((await runCli(registerPlanCommand, ['plan', 'approve', MOCK_ID])).exitCode).toBeNull();
      const res = await runCli(registerPlanCommand, ['plan', 'execute', MOCK_ID]);
      expect(res.exitCode).toBe(1);
      expect(planStoreMock.updatePlanRecord).toHaveBeenCalledWith(
        MOCK_ID,
        expect.objectContaining({ status: 'failed' }),
      );
    });

    it('plan execute --json returns ran:true on success', async () => {
      planStoreMock.loadPlanRecord.mockReturnValue({
        planId: MOCK_ID,
        status: 'approved',
        credentialScope: { kind: 'profile', profile: 'default' },
        createdAt: '2024-01-01T00:00:00Z',
        approvedAt: '2024-01-01T01:00:00Z',
        plan: { version: '1.0', steps: [{ type: 'command', deviceId: 'BOT1', command: 'turnOn' }] },
      });
      planStoreMock.updatePlanRecord.mockReturnValue({
        planId: MOCK_ID, status: 'executed', credentialScope: { kind: 'profile', profile: 'default' }, createdAt: '2024-01-01T00:00:00Z', plan: { version: '1.0', steps: [] },
      });
      apiMock.__instance.post.mockResolvedValue({ data: { statusCode: 100, body: {} } });

      expect((await runCli(registerPlanCommand, ['plan', 'approve', MOCK_ID])).exitCode).toBeNull();
      const res = await runCli(registerPlanCommand, ['--json', 'plan', 'execute', MOCK_ID]);
      expect(res.exitCode).toBeNull();
      const out = JSON.parse(res.stdout.filter((l) => l.trim().startsWith('{')).join('')) as Record<string, unknown>;
      const data = expectJsonEnvelopeContainingKeys(out, ['ran', 'planId', 'succeeded']) as { ran: boolean; succeeded: boolean };
      expect(data.ran).toBe(true);
      expect(data.succeeded).toBe(true);
    });
  });
});
