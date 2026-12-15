const agentSignIn = 'In a trusted private chat, ask a CLI-enabled agent to sign in. It can show the QR and official link directly. Never in a group, public or shared chat. Confirm before saving.';

const legacySignIn = 'If `switchbot auth --help` lists only legacy login, run switchbot auth login in a private terminal instead.';

export const ERRORS = {
  'auth-not-configured': {
    reason: 'SwitchBot credentials are not configured.',
    fix:    'switchbot auth qr',
    hint:   `${agentSignIn} Or use a private terminal. Scan with the SwitchBot App or click the sign-in link on this computer, then restart your MCP client. ${legacySignIn}`,
  },
  'credentials-invalid': {
    reason: 'SwitchBot rejected the configured credentials.',
    fix:    'switchbot auth qr',
    hint:   `${agentSignIn} Or sign in from a private terminal without deleting credentials first. ${legacySignIn} Verify with \`switchbot devices list\`.`,
  },
  'auth-login-failed': {
    reason: 'Login failed — the CLI returned a non-zero exit code.',
    fix:    'switchbot auth qr',
    hint:   `Check your connection. Only start another login if you choose to, in a private terminal. ${legacySignIn}`,
  },
  'doctor-check-failed': {
    reason: 'The CLI credential diagnostic failed; token expiry has not been established.',
    fix:    'switchbot doctor --section credentials --json',
    hint:   'Resolve the reported CLI or configuration error without deleting valid credentials.',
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
