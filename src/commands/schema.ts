import { Command } from 'commander';
import { enumArg, stringArg } from '../utils/arg-parsers.js';
import { printJson } from '../utils/output.js';
import {
  getEffectiveCatalog,
  deriveSafetyTier,
  getCommandSafetyReason,
  type CommandSpec,
  type DeviceCatalogEntry,
  type SafetyTier,
} from '../devices/catalog.js';
import { RESOURCE_CATALOG, webhookInventoryNames, type ResourceCatalog, type WebhookEventSpec } from '../devices/resources.js';
import { loadCache } from '../devices/cache.js';

interface SchemaEntry {
  type: string;
  description: string;
  category: 'physical' | 'ir';
  aliases: string[];
  role: string | null;
  readOnly: boolean;
  commands: Array<{
    command: string;
    parameter: string;
    description: string;
    commandType: 'command' | 'customize';
    idempotent: boolean;
    safetyTier: SafetyTier;
    safetyReason?: string;
    exampleParams?: string[];
  }>;
  statusFields: string[];
}

interface CompactSchemaEntry {
  type: string;
  category: 'physical' | 'ir';
  role: string | null;
  readOnly: boolean;
  commands: Array<{
    command: string;
    parameter: string;
    commandType: 'command' | 'customize';
    idempotent: boolean;
    safetyTier: SafetyTier;
  }>;
  statusFields: string[];
}

function toSchemaEntry(e: DeviceCatalogEntry): SchemaEntry {
  return {
    type: e.type,
    description: e.description ?? '',
    category: e.category,
    aliases: e.aliases ?? [],
    role: e.role ?? null,
    readOnly: e.readOnly ?? false,
    commands: e.commands.map((c) => toSchemaCommand(c, e)),
    statusFields: e.statusFields ?? [],
  };
}

function toSchemaCommand(c: CommandSpec, entry: DeviceCatalogEntry) {
  const tier = deriveSafetyTier(c, entry);
  const reason = getCommandSafetyReason(c);
  return {
    command: c.command,
    parameter: c.parameter,
    description: c.description,
    commandType: (c.commandType ?? 'command') as 'command' | 'customize',
    idempotent: Boolean(c.idempotent),
    safetyTier: tier,
    ...(reason ? { safetyReason: reason } : {}),
    ...(c.exampleParams ? { exampleParams: c.exampleParams } : {}),
  };
}

function toCompactEntry(e: DeviceCatalogEntry): CompactSchemaEntry {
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
        commandType: (c.commandType ?? 'command') as 'command' | 'customize',
        idempotent: Boolean(c.idempotent),
        safetyTier: tier,
      };
    }),
    statusFields: e.statusFields ?? [],
  };
}

function projectFields<T extends Record<string, unknown>>(entry: T, fields: string[]): Partial<T> {
  const out: Partial<T> = {};
  for (const f of fields) {
    if (f in entry) (out as Record<string, unknown>)[f] = entry[f];
  }
  return out;
}

function resourcesForTypes(types: DeviceCatalogEntry[], nameFilters: Set<string>[]): ResourceCatalog {
  const { version, scenes, webhooks, keys } = RESOURCE_CATALOG;
  const eventsByName = new Map<string, WebhookEventSpec[]>();
  for (const event of webhooks.events) {
    for (const name of new Set(webhookInventoryNames(event))) {
      const matches = eventsByName.get(name) ?? [];
      matches.push(event);
      eventsByName.set(name, matches);
    }
  }
  const names = new Set<string>();
  const selectedEvents = new Set<WebhookEventSpec>();
  for (const entry of types) {
    const aliases = [entry.type.toLowerCase(), ...(entry.aliases ?? []).map(a => a.toLowerCase())];
    for (const name of aliases) names.add(name);
    const entryEvents = aliases.map(name => eventsByName.get(name) ?? []);
    // A spelling alias can fall back to the family's primary event. Aliases
    // for distinct models with their own events are resolved first above.
    const fallback = entryEvents.find(events => events.length > 0) ?? [];
    const allowedByFilter = nameFilters.map(filter => new Set(
      aliases.filter(name => filter.has(name)).flatMap(name => eventsByName.get(name) ?? fallback),
    ));
    for (const event of entryEvents.flat()) {
      if (allowedByFilter.every(allowed => allowed.has(event))) selectedEvents.add(event);
    }
  }
  return {
    version,
    scenes: { description: scenes.description, operations: [] },
    webhooks: {
      endpoints: [],
      events: webhooks.events.filter(event => selectedEvents.has(event)),
    },
    keys: keys.filter((key) => key.supportedDevices.some((name) => names.has(name.toLowerCase()))),
  };
}

function runSchemaExport(options: { type?: string; types?: string; role?: string; category?: string; compact?: boolean; used?: boolean; project?: string; capabilities?: boolean }): Promise<void> | void {
  const catalog = getEffectiveCatalog();
  let filtered = catalog;
  const nameFilters: Set<string>[] = [];

  if (options.type) {
    const q = options.type.toLowerCase();
    nameFilters.push(new Set([q]));
    filtered = filtered.filter((e) =>
      e.type.toLowerCase() === q ||
      (e.aliases ?? []).some((a) => a.toLowerCase() === q),
    );
  }
  if (options.types) {
    const set = new Set(options.types.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
    nameFilters.push(set);
    filtered = filtered.filter((e) =>
      set.has(e.type.toLowerCase()) ||
      (e.aliases ?? []).some((a) => set.has(a.toLowerCase())),
    );
  }
  if (options.role) {
    const q = options.role.toLowerCase();
    filtered = filtered.filter((e) => (e.role ?? 'other') === q);
  }
  if (options.category) {
    const q = options.category.toLowerCase();
    filtered = filtered.filter((e) => e.category === q);
  }
  if (options.used) {
    const cache = loadCache();
    if (cache) {
      const usedTypes = new Set(
        Object.values(cache.devices).map((d) => d.type.toLowerCase()),
      );
      nameFilters.push(usedTypes);
      filtered = filtered.filter((e) =>
        usedTypes.has(e.type.toLowerCase()) ||
        (e.aliases ?? []).some((a) => usedTypes.has(a.toLowerCase())),
      );
    } else {
      filtered = [];
    }
  }

  const mapped = options.compact
    ? filtered.map(toCompactEntry)
    : filtered.map(toSchemaEntry);

  const projected = options.project
    ? mapped.map((e) =>
        projectFields(e as unknown as Record<string, unknown>, options.project!.split(',').map((s) => s.trim()).filter(Boolean)),
      )
    : mapped;

  const finish = (finalTypes: Array<Record<string, unknown>>) => {
    const payload: Record<string, unknown> = {
      version: '2.0',
      types: finalTypes,
    };
    if (!options.compact) {
      payload.generatedAt = new Date().toISOString();
      payload.resources = filtered === catalog ? RESOURCE_CATALOG : resourcesForTypes(filtered, nameFilters);
      payload.cliAddedFields = [
        {
          field: 'fetchedAt',
          appliesTo: ['devices status', 'devices describe'],
          type: 'string (ISO-8601)',
          description:
            'CLI-synthesized timestamp indicating when this status response was fetched or served from the cache. Not part of the upstream SwitchBot API.',
        },
        {
          field: 'replayed',
          appliesTo: ['devices command (with --idempotency-key)'],
          type: 'boolean',
          description:
            'CLI-synthesized flag — true when the response was served from the idempotency cache instead of re-executing the command.',
        },
        {
          field: 'verification',
          appliesTo: ['devices command'],
          type: 'object',
          description:
            'CLI-synthesized receipt-acknowledgment metadata. For IR devices, verifiable:false signals that no device-side confirmation is possible.',
        },
        {
          field: 'hints',
          appliesTo: ['agent-bootstrap'],
          type: 'string[]',
          description:
            'CLI-synthesized advisory messages for the calling agent. Always emitted; empty array ([]) means no hints to report — never null and not a disabled-field signal.',
        },
      ];
    }
    printJson(payload);
  };

  const finalTypes = projected as Array<Record<string, unknown>>;
  if (options.capabilities) {
    return import('./capabilities.js').then(({ COMMAND_META }) => {
      const devicesMeta = Object.fromEntries(
        Object.entries(COMMAND_META).filter(([k]) => k.startsWith('devices ')),
      );
      finish(finalTypes.map((e) => ({ ...e, commandsMeta: devicesMeta })));
    });
  }

  finish(finalTypes);
}

export function registerSchemaCommand(program: Command): void {
  const ROLES = ['lighting', 'security', 'sensor', 'climate', 'media', 'cleaning', 'curtain', 'fan', 'power', 'hub', 'other'] as const;
  const CATEGORIES = ['physical', 'ir'] as const;

  // Export options are declared on the root `schema` command only, so that
  // `switchbot schema --type Bot` (the documented fallback form) parses the
  // same flags as `switchbot schema export --type Bot`. The subcommand picks
  // the values up via `cmd.optsWithGlobals()`. Declaring options on BOTH
  // parent and child causes commander v12 to route parsing to the parent and
  // leave the child's action with empty opts — don't go that route.
  const schema = program
    .command('schema')
    .description('Export the SwitchBot device catalog as structured JSON (for AI agent prompts / tooling)')
    .option('--type <type>', 'Restrict to a single device type (e.g. "Strip Light")', stringArg('--type'))
    .option('--types <csv>', 'Restrict to multiple device types (comma-separated)', stringArg('--types'))
    .option('--role <role>', 'Restrict to a functional role: lighting, security, sensor, climate, media, cleaning, curtain, fan, power, hub, other', enumArg('--role', ROLES))
    .option('--category <cat>', 'Restrict to "physical" or "ir"', enumArg('--category', CATEGORIES))
    .option('--compact', 'Drop descriptions/aliases/example params — emit ~60% smaller payload. Useful for agent prompts.')
    .option('--used', 'Restrict to device types present in the local devices cache (run "devices list" first)')
    .option('--project <csv>', 'Project per-type fields (e.g. --project type,commands,statusFields)', stringArg('--project'))
    .option('--capabilities', 'Annotate each device type with CLI command safety metadata (agentSafetyTier, mutating, consumesQuota)');

  schema.action(async (options: { type?: string; types?: string; role?: string; category?: string; compact?: boolean; used?: boolean; project?: string; capabilities?: boolean }) => {
    await runSchemaExport(options);
  });

  schema
    .command('export')
    .description('Print the catalog as structured JSON (one object per type)')
    .addHelpText('after', `
Output is always JSON (this command ignores --format). The output is a
catalog export — not a formal JSON Schema standard document — suitable for
pre-baking LLM prompts or regenerating docs when the catalog changes.
\`statusFields\` are advisory offline hints; actual live status can differ by
firmware and device variant.
When device types are filtered, resources include matching webhook events and
key types only. Use an unfiltered export for all events and account operations.

Size tips:
  --compact --used          List only cached device types, without descriptions.
  --project type,commands   Keep only type and commands on each device entry.
  --type S30 --compact      Inspect one type with minimum footprint.

Common top-level fields:
  schemaVersion             CLI schema version (stable for agent contracts)
  data.version              Catalog schema version
  data.types                Array of SchemaEntry (or CompactSchemaEntry with --compact)
  data.generatedAt          Time of export (omitted with --compact)

Examples:
  $ switchbot schema export > catalog.json
  $ switchbot schema export --compact --used | wc -c   # small prompt-ready payload
  $ switchbot schema export --type Bot | jq '.data.types[0].commands'
  $ switchbot schema export --types "Bot,Curtain,Color Bulb"
  $ switchbot schema export --role lighting | jq '[.data.types[].type]'
  $ switchbot schema export --role security --category physical
  $ switchbot schema export --project type,commands,statusFields
`)
    .action(async (_options: Record<string, unknown>, cmd: Command) => {
      // See comment above: options are declared on the parent, so the
      // subcommand reads them via optsWithGlobals() instead of the local opts.
      await runSchemaExport(cmd.optsWithGlobals() as { type?: string; types?: string; role?: string; category?: string; compact?: boolean; used?: boolean; project?: string; capabilities?: boolean });
    });
}
