import { Command, CommanderError } from 'commander';
import chalk from 'chalk';
import { emitJsonError, exitWithError, isJsonMode, printJson, UsageError } from './utils/output.js';
import { commandToJson, resolveTargetCommand } from './utils/help-json.js';
import { buildProgram } from './program-builder.js';
import { KeychainCredentialsUnavailableError, primeCredentials } from './credentials/prime.js';
import { CredentialChangePendingError, CredentialScopeChangedError, readCredentialScope } from './credentials/scope.js';
import { CredentialStateError } from './credentials/files.js';
import { getConfigPath } from './utils/flags.js';
import { getActiveProfile } from './lib/request-context.js';
import { agentLoginFlow, agentQrMode, cliSignInHint } from './install/auth-hint.js';

// Early initialization: check for --no-color flag or NO_COLOR env var and disable chalk.
// This must happen before any commands run so all chalk output is affected.
if (process.argv.includes('--no-color') || Boolean(process.env.NO_COLOR)) {
  chalk.level = 0;
}

const program = buildProgram();

// Offline and credential-repair commands must remain usable if a replacement
// keychain is locked; actual credential consumers still fail closed.
program.hook('preAction', async (_, command) => {
  // Repair must be able to run even if reading the revision itself fails.
  if (command.parent?.name() === 'cache' && command.name() === 'clear') return;
  if (command.name() === 'recover' && (command.parent?.name() === 'keychain' || command.parent?.name() === 'config')) return;
  try {
    const qr = command.parent?.name() === 'auth' && command.name() === 'qr';
    // Receipt-only commands still need a readable revision, not a keychain lookup.
    if (qr || (getConfigPath() && !(process.env.SWITCHBOT_TOKEN && process.env.SWITCHBOT_SECRET))) readCredentialScope();
    if (qr || command.name() === 'agent-bootstrap' ||
        (command.parent?.name() === 'auth' && command.name() === 'login' && command.opts().agent)) return;
    await primeCredentials(getActiveProfile() ?? 'default');
  } catch (error) {
    if (!(error instanceof KeychainCredentialsUnavailableError || error instanceof CredentialChangePendingError)) throw error;
  }
});

program.addHelpText('after', () => `
Credentials:
  ${agentQrMode() ? cliSignInHint('AUTH_REQUIRED') : `In a private terminal, use 'switchbot auth qr' to scan or click the SwitchBot sign-in link.
  For a user device task blocked by missing credentials in trusted private chat,
  run 'switchbot auth login --agent --json' and follow data.agentInstructions.
  For text-only chat use 'switchbot auth login --agent --format markdown' and copy the QR code block verbatim.
  Only open a browser on explicit request on the user's private computer.
  Alternatively set SWITCHBOT_TOKEN and SWITCHBOT_SECRET or use 'config set-token'.`}
  Use --config <path> to select an explicit credentials file.

Exit codes:
  0  success (including --dry-run intercept)
  1  runtime error (API error, network failure, missing credentials, etc.)
  2  usage error (bad flag, unknown subcommand, invalid argument, unknown device type)

Environment:
  SWITCHBOT_TOKEN          credential token (takes priority over config file)
  SWITCHBOT_SECRET         credential secret (takes priority over config file)
  NO_COLOR                 disable ANSI colors (auto-respected via chalk)

Examples:
  $ switchbot ${agentQrMode() ? agentLoginFlow.start.join(' ') : 'auth qr\n  $ switchbot config set-token <token> <secret>'}
  $ switchbot devices list
  $ switchbot devices list --json | jq '.data.deviceList[].deviceId'
  $ switchbot devices describe <deviceId>         # what commands does this device support?
  $ switchbot devices commands S30                # offline: supported commands, parameters, and status fields
  $ switchbot devices status <deviceId>           # live state: battery, position, temperature, …
  $ switchbot devices command <deviceId> turnOn
  $ switchbot devices command <deviceId> turnOn --dry-run
  $ switchbot scenes execute <sceneId> --verbose
  $ switchbot webhook setup https://your.host/hook
  $ switchbot status-sync start --openclaw-model home-agent

Discovery:
  Don't know a device ID / what it supports?
    switchbot devices list                         → find your deviceIds + types
    switchbot devices describe <deviceId>          → live: metadata + supported commands
    switchbot devices status <deviceId>            → live: current values (battery, position, …)
    switchbot devices types                        → offline: list every known type
    switchbot devices commands <type>              → offline: commands + parameters + status fields for a type

Docs: https://github.com/OpenWonderLabs/SwitchBotAPI
`);

// Map commander usage errors (unknown option, missing argument, argParser
// InvalidArgumentError, etc.) to exit code 2. Commander's exitOverride is
// per-command: subcommand errors won't bubble to the root override, so walk
// every registered command and apply the same handler.
const usageExitHandler = (err: CommanderError): never => {
  throw err;
};

function applyExitOverride(cmd: Command): void {
  cmd.exitOverride(usageExitHandler);
  cmd.commands.forEach(applyExitOverride);
}
applyExitOverride(program);

// Enable "did you mean" suggestions across every subcommand, not just the root.
// Without this, `switchbot devices lst` fails without suggesting `list`.
function enableSuggestions(cmd: Command): void {
  cmd.showSuggestionAfterError(true);
  cmd.commands.forEach(enableSuggestions);
}
enableSuggestions(program);

// In JSON mode suppress the plain-text help output so we can emit structured JSON instead.
if (isJsonMode()) {
  program.configureOutput({ writeOut: () => {} });
}

try {
  await program.parseAsync();
} catch (err) {
  if (err instanceof UsageError) exitWithError(err.message);
  if (err instanceof CredentialStateError || err instanceof CredentialScopeChangedError ||
      err instanceof KeychainCredentialsUnavailableError) {
    exitWithError({ code: 1, kind: 'runtime', message: err.message });
  }
  // Subcommand-level CommanderErrors (e.g. InvalidArgumentError from an
  // argParser on a subcommand option) don't always hit the root exitOverride.
  // Mirror the root mapping so all usage errors surface as exit 2.
  if (err instanceof CommanderError) {
    if (err.code === 'commander.helpDisplayed') {
      const helpRequested = process.argv.includes('--help') || process.argv.includes('-h') || process.argv.includes('help');
      if (helpRequested) {
        if (isJsonMode()) {
          const target = resolveTargetCommand(program, process.argv.slice(2));
          printJson(commandToJson(target, { includeIdentity: target === program }));
        }
        process.exit(0);
      }
      if (isJsonMode()) {
        const target = resolveTargetCommand(program, process.argv.slice(2));
        const subNames = target.commands.map((c: Command) => c.name()).join(', ');
        const usefulMessage = subNames
          ? `${target.name()}: a subcommand is required. Available: ${subNames}`
          : err.message;
        emitJsonError({ code: 2, kind: 'usage', message: usefulMessage });
      }
      process.exit(2);
    }
    if (err.code === 'commander.version') {
      process.exit(0);
    }
    if (isJsonMode()) {
      const errorMessage = err.code === 'commander.help'
        ? (() => {
            const target = resolveTargetCommand(program, process.argv.slice(2));
            const subNames = target.commands.map((c: Command) => c.name()).join(', ');
            return subNames
              ? `${target.name()}: a subcommand is required. Available: ${subNames}`
              : err.message;
          })()
        : err.message;
      emitJsonError({ code: 2, kind: 'usage', message: errorMessage });
    }
    process.exit(2);
  }
  throw err;
}
