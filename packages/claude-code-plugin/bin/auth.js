#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { checkCli as defaultCheckCli, loginCommand } from '../setup/check-cli.js';
import { checkCredentials as defaultCheckCredentials } from '../setup/check-credentials.js';
import { formatError } from '../lib/error-messages.js';

function defaultRunInherit(cmd, args) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { stdio: 'inherit', shell: process.platform === 'win32' });
    p.on('close', code => resolve(code ?? 1));
    p.on('error', () => resolve(127));
  });
}

export function makeRunAuthSetup({ checkCli, checkCredentials, runInherit, exec, terminal = process }) {
  return async function runAuthSetup() {
    const cliCheck = await checkCli();
    if (!cliCheck.ok) {
      process.stderr.write(`[switchbot-claude] ${cliCheck.message}\n`);
      return 1;
    }
    process.stderr.write(`[switchbot-claude] CLI ${cliCheck.version} detected.\n`);

    const credCheck = await checkCredentials();
    if (credCheck.ok) {
      process.stderr.write(`[switchbot-claude] Credentials present (${credCheck.source}). Setup complete.\n`);
      return 0;
    }

    if (!['auth-not-configured', 'credentials-invalid', 'token-expired'].includes(credCheck.errorKey)) {
      process.stderr.write(`[switchbot-claude] ${credCheck.message ?? formatError('doctor-check-failed')}\n`);
      return 1;
    }

    const command = await loginCommand(exec);
    if (!command) {
      process.stderr.write('[switchbot-claude] Could not determine login support. Upgrade the CLI, then run `switchbot auth --help` in a private terminal.\n');
      return 1;
    }
    if (!terminal.stdin.isTTY || !terminal.stdout.isTTY || !terminal.stderr.isTTY) {
      process.stderr.write(`[switchbot-claude] Sign-in required. Run switchbot auth ${command} in a private terminal.\n`);
      return 1;
    }
    process.stderr.write(command === 'qr'
      ? '[switchbot-claude] Scan the QR code with the SwitchBot App or click the sign-in link on this computer.\n'
      : '[switchbot-claude] This CLI only supports browser login. Starting `switchbot auth login`.\n');
    const loginCode = await runInherit('switchbot', ['auth', command]);
    if (loginCode !== 0) {
      const message = command === 'qr'
        ? formatError('auth-login-failed')
        : 'Login failed. To retry, run switchbot auth login in a private terminal.';
      process.stderr.write(`[switchbot-claude] ${message}\n`);
      return loginCode;
    }

    // QR already verified the selected profile, which may not be the default.
    if (command === 'login') {
      const postCheck = await checkCredentials();
      if (!postCheck.ok) {
        process.stderr.write(`[switchbot-claude] ${postCheck.message ?? formatError(postCheck.errorKey ?? 'auth-login-failed')}\n`);
        return 1;
      }
    }

    process.stderr.write('[switchbot-claude] Setup complete.\n');
    return 0;
  };
}

const isMain = process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  if (process.argv.some(arg => /^--(?:profile|config)(?:=|$)/.test(arg))) {
    process.stderr.write('[switchbot-claude] This helper checks the active profile only. Use the CLI with the same --profile or --config in a private terminal. Upgrade first if QR support is unknown or unavailable for --config.\n');
    process.exit(2);
  }
  const run = makeRunAuthSetup({
    checkCli: defaultCheckCli,
    checkCredentials: defaultCheckCredentials,
    runInherit: defaultRunInherit,
  });
  run().then(code => process.exit(code)).catch(err => {
    process.stderr.write(`[switchbot-claude] Fatal: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
