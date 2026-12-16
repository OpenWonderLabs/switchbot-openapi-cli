const upgrade = 'npm install -g @switchbot/openapi-cli@latest';

function signInAdvice(command, afterSignIn) {
  if (command === 'qr') {
    return {
      fix: 'switchbot auth qr',
      hint: 'Keep the same --profile or --config on every command. Run in a private terminal. ' +
        'Scan with the SwitchBot App or click the sign-in link on this computer. ' +
        'In a trusted private chat, a CLI-enabled agent with QR support can show the QR and official link directly. ' +
        `Never in a group, public or shared chat. Confirm before saving. ${afterSignIn}`,
    };
  }
  if (command === 'login') {
    return {
      fix: 'switchbot auth login',
      hint: 'For profiles only, in a private terminal. Keep the same --profile. ' +
        `For --config, upgrade first with \`${upgrade}\` and keep the same --config. ${afterSignIn}`,
    };
  }
  return {
    fix: upgrade,
    hint: 'Login support is unknown. After upgrading, check `switchbot auth --help` in a private terminal. ' +
      'Keep the same --profile or --config on every command.',
  };
}

export const ERRORS = {
  'auth-not-configured': {
    reason: 'SwitchBot credentials are not configured.',
    afterSignIn: 'After signing in, restart your MCP client.',
  },
  'credentials-invalid': {
    reason: 'SwitchBot rejected the configured credentials.',
    afterSignIn: 'Do not delete credentials first. Verify with `switchbot devices list`.',
  },
  'auth-login-failed': {
    reason: 'The CLI did not confirm sign-in.',
    fix:    'Follow the CLI diagnostics for the original --profile or --config.',
    hint:   'Credentials may already have been saved. Do not repeat sign-in automatically.',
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
    fix:    upgrade,
    hint:   'After upgrade, re-run setup.',
  },
};

export function formatError(key, command) {
  const e = ERRORS[key];
  if (!e) throw new Error(`unknown error key: ${key}`);
  const { fix, hint } = e.afterSignIn ? signInAdvice(command, e.afterSignIn) : e;
  return [
    `Error: ${e.reason}`,
    `  Fix:  ${fix}`,
    `  Hint: ${hint}`,
  ].join('\n');
}
