import { getActiveProfile } from '../lib/request-context.js';
import { getConfigPath } from '../utils/flags.js';

export function signInRecovery(reason: 'AUTH_REQUIRED' | 'AUTH_INVALID') {
  return { reason, action: 'offer_sign_in', preferredMethod: 'qr', requiresExplicitStart: true, requiresPrivateChat: true };
}

export const agentLoginFlow = {
  requiresPrivateChat: true,
  requiresExplicitStart: true,
  start: ['auth', 'login', '--agent', '--json'],
  presentation: 'Show the QR directly (prefer --output with a new private PNG). Include any official link unchanged for use on the same machine. Never redraw, forward or print Base64.',
  deviceRequest: 'With prior permission to start sign-in for a device request in a trusted private chat, show the QR directly on AUTH_REQUIRED. Otherwise offer sign-in first.',
  redisplay: 'Reuse the original private image. Only on explicit request, run auth qr --show <sessionId> --browser on the original machine. Never switch transports.',
  endTurnAfterPresentation: true,
  status: 'Keep the same profile or config. When the user returns, use auth qr --status <sessionId>.',
  confirm: 'Only in awaiting_confirmation with explicit personal sign-in and save or replacement consent, use auth qr --confirm <sessionId>.',
  resume: 'Only after connected, revalidate the original request before continuing.',
} as const;

/** Keep recovery commands scoped without copying a local filename into logs or chat. */
export function credentialCommand(profile = getActiveProfile()): string {
  if (getConfigPath()) return 'switchbot --config "$SWITCHBOT_CONFIG"';
  return profile ? `switchbot --profile ${profile}` : 'switchbot';
}

export function configPathHint(): string {
  return getConfigPath() ? 'Set SWITCHBOT_CONFIG to your original --config path first. ' : '';
}

export function signInHint(includeAgent = true): string {
  const command = `${credentialCommand()} auth qr`;
  const terminal = `${configPathHint()}In a private terminal, run \`${command}\`. Scan with the SwitchBot App or click the official sign-in link below the countdown.`;
  if (!includeAgent) return terminal;
  return `${terminal} In a trusted private chat, ask your agent to sign in. It can run \`${command} --no-wait --json\` and show the QR code and official link directly. ` +
    'Never display them in a group, public or shared chat. Confirm before saving credentials.';
}
