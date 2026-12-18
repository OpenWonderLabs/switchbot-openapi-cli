import { claimLogin, type LoginOwner } from './scan-lock.js';
import { withRequestContext } from '../lib/request-context.js';
import { timed, type LoginTimings } from './login-timings.js';
import { createScanChallenge, pollScanChallenge, redeemScanChallenge } from './scan-exchange.js';
import type { ExchangeResult } from './token-exchange.js';
import { CredentialSyncError, CredentialMutationUncertainError } from '../credentials/change.js';

type State = 'waiting_scan' | 'waiting_app' | 'awaiting_confirmation' | 'connecting' |
  'connected' | 'saved_unsynced' | 'verification_required' | 'changed' | 'expired' | 'cancelled' | 'failed';
type TerminalState = Extract<State, 'changed' | 'connected' | 'saved_unsynced' | 'verification_required' | 'expired' | 'cancelled' | 'failed'>;

export interface LocalScanStatus {
  state: State;
  target: 'config' | 'profile';
  profile?: string;
  expiresAt: string;
  message: string;
  backend?: string;
  approvalMethod?: 'app' | 'browser';
}

export interface LocalScanLogin {
  status(): LocalScanStatus;
  wait(): Promise<LocalScanStatus>;
  close(): void;
}

export interface ScanLoginOptions {
  owner?: LoginOwner;
  timings?: LoginTimings;
  credentialNotice?: string;
  profile: string;
  /** Only the loopback viewer may render this path. Never copy it into status. */
  configPath?: string;
  save: (credentials: ExchangeResult, beginCommit: () => void) => Promise<{ backend: string; revision: string }>;
  isCurrent: (revision: string) => boolean;
  isDisplayCurrent?: () => boolean;
  canRedisplay?: () => Promise<boolean>;
  onFailure?: (error: unknown) => void;
  onScanChange?: (scanned: boolean) => void;
}

export interface ScanSession extends LocalScanLogin {
  takeQrContent(): string;
  waitForApproval(): Promise<boolean>;
  requestConfirmation(exchange: () => Promise<ExchangeResult>): void;
  selectTarget(target: ScanLoginOptions): void;
  confirm(): Promise<LocalScanStatus>;
  invalidateDisplay(): void;
  fail(detail: string): void;
}

const MESSAGES: Record<State, string> = {
  waiting_scan: 'Open the SwitchBot App, scan the code on the private page, then confirm on your phone.',
  waiting_app: 'Confirm the sign-in in the SwitchBot App.',
  awaiting_confirmation: 'Sign-in confirmed in the app. Authorize OpenAPI access on the private page.',
  connecting: 'Verifying access and saving credentials…',
  connected: 'SwitchBot is connected.',
  saved_unsynced: 'Credentials saved, but account cache synchronization failed.',
  verification_required: 'Credential change incomplete. Verify the original destination before recovery; do not repeat login.',
  changed: 'Credentials changed after this login. Check the current account before continuing.',
  expired: 'The QR login expired. Start a new login.',
  cancelled: 'SwitchBot login was cancelled.',
  failed: 'SwitchBot login failed.',
};

export async function createScanSession(options: ScanLoginOptions, controller = new AbortController()): Promise<ScanSession> {
  let session: ScanSession | undefined;
  const claim = options.owner && claimLogin(options.owner, () => session ? session.close() : controller.abort());
  try {
    session = await beginSession(options, controller, claim);
    return session;
  } catch (error) {
    claim?.release();
    throw error;
  }
}

async function beginSession(options: ScanLoginOptions, controller: AbortController, claim?: ReturnType<typeof claimLogin>): Promise<ScanSession> {
  const { signal } = controller;
  const challenge = await timed(options.timings, 'challengeRequest', () => createScanChallenge(signal));
  signal.throwIfAborted();
  const expiresAt = new Date(challenge.expiresAt).toISOString();
  let state: State = 'waiting_scan';
  claim?.report(state);
  let destination = options;
  let message = '';
  let saved: { backend: string; revision: string } | undefined;
  let committing = false;
  let exchange: (() => Promise<ExchangeResult>) | undefined;
  let approvalMethod: LocalScanStatus['approvalMethod'];
  let timer: NodeJS.Timeout | undefined;
  let timeout: NodeJS.Timeout | undefined;
  let ended = false;
  // Promise.withResolvers is unavailable on supported Node 18.
  let resolveDone!: (result: LocalScanStatus) => void;
  let resolveApproval!: (confirmed: boolean) => void;
  const done = new Promise<LocalScanStatus>((resolve) => { resolveDone = resolve; });
  const approval = new Promise<boolean>((resolve) => { resolveApproval = resolve; });
  const snapshot = (): LocalScanStatus => ({
    state, expiresAt, message: message || MESSAGES[state],
    ...(destination.configPath ? { target: 'config' as const } : { target: 'profile' as const, profile: destination.profile }),
    ...(state === 'connected' && saved && { backend: saved.backend }),
    ...(state === 'awaiting_confirmation' && { approvalMethod }),
  });

  function status(): LocalScanStatus {
    if (state === 'connected' && saved && !destination.isCurrent(saved.revision)) state = 'changed';
    return snapshot();
  }

  function finish(next: TerminalState, detail = ''): void {
    if (ended) return;
    ended = true;
    state = next;
    message = detail;
    exchange = undefined;
    challenge.qrContent = '';
    challenge.qrToken = '';
    clearTimeout(timer);
    clearTimeout(timeout);
    controller.abort();
    try { claim?.release(); } catch { /* Keep the actual credential commit result. */ }
    resolveApproval(false);
    resolveDone(snapshot());
  }

  function transition(next: State) {
    if (state === next) return;
    state = next;
    try { claim?.report(state); }
    catch { finish('failed', 'Cannot update private QR session status.'); }
  }

  const pending = () => state === 'waiting_scan' || state === 'waiting_app';

  // The first validated browser callback or app approval owns the single local
  // confirmation. An in-flight scan poll must not replace it or start a second save.
  function requestConfirmation(redeem: () => Promise<ExchangeResult>, method: 'app' | 'browser' = 'browser') {
    if (!pending()) return;
    clearTimeout(timer);
    transition('awaiting_confirmation');
    if (ended) return;
    approvalMethod = method;
    challenge.qrContent = '';
    exchange = redeem;
    resolveApproval(true);
  }

  function selectTarget(target: ScanLoginOptions) {
    if (state !== 'awaiting_confirmation') return;
    // The first profile is only a default. Do not offer consent for a new
    // destination until this session owns its lock and private receipt.
    if (claim && options.owner === 'terminal') {
      const previous = claim;
      claim = undefined;
      previous.release();
      claim = withRequestContext({ profile: target.profile }, () =>
        claimLogin('terminal', () => { if (!committing) finish('cancelled'); }));
      claim.report(state);
    }
    destination = target;
  }

  async function confirm(): Promise<LocalScanStatus> {
    if (state !== 'awaiting_confirmation' || !exchange) return status();
    if (Date.now() >= challenge.expiresAt) { finish('expired'); return done; }
    transition('connecting');
    if (ended) return done;
    // The user confirmed before expiry; bounded HTTP requests can now finish.
    clearTimeout(timeout);
    const redeem = exchange;
    exchange = undefined;
    try {
      const credentials = await timed(options.timings, 'exchange', redeem);
      signal.throwIfAborted();
      saved = await destination.save(credentials, () => {
        // Last cancellable point. Native stores may make several asynchronous
        // writes; after this boundary only their actual result can finish login.
        signal.throwIfAborted();
        committing = true;
      });
      finish('connected');
    } catch (error) {
      options.onFailure?.(error);
      if (error instanceof CredentialSyncError) finish('saved_unsynced', error.message);
      else if (error instanceof CredentialMutationUncertainError) finish('verification_required', error.message);
      else finish('failed', error instanceof Error ? error.message : MESSAGES.failed);
    }
    return done;
  }

  async function poll(): Promise<void> {
    if (!pending()) return;
    if (Date.now() >= challenge.expiresAt) { finish('expired'); return; }
    try {
      const result = await pollScanChallenge(challenge, signal);
      if (!pending()) return;
      if (result.state === 'expired' || result.state === 'cancelled') { finish(result.state); return; }
      if (result.state === 'awaiting_confirmation') {
        requestConfirmation(() => redeemScanChallenge(result.authCode, signal), 'app');
        return;
      }
      // The QR is retired as soon as the App scans it. Never advertise a
      // missing image or silently request another challenge on a rollback.
      if (state === 'waiting_app' && result.state === 'waiting_scan') {
        finish('expired', 'The scan was reset. Request a fresh code to try again.');
        return;
      }
      if (result.state !== state) options.onScanChange?.(result.state === 'waiting_app');
      transition(result.state);
      if (ended) return;
      timer = setTimeout(() => { void poll(); }, Math.min(result.pollMs, challenge.expiresAt - Date.now()));
    } catch (error) {
      if (pending()) {
        options.onFailure?.(error);
        finish('failed', error instanceof Error ? error.message : MESSAGES.failed);
      }
    }
  }

  const remaining = challenge.expiresAt - Date.now();
  if (remaining <= 0) finish('expired');
  else {
    timeout = setTimeout(() => finish('expired'), remaining);
    timer = setTimeout(() => { void poll(); }, Math.min(challenge.pollMs, remaining));
  }
  return {
    takeQrContent() {
      const content = challenge.qrContent;
      challenge.qrContent = '';
      return content;
    },
    status, wait: () => done, waitForApproval: () => approval, requestConfirmation, selectTarget, confirm,
    close() { if (!committing) finish('cancelled'); },
    invalidateDisplay() { if (state === 'waiting_scan') finish('changed', 'Credentials changed. Check the current account before continuing.'); },
    fail(detail) { if (!committing) finish('failed', detail); },
  };
}
