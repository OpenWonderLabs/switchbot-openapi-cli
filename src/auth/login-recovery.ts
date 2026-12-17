import { InvalidCredentialFileError, CredentialStateError } from '../credentials/files.js';
import { CredentialReadError } from '../credentials/keychain.js';
import { KeychainCredentialsUnavailableError } from '../credentials/prime.js';
import { CredentialScopeChangedError } from '../credentials/scope.js';

export interface LoginRecovery {
  reason: string;
  action: string;
  stage?: string;
}

export class LoginError extends Error {
  constructor(message: string, readonly recovery?: LoginRecovery) {
    super(message);
  }
}

/** Only allow fixed categories through worker IPC; never serialize causes or HTTP objects. */
export function loginRecovery(error: unknown): LoginRecovery | undefined {
  if (error instanceof LoginError) return error.recovery;
  if (error instanceof CredentialScopeChangedError) return { reason: 'AUTH_TARGET_CHANGED', action: 'check_credentials' };
  if (error instanceof CredentialReadError || error instanceof KeychainCredentialsUnavailableError ||
      error instanceof InvalidCredentialFileError || error instanceof CredentialStateError) {
    return { reason: 'AUTH_STORAGE_UNAVAILABLE', action: 'check_credentials' };
  }
}
