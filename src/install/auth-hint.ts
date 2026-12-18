import type { DisplayState } from '../auth/agent-scan-login.js';
import { isRemoteTerminal, preferTextQr } from '../auth/qr-text.js';
import { getActiveProfile } from '../lib/request-context.js';
import { getConfigPath } from '../utils/flags.js';

export function signInRecovery(reason: 'AUTH_REQUIRED' | 'AUTH_INVALID') {
  return { reason, action: 'offer_sign_in', preferredMethod: 'qr', requiresExplicitStart: true, requiresPrivateChat: true };
}

const start = ['auth', 'login', '--agent', '--json'] as const;
const browserCommand = [...start, '--browser'] as const;

const textCommand = ['auth', 'login', '--agent', '--format', 'markdown'] as const;
const textPresentation = 'Copy the complete QR verbatim into one text code block in your private reply. Preserve whitespace. Never convert to an image, link or file.';

function codexDisplayHint(): string {
  if (!codexQrMode()) return '';
  const fallback = getConfigPath() ? 'use the same --config with !switchbot auth qr --here' : `type \`!${credentialCommand()} auth qr --here\``;
  return ` If not visible, tell the user to press Ctrl+T for the original output or ${fallback} in private Codex chat.`;
}

export function codexQrMode(): 'image' | 'text' | undefined {
  if (!process.env.CODEX_THREAD_ID) return;
  if (isRemoteTerminal() || preferTextQr()) return 'text';
  return 'image';
}

function textFallback() {
  return `${configPathHint()}If missing or unreadable, use ${credentialCommand()} auth qr --show <sessionId> --ascii for the same QR. Do not restart login.`;
}

function exportedQrText(replay = false) {
  const when = replay ? 'If the QR is missing from private chat' : 'For private chat';
  return `A saved PNG does not confirm chat delivery. ${configPathHint()}${when}, run ${credentialCommand()} auth qr --show <sessionId> --ascii with the returned sessionId before replying. Copy the complete text code block verbatim. Do not link the file or restart login.`;
}

export const agentLoginFlow = {
  requiresPrivateChat: true,
  requiresSaveConsent: true,
  get start() { return codexQrMode() === 'text' ? textCommand : start; },
  textCommand, browserCommand,
  get imagePresentation() {
    return `Show the PNG at data.file_path inline or as an image attachment in your private reply. A path, label or tool preview alone is not visible as a QR. Do not upload it, open a window or redraw it. ${textFallback()}`;
  },
  get textPresentation() { return textPresentation + codexDisplayHint(); },
  get presentation() {
    return codexQrMode() === 'text' ? exportedQrText()
      : 'For a PNG, show the QR image inline, not a path, command or Base64. Include any official link unchanged and clickable for use on the same machine. Never redraw or forward either.';
  },
  deviceRequest: 'For a user-requested device task blocked by missing credentials in a trusted private chat with private tools, start one QR now without asking first. This includes listing devices to find the target of a requested change. Never start on discovery alone, diagnostics, or in shared or untrusted contexts.',
  get delivery() {
    const mode = codexQrMode();
    if (!mode) return 'Use --format markdown instead of --json for text-only chat. Use --browser only on explicit request on the user’s private computer.';
    return mode === 'image'
      ? 'Show the QR image from data.file_path in your private reply if present. Follow data.hint and data.agentInstructions. Do not open a window.'
      : 'Do not add --output for chat. Keep the full QR in the tool transcript. Copy only the QR code block verbatim into your private reply. Never convert it to an image, use a link or open another window.';
  },
  get redisplay() {
    return `${textFallback()} Only on explicit request, use ${credentialCommand()} auth qr --show <sessionId> --browser on the original private machine.`;
  },
  endTurnAfterPresentation: true,
  get status() {
    return `Same destination, private ID. ${configPathHint()}On return: ${credentialCommand()} auth qr --status <sessionId> --json.`;
  },
  get confirm() {
    return `Only in awaiting_confirmation, ask whether the user signed in personally and wants to save or replace credentials at this destination. ${configPathHint()}Only with explicit consent run ${credentialCommand()} auth qr --confirm <sessionId> --json.`;
  },
  get cancel() { return `If declined: ${credentialCommand()} auth qr --cancel <sessionId> --json.`; },
  get resume() {
    return `${configPathHint()}Only after connected, run ${credentialCommand()} --no-cache devices list --json at the same destination. Recheck the device, capabilities, policy and user intent before continuing the original task. Never replay a possibly dispatched action.`;
  },
} as const;

export function cliSignInRecovery(reason: 'AUTH_REQUIRED' | 'AUTH_INVALID') {
  const recovery = reason === 'AUTH_REQUIRED'
    ? { reason, action: 'start_private_qr', preferredMethod: 'qr', requiresExplicitStart: false, requiresPrivateChat: true, requiresDeviceRequest: true }
    : signInRecovery(reason);
  return { ...recovery, agentCommand: agentLoginFlow.start, browserCommand, requiresSaveConsent: true };
}

export function agentInstructions(action: string, presentation?: 'text' | 'image' | 'png' | DisplayState) {
  switch (action) {
    case 'present_qr': {
      if (!presentation) return `${textFallback()} ${agentLoginFlow.status} ${agentLoginFlow.cancel}`;
      const instruction = presentation === 'image' ? 'Follow data.hint to show the image at data.file_path.'
        : presentation === 'text' ? `Use data.qrText with decoded newlines. ${agentLoginFlow.textPresentation} ${agentLoginFlow.redisplay}`
        : agentLoginFlow.presentation;
      return `${instruction} Include expiresAt, destination (not the path) and whether saving replaces credentials. Ask the user to scan and report back. End this turn without polling. ${agentLoginFlow.status} ${agentLoginFlow.cancel}`;
    }
    case 'wait_for_scan':
      if (presentation === 'image_sent') {
        if (codexQrMode() === 'text') return `${exportedQrText(true)} ${agentLoginFlow.status} ${agentLoginFlow.cancel}`;
        return `Use the original private QR image. ${textFallback()}${codexDisplayHint()} ${agentLoginFlow.status} ${agentLoginFlow.cancel}`;
      }
      if (presentation === 'text_sent') {
        return `Show any returned code block verbatim unless already shown. Ask the user to scan in the current terminal with the SwitchBot App and report back. Include destination, replacement status and expiry. End this turn without polling. ${textFallback()}${codexDisplayHint()} ${agentLoginFlow.status} ${agentLoginFlow.cancel}`;
      }
      return (presentation === 'page_requested' ? 'The private QR page was requested. Ask the user to scan in their local browser, not in chat. '
        : 'A browser launch was requested, but the page has not been accessed. Do not claim the QR is visible. ') +
        `Tell the user the destination, replacement status and expiry. End this turn without polling. ${agentLoginFlow.status} ${agentLoginFlow.cancel}`;
    case 'check_display':
      return `Browser display failed. ${textFallback()}${codexDisplayHint()} ${agentLoginFlow.cancel}`;
    case 'approve_in_app':
      return `Wait for SwitchBot App approval. ${agentLoginFlow.status} ${agentLoginFlow.cancel}`;
    case 'request_save_consent':
      return `Keep the same destination and keep sessionId private. ${agentLoginFlow.confirm} ${agentLoginFlow.cancel}`;
    case 'revalidate_original_task':
      return agentLoginFlow.resume;
  }
}

/** Keep recovery commands scoped without copying a local filename into logs or chat. */
export function credentialCommand(profile = getActiveProfile()): string {
  if (getConfigPath()) return 'switchbot --config "$SWITCHBOT_CONFIG"';
  return profile ? `switchbot --profile ${profile}` : 'switchbot';
}

export function configPathHint(): string {
  return getConfigPath() ? 'Set SWITCHBOT_CONFIG to your original --config path first. ' : '';
}

/** A single store or a previous QR receipt is not the active credential state. */
export function codexCredentialCheck(): string | undefined {
  if (!codexQrMode()) return;
  return `${configPathHint()}For a pending CLI device task, run \`${credentialCommand()} agent-bootstrap --sections auth\` and follow data.auth.nextAction. Do not start a login for a diagnostic alone.`;
}

/** Standalone commands know this binary supports --agent. Setup probes a possibly older installation. */
export function cliSignInHint(reason: 'AUTH_REQUIRED' | 'AUTH_INVALID'): string {
  const offer = reason === 'AUTH_REQUIRED' ? agentLoginFlow.deviceRequest
    : 'After checking credentials, offer a new QR here in a trusted private chat with private tools. Wait for an explicit request.';
  const command = credentialCommand();
  const run = `${configPathHint()}Run \`${command} ${agentLoginFlow.start.join(' ')}\` once.`;
  if (codexQrMode() && reason === 'AUTH_REQUIRED') {
    return `Codex: ${offer} ${run} ${agentLoginFlow.delivery} ` +
      'Do not ask the user to initiate login or choose another app. Ask for consent only before saving credentials.';
  }
  const delivery = codexQrMode() ? agentLoginFlow.delivery :
    `${agentLoginFlow.delivery} For inline PNG delivery prefer --output with a new private .png outside the workspace. Show the QR code and official link directly, then wait.`;
  const alternatives = reason === 'AUTH_REQUIRED'
    ? `\nManual alternatives: ${command} config set-token or set SWITCHBOT_TOKEN and SWITCHBOT_SECRET locally.` : '';
  return `Agent: ${offer} ${run} ${delivery} ` +
    'Never display them in a group, public or shared chat. Confirm before saving. Keep the same destination throughout. ' +
    `Only if neither private display is available: ${terminalHint(command)}${alternatives}`;
}

function terminalHint(command: string): string {
  return `In a private terminal, run \`${command} auth qr\`. Scan with the SwitchBot App or click the official sign-in link below the countdown.`;
}

export function signInHint(includeAgent = true): string {
  const command = credentialCommand();
  const terminal = configPathHint() + terminalHint(command);
  if (!includeAgent) return terminal;
  return `${terminal} In a trusted private chat, ask your agent to sign in. It can run \`${command} auth qr --no-wait --json\` and show the QR code and official link directly. ` +
    'Never display them in a group, public or shared chat. Confirm before saving credentials.';
}
