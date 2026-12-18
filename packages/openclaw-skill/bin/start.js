#!/usr/bin/env node
// packages/openclaw-skill/bin/start.js
//
// Default entry point for the @switchbot/openclaw-skill plugin.
//
// Subcommands:
//   setup       Interactive bootstrap: verify CLI installed + >=3.9.0,
//               run `switchbot doctor` to confirm auth.
//   --version   Print the plugin version.
//   --help      Print this help.
//
// Default (no args): verify the installed CLI and credentials, start an enabled
// automation daemon if needed, then run switchbot mcp serve.
// Missing prerequisites require explicit user setup, never automatic installation.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { switchbotInvocation } from '../setup/cli-invocation.js';

const cmd = process.argv[2];

if (process.argv.some(arg => /^--(?:profile|config)(?:=|$)/.test(arg))) {
  process.stderr.write(
    '[switchbot-channel] This launcher checks the active profile only. ' +
    'Use the CLI with the same --profile or --config in a private terminal. ' +
    'Upgrade first if QR support is unknown or unavailable for --config.\n',
  );
  process.exit(2);
}

const args = process.argv.slice(2);
const privateQr = args.length === 2 && args.includes('--local-auth') && args.includes('--agent-qr');
if (!privateQr && args.some(arg => arg === '--local-auth' || arg === '--agent-qr')) {
  process.stderr.write('Use --local-auth --agent-qr together and only on a trusted private stdio host.\n');
  process.exit(2);
}

// Probe the selected executable before allowing startup without credentials.
// Never turn on the login tool for a normal or shared MCP installation.
function supportsAgentQr() {
  try {
    const invocation = switchbotInvocation(['mcp', 'tools', '--local-auth', '--agent-qr', '--json']);
    const output = execFileSync(invocation.command, invocation.args, {
      encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const tools = JSON.parse(output)?.data?.tools;
    const actions = tools?.find(tool => tool.name === 'auth_login')?.inputSchema?.properties?.action?.enum;
    return Array.isArray(actions) && ['start', 'status', 'confirm', 'cancel'].every(a => actions.includes(a));
  } catch {
    return false;
  }
}

if (cmd === 'setup') {
  const { runSetup } = await import('./setup-flow.js');
  await runSetup();
} else if (cmd === '--version' || cmd === '-v') {
  const here = dirname(fileURLToPath(import.meta.url));
  const pkg = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8'));
  console.log(pkg.version);
} else if (cmd === '--help' || cmd === '-h' || cmd === 'help') {
  console.log(`switchbot-openclaw — MCP plugin for SwitchBot smart-home control

Usage:
  switchbot-openclaw             Start the stdio MCP server (default; used by MCP hosts).
  switchbot-openclaw --local-auth --agent-qr   Enable optional QR sign-in on trusted private stdio.
  switchbot-openclaw setup       Verify the installed CLI version and credentials.
  switchbot-openclaw --version   Print the plugin version.
  switchbot-openclaw --help      Show this help.

See https://github.com/OpenWonderLabs/switchbot-openapi-cli for full docs.`);
} else {
  // Default: verify prerequisites, then hand off to switchbot mcp serve.
  // MCP mode must NOT write to stdout (it's the JSON-RPC channel); use stderr for logs.

  const { checkCli } = await import('../setup/check-cli.js');
  const { checkCredentials } = await import('../setup/check-credentials.js');
  const { checkDaemon } = await import('../setup/check-daemon.js');

  function setupRequired(message) {
    process.stderr.write(`[switchbot-channel] Setup required: ${message}\n`);
    process.exit(1);
  }

  // [1] The installed CLI must satisfy the minimum version.
  const cliCheck = await checkCli();
  if (!cliCheck.ok) setupRequired(cliCheck.message);

  if (privateQr && !supportsAgentQr()) setupRequired('Private QR login unavailable. Upgrade the SwitchBot CLI.');
  // [2] Only the dedicated private launcher can defer login until a user request.
  const credCheck = await checkCredentials();
  const canSignIn = privateQr && ['auth-not-configured', 'credentials-invalid'].includes(credCheck.errorKey);
  if (!credCheck.ok && !canSignIn) setupRequired(credCheck.message);

  // [3] Daemon needed? → auto-start if automation rules are active
  if (credCheck.ok) await checkDaemon();

  // [4] Hand off to switchbot mcp serve — the CLI owns the MCP tool surface
  try {
    const invocation = switchbotInvocation(['mcp', 'serve', ...(privateQr ? ['--local-auth', '--agent-qr'] : [])]);
    execFileSync(invocation.command, invocation.args, { stdio: 'inherit' });
  } catch (err) {
    process.stderr.write(
      `[switchbot-channel] switchbot mcp serve exited: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  }
}
