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

export function makeRunAuth({ checkCli, checkCredentials, runInherit, exec, terminal = process }) {
  return async function runAuth() {
    const cliCheck = await checkCli();
    if (!cliCheck.ok) {
      process.stderr.write(`[switchbot-codex] ${cliCheck.message}\n`);
      return 1;
    }
    process.stderr.write(`[switchbot-codex] CLI ${cliCheck.version} detected.\n`);

    const credCheck = await checkCredentials();
    if (credCheck.ok) {
      process.stderr.write(`[switchbot-codex] Credentials present (${credCheck.source}). Skipping login.\n`);
      return 0;
    }

    if (!['auth-not-configured', 'credentials-invalid', 'token-expired'].includes(credCheck.errorKey)) {
      process.stderr.write(`[switchbot-codex] ${credCheck.message ?? formatError('doctor-check-failed')}\n`);
      return 1;
    }

    const command = await loginCommand(exec);
    if (!command) {
      process.stderr.write('[switchbot-codex] Could not determine login support. Upgrade the CLI, then run `switchbot auth --help` in a private terminal.\n');
      return 1;
    }
    if (!terminal.stdin.isTTY || !terminal.stdout.isTTY || !terminal.stderr.isTTY) {
      process.stderr.write(`[switchbot-codex] Sign-in required. Run switchbot auth ${command} in a private terminal.\n`);
      return 1;
    }
    process.stderr.write(command === 'qr'
      ? '[switchbot-codex] Scan the QR code with the SwitchBot App or click the sign-in link on this computer.\n'
      : '[switchbot-codex] This CLI only supports browser login. Starting `switchbot auth login`.\n');
    const loginCode = await runInherit('switchbot', ['auth', command]);
    if (loginCode !== 0) {
      const message = command === 'qr'
        ? formatError('auth-login-failed')
        : 'Login failed. To retry, run switchbot auth login in a private terminal.';
      process.stderr.write(`[switchbot-codex] ${message}\n`);
      return loginCode;
    }

    // QR already verified the selected profile, which may not be the default.
    if (command === 'login') {
      process.stderr.write('[switchbot-codex] Verifying credentials via doctor...\n');
      const doctorCode = await runInherit('switchbot', ['doctor']);
      if (doctorCode !== 0) {
        const postLoginCheck = await checkCredentials();
        const errorMessage = postLoginCheck.ok
          ? formatError('doctor-check-failed')
          : postLoginCheck.message ?? formatError(postLoginCheck.errorKey ?? 'doctor-check-failed');
        process.stderr.write(`[switchbot-codex] ${errorMessage}\n`);
        return doctorCode;
      }
    }

    process.stderr.write('[switchbot-codex] Setup complete.\n');
    return 0;
  };
}

export function makeRunOnInstall({ checkCli, runInherit }) {
  return async function runOnInstall() {
    const cliCheck = await checkCli();
    if (!cliCheck.ok) {
      process.stderr.write(
        '[switchbot-codex] SwitchBot CLI not found. Plugin install will continue.\n' +
        '[switchbot-codex] To finish setup, run: npx @switchbot/openapi-cli codex setup\n'
      );
      return 0;
    }

    process.stderr.write(`[switchbot-codex] CLI ${cliCheck.version} detected. Running non-interactive setup...\n`);
    const setupCode = await runInherit('switchbot', ['codex', 'setup', '--yes']);
    if (setupCode !== 0) {
      process.stderr.write(
        '[switchbot-codex] Setup needs attention, but plugin install will continue.\n' +
        '[switchbot-codex] To finish setup, run: switchbot codex setup\n'
      );
    } else {
      process.stderr.write('[switchbot-codex] Non-interactive setup complete.\n');
    }
    return 0;
  };
}

const isMain = process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  if (process.argv.some(arg => /^--(?:profile|config)(?:=|$)/.test(arg))) {
    process.stderr.write('[switchbot-codex] This helper checks the active profile only. Use the CLI with the same --profile or --config in a private terminal. Upgrade first if QR support is unknown or unavailable for --config.\n');
    process.exit(2);
  }
  const common = {
    checkCli: defaultCheckCli,
    runInherit: defaultRunInherit,
  };
  const run = process.argv.includes('--hook')
    ? makeRunOnInstall(common)
    : makeRunAuth({
        ...common,
        checkCredentials: defaultCheckCredentials,
      });
  run().then(code => process.exit(code)).catch(err => {
    process.stderr.write(`[switchbot-codex] Fatal: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
