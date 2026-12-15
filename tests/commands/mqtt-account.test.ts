import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerDoctorCommand } from '../../src/commands/doctor.js';
import { registerEventsCommand } from '../../src/commands/events.js';
import { registerRulesCommand } from '../../src/commands/rules.js';
import { withRequestContext } from '../../src/lib/request-context.js';
import { probeStatusSyncStart } from '../../src/status-sync/manager.js';
import {
  configCacheDir, publishCredentialRevision, readCredentialScope, stageCredentialRevision,
} from '../../src/credentials/scope.js';
import { DeviceHistoryStore, deviceHistoryStore } from '../../src/mcp/device-history.js';
import { runCli } from '../helpers/cli.js';

// Exercise the real config, revision files, MQTT lifecycle, sinks and history.
const mqtt = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock('mqtt', () => mqtt);
const credential = {
  brokerUrl: 'mqtts://broker.test', clientId: 'test', region: 'test', topics: { status: 'status' }, qos: 0,
  tls: { enabled: true, caBase64: '', certBase64: '', keyBase64: '' },
};
function provision() {
  return new Response(JSON.stringify({ statusCode: 100, body: { channels: { mqtt: credential } } }));
}

class Broker extends EventEmitter {
  connected = false;
  private pendingSubscription?: (error: Error) => void;
  subscribe = vi.fn((_topic: string, callback: (error: Error) => void) => {
    this.pendingSubscription = callback;
    this.emit('subscribed');
  });
  end = vi.fn((force: boolean, done?: () => void) => {
    this.connected = false;
    // mqtt.js flushes outstanding SUBACK callbacks on forced shutdown.
    if (force) this.pendingSubscription?.(new Error('Connection closed'));
    done?.();
  });
  ready() {
    this.connected = true;
    this.emit('connect');
  }
  send(power: string) {
    this.emit('message', 'status', Buffer.from(JSON.stringify({
      context: { deviceMac: 'TEST-BOT', deviceType: 'Bot', power },
    })));
  }
}

const profile = ['--profile', 'alpha'];
const tail = [...profile, '--json', 'events', 'mqtt-tail'];
let home: string;
let broker: Broker;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'switchbot-cli-mqtt-'));
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  const { file } = readCredentialScope('alpha');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ token: 'fixture-token', secret: 'fixture-secret' }));
  vi.stubGlobal('fetch', vi.fn(async () => provision()));
  broker = new Broker();
  mqtt.connect.mockImplementation(() => {
    queueMicrotask(() => broker.ready());
    return broker;
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

describe('CLI MQTT account isolation', () => {
  it('blocks an explicit pending file before either tail or doctor can provision', async () => {
    const file = path.join(home, 'portable.json');
    fs.copyFileSync(readCredentialScope('alpha').file, file);
    const stateDir = configCacheDir(file);
    fs.mkdirSync(stateDir, { recursive: true });
    stageCredentialRevision(stateDir, false);
    const args = ['--config', file, '--json'];
    const result = await runCli(registerEventsCommand, [...args, 'events', 'mqtt-tail']);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout.join(''))).toMatchObject({ error: { kind: 'runtime', message: expect.stringMatching(/credential/i) } });
    // Doctor delegates credential state errors to the root program's runtime error handler.
    await expect(runCli(registerDoctorCommand, [...args, 'doctor', '--section', 'mqtt', '--probe'])).rejects.toThrow(/credential change/i);
    expect(fetch).not.toHaveBeenCalled();
    expect(mqtt.connect).not.toHaveBeenCalled();
  });

  it.each(['pending', 'published'])('stops %s delivery before stdout, file sinks and history', async change => {
    const file = path.join(home, 'sink.jsonl');
    const args = change === 'pending' ? [...tail, '--sink', 'file', '--sink-file', file] : tail;
    const ready = once(broker, 'subscribed');
    const running = runCli(registerEventsCommand, args);
    await ready;
    publishCredentialRevision(readCredentialScope('beta'));
    broker.send('ON');
    const history = new DeviceHistoryStore('alpha');
    const scope = readCredentialScope('alpha');
    if (change === 'pending') {
      fs.mkdirSync(scope.stateDir, { recursive: true });
      stageCredentialRevision(scope.stateDir, false);
    } else {
      publishCredentialRevision(scope);
    }
    broker.send('STALE');
    broker.ready();
    broker.send('LATE');
    const result = await running;
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout.at(-1)!)).toMatchObject({ error: { kind: 'runtime', code: 1, message: expect.stringMatching(/credential.*restart/i) } });
    expect(result.stdout.join('')).not.toMatch(/STALE|LATE|fixture-token|fixture-secret/);
    expect(result.stderr.join('')).not.toMatch(/Failed to subscribe|Connection closed/);
    expect(history.getHistory('TEST-BOT')).toMatchObject([{ payload: { context: { power: 'ON' } } }]);
    const delivered = change === 'pending' ? fs.readFileSync(file, 'utf8') : result.stdout.join('');
    expect(delivered).toContain('"power":"ON"');
    expect(delivered).not.toMatch(/STALE|LATE/);
    expect(broker.subscribe).toHaveBeenCalledOnce();
    expect(broker.end).toHaveBeenCalledOnce();
  });

  it('rechecks the account between a history write and sink delivery', async () => {
    const file = path.join(home, 'sink.jsonl');
    const ready = once(broker, 'subscribed');
    const running = runCli(registerEventsCommand, [...tail, '--sink', 'file', '--sink-file', file]);
    await ready;
    const record = deviceHistoryStore.record.bind(deviceHistoryStore);
    vi.spyOn(deviceHistoryStore, 'record').mockImplementationOnce((...args) => {
      record(...args);
      publishCredentialRevision(readCredentialScope('alpha'));
    });
    broker.send('ON');
    expect((await running).exitCode).toBe(1);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('rejects an obsolete provisioning response before opening a broker socket', async () => {
    vi.mocked(fetch).mockImplementationOnce(async () => {
      publishCredentialRevision(readCredentialScope('alpha'));
      return provision();
    });
    const result = await runCli(registerEventsCommand, tail);
    expect(result.exitCode).toBe(1);
    expect(result.stdout.at(-1)).toMatch(/credentials changed/i);
    expect(mqtt.connect).not.toHaveBeenCalled();
  });

  it.each(['events', 'rules'])('cancels %s during the handshake without subscribing or waiting for a message', async command => {
    const policy = path.join(home, 'policy.yaml');
    fs.writeFileSync(policy, 'version: "0.2"\nautomation:\n  enabled: true\n  rules: []\n');
    mqtt.connect.mockImplementationOnce(() => {
      queueMicrotask(() => {
        publishCredentialRevision(readCredentialScope('alpha'));
        broker.ready();
        broker.send('EARLY');
      });
      return broker;
    });
    const result = command === 'events'
      ? await runCli(registerEventsCommand, tail)
      : await runCli(registerRulesCommand, [...profile, '--json', 'rules', 'run', policy]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout.at(-1)).toMatch(/credentials changed/i);
    expect(broker.subscribe).not.toHaveBeenCalled();
    expect(broker.end).toHaveBeenCalledOnce();
    expect(new DeviceHistoryStore('alpha').listDevices()).toEqual([]);
  });

  it.each(['before', 'during'])('retires a session when the account changes %s a refresh', async phase => {
    const ready = once(broker, 'subscribed');
    const running = runCli(registerEventsCommand, tail);
    await ready;
    const scope = readCredentialScope('alpha');
    // A late TLS error while the client enters reconnect requests a refresh.
    vi.spyOn(deviceHistoryStore, 'recordControl').mockImplementationOnce(() => {
      if (phase === 'before') publishCredentialRevision(scope);
      broker.emit('error', new Error('certificate expired'));
    });
    broker.emit('close');
    if (phase === 'during') publishCredentialRevision(scope);
    const result = await running;
    expect(result.exitCode).toBe(1);
    expect(result.stdout.at(-1)).toMatch(/credential.*restart/i);
    expect(fetch).toHaveBeenCalledTimes(phase === 'during' ? 2 : 1);
    expect(mqtt.connect).toHaveBeenCalledOnce();
    expect(broker.end).toHaveBeenCalledOnce();
  });

  it.each(['idle', 'backoff'])('retires an %s session without a new message or reconnect', async phase => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const ready = once(broker, 'subscribed');
    const running = runCli(registerEventsCommand, [...profile, 'events', 'mqtt-tail']);
    await ready;
    if (phase === 'backoff') broker.emit('close');
    publishCredentialRevision(readCredentialScope('alpha'));
    await vi.advanceTimersByTimeAsync(60_000);
    const result = await running;
    expect(result.exitCode).toBe(1);
    expect(result.stderr.join('\n')).toMatch(/credential.*restart/i);
    expect(mqtt.connect).toHaveBeenCalledOnce();
    expect(broker.end).toHaveBeenCalledOnce();
  });

  it('closes a stale doctor handshake rather than reporting successful connectivity', async () => {
    mqtt.connect.mockImplementationOnce(() => {
      queueMicrotask(() => {
        publishCredentialRevision(readCredentialScope('alpha'));
        broker.ready();
      });
      return broker;
    });
    await expect(runCli(registerDoctorCommand, [...profile, 'doctor', '--section', 'mqtt', '--probe'])).rejects.toThrow(/credentials changed/i);
    expect(broker.end).toHaveBeenCalledOnce();
    expect(broker.subscribe).not.toHaveBeenCalled();
  });

  it('rejects a stale status-sync probe before contacting OpenClaw', async () => {
    vi.mocked(fetch).mockImplementationOnce(async () => {
      publishCredentialRevision(readCredentialScope('alpha'));
      return provision();
    });
    const probe = withRequestContext({ profile: 'alpha' }, () =>
      probeStatusSyncStart({ openclawToken: 'fixture-openclaw', openclawModel: 'test' }),
    );
    await expect(probe).rejects.toThrow(/credentials changed/i);
    expect(fetch).toHaveBeenCalledOnce();
  });
});
