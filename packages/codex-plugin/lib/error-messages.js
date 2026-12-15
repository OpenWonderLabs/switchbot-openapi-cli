// packages/codex-plugin/lib/error-messages.js
const agentSignIn = 'Keep the same --profile or --config on every command. Upgrade first if QR support is unknown or unavailable for --config. In a trusted private chat, ask a CLI-enabled agent to sign in. It can show the QR and official link directly. Never in a group, public or shared chat. Confirm before saving.';

export const ERRORS = {
  'auth-not-configured': {
    reason: 'SwitchBot credentials are not configured.',
    fix:    'switchbot auth qr',
    hint:   `${agentSignIn} Or use a private terminal. Scan with the SwitchBot App or click the sign-in link on this computer, then restart your MCP client.`,
  },
  'auth-login-failed': {
    reason: 'The CLI did not confirm sign-in.',
    fix:    'Follow the CLI diagnostics for the original --profile or --config.',
    hint:   'Credentials may already have been saved. Do not repeat sign-in automatically.',
  },
  'token-expired': {
    reason: 'The SwitchBot token has expired.',
    fix:    'switchbot auth qr',
    hint:   `${agentSignIn} Or sign in from a private terminal without deleting credentials first. Verify with \`switchbot devices list\`.`,
  },
  'credentials-invalid': {
    reason: 'Credentials were found, but SwitchBot rejected them.',
    fix:    'switchbot auth qr',
    hint:   `${agentSignIn} Or sign in from a private terminal without deleting credentials first. Verify with \`switchbot devices list\`.`,
  },
  'doctor-check-failed': {
    reason: 'The CLI could not complete the health check.',
    fix:    'switchbot doctor --section credentials --json',
    hint:   'Check the network, proxy and CLI configuration. A diagnostic failure does not mean your credentials expired.',
  },
  'cli-not-installed': {
    reason: 'switchbot CLI is not installed or not in PATH.',
    fix:    'npm install -g @switchbot/openapi-cli',
    hint:   'After install, run `switchbot doctor` to confirm.',
  },
  'cli-version-too-low': {
    reason: 'switchbot CLI version is below the required minimum (3.9.0).',
    fix:    'npm install -g @switchbot/openapi-cli@latest',
    hint:   'After upgrade, re-run setup.',
  },
};

export function formatError(key) {
  const e = ERRORS[key];
  if (!e) throw new Error(`unknown error key: ${key}`);
  return [
    `Error: ${e.reason}`,
    `  Fix:  ${e.fix}`,
    `  Hint: ${e.hint}`,
  ].join('\n');
}
