import { InvalidCredentialFileError, CredentialStateError } from '../credentials/files.js';
import { CredentialReadError, KeychainError } from '../credentials/keychain.js';
import { KeychainCredentialsUnavailableError } from '../credentials/prime.js';
import { CredentialScopeChangedError } from '../credentials/scope.js';

export interface LoginRecovery {
  reason: string;
  action: string;
  stage?: string;
}

export function serviceRecovery(stage: 'challenge' | 'poll' | 'exchange' | 'verify', network = false): LoginRecovery {
  return network ? { reason: 'AUTH_NETWORK_ERROR', action: 'check_network', stage }
    : { reason: 'AUTH_UPSTREAM_ERROR', action: 'check_service', stage };
}

export class LoginError extends Error {
  constructor(message: string, readonly recovery?: LoginRecovery, readonly hint?: string) {
    super(message);
  }
}

/** Only allow fixed categories through worker IPC; never serialize causes or HTTP objects. */
export function loginRecovery(error: unknown): LoginRecovery | undefined {
  if (error instanceof LoginError) return error.recovery;
  if (error instanceof CredentialScopeChangedError) return { reason: 'AUTH_TARGET_CHANGED', action: 'check_credentials' };
  if (error instanceof CredentialReadError || error instanceof KeychainError || error instanceof KeychainCredentialsUnavailableError ||
      error instanceof InvalidCredentialFileError || error instanceof CredentialStateError) {
    return { reason: 'AUTH_STORAGE_UNAVAILABLE', action: 'check_credentials' };
  }
}

export const nextAction = {
  idle: 'offer_sign_in',
  waiting_scan: 'present_qr',
  waiting_app: 'approve_in_app',
  awaiting_confirmation: 'request_save_consent',
  connecting: 'wait',
  connected: 'revalidate_original_task',
  changed: 'check_credentials',
  verification_required: 'check_credentials',
  saved_unsynced: 'check_credentials',
  failed: 'check_failure',
  expired: 'offer_refresh',
  cancelled: 'stop',
} as const;

export function qrPresentation(url?: string, file = false) {
  return {
    kind: file ? 'private_png' : 'inline_png', linkAvailable: !!url,
    browserLinkScope: url ? 'same_machine' : 'unavailable',
  };
}
