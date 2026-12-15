import { getActiveProfile } from '../lib/request-context.js';
import { getConfigPath } from '../utils/flags.js';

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
