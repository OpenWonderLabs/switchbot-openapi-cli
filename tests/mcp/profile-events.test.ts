import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import axios from 'axios';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createSwitchBotMcpServer } from '../../src/commands/mcp.js';
import { withRequestContext } from '../../src/lib/request-context.js';
import {
  discardPendingRevision, publishCredentialRevision, readCredentialScope, stageCredentialRevision,
} from '../../src/credentials/scope.js';
import { DeviceHistoryStore } from '../../src/mcp/device-history.js';
import { EventSubscriptionManager } from '../../src/mcp/events-subscription.js';
import { SwitchBotMqttClient } from '../../src/mqtt/client.js';
import { deleteStoredCredentials, recoverCredentialChange } from '../../src/credentials/change.js';

// Replace the network boundaries, not the manager, MQTT lifecycle or revision files.
const mqtt = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock('mqtt', () => mqtt);
const credential = {
  brokerUrl: 'mqtts://broker.test', clientId: 'test', region: 'test', topics: { status: 'status' }, qos: 0,
  tls: { enabled: true, caBase64: '', certBase64: '', keyBase64: '' },
};

class Broker extends EventEmitter {
  connected = false;
  subscribe = vi.fn();
  end = vi.fn((_force: boolean, done?: () => void) => {
    this.connected = false;
    done?.();
  });

  ready() {
    this.connected = true;
    this.emit('connect');
  }

  send(power: string) {
    this.emit('message', 'status', Buffer.from(JSON.stringify({
      context: { deviceMac: 'ALPHA-BOT', deviceType: 'Bot', power },
    })));
  }
}

const resource = { uri: 'switchbot://events' };
const overview = { name: 'account_overview', arguments: {} };
const originalArgv = process.argv;
const originalAdapter = axios.defaults.adapter;
let home: string;
let broker: Broker;
let manager: EventSubscriptionManager;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'switchbot-mcp-events-'));
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  process.argv = ['node', 'switchbot', '--no-quota', '--no-retry'];
  vi.stubEnv('SWITCHBOT_TOKEN', 'test-token');
  vi.stubEnv('SWITCHBOT_SECRET', 'test-secret');
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
    statusCode: 100, body: { channels: { mqtt: credential } },
  }))));
  axios.defaults.adapter = async config => ({
    status: 200, statusText: 'OK', headers: {}, config,
    data: { statusCode: 100, body: config.url === '/v1.1/devices' ? { deviceList: [], infraredRemoteList: [] } : [] },
  });
  broker = new Broker();
  mqtt.connect.mockImplementation(() => {
    queueMicrotask(() => broker.ready());
    return broker;
  });
  manager = new EventSubscriptionManager(undefined, undefined, 'alpha');
});

afterEach(async () => {
  await manager.shutdown();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  process.argv = originalArgv;
  axios.defaults.adapter = originalAdapter;
  fs.rmSync(home, { recursive: true, force: true });
});

function withClient(profile: string, run: (client: Client) => Promise<void>) {
  return withRequestContext({ profile }, async () => {
    const server = createSwitchBotMcpServer({
      eventManager: manager, eventManagerProfile: 'alpha', toolProfile: 'readonly',
    });
    const client = new Client({ name: 'profile-fixture', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      await run(client);
    } finally {
      await client.close();
      await server.close();
    }
  });
}

describe('MCP event account isolation', () => {
  it('retires old MQTT history and subscribers after a partial native deletion', async () => {
    await manager.initialize('test-token', 'test-secret');
    const subscriber = vi.fn();
    manager.subscribe('watch', subscriber);
    broker.send('ON');
    let fields: { token: string | null; secret: string | null } = { token: 'fixture-token', secret: 'fixture-secret' };
    const store = {
      name: 'keychain' as const,
      read: async () => ({ ...fields }), get: async () => null, set: vi.fn(),
      delete: async () => { fields.token = null; throw new Error('second field failed'); },
      describe: () => ({ backend: 'Fixture', tag: 'keychain' as const, writable: true }),
    };
    await expect(deleteStoredCredentials(readCredentialScope('alpha'), store, 'alpha')).rejects.toThrow(/verification/);
    broker.send('OFF');
    expect(broker.end).toHaveBeenCalledOnce();
    expect(subscriber).toHaveBeenCalledOnce();
    expect(manager.getSubscriberCount()).toBe(0);
    expect(manager.getRecentEvents()).toEqual([]);
    await withRequestContext({ profile: 'alpha' }, async () => {
      expect(() => recoverCredentialChange()).toThrow(/verification/);
    });
    broker.ready();
    broker.send('LATE');
    expect(subscriber).toHaveBeenCalledOnce();
  });
  it('isolates concurrent profiles without stopping the startup subscription', async () => {
    await manager.initialize('test-token', 'test-secret');
    await Promise.all([
      withClient('beta', async client => {
        publishCredentialRevision(readCredentialScope());
        broker.send('ON');
        await expect(client.readResource(resource)).rejects.toThrow();
        const result = await client.callTool(overview);
        expect(result.structuredContent).toMatchObject({ devices: [] });
        expect(result.structuredContent).not.toHaveProperty('mqtt');
      }),
      withClient('alpha', async client => {
        expect((await client.callTool(overview)).structuredContent).toMatchObject({ mqtt: { state: 'connected' } });
      }),
    ]);
    await withClient('alpha', async client => {
      expect(JSON.stringify(await client.readResource(resource))).toContain('ALPHA-BOT');
    });
    expect(new DeviceHistoryStore('beta').listDevices()).toEqual([]);
    expect(broker.end).not.toHaveBeenCalled();
  });

  it('retires the old ring on a same-name replacement even before another message arrives', async () => {
    await manager.initialize('test-token', 'test-secret');
    broker.send('ON');
    await withClient('alpha', async client => {
      expect(JSON.stringify(await client.readResource(resource))).toContain('ALPHA-BOT');
      publishCredentialRevision(readCredentialScope());
      await expect(client.readResource(resource)).rejects.toThrow(/restart/i);
      expect(broker.end).toHaveBeenCalledOnce();
      expect(manager.getRecentEvents()).toEqual([]);
      expect(() => manager.subscribe('late', vi.fn())).toThrow(/restart/i);
    });
    // HTTP constructs a new MCP dispatcher for each request, but shares this manager.
    await withClient('alpha', async client => {
      const result = await client.callTool(overview);
      expect(result.structuredContent).toMatchObject({ devices: [] });
      expect(result.structuredContent).not.toHaveProperty('mqtt');
      await expect(client.readResource(resource)).rejects.toThrow(/restart/i);
    });
  });

  it.each(['pending', 'published'])('drops old messages on %s before history or subscribers see them', async change => {
    await manager.initialize('test-token', 'test-secret');
    const subscriber = vi.fn();
    manager.subscribe('watch', subscriber);
    broker.send('ON');
    const history = new DeviceHistoryStore('alpha');
    const jsonl = path.join(history.getHistoryDir(), 'ALPHA-BOT.jsonl');
    const prior = fs.readFileSync(jsonl, 'utf8');
    const scope = readCredentialScope('alpha');
    if (change === 'pending') {
      fs.mkdirSync(scope.stateDir, { recursive: true });
      stageCredentialRevision(scope.stateDir, false);
    } else {
      publishCredentialRevision(scope);
    }
    broker.send('OFF');
    expect(broker.end).toHaveBeenCalledOnce();
    expect(manager.getSubscriberCount()).toBe(0);
    expect(manager.getState()).toBe('disabled');
    await withClient('alpha', async client => {
      const result = await client.callTool({ name: 'device_history', arguments: { mode: 'raw', deviceId: 'ALPHA-BOT' } });
      expect(result.structuredContent).toMatchObject({ history: [{ payload: { power: 'ON' } }] });
    });
    if (change === 'pending') discardPendingRevision(scope.stateDir);
    broker.ready();
    broker.send('LATE');
    expect(broker.subscribe).toHaveBeenCalledOnce();
    expect(subscriber).toHaveBeenCalledOnce();
    expect(manager.getRecentEvents()).toEqual([]);
    expect(fs.readFileSync(jsonl, 'utf8')).toBe(prior);
  });

  it('closes an idle subscription after an external replacement without waiting for an event or request', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    await manager.initialize('test-token', 'test-secret');
    publishCredentialRevision(readCredentialScope('alpha'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(broker.end).toHaveBeenCalledOnce();
  });

  it('does not connect if credentials change while MQTT provisioning is pending', async () => {
    const starting = manager.initialize('test-token', 'test-secret');
    expect(fetch).toHaveBeenCalledOnce();
    publishCredentialRevision(readCredentialScope('alpha'));
    await starting;
    expect(mqtt.connect).not.toHaveBeenCalled();
    expect(manager.getState()).toBe('disabled');
  });

  it('does not subscribe or accept early messages if credentials change during connect', async () => {
    mqtt.connect.mockImplementationOnce(() => {
      queueMicrotask(() => {
        publishCredentialRevision(readCredentialScope('alpha'));
        broker.ready();
        broker.send('EARLY');
      });
      return broker;
    });
    const subscriber = vi.fn();
    manager.subscribe('watch', subscriber);
    await manager.initialize('test-token', 'test-secret');
    expect(broker.end).toHaveBeenCalledOnce();
    expect(broker.subscribe).not.toHaveBeenCalled();
    expect(subscriber).not.toHaveBeenCalled();
    expect(new DeviceHistoryStore('alpha').listDevices()).toEqual([]);
    expect(manager.getState()).toBe('disabled');
  });

  it('keeps offline tools available when starting with a pending revision and never rebinds', async () => {
    const { stateDir } = readCredentialScope('alpha');
    fs.mkdirSync(stateDir, { recursive: true });
    stageCredentialRevision(stateDir, false);
    manager = new EventSubscriptionManager(undefined, undefined, 'alpha');
    await withClient('alpha', async client => {
      const result = await client.callTool({ name: 'search_catalog', arguments: { query: 'Bot', limit: 1 } });
      expect(result.structuredContent).toMatchObject({ total: 1 });
      await expect(client.readResource(resource)).rejects.toThrow(/restart/i);
    });
    discardPendingRevision(stateDir);
    await manager.initialize('test-token', 'test-secret');
    expect(fetch).not.toHaveBeenCalled();
    expect(manager.getState()).toBe('disabled');
  });
});

describe('MQTT disconnect during retry', () => {
  it('discards a pending credential refresh rather than reusing it on the next explicit connect', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const refresh = vi.fn(async () => ({ ...credential, clientId: 'retired-refresh' }));
    const client = new SwitchBotMqttClient(credential, refresh);
    // A late TLS error can arrive as the closed socket enters reconnect.
    client.onStateChange(state => {
      if (state === 'reconnecting') broker.emit('error', new Error('certificate expired'));
    });
    try {
      await client.connect();
      broker.emit('close');
      expect(refresh).toHaveBeenCalledOnce();
      await client.disconnect();
      await vi.advanceTimersByTimeAsync(1000);
      expect(mqtt.connect).toHaveBeenCalledOnce();
      await client.connect();
      expect(mqtt.connect).toHaveBeenLastCalledWith(credential.brokerUrl, expect.objectContaining({ clientId: 'test' }));
    } finally {
      await client.disconnect();
    }
  });

  it.each(['backoff', 'handshake'])('cancels the %s without disabling a later explicit connect', async phase => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const client = new SwitchBotMqttClient(credential);
    const connecting = new Broker();
    const replacement = new Broker();
    try {
      await client.connect();
      broker.emit('close');
      expect(client.getState()).toBe('reconnecting');
      if (phase === 'handshake') {
        mqtt.connect.mockReturnValueOnce(connecting);
        await vi.advanceTimersByTimeAsync(1000);
        expect(client.getState()).toBe('connecting');
      }
      await client.disconnect();
      connecting.emit('close');
      connecting.ready();
      await vi.advanceTimersByTimeAsync(16000);
      expect(client.getState()).toBe('failed');
      expect(mqtt.connect).toHaveBeenCalledTimes(phase === 'handshake' ? 2 : 1);
      mqtt.connect.mockReturnValueOnce(replacement);
      const started = client.connect();
      replacement.ready();
      await started;
      broker.emit('close');
      await vi.advanceTimersByTimeAsync(16000);
      expect(mqtt.connect).toHaveBeenCalledTimes(phase === 'handshake' ? 3 : 2);
      client.subscribe('status');
      expect(replacement.subscribe).toHaveBeenCalledWith('status', expect.any(Function));
    } finally {
      await client.disconnect();
    }
  });
});
