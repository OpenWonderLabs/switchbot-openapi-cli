/**
 * Static catalog of SwitchBot device types, control commands and status fields.
 * Sourced from https://github.com/OpenWonderLabs/SwitchBotAPI — keep in sync
 * when the upstream API adds new device types.
 *
 * Field conventions:
 *   - CommandSpec.idempotent: repeat-safe — calling it N times ends in the
 *     same state as calling it once (turnOn, setBrightness 50). Agents can
 *     retry these freely. Counter-examples: toggle, press, volumeAdd.
 *   - CommandSpec.safetyTier: explicit action safety classification. See
 *     SafetyTier for the 5-tier enum. Built-in entries set this on the
 *     destructive tier; other tiers are derived (see deriveSafetyTier).
 *   - DeviceCatalogEntry.role: functional grouping for filter/search
 *     ("all lighting", "all security"). Does not affect API behavior.
 *   - DeviceCatalogEntry.readOnly: the device has no control commands; it
 *     can only be queried via 'devices status'.
 */

/**
 * Catalog shape version. Bump when any of the exported interfaces
 * (CommandSpec / DeviceCatalogEntry / SafetyTier) gain/lose/rename a
 * load-bearing field. The agent-bootstrap payload's schemaVersion must
 * stay pinned to this value; `doctor` fails the `catalog-schema` check
 * when they drift.
 */
export const CATALOG_SCHEMA_VERSION = '1.0';

/**
 * Safety classification for catalog commands.
 *
 *  - 'read'           —— Read-only query (status fetch). Reserved for v2.8+
 *                        `statusQueries` expansion; no command uses it today.
 *  - 'mutation'       —— Causes a state change but is reversible/idempotent
 *                        (turnOn/Off, setBrightness, setPosition).
 *  - 'ir-fire-forget' —— IR command (no reply/ack) or customize IR button.
 *                        Fire-and-forget; reversibility depends on device.
 *  - 'destructive'    —— Hard or unsafe to reverse; physical-world side effects
 *                        (unlock, garage open, deleteKey). Needs confirmation.
 *  - 'maintenance'    —— Factory reset / firmware update / deep calibrate.
 *                        Reserved; the SwitchBot API exposes no such endpoint
 *                        today, so no command uses it.
 */
export type SafetyTier =
  | 'read'
  | 'mutation'
  | 'ir-fire-forget'
  | 'destructive'
  | 'maintenance';

export interface CommandSpec {
  command: string;
  parameter: string;
  description: string;
  commandType?: 'command' | 'customize';
  idempotent?: boolean;
  /**
   * Explicit safety tier. When omitted, deriveSafetyTier() infers:
   *   commandType: 'customize' or entry.category === 'ir'  → 'ir-fire-forget'
   *   otherwise              → 'mutation'
   */
  safetyTier?: SafetyTier;
  /** One sentence explaining *why* this command needs caution — used in guard errors. */
  safetyReason?: string;
  exampleParams?: string[];
}

/** Coarse functional role — helpful for cross-type selection in agents. */
export type DeviceRole =
  | 'lighting'
  | 'climate'
  | 'security'
  | 'media'
  | 'sensor'
  | 'cleaning'
  | 'curtain'
  | 'fan'
  | 'power'
  | 'hub'
  | 'other';

export interface DeviceCatalogEntry {
  type: string;
  category: 'physical' | 'ir';
  description?: string;
  aliases?: string[];
  commands: CommandSpec[];
  statusFields?: string[];
  /**
   * P11: strongly-typed read-only queries powering the 'read' safety tier.
   * When omitted, deriveStatusQueries() produces equivalent entries from
   * `statusFields`. Use this to override descriptions or attach examples.
   */
  statusQueries?: ReadOnlyQuerySpec[];
  role?: DeviceRole;
  readOnly?: boolean;
}

/**
 * P11: a single read-only query against a device. `endpoint: 'status'` is
 * the normal /devices/{id}/status call; 'keys' reads lock keypad entries;
 * 'webhook' reads the server-side webhook event subscription. All three
 * are safe to call at any time — they never mutate state.
 */
export interface ReadOnlyQuerySpec {
  field: string;
  description: string;
  endpoint: 'status' | 'keys' | 'webhook';
  safetyTier: 'read';
  example?: unknown;
}

/**
 * Human-readable descriptions for common status fields. Populated from
 * the SwitchBot API v1.1 docs. Used by deriveStatusQueries() so every
 * query has a meaningful description even when the entry itself only
 * declares the field name.
 */
const STATUS_FIELD_DESCRIPTIONS: Record<string, string> = {
  power: 'Power state (on/off)',
  battery: 'Battery percentage (0-100)',
  version: 'Firmware version string',
  temperature: 'Ambient temperature (°C)',
  humidity: 'Ambient humidity (% RH)',
  CO2: 'CO2 concentration (ppm)',
  brightness: 'Current brightness (0-100)',
  color: 'Current RGB color (r:g:b)',
  colorTemperature: 'Color temperature in Kelvin',
  mode: 'Operating mode',
  deviceMode: 'Hardware mode (Bot-specific)',
  lockState: 'Lock state (locked/unlocked)',
  doorState: 'Door contact state (open/closed)',
  calibrate: 'Calibration status',
  moving: 'Motion in progress (boolean)',
  slidePosition: 'Slide position (0-100)',
  group: 'Multi-device group membership',
  direction: 'Tilt direction',
  voltage: 'Line voltage',
  electricCurrent: 'Instantaneous current draw',
  electricityOfDay: 'kWh consumed today',
  usedElectricity: 'Cumulative kWh',
  useTime: 'Total runtime (seconds)',
  weight: 'Load / weight reading',
  switchStatus: 'Relay state (integer encoded)',
  switch1Status: 'Channel 1 relay state',
  switch2Status: 'Channel 2 relay state',
  switch1Voltage: "Channel 1 line voltage",
  switch2Voltage: "Channel 2 line voltage",
  switch1ElectricCurrent: "Channel 1 instantaneous current draw",
  switch2ElectricCurrent: "Channel 2 instantaneous current draw",
  switch1Power: 'Channel 1 instantaneous power',
  switch2Power: 'Channel 2 instantaneous power',
  switch1UsedElectricity: "Channel 1 cumulative energy use",
  switch2UsedElectricity: "Channel 2 cumulative energy use",
  doorStatus: "Garage door position state",
  displayMode: "Art Frame display mode",
  imageUrl: "Current Art Frame image URL",
  latestImage: 'Latest image object; empty when unavailable, otherwise imageUrl and expireAt (Unix seconds)',
  waterBaseBattery: "Vacuum water-base battery percentage",
  drying: "Humidifier drying state",
  position: "Device position percentage",
  isStuck: "Device stuck state",
  workingStatus: 'Device working status (vacuum/purifier)',
  onlineStatus: 'Online / offline (string)',
  online: 'Online / offline (boolean or int)',
  taskType: 'Current task identifier',
  nightStatus: 'Night-mode status',
  oscillation: 'Horizontal oscillation on/off',
  verticalOscillation: 'Vertical oscillation on/off',
  chargingStatus: 'Charging (boolean)',
  fanSpeed: 'Current fan speed level',
  nebulizationEfficiency: 'Humidifier mist level',
  childLock: 'Child-lock engaged',
  sound: 'Beep / audio feedback enabled',
  lackWater: 'Water tank low (boolean)',
  filterElement: 'Filter life remaining',
  auto: 'Auto mode enabled',
  targetTemperature: 'Thermostat target temperature',
  moveDetected: 'Motion detected (boolean)',
  openState: 'Contact sensor open/closed',
  status: 'Device-specific status word',
  lightLevel: 'Ambient light level',
  detected: 'Presence detected (boolean)',
  hubDeviceId: 'Hub device identifier for hub-bound devices',
};

/**
 * P11: derive the read-only query list for an entry. If the entry has
 * explicit `statusQueries`, return them as-is; otherwise synthesize one
 * ReadOnlyQuerySpec per `statusFields` entry, all keyed to the `status`
 * endpoint. IR-category entries have no status channel so return [].
 */
export function deriveStatusQueries(entry: DeviceCatalogEntry): ReadOnlyQuerySpec[] {
  if (entry.statusQueries && entry.statusQueries.length > 0) return entry.statusQueries;
  if (entry.category === 'ir') return [];
  return statusFieldsWithDescriptions(entry.statusFields ?? [], {}).statusQueries;
}

function statusFieldsWithDescriptions(statusFields: string[], overrides: Record<string, string>) {
  const statusQueries = statusFields.map((field): ReadOnlyQuerySpec => ({
    field,
    description: overrides[field] ?? STATUS_FIELD_DESCRIPTIONS[field] ?? `${field} (see API docs)`,
    endpoint: 'status',
    safetyTier: 'read',
  }));
  return { statusFields, statusQueries };
}

// ---- Command fragments (reused across entries) -------------------------

const onOff: CommandSpec[] = [
  { command: 'turnOn', parameter: '—', description: 'Power on', idempotent: true },
  { command: 'turnOff', parameter: '—', description: 'Power off', idempotent: true },
];
const onOffToggle: CommandSpec[] = [
  ...onOff,
  { command: 'toggle', parameter: '—', description: 'Toggle power', idempotent: false },
];
const irPlayback: CommandSpec[] = [
  ...onOff,
  { command: 'setMute', parameter: '—', description: 'Toggle mute', idempotent: false },
  { command: 'FastForward', parameter: '—', description: 'Fast forward', idempotent: false },
  { command: 'Rewind', parameter: '—', description: 'Rewind', idempotent: false },
  { command: 'Next', parameter: '—', description: 'Next track', idempotent: false },
  { command: 'Previous', parameter: '—', description: 'Previous track', idempotent: false },
  { command: 'Pause', parameter: '—', description: 'Pause', idempotent: true },
  { command: 'Play', parameter: '—', description: 'Play', idempotent: true },
  { command: 'Stop', parameter: '—', description: 'Stop', idempotent: true },
];
const irVolume: CommandSpec[] = [
  { command: 'volumeAdd', parameter: '—', description: 'Volume up', idempotent: false },
  { command: 'volumeSub', parameter: '—', description: 'Volume down', idempotent: false },
];
const lightControls: CommandSpec[] = [
  { command: 'setBrightness', parameter: '1-100', description: 'Set brightness percentage', idempotent: true, exampleParams: ['50', '80'] },
  { command: 'setColor', parameter: 'R:G:B (0-255 each)', description: 'Set RGB color, e.g. "255:0:0"', idempotent: true, exampleParams: ['255:0:0', '255:255:255'] },
  { command: 'setColorTemperature', parameter: '2700-6500', description: 'Set color temperature (Kelvin)', idempotent: true, exampleParams: ['2700', '4000', '6500'] },
];
const rgbLightControls0To100: CommandSpec[] = [
  { command: 'setBrightness', parameter: '0-100', description: 'Set brightness percentage', idempotent: true, exampleParams: ['0', '50', '100'] },
  { command: 'setColor', parameter: 'R:G:B (0-255 each)', description: 'Set RGB color, e.g. "255:0:0"', idempotent: true, exampleParams: ['255:0:0', '255:255:255'] },
  { command: 'setColorTemperature', parameter: '2700-6500', description: 'Set color temperature (Kelvin)', idempotent: true, exampleParams: ['2700', '4000', '6500'] },
];
const rgbOnlyLightControls0To100: CommandSpec[] = [
  { command: 'setBrightness', parameter: '0-100', description: 'Set brightness percentage', idempotent: true, exampleParams: ['0', '50', '100'] },
  { command: 'setColor', parameter: 'R:G:B (0-255 each)', description: 'Set RGB color, e.g. "255:0:0"', idempotent: true, exampleParams: ['255:0:0', '255:255:255'] },
];
const lightEffect: CommandSpec = {
  command: 'setLightEffect',
  parameter: '{"effectId":0-25}',
  description: 'Set the preset lighting effect',
  idempotent: false,
  exampleParams: ['{"effectId":1}'],
};
const k11Commands: CommandSpec[] = [
  { command: 'startClean', parameter: '\'{"action":"sweep"|"mop","param":{"fanLevel":1-4,"times":1-2639999}}\'', description: 'Begin a cleaning session', idempotent: false, exampleParams: ['{"action":"sweep","param":{"fanLevel":2,"times":1}}'] },
  { command: 'pause', parameter: '—', description: 'Pause cleaning', idempotent: true },
  { command: 'dock', parameter: '—', description: 'Return to dock', idempotent: true },
  { command: 'setVolume', parameter: '0-100', description: 'Set voice volume', idempotent: true, exampleParams: ['0', '50', '100'] },
  { command: 'changeParam', parameter: '\'{"fanLevel":1-4,"waterLevel":1-2,"times":1-2639999}\'', description: 'Change parameters mid-run', idempotent: true, exampleParams: ['{"fanLevel":3,"waterLevel":1,"times":1}'] },
];
const artFrameCommands: CommandSpec[] = [
  { command: 'next', parameter: '—', description: 'Switch to the next image', idempotent: false },
  { command: 'previous', parameter: '—', description: 'Switch to the previous image', idempotent: false },
  {
    command: 'deleteImage', parameter: 'random | newest | oldest', description: 'Delete one non-displayed image from the album, including images not yet downloaded to the frame.',
    idempotent: false, safetyTier: 'destructive', safetyReason: 'Deleted images cannot be recovered.',
    exampleParams: ['random', 'newest', 'oldest'],
  },
  { command: 'uploadImage', parameter: '{"imageUrl":"..."} or {"imageBase64":"..."}', description: 'Upload a new image from exactly one URL or base64 image source.', idempotent: true, exampleParams: ['{"imageUrl":"https://example.com/art.jpg"}', '{"imageBase64":"data:image/jpeg;base64,..."}'] },
];

// On these metering plugs `power` is measured load, not the relay state.
const meteredPowerDescriptions = {
  switchStatus: 'Relay state: 0 off, 1 on',
  voltage: 'Line voltage in volts',
  power: 'Instantaneous power in watts',
  electricCurrent: 'Instantaneous current draw in mA',
  usedElectricity: 'Daily energy consumption in watt-minutes',
};
const meteredPlugDescriptions = {
  ...meteredPowerDescriptions,
  version: 'BLE and Wi-Fi firmware version',
  onlineStatus: 'Connection status: online or offline',
};

export const DEVICE_CATALOG: DeviceCatalogEntry[] = [
  // ---------- Physical devices ----------
  {
    type: 'AI MindClip',
    aliases: ['AIMindClip', 'MindClip', 'Mind Clip'],
    category: 'physical',
    description: 'AI-powered voice recorder with transcription and meeting summaries.',
    role: 'other',
    readOnly: true,
    commands: [],
    statusFields: ['battery', 'chargingStatus', 'recordingStatus', 'uploadStatus', 'hasUntransferredFiles'],
  },
  {
    type: 'Bot',
    category: 'physical',
    description: 'Mechanical arm robot that physically presses a button or toggles a switch on demand.',
    role: 'other',
    commands: [
      ...onOff,
      { command: 'press', parameter: '—', description: 'Press the button (momentary)', idempotent: false },
    ],
    statusFields: ['power', 'battery', 'deviceMode', 'version'],
  },
  {
    type: 'Curtain',
    category: 'physical',
    description: 'Motorized curtain track runner that opens/closes curtains by slide position (0=open, 100=closed).',
    role: 'curtain',
    aliases: ['Curtain3', 'Curtain 3', 'Curtain4', 'Curtain 4'],
    commands: [
      ...onOff,
      { command: 'pause', parameter: '—', description: 'Stop movement', idempotent: true },
      { command: 'setPosition', parameter: '0-100 (0=open, 100=closed)', description: 'Move to a position', idempotent: true, exampleParams: ['0', '50', '100'] },
      { command: 'setPosition', parameter: 'index,mode,position  (e.g. "0,ff,80")', description: 'Multi-arg form: mode=0 Performance | 1 Silent | ff default', idempotent: true, exampleParams: ['0,ff,50'] },
    ],
    statusFields: ['calibrate', 'group', 'moving', 'slidePosition', 'battery', 'version'],
  },
  {
    type: 'Smart Lock',
    category: 'physical',
    description: 'Bluetooth/Wi-Fi electronic deadbolt that locks and unlocks a door via cloud API.',
    role: 'security',
    aliases: ['Lock', 'Smart Lock Pro', 'Lock Pro'],
    commands: [
      { command: 'lock', parameter: '—', description: 'Lock the door', idempotent: true },
      { command: 'unlock', parameter: '—', description: 'Unlock the door', idempotent: true, safetyTier: 'destructive', safetyReason: 'Physically unlocks the door — anyone nearby can open it.' },
      { command: 'deadbolt', parameter: '—', description: 'Disengage the deadbolt or latch', idempotent: true, safetyTier: 'destructive', safetyReason: 'Physically unlocks the door — anyone nearby can open it.' },
    ],
    statusFields: ['battery', 'version', 'lockState', 'doorState', 'calibrate'],
  },
  {
    type: 'Smart Lock Lite',
    category: 'physical',
    description: 'Compact electronic deadbolt with lock, unlock, and deadbolt control.',
    role: 'security',
    aliases: ['Lock Lite'],
    commands: [
      { command: 'lock', parameter: '—', description: 'Lock the door', idempotent: true },
      { command: 'unlock', parameter: '—', description: 'Unlock the door', idempotent: true, safetyTier: 'destructive', safetyReason: 'Physically unlocks the door — anyone nearby can open it.' },
      { command: 'deadbolt', parameter: '—', description: 'Disengage the deadbolt or latch', idempotent: true, safetyTier: 'destructive', safetyReason: 'Physically unlocks the door — anyone nearby can open it.' },
    ],
    statusFields: ['battery', 'version', 'lockState', 'doorState', 'calibrate'],
  },
  {
    type: 'Smart Lock Ultra',
    category: 'physical',
    description: 'Premium electronic deadbolt with full lock, unlock, and deadbolt control.',
    role: 'security',
    aliases: ['Lock Ultra', 'Smart Lock Ultra Max', 'Lock Ultra Max'],
    commands: [
      { command: 'lock', parameter: '—', description: 'Lock the door', idempotent: true },
      { command: 'unlock', parameter: '—', description: 'Unlock the door', idempotent: true, safetyTier: 'destructive', safetyReason: 'Physically unlocks the door — anyone nearby can open it.' },
      { command: 'deadbolt', parameter: '—', description: 'Disengage the deadbolt or latch', idempotent: true, safetyTier: 'destructive', safetyReason: 'Physically unlocks the door — anyone nearby can open it.' },
    ],
    statusFields: ['battery', 'version', 'lockState', 'doorState', 'calibrate'],
  },
  {
    type: 'Smart Lock Pro Wifi',
    category: 'physical',
    description: 'Matter-enabled Wi-Fi electronic deadbolt with lock, unlock, and deadbolt control.',
    role: 'security',
    aliases: ['Lock Pro Matter Enabled'],
    commands: [
      { command: 'lock', parameter: '—', description: 'Lock the door', idempotent: true },
      { command: 'unlock', parameter: '—', description: 'Unlock the door', idempotent: true, safetyTier: 'destructive', safetyReason: 'Physically unlocks the door — anyone nearby can open it.' },
      { command: 'nightLatchUnlock', parameter: '—', description: 'Unlock the night latch (EU)', idempotent: true, safetyTier: 'destructive', safetyReason: 'Physically unlocks the door — anyone nearby can open it.' },
      { command: 'deadbolt', parameter: '—', description: 'Disengage the deadbolt or latch', idempotent: true, safetyTier: 'destructive', safetyReason: 'Physically unlocks the door — anyone nearby can open it.' },
    ],
    statusFields: ['battery', 'version', 'lockState', 'doorState', 'calibrate', 'onlineStatus'],
  },
  {
    type: 'Lock Vision',
    category: 'physical',
    description: 'Smart lock with camera and passcode management.',
    role: 'security',
    commands: [
      { command: 'lock', parameter: '—', description: 'Lock the door', idempotent: true },
      { command: 'unlock', parameter: '—', description: 'Unlock the door', idempotent: true, safetyTier: 'destructive', safetyReason: 'Physically unlocks the door — anyone nearby can open it.' },
      { command: 'createKey', parameter: '\'{"name":"...","type":"...","password":"...","startTime":<s>,"endTime":<s>}\'', description: 'Create a passcode', idempotent: false, safetyTier: 'destructive', safetyReason: 'Provisions a new access credential — anyone with this passcode can unlock the door.' },
      { command: 'deleteKey', parameter: '\'{"id":<passcode_id>}\'', description: 'Delete a passcode by id', idempotent: true, safetyTier: 'destructive', safetyReason: 'Permanently removes a passcode — the holder immediately loses door access.' },
    ],
    statusFields: ['battery', 'version', 'lockState', 'doorState', 'calibrate', 'onlineStatus'],
  },
  {
    type: 'Lock Vision Pro',
    category: 'physical',
    description: 'Premium smart lock with camera, passcode management, and advanced features.',
    role: 'security',
    commands: [
      { command: 'lock', parameter: '—', description: 'Lock the door', idempotent: true },
      { command: 'unlock', parameter: '—', description: 'Unlock the door', idempotent: true, safetyTier: 'destructive', safetyReason: 'Physically unlocks the door — anyone nearby can open it.' },
      { command: 'createKey', parameter: '\'{"name":"...","type":"...","password":"...","startTime":<s>,"endTime":<s>}\'', description: 'Create a passcode', idempotent: false, safetyTier: 'destructive', safetyReason: 'Provisions a new access credential — anyone with this passcode can unlock the door.' },
      { command: 'deleteKey', parameter: '\'{"id":<passcode_id>}\'', description: 'Delete a passcode by id', idempotent: true, safetyTier: 'destructive', safetyReason: 'Permanently removes a passcode — the holder immediately loses door access.' },
    ],
    statusFields: ['battery', 'version', 'lockState', 'doorState', 'calibrate', 'onlineStatus'],
  },
  {
    type: 'Plug',
    category: 'physical',
    description: 'Smart wall outlet plug with on/off control and basic power status.',
    role: 'power',
    commands: onOff,
    statusFields: ['power', 'version'],
  },
  {
    type: 'Plug Mini (US)',
    category: 'physical',
    description: 'Compact smart plug with voltage, current, and daily usage reporting.',
    role: 'power',
    aliases: ['Plug Mini (JP)'],
    commands: onOffToggle,
    ...statusFieldsWithDescriptions(['voltage', 'weight', 'electricityOfDay', 'electricCurrent', 'power', 'version'], {
      voltage: meteredPowerDescriptions.voltage,
      electricCurrent: meteredPowerDescriptions.electricCurrent,
      weight: 'Daily power consumption, reported in watts',
      electricityOfDay: 'Daily usage duration in minutes',
    }),
  },
  {
    type: 'Plug Mini (EU)',
    category: 'physical',
    description: 'European smart plug with voltage, power, current, and daily energy reporting.',
    role: 'power',
    commands: onOffToggle,
    ...statusFieldsWithDescriptions(['switchStatus', 'voltage', 'power', 'electricCurrent', 'usedElectricity', 'version'], meteredPowerDescriptions),
  },
  ...['Plug Mini (IT)', 'Outdoor Plug (EU)'].map((type): DeviceCatalogEntry => ({
    type,
    category: 'physical',
    description: `${type} reports switchStatus (0 off, 1 on), voltage in volts, power in watts, electricCurrent in mA, and daily usedElectricity in watt-minutes.`,
    role: 'power',
    commands: onOffToggle,
    ...statusFieldsWithDescriptions(Object.keys(meteredPlugDescriptions), meteredPlugDescriptions),
  })),
  {
    type: 'Relay Switch 1',
    category: 'physical',
    description: 'In-wall relay switch with configurable modes (toggle/edge/detached/momentary).',
    role: 'power',
    commands: [
      ...onOffToggle,
      { command: 'setMode', parameter: '0=toggle | 1=edge | 2=detached | 3=momentary', description: 'Switch operating mode', idempotent: true, exampleParams: ['0', '1', '2', '3'] },
    ],
    statusFields: ['switchStatus', 'version'],
  },
  {
    type: 'Relay Switch 1PM',
    category: 'physical',
    description: 'In-wall relay switch with configurable modes (toggle/edge/detached/momentary) and power metering.',
    role: 'power',
    commands: [
      ...onOffToggle,
      { command: 'setMode', parameter: '0=toggle | 1=edge | 2=detached | 3=momentary', description: 'Switch operating mode', idempotent: true, exampleParams: ['0', '1', '2', '3'] },
    ],
    ...statusFieldsWithDescriptions(['switchStatus', 'voltage', 'version', 'useTime', 'electricCurrent', 'power', 'usedElectricity'], meteredPowerDescriptions),
  },
  {
    type: 'Relay Switch 2PM',
    category: 'physical',
    description: 'Dual-channel relay switch with per-channel on/off/toggle and optional roller-shade mode. IMPORTANT: turnOn/turnOff/toggle require a channel parameter ("1" or "2") — omitting it is a usage error.',
    role: 'power',
    commands: [
      { command: 'turnOn', parameter: '1 | 2 (channel — required)', description: 'Turn on channel 1 or 2', idempotent: true, exampleParams: ['1', '2'] },
      { command: 'turnOff', parameter: '1 | 2 (channel — required)', description: 'Turn off channel 1 or 2', idempotent: true, exampleParams: ['1', '2'] },
      { command: 'toggle', parameter: '1 | 2 (channel — required)', description: 'Toggle channel 1 or 2', idempotent: false, exampleParams: ['1', '2'] },
      { command: 'setMode', parameter: '"<channel>;<mode>" e.g. "1;0"', description: 'Per-channel mode (see Relay Switch 1 modes)', idempotent: true, exampleParams: ['1;0', '2;3'] },
      { command: 'setPosition', parameter: '0-100 (roller percentage)', description: 'Roller-shade-pair mode only', idempotent: true, exampleParams: ['0', '50', '100'] },
    ],
    ...statusFieldsWithDescriptions(
      ['switch1Status', 'switch2Status', 'switch1Voltage', 'switch2Voltage', 'switch1ElectricCurrent', 'switch2ElectricCurrent', 'switch1Power', 'switch2Power', 'switch1UsedElectricity', 'switch2UsedElectricity', 'online', 'version', 'calibrate', 'position', 'isStuck'],
      Object.fromEntries([1, 2].flatMap(channel => [
        [`switch${channel}Status`, `Channel ${channel} relay state: 0 off, 1 on`],
        [`switch${channel}Voltage`, `Channel ${channel} line voltage in volts`],
        [`switch${channel}ElectricCurrent`, `Channel ${channel} instantaneous current draw in mA`],
        [`switch${channel}Power`, `Channel ${channel} instantaneous power in watts`],
        [`switch${channel}UsedElectricity`, `Channel ${channel} daily energy consumption in watt-minutes`],
      ])),
    ),
  },
  {
    type: 'Humidifier',
    category: 'physical',
    description: 'Ultrasonic humidifier with auto and preset humidity level control.',
    role: 'climate',
    commands: [
      ...onOff,
      { command: 'setMode', parameter: 'auto | 101 (34%) | 102 (67%) | 103 (100%) | 0-100', description: 'Set preset or target humidity', idempotent: true, exampleParams: ['auto', '101', '50'] },
    ],
    statusFields: ['power', 'humidity', 'temperature', 'nebulizationEfficiency', 'auto', 'childLock', 'sound', 'lackWater'],
  },
  {
    type: 'Humidifier2',
    category: 'physical',
    description: 'Evaporative humidifier with multiple speed/auto/sleep/humidity modes and child lock.',
    role: 'climate',
    aliases: ['Evaporative Humidifier', 'Evaporative Humidifier (Auto-refill)'],
    commands: [
      ...onOff,
      { command: 'setMode', parameter: '\'{"mode":1-8,"targetHumidify":0-100}\'', description: 'mode: 1=lv4 2=lv3 3=lv2 4=lv1 5=humidity 6=sleep 7=auto 8=drying', idempotent: true, exampleParams: ['{"mode":7,"targetHumidify":50}'] },
      { command: 'setChildLock', parameter: 'true | false', description: 'Enable or disable child lock', idempotent: true, exampleParams: ['true', 'false'] },
    ],
    statusFields: ['power', 'humidity', 'temperature', 'mode', 'childLock', 'filterElement', 'drying', 'version'],
  },
  {
    type: 'Air Purifier VOC',
    category: 'physical',
    description: 'HEPA air purifier with VOC or PM2.5 sensing, multiple fan modes, and child lock.',
    role: 'climate',
    aliases: ['Air Purifier PM2.5', 'Air Purifier Table VOC', 'Air Purifier Table PM2.5'],
    commands: [
      ...onOff,
      { command: 'setMode', parameter: '\'{"mode":1-4,"fanGear":1-3}\'', description: 'mode: 1=normal 2=auto 3=sleep 4=pet; fanGear only when mode=1', idempotent: true, exampleParams: ['{"mode":2}', '{"mode":1,"fanGear":2}'] },
      { command: 'setChildLock', parameter: '0 | 1', description: 'Disable / enable child lock', idempotent: true, exampleParams: ['0', '1'] },
    ],
    statusFields: ['power', 'mode', 'childLock', 'filterElement', 'version'],
  },
  {
    type: 'Color Bulb',
    category: 'physical',
    description: 'Wi-Fi smart bulb with tunable brightness, RGB color, and color temperature.',
    role: 'lighting',
    commands: [...onOffToggle, ...lightControls],
    statusFields: ['power', 'brightness', 'color', 'colorTemperature', 'version'],
  },
  {
    type: 'Strip Light',
    category: 'physical',
    description: 'Addressable LED strip with on/off, brightness, and RGB color control.',
    role: 'lighting',
    commands: [
      ...onOffToggle,
      { command: 'setBrightness', parameter: '1-100', description: 'Set brightness percentage', idempotent: true, exampleParams: ['50', '80'] },
      { command: 'setColor', parameter: 'R:G:B (0-255 each)', description: 'Set RGB color, e.g. "255:0:0"', idempotent: true, exampleParams: ['255:0:0', '255:255:255'] },
    ],
    statusFields: ['power', 'brightness', 'color', 'version', 'onlineStatus'],
  },
  {
    type: 'Floor Lamp',
    category: 'physical',
    description: 'Smart floor lamp with 0-100 brightness, RGB color, and color temperature control.',
    role: 'lighting',
    commands: [...onOffToggle, ...rgbLightControls0To100],
    statusFields: ['power', 'brightness', 'color', 'colorTemperature', 'version', 'online'],
  },
  {
    type: 'Strip Light 3',
    category: 'physical',
    description: 'Third-generation strip light with 0-100 brightness, RGB color, and color temperature control.',
    role: 'lighting',
    commands: [...onOffToggle, ...rgbLightControls0To100],
    statusFields: ['power', 'brightness', 'color', 'colorTemperature', 'version'],
  },
  {
    type: 'RGBICWW Light Bars',
    category: 'physical',
    description: 'RGBICWW light bars with brightness, color, music and lighting effects.',
    role: 'lighting',
    commands: [
      ...onOffToggle,
      ...rgbLightControls0To100,
      { command: 'setBrightnessAndTemperature', parameter: '{"brightness":0-100,"temperature":2700-6500}', description: 'Set brightness and color temperature together', idempotent: true, exampleParams: ['{"brightness":50,"temperature":4000}'] },
      { command: 'setMusicColorMode', parameter: '{"colorList":["R:G:B"]}', description: 'Set music-mode colors', idempotent: false, exampleParams: ['{"colorList":["255:0:0"]}'] },
      { command: 'setMusicParamMode', parameter: '{"musicMode":0-5,"musicLevel":1-100,"sensitivity":1-100,"controllerMode":0-2}', description: 'Set music-mode parameters', idempotent: false, exampleParams: ['{"musicMode":0,"musicLevel":50,"sensitivity":50,"controllerMode":0}'] },
      { command: 'setEffectColorMode', parameter: '{"style":integer,"colorList":["R:G:B"]}', description: 'Set effect colors', idempotent: false, exampleParams: ['{"style":1,"colorList":["255:0:0"]}'] },
      { command: 'setEffectSpeedMode', parameter: '{"speed":1-255}', description: 'Set effect speed', idempotent: false, exampleParams: ['{"speed":100}'] },
      { command: 'setSegmentColorMode', parameter: '{"color":"R:G:B","lightIndex":0-11}', description: 'Set a segment color', idempotent: false, exampleParams: ['{"color":"255:0:0","lightIndex":0}'] },
      lightEffect,
    ],
    statusFields: ['version', 'power', 'onlineStatus', 'brightness', 'color', 'colorTemperature'],
  },
  {
    type: 'RGBICWW Strip Light',
    category: 'physical',
    description: 'RGBICWW strip light with 0-100 brightness, RGB color, and color temperature control.',
    role: 'lighting',
    commands: [...onOffToggle, ...rgbLightControls0To100, lightEffect],
    statusFields: ['power', 'brightness', 'color', 'colorTemperature', 'version', 'onlineStatus'],
  },
  {
    type: 'RGBICWW Floor Lamp',
    category: 'physical',
    description: 'RGBICWW floor lamp with 0-100 brightness, RGB color, and color temperature control.',
    role: 'lighting',
    commands: [...onOffToggle, ...rgbLightControls0To100, lightEffect],
    statusFields: ['power', 'brightness', 'color', 'colorTemperature', 'version', 'onlineStatus'],
  },
  {
    type: 'RGBIC Neon Wire Rope Light',
    category: 'physical',
    description: 'RGBIC neon wire rope light with 0-100 brightness and RGB color control.',
    role: 'lighting',
    commands: [...onOffToggle, ...rgbOnlyLightControls0To100, lightEffect],
    statusFields: ['power', 'brightness', 'color', 'version', 'onlineStatus'],
  },
  {
    type: 'RGBIC Neon Rope Light',
    category: 'physical',
    description: 'RGBIC neon rope light with 0-100 brightness and RGB color control.',
    role: 'lighting',
    commands: [...onOffToggle, ...rgbOnlyLightControls0To100, lightEffect],
    statusFields: ['power', 'brightness', 'color', 'version', 'onlineStatus'],
  },
  {
    type: 'Permanent Outdoor Lights',
    category: 'physical',
    description: 'Weather-resistant outdoor RGBIC string lights with brightness and color temperature control.',
    role: 'lighting',
    commands: [
      ...onOffToggle,
      { command: 'setBrightness', parameter: '{0-100}', description: 'Set brightness (0-100)', idempotent: true, exampleParams: ['50'] },
      { command: 'setColor', parameter: '\'{0-255}:{0-255}:{0-255}\'', description: 'Set RGB color', idempotent: true, exampleParams: ['255:0:0'] },
      { command: 'setColorTemperature', parameter: '{2700-6500}', description: 'Set color temperature in Kelvin', idempotent: true, exampleParams: ['4000'] },
      lightEffect,
    ],
    statusFields: ['power', 'onlineStatus', 'brightness', 'color', 'colorTemperature', 'version'],
  },
  {
    type: 'Ceiling Light',
    category: 'physical',
    description: 'Smart ceiling fixture with brightness and color-temperature adjustment (no RGB).',
    role: 'lighting',
    aliases: ['Ceiling Light Pro'],
    commands: [
      ...onOffToggle,
      { command: 'setBrightness', parameter: '1-100', description: 'Set brightness percentage', idempotent: true, exampleParams: ['50', '80'] },
      { command: 'setColorTemperature', parameter: '2700-6500', description: 'Set color temperature (Kelvin)', idempotent: true, exampleParams: ['2700', '4000', '6500'] },
    ],
    statusFields: ['power', 'brightness', 'colorTemperature', 'version', 'onlineStatus'],
  },
  {
    type: 'RGBICWW Ceiling Light',
    category: 'physical',
    description: 'RGBICWW ceiling light with separate main light and color light controls.',
    role: 'lighting',
    commands: [
      ...onOffToggle,
      { command: 'turnOnMainLight', parameter: 'default', description: 'Turn on the main light only', idempotent: true },
      { command: 'turnOffMainLight', parameter: 'default', description: 'Turn off the main light only', idempotent: true },
      { command: 'turnOnColorLight', parameter: 'default', description: 'Turn on the ambient color light', idempotent: true },
      { command: 'turnOffColorLight', parameter: 'default', description: 'Turn off the ambient color light', idempotent: true },
      { command: 'setMainLightBrightness', parameter: '{1-100}', description: 'Set main light brightness', idempotent: true, exampleParams: ['50'] },
      { command: 'setMainLightColorTemp', parameter: '{2700-6500}', description: 'Set main light color temperature (K)', idempotent: true, exampleParams: ['4000'] },
      { command: 'setColorLightBrightness', parameter: '{1-100}', description: 'Set color light brightness', idempotent: true, exampleParams: ['50'] },
      { command: 'setColorLightRGB', parameter: '\'{0-255}:{0-255}:{0-255}\'', description: 'Set color light RGB color', idempotent: true, exampleParams: ['255:0:0'] },
      { ...lightEffect, description: 'Set the ambient color light effect' },
    ],
    statusFields: ['power', 'onlineStatus', 'mainLightPower', 'mainLightBrightness', 'mainLightColorTemp', 'colorLightPower', 'colorLightBrightness', 'colorLightRGB', 'version'],
  },
  {
    type: 'Smart Radiator Thermostat',
    category: 'physical',
    description: 'Motorized thermostatic valve for radiators with schedule, manual, eco, and comfort modes.',
    role: 'climate',
    commands: [
      ...onOff,
      { command: 'setMode', parameter: '0=schedule 1=manual 2=off 3=eco 4=comfort 5=quickHeat', description: 'Operating mode', idempotent: true, exampleParams: ['1', '3'] },
      { command: 'setManualModeTemperature', parameter: '4-35 (°C)', description: 'Target temperature in manual mode', idempotent: true, exampleParams: ['20', '22'] },
    ],
    statusFields: ['power', 'temperature', 'humidity', 'battery', 'version', 'mode', 'targetTemperature'],
  },
  {
    type: 'Robot Vacuum Cleaner S1',
    category: 'physical',
    description: 'Entry-level robot vacuum with start/stop/dock and four suction power levels.',
    role: 'cleaning',
    aliases: [
      'Robot Vacuum', 'S1', 'S1 Plus', 'Robot Vacuum Cleaner S1 Plus',
      'K10+', 'Mini Robot Vacuum K10+', 'K10+ Pro', 'Mini Robot Vacuum K10+ Pro',
    ],
    commands: [
      { command: 'start', parameter: '—', description: 'Start cleaning', idempotent: true },
      { command: 'stop', parameter: '—', description: 'Stop cleaning', idempotent: true },
      { command: 'dock', parameter: '—', description: 'Return to dock', idempotent: true },
      { command: 'PowLevel', parameter: '0-3', description: '0=Quiet 1=Standard 2=Strong 3=Max', idempotent: true, exampleParams: ['0', '1', '2', '3'] },
    ],
    statusFields: ['workingStatus', 'onlineStatus', 'battery', 'version'],
  },
  {
    type: 'Robot Vacuum Cleaner K10+ Pro Combo',
    category: 'physical',
    description: 'Compact robot vacuum and mop combo with sweep/mop sessions and fan-level control.',
    role: 'cleaning',
    aliases: ['K10+ Pro Combo'],
    commands: [
      { command: 'startClean', parameter: '\'{"action":"sweep"|"mop","param":{"fanLevel":1-4,"times":1-2639999}}\'', description: 'Begin a cleaning session', idempotent: false, exampleParams: ['{"action":"sweep","param":{"fanLevel":2,"times":1}}'] },
      { command: 'pause', parameter: '—', description: 'Pause cleaning', idempotent: true },
      { command: 'dock', parameter: '—', description: 'Return to dock', idempotent: true },
      { command: 'setVolume', parameter: '0-100', description: 'Set voice volume', idempotent: true, exampleParams: ['0', '50', '100'] },
      { command: 'changeParam', parameter: '\'{"fanLevel":1-4,"times":1-2639999}\'', description: 'Change parameters mid-run', idempotent: true, exampleParams: ['{"fanLevel":3,"times":1}'] },
    ],
    statusFields: ['workingStatus', 'onlineStatus', 'battery', 'taskType'],
  },
  {
    type: 'Robot Vacuum Cleaner K20 Plus Pro',
    category: 'physical',
    description: 'Robot vacuum and mop with sweep/mop sessions, fan-level control, and adjustable mop moisture.',
    role: 'cleaning',
    aliases: ['K20+ Pro', 'Robot Vacuum Cleaner K20+ Pro'],
    commands: [
      { command: 'startClean', parameter: '\'{"action":"sweep"|"mop","param":{"fanLevel":1-4,"times":1-2639999}}\'', description: 'Begin a cleaning session', idempotent: false, exampleParams: ['{"action":"sweep","param":{"fanLevel":2,"times":1}}'] },
      { command: 'pause', parameter: '—', description: 'Pause cleaning', idempotent: true },
      { command: 'dock', parameter: '—', description: 'Return to dock', idempotent: true },
      { command: 'setVolume', parameter: '0-100', description: 'Set voice volume', idempotent: true, exampleParams: ['0', '50', '100'] },
      { command: 'changeParam', parameter: '\'{"fanLevel":1-4,"waterLevel":1-2,"times":1-2639999}\'', description: 'Change parameters mid-run', idempotent: true, exampleParams: ['{"fanLevel":3,"waterLevel":1,"times":1}'] },
    ],
    statusFields: ['workingStatus', 'onlineStatus', 'battery', 'taskType'],
  },
  {
    type: 'Robot Vacuum Cleaner K11+',
    category: 'physical',
    description: 'Robot vacuum and mop with sweep/mop sessions, fan-level control, and adjustable mop moisture.',
    role: 'cleaning',
    aliases: ['K11+', 'Robot Vacuum Cleaner K11 Plus'],
    commands: k11Commands,
    statusFields: ['workingStatus', 'onlineStatus', 'battery', 'taskType'],
  },
  {
    type: 'Robot Vacuum Cleaner K11 Plus Pro',
    category: 'physical',
    description: 'Robot vacuum and mop with sweep/mop sessions and adjustable cleaning parameters.',
    role: 'cleaning',
    aliases: ['K11+ Pro', 'Robot Vacuum K11+ Pro'],
    commands: k11Commands,
    statusFields: ['workingStatus', 'onlineStatus', 'battery', 'taskType'],
  },
  {
    type: 'Floor Cleaning Robot S10',
    category: 'physical',
    description: 'Advanced floor cleaning robot with sweep/mop modes, self-wash dock, and humidifier refill.',
    role: 'cleaning',
    aliases: ['S10', 'Robot Vacuum Cleaner S10', 'Robot Vacuum Cleaner S20', 'Floor Cleaning Robot S20', 'S20'],
    commands: [
      { command: 'startClean', parameter: '\'{"action":"sweep"|"sweep_mop","param":{"fanLevel":1-4,"waterLevel":1-2,"times":1-2639999}}\'', description: 'Begin a cleaning session', idempotent: false, exampleParams: ['{"action":"sweep","param":{"fanLevel":2,"waterLevel":1,"times":1}}'] },
      { command: 'pause', parameter: '—', description: 'Pause cleaning', idempotent: true },
      { command: 'dock', parameter: '—', description: 'Return to dock', idempotent: true },
      { command: 'addWaterForHumi', parameter: '—', description: 'Refill the humidifier water tank', idempotent: false },
      { command: 'selfClean', parameter: '1 | 2 | 3', description: '1=wash mop | 2=dry | 3=terminate self-clean', idempotent: false, exampleParams: ['1', '2', '3'] },
      { command: 'setVolume', parameter: '0-100', description: 'Set voice volume', idempotent: true, exampleParams: ['0', '50', '100'] },
      { command: 'changeParam', parameter: '\'{"fanLevel":1-4,"waterLevel":1-2,"times":1-2639999}\'', description: 'Change parameters mid-run', idempotent: true, exampleParams: ['{"fanLevel":3,"waterLevel":1,"times":1}'] },
    ],
    statusFields: ['workingStatus', 'onlineStatus', 'battery', 'waterBaseBattery', 'taskType'],
  },
  {
    type: 'Robot Vacuum Cleaner S30',
    category: 'physical',
    description: 'Floor cleaning robot with sweep and sweep/mop modes and a self-cleaning dock.',
    role: 'cleaning',
    aliases: ['Floor Cleaning Robot S30', 'S30'],
    commands: [
      { command: 'startClean', parameter: '\'{"action":"sweep"|"sweep_mop","param":{"fanLevel":1-4,"waterLevel":1-2,"times":<cycles>}}\'', description: 'Begin a cleaning session', idempotent: false, exampleParams: ['{"action":"sweep_mop","param":{"fanLevel":2,"waterLevel":1,"times":1}}'] },
      { command: 'pause', parameter: '—', description: 'Pause cleaning', idempotent: true },
      { command: 'dock', parameter: '—', description: 'Return to the base station and charge', idempotent: true },
      { command: 'setVolume', parameter: '0-100', description: 'Set voice volume', idempotent: true, exampleParams: ['0', '50', '100'] },
      { command: 'selfClean', parameter: '1 | 2 | 3 | 4 (CLI text; JSON number on the wire)', description: 'Numeric mode: 1 wash mop, 2 start drying, 3 stop drying, 4 empty dustbin', idempotent: false, exampleParams: ['1', '2', '3', '4'] },
      { command: 'changeParam', parameter: '\'{"fanLevel":1-4,"waterLevel":1-2,"times":<cycles>}\'', description: 'Change parameters mid-run', idempotent: true, exampleParams: ['{"fanLevel":3,"waterLevel":1,"times":1}'] },
    ],
    statusFields: ['workingStatus', 'onlineStatus', 'battery', 'waterBaseBattery', 'taskType'],
  },
  {
    type: 'Battery Circulator Fan',
    category: 'physical',
    description: 'Rechargeable table/floor fan with wind modes, speed control, night-light, and auto-off timer.',
    role: 'fan',
    aliases: ['Circulator Fan', 'Standing Circulator Fan', 'Standing Fan'],
    commands: [
      ...onOffToggle,
      { command: 'setNightLightMode', parameter: 'off | 1 | 2', description: 'Night-light mode', idempotent: true, exampleParams: ['off', '1', '2'] },
      { command: 'setWindMode', parameter: 'direct | natural | sleep | baby', description: 'Wind mode', idempotent: true, exampleParams: ['natural', 'sleep'] },
      { command: 'setWindSpeed', parameter: '1-100', description: 'Fan speed', idempotent: true, exampleParams: ['50', '100'] },
      { command: 'closeDelay', parameter: 'seconds', description: 'Auto-off timer in seconds', idempotent: true, exampleParams: ['1800', '3600'] },
    ],
    statusFields: ['mode', 'version', 'battery', 'power', 'nightStatus', 'oscillation', 'verticalOscillation', 'chargingStatus', 'fanSpeed'],
  },
  {
    type: 'Battery Circulator Fan 2 Pro',
    category: 'physical',
    description: 'Battery-powered circulator fan with nightlight, wind modes, and USB-C charging.',
    role: 'fan',
    commands: [
      ...onOff,
      { command: 'setNightLightMode', parameter: 'off | 0 | 1', description: 'Night-light mode', idempotent: true, exampleParams: ['off', '1'] },
      { command: 'setWindMode', parameter: 'direct | natural | sleep | hurricane', description: 'Wind mode', idempotent: true, exampleParams: ['natural', 'sleep'] },
      { command: 'setWindSpeed', parameter: '1-100', description: 'Fan speed', idempotent: true, exampleParams: ['50', '100'] },
    ],
    statusFields: ['power', 'mode', 'version', 'onlineStatus', 'nightStatus', 'oscillation', 'verticalOscillation', 'chargingStatus', 'fanSpeed'],
  },
  {
    type: 'Blind Tilt',
    category: 'physical',
    description: 'Motorized tilt rod for horizontal blinds; controls slat angle (0=closed, 100=open).',
    role: 'curtain',
    commands: [
      ...onOff,
      { command: 'setPosition', parameter: '"<direction>;<angle>" (up|down; 0,2,...,100)', description: 'Tilt direction + angle (0=closed, 100=open)', idempotent: true, exampleParams: ['up;50', 'down;80'] },
      { command: 'fullyOpen', parameter: '—', description: 'Open fully', idempotent: true },
      { command: 'closeUp', parameter: '—', description: 'Close up', idempotent: true },
      { command: 'closeDown', parameter: '—', description: 'Close down', idempotent: true },
    ],
    statusFields: ['version', 'calibrate', 'group', 'moving', 'direction', 'slidePosition', 'battery'],
  },
  {
    type: 'Roller Shade',
    category: 'physical',
    description: 'Motorized roller blind that moves to a set position (0=open, 100=closed).',
    role: 'curtain',
    commands: [
      ...onOff,
      { command: 'setPosition', parameter: '0-100 (0=open, 100=closed)', description: 'Move to a position', idempotent: true, exampleParams: ['0', '50', '100'] },
    ],
    statusFields: ['slidePosition', 'battery', 'version', 'moving', 'calibrate'],
  },
  {
    type: 'Garage Door Opener',
    category: 'physical',
    description: 'Cloud-connected garage door controller; turnOn opens and turnOff closes the door.',
    role: 'security',
    commands: [
      { command: 'turnOn', parameter: '—', description: 'Open the garage door', idempotent: true, safetyTier: 'destructive', safetyReason: 'Opens the garage door — anyone nearby can enter the space.' },
      { command: 'turnOff', parameter: '—', description: 'Close the garage door', idempotent: true, safetyTier: 'destructive', safetyReason: 'Closes the garage door — verify no person or obstacle is in the way.' },
    ],
    statusFields: ['doorStatus', 'version', 'online'],
  },
  {
    type: 'Video Doorbell',
    category: 'physical',
    description: 'Wi-Fi video doorbell with motion detection enable/disable control.',
    role: 'security',
    commands: [
      { command: 'enableMotionDetection', parameter: '—', description: 'Enable motion detection', idempotent: true },
      { command: 'disableMotionDetection', parameter: '—', description: 'Disable motion detection', idempotent: true },
    ],
    statusFields: ['battery', 'version', 'online'],
  },
  {
    type: 'Vision Doorbell',
    category: 'physical',
    description: 'Read-only doorbell reporting firmware version, battery level, and connectivity.',
    role: 'security',
    readOnly: true,
    commands: [],
    statusFields: ['version', 'battery', 'online'],
  },
  {
    type: 'Keypad',
    category: 'physical',
    description: 'PIN-pad access controller that creates and deletes door passcodes for a Smart Lock.',
    role: 'security',
    aliases: ['Keypad Touch'],
    commands: [
      { command: 'createKey', parameter: '\'{"name":"...","type":"permanent|timeLimit|disposable|urgent","password":"6-12 digits","startTime":<s>,"endTime":<s>}\'', description: 'Create a passcode (async; result via webhook)', idempotent: false, safetyTier: 'destructive', safetyReason: 'Provisions a new access credential — anyone with this passcode can unlock the door.' },
      { command: 'deleteKey', parameter: '\'{"id":<passcode_id>}\'', description: 'Delete a passcode (async; result via webhook)', idempotent: true, safetyTier: 'destructive', safetyReason: 'Permanently removes a passcode — the holder immediately loses door access.' },
    ],
    statusFields: ['version'],
  },
  {
    type: 'Keypad Vision',
    category: 'physical',
    description: 'Vision access controller with documented passcode fields and asynchronous webhook results.',
    role: 'security',
    aliases: ['Keypad Vision Pro'],
    commands: [
      { command: 'createKey', parameter: '\'{"name":"...","type":"permanent|timeLimit|disposable|urgent","password":"6-12 digits","startTime":<s>,"endTime":<s>}\'', description: 'Create a passcode (async; timeLimit/disposable require 10-digit Unix-second start/end; result via webhook).', idempotent: false, safetyTier: 'destructive', safetyReason: 'Provisions a new access credential — anyone with this passcode can unlock the door.' },
      { command: 'deleteKey', parameter: '\'{"id":<passcode_id>}\'', description: 'Delete a passcode (async; result via webhook).', idempotent: true, safetyTier: 'destructive', safetyReason: 'Permanently removes a passcode — the holder immediately loses door access.' },
    ],
    statusFields: ['version'],
  },
  {
    type: 'Candle Warmer Lamp',
    category: 'physical',
    description: 'Decorative candle-warmer lamp with adjustable 0-100 brightness.',
    role: 'lighting',
    commands: [
      ...onOffToggle,
      { command: 'setBrightness', parameter: '0-100', description: 'Set brightness percentage', idempotent: true, exampleParams: ['0', '50', '100'] },
    ],
    statusFields: ['power', 'brightness', 'colorTemperature', 'version', 'onlineStatus'],
  },
  {
    type: 'AI Art Frame',
    category: 'physical',
    description: 'Digital art frame that can switch images and accept new artwork uploads.',
    role: 'other',
    commands: artFrameCommands,
    statusFields: ['battery', 'displayMode', 'imageUrl', 'version'],
  },
  {
    type: 'AI Art Frame 2',
    category: 'physical',
    description: 'Digital art frame with image uploads and online status.',
    role: 'other',
    aliases: ['AI Art Frame Luma'],
    commands: artFrameCommands,
    statusFields: ['battery', 'displayMode', 'imageUrl', 'onlineStatus', 'version'],
  },
  // Status-only devices (no commands)
  {
    type: 'Meter',
    category: 'physical',
    description: 'Battery-powered temperature and humidity sensor; read-only, no control commands.',
    role: 'sensor',
    readOnly: true,
    aliases: [
      'MeterPlus',
      'Meter Plus',
      'Meter Plus (JP)',
      'Meter Plus (US)',
      'Outdoor Meter',
      'MeterPro',
      'Meter Pro',
      'WoIOSensor',
    ],
    commands: [],
    statusFields: ['temperature', 'humidity', 'battery', 'version'],
  },
  {
    type: 'MeterPro(CO2)',
    category: 'physical',
    description: 'Carbon-dioxide meter with temperature and humidity readings; read-only.',
    role: 'sensor',
    readOnly: true,
    aliases: ['Meter Pro (CO2 Monitor)'],
    commands: [],
    statusFields: ['temperature', 'humidity', 'CO2', 'battery', 'version'],
  },
  {
    type: 'Motion Sensor',
    category: 'physical',
    description: 'PIR motion detector that reports movement and ambient brightness; read-only.',
    role: 'sensor',
    readOnly: true,
    commands: [],
    statusFields: ['battery', 'version', 'moveDetected', 'brightness', 'openState'],
  },
  {
    type: 'Presence Sensor',
    category: 'physical',
    description: 'Read-only presence detector. The documented webhook detectionState values are DETECTED and NOT_DETECTED. Its webhook context type remains unconfirmed.',
    role: 'sensor',
    readOnly: true,
    aliases: ['Human Presence Sensor', 'Prensence Sensor'],
    commands: [],
    ...statusFieldsWithDescriptions(['version', 'battery', 'lightLevel', 'detected', 'hubDeviceId'], {
      battery: 'Battery level reported in four steps: 10, 20, 60 or 100',
      lightLevel: 'Ambient illuminance level from 1 to 20',
      detected: 'Human presence (boolean); documented as Detected in the status response',
    }),
  },
  {
    type: 'Contact Sensor',
    category: 'physical',
    description: 'Door or window open/close sensor that also reports movement and brightness; read-only.',
    role: 'sensor',
    readOnly: true,
    commands: [],
    statusFields: ['battery', 'version', 'moveDetected', 'openState', 'brightness'],
  },
  {
    type: 'Water Leak Detector',
    category: 'physical',
    description: 'Water sensor that reports leak status; read-only, no control commands.',
    role: 'sensor',
    readOnly: true,
    aliases: ['Water Detector'],
    commands: [],
    statusFields: ['battery', 'version', 'status'],
  },
  {
    type: 'WeatherStation',
    category: 'physical',
    description: 'Indoor weather station display with customizable quote screen.',
    role: 'sensor',
    aliases: ['Weather Station'],
    commands: [
      { command: 'customQuote', parameter: 'custom text', description: 'Set a custom quote on the display', idempotent: true, exampleParams: ['Hello from SwitchBot'] },
      { command: 'cancelCustom', parameter: 'default', description: 'Revert to default quote display', idempotent: true },
      { command: 'customPage', parameter: 'custom text', description: 'Set a custom page text', idempotent: true, exampleParams: ['Today is a great day'] },
    ],
    statusFields: ['temperature', 'humidity', 'battery', 'version'],
  },
  // Status-only hub-class devices (no control commands)
  {
    type: 'Hub 2',
    category: 'physical',
    description: 'Wi-Fi hub with built-in temperature, humidity, and light sensors; bridges BLE devices to the cloud.',
    role: 'hub',
    readOnly: true,
    commands: [],
    statusFields: ['version', 'temperature', 'humidity', 'lightLevel'],
  },
  {
    type: 'Hub Mini',
    category: 'physical',
    description: 'IR hub that bridges BLE devices to the cloud and learns IR remotes; no direct control commands.',
    role: 'hub',
    readOnly: true,
    aliases: ['Hub', 'Hub Plus', 'Hub Mini Matter Enabled'],
    commands: [],
    statusFields: ['version'],
  },
  {
    type: 'Hub 3',
    category: 'physical',
    description: 'Wi-Fi hub with built-in temperature, humidity, and light sensors; manages local BLE devices.',
    role: 'hub',
    readOnly: true,
    commands: [],
    statusFields: ['version', 'temperature', 'humidity', 'lightLevel', 'moveDetected', 'onlineStatus'],
  },
  {
    type: 'Hub 4',
    category: 'physical',
    description: 'Read-only hub reporting temperature, humidity, illuminance, motion, and connectivity.',
    role: 'hub',
    readOnly: true,
    commands: [],
    statusFields: ['version', 'temperature', 'humidity', 'lightLevel', 'moveDetected', 'onlineStatus'],
  },
  {
    type: 'AI Hub',
    category: 'physical',
    description: 'Advanced hub with AI-based automations; bridges BLE devices to the cloud; read-only status.',
    role: 'hub',
    readOnly: true,
    commands: [],
    statusFields: ['version', 'onlineStatus'],
  },
  {
    type: 'Home Climate Panel',
    category: 'physical',
    description: 'Wall-mounted display showing temperature and humidity; sensor-only, no control.',
    role: 'climate',
    readOnly: true,
    commands: [],
    statusFields: ['battery', 'brightness', 'moveDetected', 'humidity', 'temperature', 'version'],
  },
  {
    type: 'Wallet Finder Card',
    category: 'physical',
    description: 'Slim Bluetooth tracker card for locating wallets; reports battery status only.',
    role: 'sensor',
    readOnly: true,
    commands: [],
    statusFields: ['battery', 'version'],
  },
  {
    type: 'Outdoor Spotlight Cam',
    category: 'physical',
    description: 'Battery-powered outdoor security camera with spotlight; status-only via cloud API.',
    role: 'security',
    readOnly: true,
    commands: [],
    statusFields: ['battery', 'version'],
  },
  {
    type: 'Outdoor Pan/Tilt Cam 3K',
    category: 'physical',
    description: 'Outdoor camera exposing the latest image URL and expiry through status; no cloud controls.',
    role: 'security',
    readOnly: true,
    commands: [],
    statusFields: ['latestImage'],
  },
  {
    type: 'Solar Pan/Tilt Cam 2K',
    category: 'physical',
    description: 'Outdoor solar camera with status and motion detection control; only the outdoor unit is listed.',
    role: 'security',
    commands: [
      { command: 'enableMotionDetection', parameter: '—', description: 'Enable motion detection', idempotent: true },
      { command: 'disableMotionDetection', parameter: '—', description: 'Disable motion detection', idempotent: true, safetyTier: 'destructive', safetyReason: 'Disables camera motion detection and its security alerts.' },
    ],
    statusFields: ['version', 'battery', 'online', 'latestImage'],
  },
  {
    type: 'Indoor Cam',
    category: 'physical',
    description: 'Indoor security camera; listed by the cloud API but exposes no cloud status or control commands.',
    role: 'security',
    readOnly: true,
    commands: [],
  },
  {
    type: 'Pan/Tilt Cam',
    category: 'physical',
    description: 'Pan/tilt indoor security camera; listed by the cloud API but exposes no cloud status or control commands.',
    role: 'security',
    readOnly: true,
    commands: [],
  },
  {
    type: 'Pan/Tilt Cam 2K',
    category: 'physical',
    description: 'Pan/tilt indoor security camera listed in the cloud inventory.',
    role: 'security',
    readOnly: true,
    commands: [],
  },
  {
    type: 'Pan/Tilt Cam Plus 3K',
    category: 'physical',
    description: 'Pan/tilt indoor security camera; listed by the cloud API but exposes no cloud status or control commands.',
    role: 'security',
    readOnly: true,
    aliases: ['Pan/Tilt Cam Plus 2K', 'Pan/Tilt Cam Plus', 'Pan Tilt Cam Plus 3K'],
    commands: [],
  },
  {
    type: 'Remote',
    category: 'physical',
    description: 'Bluetooth wireless button remote paired to a hub or device; listed by the cloud API but exposes no cloud status or control commands.',
    role: 'other',
    readOnly: true,
    aliases: ['SwitchBot Remote', 'Remote Button', 'Wireless Remote'],
    commands: [],
  },
  {
    type: 'Kata Friends',
    category: 'physical',
    description: 'Interactive AI companion robot with comic diary generation and voice interaction.',
    role: 'other',
    commands: [
      { command: 'mode', parameter: '"Normal", "Standby", or "Sleep"', description: 'Set the operating mode', idempotent: true, exampleParams: ['Normal'] },
      { command: 'childLock', parameter: '"on" or "off"', description: 'Toggle child lock', idempotent: true, exampleParams: ['off'] },
      { command: 'backHome', parameter: 'default', description: 'Command Kata to return home', idempotent: true },
      { command: 'pictureTaking', parameter: '"on" or "off"', description: 'Toggle picture taking', idempotent: true, exampleParams: ['on'] },
      { command: 'snapshots', parameter: '"on" or "off"', description: 'Toggle snapshot mode', idempotent: true, exampleParams: ['on'] },
      { command: 'talk', parameter: '"on" or "off"', description: 'Toggle talk mode', idempotent: true, exampleParams: ['on'] },
    ],
    statusFields: ['version', 'onlineStatus', 'mode', 'status', 'childLock', 'hospitalized', 'battery'],
  },

  // ---------- Virtual IR remotes ----------
  {
    type: 'Air Conditioner',
    category: 'ir',
    description: 'IR-controlled air conditioner with on/off and full HVAC parameter control (mode, fan, temp).',
    role: 'climate',
    commands: [
      ...onOff,
      { command: 'setAll', parameter: '"<temp>,<mode>,<fan>,<on|off>"', description: 'mode: 0/1=auto 2=cool 3=dry 4=fan 5=heat; fan: 1=auto 2=low 3=mid 4=high', idempotent: true, exampleParams: ['26,2,3,on', '22,5,2,on'] },
    ],
  },
  {
    type: 'TV',
    category: 'ir',
    description: 'IR-controlled television or streaming device with channel, volume, and power commands.',
    role: 'media',
    aliases: ['IPTV', 'Streamer', 'Set Top Box'],
    commands: [
      ...onOff,
      { command: 'SetChannel', parameter: '1-999 (channel number)', description: 'Switch to a specific channel', idempotent: true, exampleParams: ['1', '15'] },
      ...irVolume,
      { command: 'channelAdd', parameter: '—', description: 'Channel up', idempotent: false },
      { command: 'channelSub', parameter: '—', description: 'Channel down', idempotent: false },
    ],
  },
  {
    type: 'DVD',
    category: 'ir',
    aliases: ['DVD Player'],
    description: 'IR-controlled disc player with playback and track navigation. Volume commands are accepted for CLI compatibility, not documented for DVD by the Cloud API.',
    role: 'media',
    commands: [
      ...irPlayback,
      ...irVolume.map((cmd) => ({ ...cmd, description: `${cmd.description} (legacy compatibility; undocumented for DVD)` })),
    ],
  },
  {
    type: 'Speaker',
    category: 'ir',
    description: 'IR-controlled speaker with playback, track navigation, and volume commands.',
    role: 'media',
    commands: [...irPlayback, ...irVolume],
  },
  {
    type: 'Fan',
    category: 'ir',
    description: 'IR-controlled fan with on/off, swing, timer, and speed preset commands.',
    role: 'fan',
    commands: [
      ...onOff,
      { command: 'swing', parameter: '—', description: 'Toggle swing', idempotent: false },
      { command: 'timer', parameter: '—', description: 'Toggle timer', idempotent: false },
      { command: 'lowSpeed', parameter: '—', description: 'Low speed', idempotent: true },
      { command: 'middleSpeed', parameter: '—', description: 'Medium speed', idempotent: true },
      { command: 'highSpeed', parameter: '—', description: 'High speed', idempotent: true },
    ],
  },
  {
    type: 'Light',
    category: 'ir',
    description: 'IR-controlled light fixture with on/off and relative brightness adjustment commands.',
    role: 'lighting',
    commands: [
      ...onOff,
      { command: 'brightnessUp', parameter: '—', description: 'Brightness up', idempotent: false },
      { command: 'brightnessDown', parameter: '—', description: 'Brightness down', idempotent: false },
    ],
  },
  ...([
    ['Projector', 'media'],
    ['Camera', 'security'],
    ['Air Purifier', 'climate'],
    ['Water Heater', 'climate'],
    ['Robot Vacuum Cleaner', 'cleaning'],
  ] as const).map(([type, role]): DeviceCatalogEntry => ({
    type,
    category: 'ir',
    description: `Virtual IR remote for ${type.toLowerCase()} power control.`,
    role,
    commands: onOff,
  })),
  {
    type: 'Others',
    category: 'ir',
    description: 'Catch-all for custom IR remotes with user-defined button names learned by a Hub.',
    role: 'other',
    commands: [
      { command: '<buttonName>', parameter: '—', description: 'User-defined custom IR button (requires --type customize)', commandType: 'customize' },
    ],
  },
];

/** Inventory and dispatch must not infer a type from a partial name. */
export function findExactCatalogEntry(
  type: string,
  catalog = getEffectiveCatalog(),
  category?: DeviceCatalogEntry['category'],
): DeviceCatalogEntry | undefined {
  const lower = type.toLowerCase();
  const matchesCategory = (entry: DeviceCatalogEntry) => category === undefined || entry.category === category;
  return catalog.find((entry) => matchesCategory(entry) && entry.type.toLowerCase() === lower)
    ?? catalog.find((entry) => matchesCategory(entry) && entry.aliases?.some((alias) => alias.toLowerCase() === lower));
}

export function canonicalizeDeviceType(deviceType: string): string {
  return findExactCatalogEntry(deviceType)?.type ?? deviceType;
}

/** Find a catalog entry by exact name, alias, or case-insensitive substring. */
export function findCatalogEntry(query: string, catalog = getEffectiveCatalog()): DeviceCatalogEntry | DeviceCatalogEntry[] | null {
  const q = query.trim().toLowerCase();
  if (!q) return null;

  const names = (e: DeviceCatalogEntry) => [e.type, ...(e.aliases ?? [])];

  const exact = findExactCatalogEntry(q, catalog);
  if (exact) return exact;

  const matches = catalog.filter((e) =>
    names(e).some((n) => n.toLowerCase().includes(q))
  );
  if (matches.length === 0) return null;
  if (matches.length === 1) return matches[0];
  return matches;
}

/**
 * Derive the safety tier for a catalog command, honouring an explicit
 * `safetyTier` when present and falling back to heuristic inference.
 *
 * The inference order is:
 *   1. Explicit `spec.safetyTier`.
 *   2. IR context (customize command OR entry.category === 'ir')
 *      → `'ir-fire-forget'`.
 *   3. Default → `'mutation'`.
 */
export function deriveSafetyTier(
  spec: CommandSpec,
  entry?: Pick<DeviceCatalogEntry, 'category'>,
): SafetyTier {
  if (spec.safetyTier) return spec.safetyTier;
  if (spec.commandType === 'customize') return 'ir-fire-forget';
  if (entry?.category === 'ir') return 'ir-fire-forget';
  return 'mutation';
}

/** Read the safety reason for a command. */
export function getCommandSafetyReason(spec: CommandSpec): string | null {
  return spec.safetyReason ?? null;
}

/**
 * Pick up to 3 non-destructive, idempotent commands an agent can safely invoke
 * to explore or exercise a device. Used by `devices describe --json` to hint
 * at concrete next steps.
 */
export function suggestedActions(entry: DeviceCatalogEntry): Array<{
  command: string;
  parameter?: string;
  description: string;
}> {
  const safe = entry.commands.filter(
    (c) =>
      c.idempotent === true &&
      deriveSafetyTier(c, entry) !== 'destructive' &&
      c.commandType !== 'customize',
  );
  const picks: CommandSpec[] = [];
  const seen = new Set<string>();
  for (const c of safe) {
    if (seen.has(c.command)) continue;
    seen.add(c.command);
    picks.push(c);
    if (picks.length >= 3) break;
  }
  return picks.map((c) => ({
    command: c.command,
    parameter: c.exampleParams?.[0],
    description: c.description,
  }));
}

// ---- Overlay loader ----------------------------------------------------
//
// Users can drop a `~/.switchbot/catalog.json` file to override or extend
// the built-in catalog without waiting on a CLI release. The overlay is a
// list of DeviceCatalogEntry objects; each entry matches on `type`:
//   - Entry with `type` matching a built-in replaces that built-in entry.
//   - Entry with a new `type` is appended.
//   - Entry with `{ type: "X", remove: true }` deletes the built-in.
//
// The overlay is loaded once per process and cached. Malformed JSON or
// files that don't match the expected shape are ignored (with a warning
// to stderr in verbose mode).

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export interface CatalogOverlayEntry extends Partial<DeviceCatalogEntry> {
  type: string;
  remove?: boolean;
}

export interface OverlayLoadResult {
  path: string;
  exists: boolean;
  entries: CatalogOverlayEntry[];
  error?: string;
}

function overlayFilePath(): string {
  return path.join(os.homedir(), '.switchbot', 'catalog.json');
}

export function getCatalogOverlayPath(): string {
  return overlayFilePath();
}

/** Read the overlay file. Never throws — returns `error` on bad files. */
export function loadCatalogOverlay(): OverlayLoadResult {
  const file = overlayFilePath();
  if (!fs.existsSync(file)) {
    return { path: file, exists: false, entries: [] };
  }
  try {
    const raw = fs.readFileSync(file, 'utf-8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return {
        path: file,
        exists: true,
        entries: [],
        error: 'overlay must be a JSON array of device catalog entries',
      };
    }
    const entries: CatalogOverlayEntry[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object' || typeof item.type !== 'string') {
        return {
          path: file,
          exists: true,
          entries: [],
          error: 'every overlay entry must be an object with a string `type`',
        };
      }
      entries.push(item as CatalogOverlayEntry);
    }
    return { path: file, exists: true, entries };
  } catch (err) {
    return {
      path: file,
      exists: true,
      entries: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

let overlayCache: OverlayLoadResult | null = null;

function overlayOnce(): OverlayLoadResult {
  if (overlayCache === null) overlayCache = loadCatalogOverlay();
  return overlayCache;
}

/** Clear the overlay cache (test helper; also useful for `catalog refresh`). */
export function resetCatalogOverlayCache(): void {
  overlayCache = null;
}

/** Migrate persisted type keys, not search aliases or partial names. A current
 * key is authoritative when both spellings are present, in either file order. */
export function effectiveOverlayEntries(entries: CatalogOverlayEntry[]): CatalogOverlayEntry[] {
  const legacy = 'AI Art Frame Luma';
  const canonical = 'AI Art Frame 2';
  if (!entries.some((entry) => entry.type === legacy)) return entries;
  if (entries.some((entry) => entry.type === canonical)) return entries.filter((entry) => entry.type !== legacy);
  return entries.map((entry) => entry.type === legacy ? { ...entry, type: canonical } : entry);
}

/** Merge built-in catalog with the on-disk overlay. */
export function getEffectiveCatalog(): DeviceCatalogEntry[] {
  const overlay = overlayOnce();
  if (!overlay.entries.length) return DEVICE_CATALOG;

  const byType = new Map<string, DeviceCatalogEntry>();
  for (const e of DEVICE_CATALOG) byType.set(e.type, e);

  for (const entry of effectiveOverlayEntries(overlay.entries)) {
    if (entry.remove) {
      byType.delete(entry.type);
      continue;
    }
    const existing = byType.get(entry.type);
    if (existing) {
      byType.set(entry.type, { ...existing, ...entry } as DeviceCatalogEntry);
    } else if (entry.category && entry.commands) {
      // New entry — require the fields the renderer needs. Missing fields
      // would make the new entry crash later, so skip silently rather than
      // ship half-valid data to the user.
      byType.set(entry.type, entry as DeviceCatalogEntry);
    }
  }

  return Array.from(byType.values());
}
