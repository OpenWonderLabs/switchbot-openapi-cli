import type { AxiosInstance } from 'axios';
import { createClient, ApiError } from '../api/client.js';
import { idempotencyCache, fingerprintIdempotencyKey } from './idempotency.js';
import {
  findExactCatalogEntry,
  suggestedActions,
  getEffectiveCatalog,
  deriveSafetyTier,
  getCommandSafetyReason,
  type DeviceCatalogEntry,
  type CommandSpec,
} from '../devices/catalog.js';
import { isWeatherStationTextCommand } from '../devices/param-validator.js';
import {
  getCachedDevice,
  updateCacheFromDeviceList,
  loadCache,
  isListCacheFresh,
  getCachedStatus,
  setCachedStatus,
  type CachedDevice,
  type CurtainInventoryFields,
} from '../devices/cache.js';
import { getCacheMode } from '../utils/flags.js';
import { writeAudit } from '../utils/audit.js';
import { isDryRun } from '../utils/flags.js';
import { getActiveProfile } from '../lib/request-context.js';
import { assertCredentialScope, readCredentialScope } from '../credentials/scope.js';

export interface Device extends CurtainInventoryFields {
  deviceId: string;
  deviceName: string;
  deviceType?: string;
  enableCloudService?: boolean;
  hubDeviceId?: string | null;
  lockDeviceId?: string | null;
  roomID?: string | null;
  roomName?: string | null;
  familyName?: string | null;
  controlType?: string | null;
  keyList?: unknown;
}

export interface InfraredDevice {
  deviceId: string;
  deviceName: string;
  remoteType: string;
  hubDeviceId?: string | null;
  controlType?: string | null;
}

export interface DeviceListBody {
  deviceList: Device[];
  infraredRemoteList: InfraredDevice[];
}

export interface DescribeCapabilities {
  role: string | null;
  readOnly: boolean;
  commands: CommandSpec[];
  statusFields: string[];
  liveStatus?: Record<string, unknown>;
}

export interface DescribeResult {
  device: Device | InfraredDevice;
  isPhysical: boolean;
  typeName: string;
  typeSource: 'deviceType' | 'controlType' | 'remoteType';
  controlType: string | null;
  catalog: DeviceCatalogEntry | null;
  capabilities: DescribeCapabilities | { liveStatus: Record<string, unknown> } | null;
  source: 'catalog' | 'live' | 'catalog+live' | 'none';
  suggestedActions: ReturnType<typeof suggestedActions>;
  catalogNote?: string;
  warnings?: string[];
  /** For IR remotes: the family/room inherited from their bound Hub. Undefined for physical devices. */
  inheritedLocation?: { family?: string; room?: string; roomID?: string };
}

export class DeviceNotFoundError extends Error {
  constructor(public readonly deviceId: string) {
    super(`No device with id "${deviceId}" found on this account.`);
    this.name = 'DeviceNotFoundError';
  }
}

export class CommandValidationError extends Error {
  constructor(
    message: string,
    public readonly kind: 'read-only-device' | 'unknown-command' | 'unknown-device-type' | 'invalid-command-type' | 'unexpected-parameter' | 'missing-parameter',
    public readonly hint?: string
  ) {
    super(message);
    this.name = 'CommandValidationError';
  }
}

function hasDanglingHubReference(
  device: Device | InfraredDevice,
  isPhysical: boolean,
  deviceList: Device[],
): boolean {
  if (!isPhysical) return false;
  const hubDeviceId = device.hubDeviceId;
  if (!hubDeviceId || hubDeviceId === '000000000000' || hubDeviceId === device.deviceId) return false;
  return !deviceList.some((d) => d.deviceId === hubDeviceId);
}

function describeCatalogNote(
  deviceId: string,
  typeName: string,
  isPhysical: boolean,
): string {
  if (isPhysical) {
    const label = typeName || 'this device type';
    return `No built-in catalog entry for ${label}; raw device metadata is shown. Try \`switchbot devices status ${deviceId}\` for live raw status.`;
  }
  const label = typeName || 'this IR remote type';
  return `No built-in catalog entry for ${label}; raw device metadata is shown. Use \`switchbot devices command ${deviceId} "<buttonName>" --type customize\` for custom IR buttons.`;
}

/** Fetch the full device + IR remote inventory and refresh the local cache. */
export async function fetchDeviceList(
  client?: AxiosInstance,
  options: { bypassCache?: boolean } = {},
): Promise<DeviceListBody> {
  return (await readDeviceList(client, options)).body;
}

async function readDeviceList(
  client?: AxiosInstance,
  options: { bypassCache?: boolean } = {},
): Promise<{ body: DeviceListBody; fromCache: boolean }> {
  const scope = readCredentialScope();
  // TTL-gated read: when the on-disk cache is younger than the configured
  // list TTL, skip the API call and synthesize a DeviceListBody from the
  // metadata cache.
  const mode = getCacheMode();
  if (!options.bypassCache && mode.listTtlMs > 0 && isListCacheFresh(mode.listTtlMs)) {
    const cached = loadCache();
    // Older snapshots omitted Curtain details and could not record whether
    // Keypad or Lock Vision key lists were present.
    if (cached && (cached.inventoryComplete ??
        !Object.values(cached.devices).some(d => d.category === 'physical' && /^(curtain|keypad|lock vision)/i.test(d.type)))) {
      const deviceList: Device[] = [];
      const infraredRemoteList: InfraredDevice[] = [];
      for (const [deviceId, entry] of Object.entries(cached.devices)) {
        if (entry.category === 'physical') {
          const cachedDeviceType =
            entry.typeSource === 'deviceType'
              ? entry.type
              : entry.typeSource === undefined && entry.type !== entry.controlType
                ? entry.type
                : undefined;
          deviceList.push({
            deviceId,
            deviceName: entry.name,
            ...(cachedDeviceType && cachedDeviceType !== 'Unknown Device' ? { deviceType: cachedDeviceType } : {}),
            ...(entry.enableCloudService !== undefined ? { enableCloudService: entry.enableCloudService } : {}),
            ...(entry.hubDeviceId !== undefined ? { hubDeviceId: entry.hubDeviceId } : {}),
            ...(entry.lockDeviceId !== undefined ? { lockDeviceId: entry.lockDeviceId } : {}),
            roomID: entry.roomID,
            roomName: entry.roomName,
            familyName: entry.familyName,
            controlType: entry.controlType,
            ...(entry.curtainDevicesIds !== undefined ? { curtainDevicesIds: entry.curtainDevicesIds } : {}),
            ...(entry.calibrate !== undefined ? { calibrate: entry.calibrate } : {}),
            ...(entry.group !== undefined ? { group: entry.group } : {}),
            ...(entry.master !== undefined ? { master: entry.master } : {}),
            ...(entry.openDirection !== undefined ? { openDirection: entry.openDirection } : {}),
          });
        } else {
          infraredRemoteList.push({
            deviceId,
            deviceName: entry.name,
            remoteType: entry.type,
            ...(entry.hubDeviceId !== undefined ? { hubDeviceId: entry.hubDeviceId } : {}),
            controlType: entry.controlType,
          });
        }
      }
      assertCredentialScope(scope);
      return { body: { deviceList, infraredRemoteList }, fromCache: true };
    }
  }
  const c = client ?? createClient();
  const res = await c.get<{ body: DeviceListBody }>('/v1.1/devices');
  assertCredentialScope(scope);
  updateCacheFromDeviceList(res.data.body, scope);
  return { body: res.data.body, fromCache: false };
}

/** Fetch live status for a single physical device. IR remotes have no status channel. */
export async function fetchDeviceStatus(
  deviceId: string,
  client?: AxiosInstance
): Promise<Record<string, unknown>> {
  const scope = readCredentialScope();
  const mode = getCacheMode();
  if (mode.statusTtlMs > 0) {
    const cached = getCachedStatus(deviceId, mode.statusTtlMs);
    if (cached) {
      assertCredentialScope(scope);
      return cached;
    }
  }
  const c = client ?? createClient();
  const res = await c.get<{ body: Record<string, unknown> }>(
    `/v1.1/devices/${deviceId}/status`
  );
  assertCredentialScope(scope);
  if (mode.statusTtlMs > 0) {
    setCachedStatus(deviceId, res.data.body, new Date(), mode.statusTtlMs, scope);
  }
  return res.data.body;
}

export const DEVICE_DIARY_MAX_WINDOW_MS = 31 * 24 * 60 * 60 * 1000;

export class DeviceDiaryValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeviceDiaryValidationError';
  }
}

export function validateDeviceDiaryWindow(startTimestamp: number, endTimestamp: number): void {
  if (!Number.isSafeInteger(startTimestamp) || !Number.isSafeInteger(endTimestamp)) {
    throw new DeviceDiaryValidationError('Diary timestamps must be integer milliseconds.');
  }
  if (startTimestamp < 0 || endTimestamp < 0) {
    throw new DeviceDiaryValidationError('Diary timestamps must be non-negative.');
  }
  if (startTimestamp >= endTimestamp) {
    throw new DeviceDiaryValidationError('Diary --start must be earlier than --end.');
  }
  if (endTimestamp - startTimestamp > DEVICE_DIARY_MAX_WINDOW_MS) {
    throw new DeviceDiaryValidationError('Diary time range must not exceed 31 days.');
  }
}

export async function fetchDeviceDiary(
  deviceId: string,
  startTimestamp: number,
  endTimestamp: number,
  client?: AxiosInstance,
): Promise<unknown> {
  validateDeviceDiaryWindow(startTimestamp, endTimestamp);
  const c = client ?? createClient();
  const res = await c.get<{ body: unknown }>(
    `/v1.1/devices/${encodeURIComponent(deviceId)}/diary`,
    { params: { startTimestamp, endTimestamp } },
  );
  return res.data.body;
}

/**
 * Execute a command on a device. `parameter` is the fully-parsed value already
 * (JSON-object when applicable), not a raw CLI string — callers should parse
 * upstream if needed.
 */
export async function executeCommand(
  deviceId: string,
  cmd: string,
  parameter: unknown,
  commandType: 'command' | 'customize',
  client?: AxiosInstance,
  options?: { idempotencyKey?: string; planId?: string }
): Promise<unknown> {
  const c = client ?? createClient();
  const body = {
    command: cmd,
    parameter: parameter ?? 'default',
    commandType,
  };
  const baseAudit = {
    t: new Date().toISOString(),
    kind: 'command' as const,
    deviceId,
    command: cmd,
    parameter,
    commandType,
    dryRun: isDryRun(),
    ...(options?.idempotencyKey ? { idempotencyKeyFingerprint: fingerprintIdempotencyKey(options.idempotencyKey) } : {}),
    ...(options?.planId ? { planId: options.planId } : {}),
  };

  // Wrap in idempotency cache if key is provided
  const execute = async () => {
    try {
      const res = await c.post<{ body: unknown }>(
        `/v1.1/devices/${deviceId}/commands`,
        body
      );
      writeAudit({ ...baseAudit, result: 'ok' });
      return res.data.body;
    } catch (err) {
      // Dry-run intercepts throw DryRunSignal — still log the intent.
      if (err instanceof Error && err.name === 'DryRunSignal') {
        writeAudit({ ...baseAudit, result: 'dry-run' });
      } else {
        const statusCode = err instanceof ApiError ? err.code : undefined;
        writeAudit({
          ...baseAudit,
          result: 'error',
          error: err instanceof Error ? err.message : String(err),
          ...(statusCode !== undefined ? { statusCode } : {}),
        });
      }
      throw err;
    }
  };

  const { result, replayed } = await idempotencyCache.run<unknown>(
    options?.idempotencyKey,
    execute,
    { deviceId, command: cmd, commandType, parameter: body.parameter },
    getActiveProfile() ?? 'default',
  );
  if (!replayed) return result;
  writeAudit({
    ...baseAudit,
    t: new Date().toISOString(),
    result: 'ok',
    replayed: true,
  });
  // Cached hit — attach replayed marker without mutating the original.
  if (result && typeof result === 'object') {
    return { ...(result as Record<string, unknown>), replayed: true };
  }
  return { value: result, replayed: true };
}

type CommandValidationResult =
  | { ok: true; normalized?: string; caseNormalizedFrom?: string; idempotent?: boolean }
  | { ok: false; error: CommandValidationError };

/**
 * Validate a command against the locally-cached device → catalog mapping.
 * Returns `{ ok: true }` when validation passes or is skipped (unknown device,
 * custom IR button, etc.). On a case-only mismatch the canonical command name
 * is returned via `normalized` along with a `caseNormalizedFrom` field so the
 * caller can emit a warning and continue with the canonical name.
 * Returns `{ ok: false, error }` only when the caller should refuse the call.
 */
export function validateCommand(
  deviceId: string,
  cmd: string,
  parameter: string | undefined,
  commandType: string
): CommandValidationResult {
  const cached = getCachedDevice(deviceId);
  if (!cached) return { ok: true };
  return validateCommandForDevice(deviceId, cached, cmd, parameter, commandType);
}

/** Validate a command against an explicit inventory entry without touching the cache. */
export function validateCommandForDevice(
  deviceId: string,
  cached: CachedDevice,
  cmd: string,
  parameter: string | undefined,
  commandType: string,
): CommandValidationResult {
  const match = findExactCatalogEntry(cached.type, undefined, cached.category);
  if (commandType === 'customize' && !match?.readOnly) {
    if (cached.category === 'ir') return { ok: true };
    return {
      ok: false,
      error: new CommandValidationError(
        `Custom commands are only supported for infrared remotes; ${cached.name} is a physical device.`,
        'invalid-command-type',
        'Use the built-in command type for this device.',
      ),
    };
  }

  if (!match) {
    return {
      ok: false,
      error: new CommandValidationError(
        `Cannot validate built-in commands for ${cached.name} (${cached.type}) because no exact catalog entry exists.`,
        'unknown-device-type',
        cached.category === 'ir'
          ? 'For a user-defined IR button, use the customize command type.'
          : 'Refresh the device list after upgrading the CLI, or use the documented command type for this device.',
      ),
    };
  }

  const builtinCommands = match.commands.filter((c) => c.commandType !== 'customize');
  if (match.readOnly || builtinCommands.length === 0) {
    return {
      ok: false,
      error: new CommandValidationError(
        match.role === 'sensor'
          ? `${cached.name} (${cached.type}) is a read-only sensor — it has no control commands.`
          : `${cached.name} (${cached.type}) does not allow this command in the effective catalog.`,
        'read-only-device',
        match.category === 'ir'
          ? `Use 'switchbot catalog show "${cached.type}"' to inspect this remote's catalog entry.`
          : `Use 'switchbot devices status ${deviceId}' to read this device instead.`,
      ),
    };
  }

  let spec = builtinCommands.find((c) => c.command === cmd);
  let caseNormalizedFrom: string | undefined;
  let normalizedCmd = cmd;

  if (!spec) {
    const unique = [...new Set(builtinCommands.map((c) => c.command))];
    const caseMatch = unique.find((c) => c.toLowerCase() === cmd.toLowerCase());
    if (caseMatch) {
      // Case-only mismatch: normalize and continue.
      caseNormalizedFrom = cmd;
      normalizedCmd = caseMatch;
      spec = builtinCommands.find((c) => c.command === caseMatch);
    } else {
      const hint = `Supported commands: ${unique.join(', ')}`;
      return {
        ok: false,
        error: new CommandValidationError(
          `"${cmd}" is not a supported command for ${cached.name} (${cached.type}).`,
          'unknown-command',
          hint
        ),
      };
    }
  }

  if (!spec) return { ok: true, normalized: normalizedCmd, caseNormalizedFrom };

  const noParamExpected = spec.parameter === '—';
  if (noParamExpected && parameter !== undefined && parameter !== 'default') {
    return {
      ok: false,
      error: new CommandValidationError(
        `"${normalizedCmd}" takes no parameter, but one was provided: "${parameter}".`,
        'unexpected-parameter',
        `Try: switchbot devices command ${deviceId} ${normalizedCmd}`
      ),
    };
  }

  // OpenAPI uses "default" for commands without parameters. WeatherStation
  // text commands also accept that literal as user-provided text.
  const paramRequired = !noParamExpected && spec.parameter !== 'default';
  const defaultPlaceholder = parameter === 'default' && !isWeatherStationTextCommand(match.type, normalizedCmd);
  if (paramRequired && (parameter === undefined || defaultPlaceholder)) {
    const example = (spec as { exampleParams?: string[] }).exampleParams?.[0];
    return {
      ok: false,
      error: new CommandValidationError(
        `"${normalizedCmd}" requires a parameter (${spec.parameter}).`,
        'missing-parameter',
        example
          ? `Example: switchbot devices command <deviceId> ${normalizedCmd} "${example}"`
          : `See: switchbot devices commands ${cached.type}`,
      ),
    };
  }

  return { ok: true, normalized: normalizedCmd, caseNormalizedFrom, idempotent: spec.idempotent };
}

/**
 * Inspect catalog annotations to decide whether a command is destructive,
 * i.e. has hard-to-reverse real-world effects and should require an explicit
 * confirmation from an agent / operator before execution. Customize commands
 * are considered non-destructive here — they're user-defined IR buttons
 * whose behavior the catalog can't know about.
 */
export function isDestructiveCommand(
  deviceType: string | undefined,
  cmd: string,
  commandType: string
): boolean {
  if (commandType === 'customize') return false;
  if (!deviceType) return false;
  const match = findExactCatalogEntry(deviceType);
  if (!match) return false;
  const spec = match.commands.find((c) => c.command === cmd);
  if (!spec) return false;
  return deriveSafetyTier(spec, match) === 'destructive';
}

/** Return the safetyReason for a command, or null if not destructive / not found. */
export function getDestructiveReason(
  deviceType: string | undefined,
  cmd: string,
  commandType: string
): string | null {
  if (commandType === 'customize') return null;
  if (!deviceType) return null;
  const match = findExactCatalogEntry(deviceType);
  if (!match) return null;
  const spec = match.commands.find((c) => c.command === cmd);
  return spec ? getCommandSafetyReason(spec) : null;
}

/**
 * Describe a device by id: metadata + catalog entry (if known) +
 * optional live status. Throws `DeviceNotFoundError` when the id is unknown.
 */
export async function describeDevice(
  deviceId: string,
  options: { live?: boolean } = {},
  client?: AxiosInstance
): Promise<DescribeResult> {
  const { body, fromCache } = await readDeviceList(client);
  let { deviceList, infraredRemoteList } = body;

  let physical = deviceList.find((d) => d.deviceId === deviceId);
  let ir = infraredRemoteList.find((d) => d.deviceId === deviceId);

  if (!physical && !ir && fromCache) {
    ({ deviceList, infraredRemoteList } = await fetchDeviceList(client, { bypassCache: true }));
    physical = deviceList.find((d) => d.deviceId === deviceId);
    ir = infraredRemoteList.find((d) => d.deviceId === deviceId);
  }

  if (!physical && !ir) throw new DeviceNotFoundError(deviceId);

  let typeName: string;
  let typeSource: DescribeResult['typeSource'];
  if (physical) {
    if (physical.deviceType) {
      typeName = physical.deviceType;
      typeSource = 'deviceType';
    } else if (physical.controlType) {
      typeName = physical.controlType;
      typeSource = 'controlType';
    } else {
      typeName = 'Unknown Device';
      typeSource = 'deviceType';
    }
  } else {
    typeName = ir!.remoteType;
    typeSource = 'remoteType';
  }
  const catalogEntry = findExactCatalogEntry(typeName, undefined, physical ? 'physical' : 'ir') ?? null;

  let liveStatus: Record<string, unknown> | undefined;
  if (options.live && physical) {
    try {
      liveStatus = await fetchDeviceStatus(deviceId, client);
    } catch (err) {
      liveStatus = { error: err instanceof Error ? err.message : String(err) };
    }
  }

  const source: 'catalog' | 'live' | 'catalog+live' | 'none' = catalogEntry
    ? liveStatus
      ? 'catalog+live'
      : 'catalog'
    : liveStatus
      ? 'live'
      : 'none';

  const capabilities: DescribeResult['capabilities'] = catalogEntry
    ? {
        role: catalogEntry.role ?? null,
        readOnly: catalogEntry.readOnly ?? false,
        commands: catalogEntry.commands.map((c) => {
          const tier = deriveSafetyTier(c, catalogEntry);
          const reason = getCommandSafetyReason(c);
          return {
            ...c,
            safetyTier: tier,
            ...(reason ? { safetyReason: reason } : {}),
          };
        }),
        statusFields: catalogEntry.statusFields ?? [],
        ...(liveStatus !== undefined ? { liveStatus } : {}),
      }
    : liveStatus !== undefined
      ? { liveStatus }
      : null;

  const warnings: string[] = [];
  const selectedDevice = (physical ?? ir) as Device | InfraredDevice;
  if (hasDanglingHubReference(selectedDevice, Boolean(physical), deviceList)) {
    warnings.push(`hubDeviceId ${selectedDevice.hubDeviceId} is not present in the current inventory`);
  }

  return {
    device: selectedDevice,
    isPhysical: Boolean(physical),
    typeName,
    typeSource,
    controlType: physical?.controlType ?? ir?.controlType ?? null,
    catalog: catalogEntry,
    capabilities,
    source,
    suggestedActions: catalogEntry ? suggestedActions(catalogEntry) : [],
    ...(catalogEntry ? {} : { catalogNote: describeCatalogNote(deviceId, typeName, Boolean(physical)) }),
    ...(warnings.length > 0 ? { warnings } : {}),
    inheritedLocation: ir?.hubDeviceId ? buildHubLocationMap(deviceList).get(ir.hubDeviceId) : undefined,
  };
}

/** Build a map from hubDeviceId → room/family/roomID for IR-remote inheritance. */
export function buildHubLocationMap(
  deviceList: Device[]
): Map<string, { family?: string; room?: string; roomID?: string }> {
  const map = new Map<string, { family?: string; room?: string; roomID?: string }>();
  for (const d of deviceList) {
    if (!d.deviceId) continue;
    map.set(d.deviceId, {
      family: d.familyName ?? undefined,
      room: d.roomName ?? undefined,
      roomID: d.roomID ?? undefined,
    });
  }
  return map;
}

/**
 * Search the local catalog by type name / alias. Returns up to `limit`
 * entries whose type or alias contains the query (case-insensitive).
 * Intended for MCP's `search_catalog` tool — not for dispatching commands.
 */
export function searchCatalog(query: string, limit = 20): DeviceCatalogEntry[] {
  const catalog = getEffectiveCatalog();
  const q = query.trim().toLowerCase();
  if (!q) return catalog.slice(0, limit);

  const hits: DeviceCatalogEntry[] = [];
  for (const entry of catalog) {
    const haystack = [entry.type, ...(entry.aliases ?? [])].map((s) => s.toLowerCase());
    if (haystack.some((h) => h.includes(q))) {
      hits.push(entry);
      if (hits.length >= limit) break;
    }
  }
  return hits;
}

/** Shape expected by the MCP describe_device outputSchema. */
export interface McpDescribeShape {
  device: {
    deviceId: string;
    deviceName: string;
    deviceType?: string;
    enableCloudService?: boolean;
    hubDeviceId?: string | null;
    lockDeviceId?: string | null;
    roomID?: string | null;
    roomName?: string | null;
    familyName?: string;
    controlType?: string | null;
    remoteType?: string;
  };
  isPhysical: boolean;
  typeName: string;
  controlType: string | null;
  source: 'catalog' | 'live' | 'catalog+live' | 'none';
  capabilities: unknown;
  suggestedActions: Array<{ command: string; parameter?: string; description: string }>;
  catalogNote?: string;
  warnings?: string[];
  inheritedLocation?: { family?: string; room?: string };
}

/** Convert a DescribeResult to the shape validated by the MCP outputSchema. */
export function toMcpDescribeShape(r: DescribeResult): McpDescribeShape {
  const d = r.device as Device & Partial<InfraredDevice>;
  return {
    device: {
      deviceId: d.deviceId,
      deviceName: d.deviceName,
      ...(d.deviceType !== undefined ? { deviceType: d.deviceType } : {}),
      ...('enableCloudService' in d ? { enableCloudService: d.enableCloudService } : {}),
      ...(d.hubDeviceId !== undefined ? { hubDeviceId: d.hubDeviceId } : {}),
      ...(d.lockDeviceId !== undefined ? { lockDeviceId: d.lockDeviceId } : {}),
      ...(d.roomID !== undefined ? { roomID: d.roomID } : {}),
      ...(d.roomName !== undefined ? { roomName: d.roomName } : {}),
      ...(d.familyName != null ? { familyName: d.familyName } : {}),
      ...(d.controlType !== undefined ? { controlType: d.controlType } : {}),
      ...('remoteType' in d && d.remoteType !== undefined ? { remoteType: d.remoteType } : {}),
    },
    isPhysical: r.isPhysical,
    typeName: r.typeName,
    controlType: r.controlType,
    source: r.source,
    capabilities: r.capabilities,
    suggestedActions: r.suggestedActions,
    ...(r.catalogNote !== undefined ? { catalogNote: r.catalogNote } : {}),
    ...(r.warnings !== undefined ? { warnings: r.warnings } : {}),
    ...(r.inheritedLocation !== undefined
      ? { inheritedLocation: { family: r.inheritedLocation.family, room: r.inheritedLocation.room } }
      : {}),
  };
}

/** Shapes the device list body for the MCP list_devices outputSchema. */
export function toMcpDeviceListShape(d: Device): Record<string, unknown> {
  return {
    deviceId: d.deviceId,
    deviceName: d.deviceName,
    deviceType: d.deviceType,
    ...(d.enableCloudService !== undefined ? { enableCloudService: d.enableCloudService } : {}),
    ...(d.hubDeviceId !== undefined ? { hubDeviceId: d.hubDeviceId } : {}),
    ...(d.lockDeviceId !== undefined ? { lockDeviceId: d.lockDeviceId } : {}),
    roomID: d.roomID,
    roomName: d.roomName,
    ...(d.familyName != null ? { familyName: d.familyName } : {}),
    controlType: d.controlType,
  };
}

/** Shapes an infrared remote for the MCP list_devices outputSchema. */
export function toMcpIrDeviceShape(d: InfraredDevice): Record<string, unknown> {
  return {
    deviceId: d.deviceId,
    deviceName: d.deviceName,
    remoteType: d.remoteType,
    ...(d.hubDeviceId !== undefined ? { hubDeviceId: d.hubDeviceId } : {}),
    controlType: d.controlType,
  };
}
