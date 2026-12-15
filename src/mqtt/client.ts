import type { IClientOptions } from 'mqtt';
import { connect } from 'mqtt';
import type { MqttClient } from 'mqtt';
import type { MqttCredential } from './credential.js';

export type MqttState = 'connecting' | 'connected' | 'reconnecting' | 'failed' | 'disabled';
export type CredentialRefreshCallback = () => Promise<MqttCredential>;

export class SwitchBotMqttClient {
  private client: MqttClient | null = null;
  private credential: MqttCredential;
  private state: MqttState = 'connecting';
  private credentialExpired = false;
  private reconnectAttempts = 0;
  private maxReconnectAttempts = 10;
  private session?: AbortController;
  private handlers: Set<(state: MqttState) => void> = new Set();
  private messageHandlers: Set<(topic: string, payload: Buffer) => void> = new Set();
  private credentialRefreshCallback?: CredentialRefreshCallback;

  constructor(credential: MqttCredential, onCredentialExpired?: CredentialRefreshCallback) {
    this.credential = credential;
    this.credentialRefreshCallback = onCredentialExpired;
  }

  async connect(): Promise<void> {
    if (this.client && this.state === 'connected') return;
    // Only an explicit connect starts a new session. Old callbacks and queued
    // reconnects keep their aborted signal even after another connect().
    this.session?.abort();
    this.session = new AbortController();
    await this.open(this.session.signal);
  }

  private async open(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    // Remove stale listeners before replacing the client instance, otherwise
    // the old client's close event fires after the new connection is established
    // (AWS IoT drops the old session), triggering a spurious reconnect loop.
    if (this.client) {
      this.client.removeAllListeners();
      this.client.end(true);
      this.client = null;
    }

    this.setState('connecting');
    if (signal.aborted) return;
    this.credentialExpired = false;
    this.reconnectAttempts = 0;

    try {
      const { tls, brokerUrl, clientId } = this.credential;
      // tls.ca/cert/keyBase64 are PEM strings despite the misleading field name
      const options: IClientOptions = {
        clientId,
        ca: tls.caBase64,
        cert: tls.certBase64,
        key: tls.keyBase64,
        rejectUnauthorized: true,
        clean: true,
        reconnectPeriod: 0,
        connectTimeout: 30000,
        keepalive: 60,
        reschedulePings: true,
      };

      const client = connect(brokerUrl, options);
      this.client = client;

      client.on('connect', () => {
        if (signal.aborted) return;
        this.reconnectAttempts = 0;
        this.setState('connected');
        this.credentialExpired = false;
      });

      client.on('message', (topic, payload) => {
        if (signal.aborted) return;
        for (const handler of this.messageHandlers) {
          handler(topic, payload);
        }
      });

      client.on('error', (err) => {
        if (signal.aborted) return;
        if (
          err instanceof Error &&
          (err.message.includes('certificate') ||
            err.message.includes('ECONNRESET') ||
            err.message.includes('handshake'))
        ) {
          this.credentialExpired = true;
        }
      });

      client.on('close', () => {
        if (signal.aborted) return;
        if (this.credentialExpired) {
          this.setState('failed');
        } else if (this.reconnectAttempts < this.maxReconnectAttempts) {
          void this.attemptReconnect(signal);
        } else {
          this.setState('failed');
        }
      });

      if (client.connected) return;
      await new Promise<void>((resolve, reject) => {
        const finish = (error?: Error) => {
          clearTimeout(timeout);
          signal.removeEventListener('abort', onAbort);
          client.removeListener('connect', onConnect);
          client.removeListener('error', finish);
          if (error) reject(error);
          else resolve();
        };
        const onConnect = () => finish();
        const onAbort = () => finish(new Error('MQTT connection cancelled'));
        const timeout = setTimeout(() => finish(new Error('MQTT connection timeout')), 15000);
        client.once('connect', onConnect);
        client.once('error', finish);
        signal.addEventListener('abort', onAbort, { once: true });
      });
    } catch (err) {
      if (!signal.aborted) this.setState('failed');
      throw err;
    }
  }

  private async attemptReconnect(signal: AbortSignal): Promise<void> {
    this.reconnectAttempts++;
    this.setState('reconnecting');
    if (signal.aborted) return;

    if (this.credentialExpired && this.credentialRefreshCallback) {
      try {
        const credential = await this.credentialRefreshCallback();
        if (signal.aborted) return;
        this.credential = credential;
        this.credentialExpired = false;
      } catch {
        if (!signal.aborted) this.setState('failed');
        return;
      }
    }

    const delay = Math.min(30000, 1000 * Math.pow(2, this.reconnectAttempts - 1));
    await new Promise<void>(resolve => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, delay);
      signal.addEventListener('abort', done, { once: true });
    });

    try {
      await this.open(signal);
    } catch {
      if (signal.aborted) return;
      if (this.reconnectAttempts < this.maxReconnectAttempts) {
        await this.attemptReconnect(signal);
      } else {
        this.setState('failed');
      }
    }
  }

  private setState(newState: MqttState): void {
    if (this.state !== newState) {
      this.state = newState;
      for (const handler of this.handlers) {
        handler(newState);
      }
    }
  }

  subscribe(topic: string): void {
    const client = this.client;
    if (client && this.state === 'connected') {
      client.subscribe(topic, (err) => {
        if (err && this.client === client) {
          console.error(`Failed to subscribe to ${topic}:`, err);
        }
      });
    }
  }

  onStateChange(handler: (state: MqttState) => void): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  onMessage(handler: (topic: string, payload: Buffer) => void): () => void {
    this.messageHandlers.add(handler);
    return () => {
      this.messageHandlers.delete(handler);
    };
  }

  getState(): MqttState {
    return this.state;
  }

  isConnected(): boolean {
    return this.state === 'connected' && this.client?.connected === true;
  }

  async disconnect(force = false): Promise<void> {
    const session = this.session;
    const client = this.client;
    this.client = null;
    session?.abort();
    if (client) {
      // A retired account must not wait for a pending SUBACK or a TLS handshake.
      await new Promise<void>(resolve => client.end(force || !client.connected, () => resolve()));
    }
    if (this.session === session) this.setState('failed');
  }
}
