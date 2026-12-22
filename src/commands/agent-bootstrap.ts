import { Command } from 'commander';
import { agentLoginFlow, agentQrMode, cliSignInHint } from '../install/auth-hint.js';
import { printJson, exitWithError } from '../utils/output.js';
import { loadCache } from '../devices/cache.js';
import {
  getEffectiveCatalog,
  deriveSafetyTier,
  CATALOG_SCHEMA_VERSION,
} from '../devices/catalog.js';
import { readCredentialScope } from '../credentials/scope.js';
import { readConfigForUpdate } from '../credentials/files.js';
import { controlBackgroundScan, redisplayModes } from '../auth/background-scan-login.js';
import { readProfileMeta } from '../config.js';
import { todayUsage, DAILY_QUOTA } from '../utils/quota.js';
import { ALL_STRATEGIES } from '../utils/name-resolver.js';
import { IDENTITY } from './identity.js';
import {
  resolvePolicyPath,
  loadPolicyFile,
  PolicyFileNotFoundError,
  PolicyYamlParseError,
} from '../policy/load.js';
import { validateLoadedPolicy } from '../policy/validate.js';
import { selectCredentialStore, CredentialBackendName } from '../credentials/keychain.js';
import { VERSION as pkgVersion } from '../version.js';

/**
 * Schema version of the agent-bootstrap payload. Must stay in lockstep
 * with the catalog schema — bootstrap consumers (AI agents) reason about
 * catalog-derived fields (safetyTier, destructive flag), so a drift
 * between the two would silently break their assumptions. `doctor`
 * fails the `catalog-schema` check when these differ.
 */
export const AGENT_BOOTSTRAP_SCHEMA_VERSION = CATALOG_SCHEMA_VERSION;

const SAFETY_TIERS = {
  read: 'Does not mutate device state. Live reads can consume API quota.',
  action: 'Mutates state. Check the command before acting; a repeat may have additional effects.',
  destructive: 'High-impact or hard to reverse (unlock, deleteImage). Requires explicit authorization.',
};

const QUICK_REFERENCE = {
  discovery: ['schema export --type <type>', 'schema export', 'devices list', 'devices describe <id>', 'devices status <id>'],
  action: ['devices command <id> <cmd>', 'devices command --name <q> <cmd>', 'scenes execute <id>'],
  safety: ['devices command <id> <cmd> --explain', '--dry-run devices command <id> <cmd>', 'plan review <id>'],
  observability: ['doctor --json', 'quota status', 'cache show', 'events mqtt-tail'],
  history: ['history range <id> --since 7d', 'history stats <id>'],
  meta: ['devices meta set <id> --alias <name>', 'devices meta list', 'devices meta get <id>'],
  policy: ['policy validate', 'policy new', 'policy migrate'],
  auth: ['auth login --agent --json', 'auth login --agent --format markdown', 'auth qr --no-wait --json', 'auth qr --status', 'auth qr --confirm <sessionId>',
    'auth qr --cancel <sessionId>', 'auth qr --show <sessionId> --ascii', 'auth qr --show <sessionId> --browser', 'auth qr --here',
    'auth keychain describe', 'auth keychain migrate', 'auth keychain get'],
};

interface PolicyStatus {
  present: boolean;
  valid: boolean | null;
  path: string;
  schemaVersion?: string;
  errorCount?: number;
}

function readPolicyStatus(): PolicyStatus {
  // Lightweight read — used by the bootstrap payload so agents know whether
  // a policy file exists and is healthy without shelling out to
  // `switchbot policy validate`. Parallel to `checkPolicy` in doctor but
  // returns a more compact shape (no first-error drill-down; agents who
  // want that run the dedicated command).
  const policyPath = resolvePolicyPath();
  try {
    const loaded = loadPolicyFile(policyPath);
    const result = validateLoadedPolicy(loaded);
    return {
      present: true,
      valid: result.valid,
      path: policyPath,
      schemaVersion: result.schemaVersion,
      errorCount: result.valid ? 0 : result.errors.length,
    };
  } catch (err) {
    if (err instanceof PolicyFileNotFoundError) {
      return { present: false, valid: null, path: policyPath };
    }
    if (err instanceof PolicyYamlParseError) {
      return { present: true, valid: false, path: policyPath, errorCount: 1 };
    }
    return { present: false, valid: null, path: policyPath };
  }
}

interface CredentialsBackend {
  name: CredentialBackendName;
  label: string;
  writable: boolean;
  verification?: 'not_checked';
}

async function readCredentialsBackend(): Promise<CredentialsBackend | undefined> {
  try {
    const store = await selectCredentialStore({ probeOnly: true });
    const desc = store.describe();
    // Discovery only located secret-tool. Do not search the user's keyring.
    if (store.name === 'secret-service') {
      return { name: store.name, label: 'Secret Service helper detected (service unverified)',
        writable: false, verification: 'not_checked' };
    }
    return { name: store.name, label: desc.backend, writable: desc.writable };
  } catch {
    return undefined;
  }
}

function localCredentialState(backend?: CredentialsBackend) {
  if (process.env.SWITCHBOT_TOKEN && process.env.SWITCHBOT_SECRET) return 'present';
  try {
    const scope = readCredentialScope();
    // Do not read native secrets for discovery. A valid fallback file is
    // still a local credential hint unless this account requires the keychain.
    if (!scope.explicit && (scope.requireKeychain || !backend)) return 'unknown';
    const { token, secret } = readConfigForUpdate(scope.file);
    if (token?.trim() && secret?.trim()) return 'present';
    if (!scope.explicit && backend?.name !== 'file') return 'unknown';
    return token !== undefined || secret !== undefined ? 'partial' : 'missing';
  } catch {
    return 'unknown';
  }
}

async function authSummary(backend?: CredentialsBackend) {
  const credentialState = localCredentialState(backend);
  const receipt = await controlBackgroundScan('status', undefined, false, true).catch(() => undefined);
  const qrSessionState = receipt?.state ?? 'unknown';
  const actions = { missing: 'start_private_qr', present: 'continue', partial: 'check_credentials', unknown: 'check_credentials' };
  let nextAction = actions[credentialState];
  if (receipt && 'owner' in receipt) nextAction = 'return_to_owner';
  else if (['waiting_scan', 'waiting_app', 'awaiting_confirmation', 'connecting'].includes(qrSessionState)) nextAction = 'check_session';
  // A completed login becomes "changed" after logout. Its receipt cannot
  // authorize a retry, but must not block a new task on a known empty store.
  else if (['unknown', 'verification_required', 'saved_unsynced'].includes(qrSessionState) ||
      (qrSessionState === 'changed' && credentialState !== 'missing')) nextAction = 'check_credentials';
  else if (receipt?.state === 'failed' && credentialState !== 'present') nextAction = receipt.recovery?.action ?? 'check_failure';
  const mode = agentQrMode();
  const modes = receipt?.state === 'waiting_scan' && 'sessionId' in receipt ? redisplayModes(receipt.sessionId) : [];
  return {
    credentialState, verification: 'not_checked', qrSessionState,
    preferredMethod: 'qr', presentation: mode === 'image' ? 'local_png' : mode ? 'terminal_or_text' : 'qr_with_optional_browser_link',
    requiresPrivateChat: true,
    agentCommand: agentLoginFlow.start, supportsRedisplay: modes.length > 0,
    redisplayModes: modes, requiresSaveConsent: true,
    ...(nextAction === 'start_private_qr' && {
      requiresDeviceRequest: true, requiresExplicitStart: false, browserCommand: agentLoginFlow.browserCommand,
      agentInstructions: mode ? cliSignInHint('AUTH_REQUIRED') : `${agentLoginFlow.deviceRequest} ${agentLoginFlow.delivery}`,
    }),
    nextAction,
  };
}

interface BootstrapOptions {
  compact?: boolean;
  sections?: string;
}

export function registerAgentBootstrapCommand(program: Command): void {
  program
    .command('agent-bootstrap')
    .description(
      'Print a compact, aggregate JSON snapshot for agent onboarding — combines identity, cached devices, catalog summary, quota usage, and profile in a single call. Offline-safe; does not hit the API.',
    )
    .option(
      '--compact',
      'Summarize only cached device types, omitting descriptions and detailed command metadata (target: <20 KB).',
    )
    .option(
      '--sections <csv>',
      'Comma-separated top-level sections to include (e.g. identity,devices,catalog). Omit for all sections.',
    )
    .addHelpText(
      'after',
      `
Output is always JSON (this command ignores --format). It is a one-shot
orientation document for an agent/LLM to understand what's available without
spending quota. It reads from local cache (devices + quota + profile) and the
bundled catalog — no network calls.

For fresher device state, have the agent follow up with:
  $ switchbot --no-cache devices list --json    # refreshes cache
  $ switchbot devices status <id> --json

Examples:
  $ switchbot agent-bootstrap --compact | wc -c   # fit in agent context window
  $ switchbot agent-bootstrap | jq '.data.devices | length'
  $ switchbot agent-bootstrap --compact | jq '.data.quickReference'
`,
    )
    .action(async (opts: BootstrapOptions) => {
      const compact = Boolean(opts.compact);
      const cache = loadCache();
      const usage = todayUsage();
      const meta = readProfileMeta(undefined);
      const credentialsBackend = await readCredentialsBackend();

      const cachedDevices = cache
        ? Object.entries(cache.devices).map(([id, d]) => ({
            deviceId: id,
            type: d.type,
            name: d.name,
            category: d.category,
            roomName: d.roomName ?? null,
          }))
        : [];

      const usedTypes = new Set(cachedDevices.map((d) => d.type.toLowerCase()));
      // Compact bootstrap only describes cached types; no cache is not a reason
      // to expand the whole catalog (or imply its devices are installed).
      const scope = compact || usedTypes.size > 0 ? 'used' : 'all';
      const relevantCatalog = scope === 'all'
        ? getEffectiveCatalog()
        : usedTypes.size === 0 ? [] : getEffectiveCatalog().filter(
          (e) => usedTypes.has(e.type.toLowerCase()) ||
            (e.aliases ?? []).some((a) => usedTypes.has(a.toLowerCase())),
        );

      const catalogTypes = relevantCatalog.map((e) => {
        if (compact) {
          return {
            type: e.type,
            category: e.category,
            role: e.role ?? null,
            readOnly: e.readOnly ?? false,
            commands: e.commands.map((c) => c.command),
            statusFields: e.statusFields ?? [],
          };
        }
        return {
          type: e.type,
          category: e.category,
          role: e.role ?? null,
          readOnly: e.readOnly ?? false,
          commands: e.commands.map((c) => {
            const tier = deriveSafetyTier(c, e);
            return {
              command: c.command,
              parameter: c.parameter,
              safetyTier: tier,
              idempotent: Boolean(c.idempotent),
            };
          }),
          statusFields: e.statusFields ?? [],
        };
      });

      const auth = await authSummary(credentialsBackend);
      const payload: Record<string, unknown> = {
        schemaVersion: AGENT_BOOTSTRAP_SCHEMA_VERSION,
        generatedAt: new Date().toISOString(),
        cliVersion: pkgVersion,
        identity: IDENTITY,
        quickReference: {
          ...QUICK_REFERENCE,
          auth: QUICK_REFERENCE.auth.filter(command => !command.includes('--show ') ||
            auth.redisplayModes.some(mode => command.endsWith('--' + mode))),
        },
        safetyTiers: SAFETY_TIERS,
        nameStrategies: [...ALL_STRATEGIES],
        profile: meta
          ? {
              label: meta.label ?? null,
              description: meta.description ?? null,
              dailyCap: meta.limits?.dailyCap ?? null,
              defaultFlags: meta.defaults?.flags ?? null,
            }
          : null,
        quota: {
          date: usage.date,
          total: usage.total,
          remaining: usage.remaining,
          dailyLimit: DAILY_QUOTA,
        },
        policyStatus: readPolicyStatus(),
        credentialsBackend: credentialsBackend ?? { name: 'file', label: 'File fallback (backend unverified)', writable: false, verification: 'not_checked' },
        auth,
        devices: cachedDevices,
        catalog: {
          scope,
          types: catalogTypes,
        },
        // hints: empty array means no hints to report; always emitted, never null.
        // An empty array signals "nothing to act on" — agents should not treat
        // it as a disabled or missing field.
        hints: cachedDevices.length === 0
          ? [auth.nextAction === 'start_private_qr'
              ? 'No cached devices. For a requested device task, follow data.auth.agentInstructions before refreshing.'
              : 'No cached devices. Run `switchbot devices list` to refresh the cache, or `switchbot schema export` for the full offline catalog.']
          : [],
      };

      const VALID_SECTIONS = new Set([
        'schemaVersion', 'generatedAt', 'cliVersion', 'identity', 'quickReference',
        'safetyTiers', 'nameStrategies', 'profile', 'quota', 'policyStatus',
        'credentialsBackend', 'auth', 'devices', 'catalog', 'hints',
      ]);

      let finalPayload: Record<string, unknown> = payload as Record<string, unknown>;
      if (opts.sections) {
        const requested = opts.sections.split(',').map((s) => s.trim()).filter(Boolean);
        const unknown = requested.filter((s) => !VALID_SECTIONS.has(s));
        if (unknown.length > 0) {
          exitWithError({
            code: 2,
            kind: 'usage',
            message: `Unknown section(s): ${unknown.join(', ')}. Valid sections: ${[...VALID_SECTIONS].join(', ')}.`,
          });
        }
        finalPayload = Object.fromEntries(
          Object.entries(finalPayload).filter(([k]) => requested.includes(k)),
        );
      }
      printJson(finalPayload);
    });
}
