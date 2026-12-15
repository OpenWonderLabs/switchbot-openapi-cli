import { SwitchBotMqttClient, type MqttState } from '../mqtt/client.js';
import { fetchMqttCredential } from '../mqtt/credential.js';
import { parseFilter, applyFilter } from '../utils/filter.js';
import { assertCredentialScope, readCredentialScope, type CredentialScope } from '../credentials/scope.js';
import { getActiveProfile } from '../lib/request-context.js';
import { fetchDeviceList, type Device } from '../lib/devices.js';
import { getCachedDevice } from '../devices/cache.js';
import type { AxiosInstance } from 'axios';
import { createClient } from '../api/client.js';
import { log } from '../logger.js';
import { DeviceHistoryStore } from './device-history.js';

export interface ShadowEvent {
  kind: 'shadow.updated';
  deviceId: string;
  payload: Record<string, unknown>;
  timestamp: number;
}

export interface SubscriptionEvent {
  kind: 'events.reconnected' | 'events.dropped';
  timestamp?: number;
  count?: number;
  sinceTs?: number;
}

export type RawEvent = ShadowEvent | SubscriptionEvent;

export interface EventSubscriber {
  id: string;
  handler: (event: RawEvent) => void;
  filter?: string;
  lastActivity: number;
}

export class EventSubscriptionManager {
  private readonly historyStore: DeviceHistoryStore;
  private scope?: CredentialScope;
  private closing?: Promise<void>;
  private mqttClient: SwitchBotMqttClient | null = null;
  private subscribers: Map<string, EventSubscriber> = new Map();
  private ringBuffer: RawEvent[] = [];
  private ringSize = 1000;
  private typeMap: Map<string, string> = new Map();
  private refreshTypeMapTimer?: NodeJS.Timeout;
  private idleCleanupTimer?: NodeJS.Timeout;
  private getClient?: () => AxiosInstance;
  private lastRefreshAttempt = 0;

  constructor(mqttClient?: SwitchBotMqttClient, getClient?: () => AxiosInstance, readonly profile = getActiveProfile() ?? 'default') {
    this.historyStore = new DeviceHistoryStore(profile);
    this.mqttClient = mqttClient ?? null;
    this.getClient = getClient;
    // Pin the revision before the server loads the REST token, never per request.
    try {
      this.scope = readCredentialScope(profile);
    } catch {
      void this.shutdown();
    }
  }

  isCurrent(): boolean {
    if (!this.scope) return false;
    try {
      // HTTP requests for other profiles share this manager, not its credentials.
      assertCredentialScope(this.scope, this.profile);
      return true;
    } catch {
      void this.shutdown();
      return false;
    }
  }

  assertCurrent(): void {
    if (!this.isCurrent()) {
      throw new Error('MQTT credentials changed or are unavailable. Verify the account and restart the MCP server to resume events.');
    }
  }

  async initialize(token: string, secret: string): Promise<void> {
    if (!this.isCurrent()) return;
    if (!this.mqttClient) {
      const credential = await fetchMqttCredential(token, secret);
      if (!this.isCurrent() || this.mqttClient) return;

      const client = new SwitchBotMqttClient(credential, async () => {
        this.assertCurrent();
        const refreshed = await fetchMqttCredential(token, secret);
        this.assertCurrent();
        return refreshed;
      });
      // A callback or shutdown can invalidate the subscription during connect().
      this.mqttClient = client;
      client.onStateChange((state) => {
        if (!this.isCurrent()) return;
        if (state === 'connected') {
          client.subscribe(credential.topics.status);
          this.emit({ kind: 'events.reconnected', timestamp: Date.now() });
        }
      });

      client.onMessage((topic, payload) => {
        if (!this.isCurrent()) return;
        try {
          const data = JSON.parse(payload.toString());
          // Support SwitchBot direct format: { eventType, context: { deviceMac, deviceType, ... } }
          // and AWS IoT shadow format: $aws/things/<id>/shadow/... with data.state
          const context = data.context as Record<string, unknown> | undefined;
          const deviceId = (context?.deviceMac as string | undefined) ?? this.extractDeviceId(topic);
          const payloadData = context ?? data.state;
          const deviceType = String(context?.deviceType ?? 'Unknown');
          if (deviceId && payloadData) {
            this.historyStore.record(deviceId, topic, deviceType, payloadData);
            this.addEvent({
              kind: 'shadow.updated',
              deviceId,
              payload: payloadData,
              timestamp: Date.now(),
            });
          }
        } catch (err) {
          log.debug({ err, topic }, 'failed to parse shadow payload');
        }
      });

      try {
        await client.connect();
      } catch (error) {
        if (!this.isCurrent()) return;
        throw error;
      }
    }

    if (this.isCurrent()) this.scheduleIdleCleanup();
  }

  subscribe(
    id: string,
    handler: (event: RawEvent) => void,
    filter?: string,
  ): () => void {
    this.assertCurrent();
    // Validate filter syntax if provided
    if (filter) {
      parseFilter(filter);
    }

    const subscriber: EventSubscriber = {
      id,
      handler,
      filter,
      lastActivity: Date.now(),
    };

    this.subscribers.set(id, subscriber);

    // Send recent events that match the filter
    for (const event of this.ringBuffer) {
      if (this.matchesFilter(event, filter)) {
        this.assertCurrent();
        handler(event);
      }
    }

    return () => {
      this.subscribers.delete(id);
    };
  }

  private addEvent(event: RawEvent): void {
    this.ringBuffer.push(event);

    // Check for overflow
    if (this.ringBuffer.length > this.ringSize) {
      const droppedCount = this.ringBuffer.length - this.ringSize;
      const oldestTimestamp = this.ringBuffer[0]?.timestamp || Date.now();

      // Emit overflow notice to all subscribers
      this.emit({
        kind: 'events.dropped',
        count: droppedCount,
        sinceTs: oldestTimestamp,
      } as SubscriptionEvent);

      // Trim buffer
      this.ringBuffer = this.ringBuffer.slice(-this.ringSize);
    }

    // Broadcast to matching subscribers
    this.emit(event);
  }

  private emit(event: RawEvent): void {
    for (const subscriber of this.subscribers.values()) {
      if (this.matchesFilter(event, subscriber.filter)) {
        if (!this.isCurrent()) return;
        subscriber.lastActivity = Date.now();
        subscriber.handler(event);
      }
    }
  }

  private matchesFilter(event: RawEvent, filter?: string): boolean {
    if (!filter) return true;

    // Only filter shadow events
    if (event.kind !== 'shadow.updated') return true;

    try {
      // Parse filter and match against device metadata
      const clauses = parseFilter(filter);
      const deviceId = event.deviceId;

      // Get device info from cache
      const cached = getCachedDevice(deviceId);
      if (!cached) {
        // Lazily refresh type map if device unknown
        this.scheduleTypeMapRefresh();
        return false; // Conservative: drop if unknown
      }

      // Build a Device-compatible shape for applyFilter
      const device: Device = {
        deviceId,
        deviceType: this.typeMap.get(deviceId) || cached.type,
        deviceName: cached.name,
        familyName: cached.familyName,
        roomName: cached.roomName,
        enableCloudService: true,
        hubDeviceId: '',
      };

      // Use applyFilter with single device in list
      const matched = applyFilter(clauses, [device], [], new Map());
      return matched.length > 0;
    } catch {
      return false; // Invalid filter matches nothing
    }
  }

  private scheduleTypeMapRefresh(): void {
    if (this.refreshTypeMapTimer || Date.now() - this.lastRefreshAttempt < 5000) {
      return; // Already scheduled or too recent
    }

    this.refreshTypeMapTimer = setTimeout(async () => {
      this.refreshTypeMapTimer = undefined;
      if (!this.isCurrent()) return;
      this.lastRefreshAttempt = Date.now();

      try {
        const client = this.getClient?.() || createClient();
        const body = await fetchDeviceList(client);
        if (!this.isCurrent()) return;
        for (const d of body.deviceList) {
          if (d.deviceType) this.typeMap.set(d.deviceId, d.deviceType);
        }
        for (const ir of body.infraredRemoteList) {
          this.typeMap.set(ir.deviceId, ir.remoteType);
        }
      } catch {
        // Silently fail type map refresh
      }
    }, 100);
  }

  private scheduleIdleCleanup(): void {
    if (this.idleCleanupTimer) return;

    this.idleCleanupTimer = setInterval(() => {
      if (!this.isCurrent()) return;
      const now = Date.now();
      const idleThreshold = 10 * 60 * 1000; // 10 minutes

      for (const [id, subscriber] of this.subscribers.entries()) {
        if (now - subscriber.lastActivity > idleThreshold) {
          this.subscribers.delete(id);
        }
      }
    }, 60000); // Check every minute
  }

  private extractDeviceId(topic: string): string | null {
    // Topic format: $aws/things/<deviceId>/shadow/update/accepted
    const match = topic.match(/\$aws\/things\/([^/]+)\/shadow/);
    return match ? match[1] : null;
  }

  getState(): MqttState {
    if (!this.isCurrent() || !this.mqttClient) return 'disabled';
    return this.mqttClient.getState();
  }

  getSubscriberCount(): number {
    return this.isCurrent() ? this.subscribers.size : 0;
  }

  getRecentEvents(limit = 100): RawEvent[] {
    return this.isCurrent() ? this.ringBuffer.slice(-limit) : [];
  }

  shutdown(): Promise<void> {
    if (this.closing) return this.closing;
    // Revoke all access synchronously, even if the broker is slow to close.
    this.scope = undefined;
    this.subscribers.clear();
    this.ringBuffer.length = 0;
    this.typeMap.clear();
    clearTimeout(this.refreshTypeMapTimer);
    clearInterval(this.idleCleanupTimer);
    const client = this.mqttClient;
    this.mqttClient = null;
    this.closing = client?.disconnect() ?? Promise.resolve();
    // Invalidation can originate in a synchronous MQTT or resource callback.
    void this.closing.catch(err => log.debug({ err }, 'failed to disconnect retired MQTT subscription'));
    return this.closing;
  }
}
