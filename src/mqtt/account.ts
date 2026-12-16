import { tryLoadConfig } from '../config.js';
import { assertCredentialScope, readCredentialScope } from '../credentials/scope.js';
import { CredentialStateError } from '../credentials/files.js';
import type { MqttState, SwitchBotMqttClient } from './client.js';
import { fetchMqttCredential } from './credential.js';

/** Pin the destination before reading any token. A retired stream never rebinds, even after recovery. */
export function loadMqttAccount(overrides: { token?: string; secret?: string } = {}) {
  const scope = readCredentialScope();
  const config = overrides.token && overrides.secret ? overrides : tryLoadConfig();
  const token = overrides.token ?? config?.token;
  const secret = overrides.secret ?? config?.secret;
  if (!token || !secret) return null;

  const retired = new AbortController();
  const isCurrent = (): boolean => {
    if (retired.signal.aborted) return false;
    try {
      assertCredentialScope(scope);
      return true;
    } catch {
      retired.abort(new CredentialStateError('MQTT credentials changed or are unavailable. Verify the account and restart the command.'));
      return false;
    }
  };
  const assertCurrent = () => {
    if (!isCurrent()) throw retired.signal.reason;
  };
  const provision = async () => {
    assertCurrent();
    try {
      return await fetchMqttCredential(token, secret);
    } finally {
      assertCurrent();
    }
  };
  // During reconnect, the state callback runs just before the next socket
  // opens. Abort the session synchronously and let the command await closure.
  const monitor = (client: SwitchBotMqttClient, onState?: (state: MqttState) => void) => {
    const unsubscribe = client.onStateChange(state => {
      if (isCurrent()) onState?.(state);
    });
    let closing: Promise<void> | undefined;
    const disconnect = () => {
      if (!closing) {
        unsubscribe();
        retired.signal.removeEventListener('abort', disconnect);
        closing = client.disconnect(retired.signal.aborted);
      }
      return closing;
    };
    retired.signal.addEventListener('abort', disconnect, { once: true });
    return disconnect;
  };
  return { isCurrent, assertCurrent, provision, monitor, signal: retired.signal };
}
