import { UsageError } from '../utils/output.js';
import { CSS_COLORS } from './css-colors.js';
import { canonicalizeDeviceType } from './catalog.js';

export const AC_MODE_MAP: Record<string, number> = { auto: 1, cool: 2, dry: 3, fan: 4, heat: 5 };
export const AC_FAN_MAP: Record<string, number> = { auto: 1, low: 2, mid: 3, high: 4 };
export const CURTAIN_MODE_MAP: Record<string, string> = { default: 'ff', performance: '0', silent: '1' };
export const RELAY_MODE_MAP: Record<string, number> = { toggle: 0, edge: 1, detached: 2, momentary: 3 };
const BLIND_DIRECTION = new Set(['up', 'down']);
const WEATHER_STATION_TEXT_COMMANDS = new Set(['customQuote', 'customPage']);
const LIGHT_EFFECT_DEVICES: Record<string, true> = {
  'Permanent Outdoor Lights': true,
  'RGBIC Neon Rope Light': true,
  'RGBIC Neon Wire Rope Light': true,
  'RGBICWW Ceiling Light': true,
  'RGBICWW Floor Lamp': true,
  'RGBICWW Strip Light': true,
  'RGBICWW Light Bars': true,
};

// ---- Semantic-flag builders (used by `devices expand`) --------------------

export function buildAcSetAll(opts: {
  temp?: string; mode?: string; fan?: string; power?: string;
}): string {
  if (!opts.temp) throw new UsageError('--temp is required for setAll (e.g. --temp 26)');
  if (!opts.mode) throw new UsageError('--mode is required for setAll (auto|cool|dry|fan|heat)');
  if (!opts.fan) throw new UsageError('--fan is required for setAll (auto|low|mid|high)');
  if (!opts.power) throw new UsageError('--power is required for setAll (on|off)');

  const temp = parseInt(opts.temp, 10);
  if (!Number.isFinite(temp) || temp < 16 || temp > 30) {
    throw new UsageError(`--temp must be an integer between 16 and 30 (got "${opts.temp}")`);
  }
  const modeInt = AC_MODE_MAP[opts.mode.toLowerCase()];
  if (modeInt === undefined) {
    throw new UsageError(`--mode must be one of: auto, cool, dry, fan, heat (got "${opts.mode}")`);
  }
  const fanInt = AC_FAN_MAP[opts.fan.toLowerCase()];
  if (fanInt === undefined) {
    throw new UsageError(`--fan must be one of: auto, low, mid, high (got "${opts.fan}")`);
  }
  const power = opts.power.toLowerCase();
  if (power !== 'on' && power !== 'off') {
    throw new UsageError(`--power must be "on" or "off" (got "${opts.power}")`);
  }
  return `${temp},${modeInt},${fanInt},${power}`;
}

export function buildCurtainSetPosition(opts: {
  position?: string; mode?: string;
}): string {
  if (!opts.position) throw new UsageError('--position is required (0-100)');
  const pos = parseInt(opts.position, 10);
  if (!Number.isFinite(pos) || pos < 0 || pos > 100) {
    throw new UsageError(`--position must be an integer between 0 and 100 (got "${opts.position}")`);
  }
  const modeStr = opts.mode ? CURTAIN_MODE_MAP[opts.mode.toLowerCase()] : 'ff';
  if (modeStr === undefined) {
    throw new UsageError(`--mode must be one of: default, performance, silent (got "${opts.mode}")`);
  }
  return `0,${modeStr},${pos}`;
}

export function buildBlindTiltSetPosition(opts: {
  direction?: string; angle?: string;
}): string {
  if (!opts.direction) throw new UsageError('--direction is required (up|down)');
  if (!opts.angle) throw new UsageError('--angle is required (0-100)');
  const dir = opts.direction.toLowerCase();
  if (!BLIND_DIRECTION.has(dir)) {
    throw new UsageError(`--direction must be "up" or "down" (got "${opts.direction}")`);
  }
  const angle = parseInt(opts.angle, 10);
  if (!Number.isFinite(angle) || angle < 0 || angle > 100) {
    throw new UsageError(`--angle must be an integer between 0 and 100 (got "${opts.angle}")`);
  }
  if (angle % 2 !== 0) {
    throw new UsageError(`--angle must be a multiple of 2 (got "${opts.angle}"). Example: --angle 50`);
  }
  return `${dir};${angle}`;
}

export function buildRelaySetMode(opts: {
  channel?: string; mode?: string;
}, deviceType = 'Relay Switch 2PM'): string {
  const dualChannel = deviceType === 'Relay Switch 2PM';
  if (dualChannel && !opts.channel) throw new UsageError('--channel is required (1 or 2)');
  if (!dualChannel && opts.channel !== undefined && opts.channel !== '1') {
    throw new UsageError('--channel must be 1 when specified for a single-channel Relay Switch');
  }
  if (!opts.mode) throw new UsageError('--mode is required (toggle|edge|detached|momentary)');
  const mode = opts.mode.toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(RELAY_MODE_MAP, mode)) {
    throw new UsageError(`--mode must be one of: toggle, edge, detached, momentary (got "${opts.mode}")`);
  }
  const modeInt = RELAY_MODE_MAP[mode];
  const raw = dualChannel ? `${opts.channel};${modeInt}` : String(modeInt);
  const result = validateParameter(deviceType, 'setMode', raw);
  if (!result.ok) throw new UsageError(result.error);
  return result.normalized ?? raw;
}

export function buildBrightnessSet(opts: { brightness?: string }, deviceType?: string): string {
  const [min, max] = (deviceType && brightnessRange(deviceType)) || [1, 100];
  if (!opts.brightness) throw new UsageError(`--brightness is required (${min}-${max})`);
  const b = parseInt(opts.brightness, 10);
  if (!Number.isFinite(b) || b < min || b > max) {
    throw new UsageError(`--brightness must be an integer between ${min} and ${max} (got "${opts.brightness}")`);
  }
  return String(b);
}

export function buildColorSet(opts: { color?: string }): string {
  if (!opts.color) throw new UsageError('--color is required (e.g. "255:0:0", "#FF0000", "red")');
  const result = validateSetColor(opts.color);
  if (!result.ok) throw new UsageError(result.error);
  return result.normalized ?? opts.color;
}

export function buildColorTemperatureSet(opts: { colorTemp?: string }): string {
  if (!opts.colorTemp) throw new UsageError('--color-temp is required (2700-6500)');
  const result = validateSetColorTemperature(opts.colorTemp);
  if (!result.ok) throw new UsageError(result.error);
  return result.normalized ?? opts.colorTemp;
}

// ---- Raw-parameter validator (used by `devices command`) ------------------

export type ValidateResult =
  | { ok: true; normalized?: string }
  | { ok: false; error: string };

export function isWeatherStationTextCommand(deviceType: string | undefined, command: string | undefined): boolean {
  return deviceType !== undefined && command !== undefined &&
    WEATHER_STATION_TEXT_COMMANDS.has(command) && canonicalizeDeviceType(deviceType) === 'WeatherStation';
}

export function parseParameterForWire(parameter: string | undefined, deviceType?: string, command?: string): unknown {
  if (parameter === undefined) return 'default';
  if (isWeatherStationTextCommand(deviceType, command)) return parameter;
  const trimmed = parameter.trim();
  // S30 selfClean explicitly takes a JSON number; other scalar commands use strings.
  if (command === 'selfClean' && deviceType && canonicalizeDeviceType(deviceType) === 'Robot Vacuum Cleaner S30' && /^[1-4]$/.test(trimmed)) {
    return Number(trimmed);
  }
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      return JSON.parse(parameter);
    } catch {
      return parameter;
    }
  }
  return parameter;
}

/**
 * Validate a CLI string or a typed JSON parameter for (deviceType, command)
 * combos where the shape is well-defined. Unknown combos pass through so
 * `devices command` remains a usable escape hatch for types/commands the
 * CLI hasn't modelled yet.
 *
 * On passthrough, `normalized` is left undefined so the caller keeps the
 * original parameter value (preserving the `undefined → "default"` default
 * for no-arg commands).
 */
export function validateParameter(
  deviceType: string | undefined,
  command: string,
  parameter: unknown,
): ValidateResult {
  if (!deviceType) return { ok: true };
  if (isWeatherStationTextCommand(deviceType, command)) {
    return typeof parameter === 'string'
      ? { ok: true }
      : { ok: false, error: `${command} requires a string parameter.` };
  }
  const dt = canonicalizeDeviceType(deviceType);
  const raw = parameter === undefined || typeof parameter === 'string' ? parameter : JSON.stringify(parameter);

  // --- Air Conditioner ---
  if (dt === 'Air Conditioner' && command === 'setAll') {
    return validateAcSetAll(raw);
  }

  // --- Curtain ---
  if (dt.startsWith('Curtain') && command === 'setPosition') {
    return validateCurtainSetPosition(raw);
  }

  // --- Blind Tilt ---
  if (dt.startsWith('Blind Tilt') && command === 'setPosition') {
    return validateBlindTiltSetPosition(raw);
  }

  // --- Relay Switch ---
  if ((dt === 'Relay Switch 1' || dt === 'Relay Switch 1PM') && command === 'setMode') {
    return validateIntRange(raw, 'setMode', 0, 3, 'Relay Switch mode (0=toggle 1=edge 2=detached 3=momentary)');
  }
  if (dt === 'Relay Switch 2PM' && command === 'setMode') {
    return validateRelay2PmSetMode(raw);
  }
  if (dt === 'Relay Switch 2PM' && (command === 'turnOn' || command === 'turnOff' || command === 'toggle')) {
    return validateRelayChannel(raw);
  }
  if (dt === 'Relay Switch 2PM' && command === 'setPosition') {
    return validateIntRange(raw, 'setPosition', 0, 100, 'Relay Switch 2PM roller-shade percentage');
  }

  if (command === 'setLightEffect' && LIGHT_EFFECT_DEVICES[dt] === true) {
    return validateLightEffect(raw);
  }
  if (dt === 'RGBICWW Light Bars') {
    switch (command) {
      case 'setBrightnessAndTemperature':
      case 'setMusicColorMode':
      case 'setMusicParamMode':
      case 'setEffectColorMode':
      case 'setEffectSpeedMode':
      case 'setSegmentColorMode':
        return validateLightBarsObject(command, raw);
    }
  }
  // --- Lighting ---
  if (command === 'setBrightness' && isBrightnessDevice(dt)) {
    return validateSetBrightness(raw, dt);
  }
  if (command === 'setColor' && isColorDevice(dt)) {
    return validateSetColor(raw);
  }
  if (command === 'setColorTemperature' && isColorTemperatureDevice(dt)) {
    return validateSetColorTemperature(raw);
  }

  // --- AI Art Frame ---
  if (dt === 'AI Art Frame' || dt === 'AI Art Frame 2') {
    if (command === 'uploadImage') return validateArtFrameUploadImage(raw);
    if (command === 'deleteImage') return validateExactEnum(raw, command, ['random', 'newest', 'oldest']);
  }

  // --- Humidifier ---
  if (dt === 'Humidifier' && command === 'setMode') {
    return validateHumidifierSetMode(raw);
  }
  if (dt === 'Humidifier2' && command === 'setMode') {
    return validateHumidifier2SetMode(raw);
  }
  if (dt === 'Humidifier2' && command === 'setChildLock') {
    return validateEnum(raw, 'setChildLock', ['true', 'false']);
  }

  // --- RGBICWW Ceiling Light ---
  if (dt === "RGBICWW Ceiling Light" && command === "setMainLightBrightness") {
    return validateIntRange(raw, "setMainLightBrightness", 1, 100, "main-light brightness percentage");
  }

  if (dt === "RGBICWW Ceiling Light" && command === "setMainLightColorTemp") {
    return validateIntRange(raw, "setMainLightColorTemp", 2700, 6500, "main-light color temperature in Kelvin");
  }
  if (dt === "RGBICWW Ceiling Light" && command === "setColorLightBrightness") {
    return validateIntRange(raw, "setColorLightBrightness", 1, 100, "color-light brightness percentage");
  }
  if (dt === "RGBICWW Ceiling Light" && command === "setColorLightRGB") {
    return validateRgbTriplet(raw, "setColorLightRGB");
  }

  // --- Kata Friends ---
  if (dt === "Kata Friends" && command === "mode") {
    return validateExactEnum(raw, "mode", ["Normal", "Standby", "Sleep"]);
  }
  if (dt === "Kata Friends" && ["childLock", "pictureTaking", "snapshots", "talk"].includes(command)) {
    return validateExactEnum(raw, command, ["on", "off"]);
  }

  // --- Air Purifier VOC ---
  if (isAirPurifierDevice(dt) && command === 'setMode') {
    return validateAirPurifierSetMode(raw);
  }
  if (isAirPurifierDevice(dt) && command === 'setChildLock') {
    return validateEnum(raw, 'setChildLock', ['0', '1']);
  }

  // --- Robot Vacuums ---
  if (isPowLevelVacuum(dt) && command === 'PowLevel') {
    return validateIntRange(raw, 'PowLevel', 0, 3, 'suction level (0=Quiet 1=Standard 2=Strong 3=Max)');
  }
  if ((isComboVacuum(dt) || isWaterLevelVacuum(dt) || isFloorCleaningVacuum(dt)) && command === 'startClean') {
    return validateVacuumStartClean(raw, dt);
  }
  if ((isComboVacuum(dt) || isWaterLevelVacuum(dt) || isFloorCleaningVacuum(dt)) && command === 'setVolume') {
    return validateIntRange(raw, 'setVolume', 0, 100, 'volume percentage');
  }
  if ((isComboVacuum(dt) || isWaterLevelVacuum(dt) || isFloorCleaningVacuum(dt)) && command === 'changeParam') {
    return validateVacuumChangeParam(raw, dt);
  }
  if (dt === 'Robot Vacuum Cleaner S30' && command === 'selfClean') {
    return validateIntRange(raw, command, 1, 4, '1=wash mop, 2=start drying, 3=stop drying, 4=empty dustbin');
  }
  if (isFloorCleaningVacuum(dt) && command === 'selfClean') {
    return validateEnum(raw, 'selfClean', ['1', '2', '3'], '1=wash mop, 2=dry, 3=terminate');
  }

  // --- Circulator Fan ---
  if (isCirculatorFan(dt) && command === 'setNightLightMode') {
    return validateEnum(raw, 'setNightLightMode', ['off', '1', '2']);
  }
  if (isCirculatorFan(dt) && command === 'setWindMode') {
    return validateEnum(raw, 'setWindMode', ['direct', 'natural', 'sleep', 'baby']);
  }
  if (isCirculatorFan(dt) && command === 'setWindSpeed') {
    return validateIntRange(raw, 'setWindSpeed', 1, 100, 'fan speed percentage');
  }
  if (isCirculatorFan(dt) && command === 'closeDelay') {
    return validateIntRange(raw, 'closeDelay', 1, 36000, 'auto-off delay in seconds');
  }
  if (dt === 'Battery Circulator Fan 2 Pro' && command === 'setNightLightMode') {
    return validateEnum(raw, 'setNightLightMode', ['off', '0', '1']);
  }
  if (dt === 'Battery Circulator Fan 2 Pro' && command === 'setWindMode') {
    return validateEnum(raw, 'setWindMode', ['direct', 'natural', 'sleep', 'hurricane']);
  }
  if (dt === 'Battery Circulator Fan 2 Pro' && command === 'setWindSpeed') {
    return validateIntRange(raw, 'setWindSpeed', 1, 100, 'fan speed percentage');
  }

  // --- Smart Radiator Thermostat ---
  if (dt === 'Smart Radiator Thermostat' && command === 'setMode') {
    return validateIntRange(raw, 'setMode', 0, 5, 'mode (0=schedule 1=manual 2=off 3=eco 4=comfort 5=quickHeat)');
  }
  if (dt === 'Smart Radiator Thermostat' && command === 'setManualModeTemperature') {
    return validateIntRange(raw, 'setManualModeTemperature', 4, 35, 'temperature in °C');
  }

  // --- Keypad / Lock Vision ---
  const keypad = dt === 'Keypad' || dt === 'Keypad Vision';
  const lockVision = dt === 'Lock Vision' || dt === 'Lock Vision Pro';
  if ((keypad || lockVision) && command === 'createKey') {
    return validatePasscodeCreateKey(raw, keypad);
  }
  if ((keypad || lockVision) && command === 'deleteKey') {
    return validatePasscodeDeleteKey(raw, keypad);
  }

  // --- TV (IR) ---
  if (dt === 'TV' && command === 'SetChannel') {
    return validateIntRange(raw, 'SetChannel', 1, 999, 'channel number');
  }

  // --- Roller Shade ---
  if (dt === 'Roller Shade' && command === 'setPosition') {
    return validateIntRange(raw, 'setPosition', 0, 100, 'position percentage (0=open, 100=closed)');
  }

  return { ok: true };
}

function validateLightEffect(raw: string | undefined): ValidateResult {
  let value: unknown;
  try {
    value = JSON.parse(raw ?? '');
  } catch {
    return { ok: false, error: 'setLightEffect requires a JSON object with integer effectId 0-25.' };
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, error: 'setLightEffect requires a JSON object with integer effectId 0-25.' };
  }
  const effectId = (value as Record<string, unknown>).effectId;
  if (typeof effectId !== 'number' || !Number.isInteger(effectId) || effectId < 0 || effectId > 25) {
    return { ok: false, error: 'setLightEffect requires an integer effectId between 0 and 25.' };
  }
  return { ok: true, normalized: JSON.stringify(value) };
}

function validateLightBarsObject(command: string, raw: string | undefined): ValidateResult {
  let value: unknown;
  try {
    value = JSON.parse(raw ?? '');
  } catch {
    return { ok: false, error: `${command} requires a JSON object.` };
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, error: `${command} requires a JSON object.` };
  }
  const object = value as Record<string, unknown>;
  const integer = (key: string, min: number, max: number): boolean =>
    typeof object[key] === 'number' && Number.isInteger(object[key]) && object[key] >= min && object[key] <= max;
  const color = (input: unknown): string | null => {
    if (typeof input !== 'string') return null;
    const result = validateRgbTriplet(input, command);
    return result.ok ? result.normalized ?? input : null;
  };
  const colors = (): boolean => {
    if (!Array.isArray(object.colorList)) return false;
    for (let i = 0; i < object.colorList.length; i++) {
      const normalized = color(object.colorList[i]);
      if (normalized === null) return false;
      object.colorList[i] = normalized;
    }
    return true;
  };
  let valid = false;
  let expected = '';
  switch (command) {
    case 'setBrightnessAndTemperature':
      valid = integer('brightness', 0, 100) && integer('temperature', 2700, 6500);
      expected = 'integer brightness 0-100 and temperature 2700-6500';
      break;
    case 'setMusicColorMode':
      valid = colors();
      expected = 'colorList array of R:G:B strings';
      break;
    case 'setMusicParamMode':
      valid = integer('musicMode', 0, 5) && integer('musicLevel', 1, 100) &&
        integer('sensitivity', 1, 100) && integer('controllerMode', 0, 2);
      expected = 'integer musicMode 0-5, musicLevel/sensitivity 1-100, controllerMode 0-2';
      break;
    case 'setEffectColorMode':
      valid = typeof object.style === 'number' && Number.isInteger(object.style) && colors();
      expected = 'integer style and colorList array of R:G:B strings';
      break;
    case 'setEffectSpeedMode':
      valid = integer('speed', 1, 255);
      expected = 'integer speed 1-255';
      break;
    case 'setSegmentColorMode': {
      const normalized = color(object.color);
      valid = normalized !== null && integer('lightIndex', 0, 11);
      if (normalized !== null) object.color = normalized;
      expected = 'color R:G:B and integer lightIndex 0-11';
      break;
    }
  }
  return valid
    ? { ok: true, normalized: JSON.stringify(object) }
    : { ok: false, error: `${command} requires ${expected}.` };
}

function isBrightnessDevice(deviceType: string): boolean {
  return brightnessRange(deviceType) !== null;
}

export function brightnessRange(deviceType: string): [number, number] | null {
  if (
    deviceType === 'Color Bulb' ||
    deviceType === 'Strip Light' ||
    deviceType === 'Ceiling Light' ||
    deviceType === 'Ceiling Light Pro'
  ) {
    return [1, 100];
  }
  if (
    deviceType === 'Floor Lamp' ||
    deviceType === 'Strip Light 3' ||
    deviceType === 'RGBICWW Strip Light' ||
    deviceType === 'RGBICWW Light Bars' ||
    deviceType === 'RGBICWW Floor Lamp' ||
    deviceType === 'RGBIC Neon Wire Rope Light' ||
    deviceType === 'RGBIC Neon Rope Light' ||
    deviceType === 'Candle Warmer Lamp' ||
    deviceType === 'Permanent Outdoor Lights'
  ) {
    return [0, 100];
  }
  if (
    deviceType === 'Light Strip' ||
    deviceType === 'Dimmer' ||
    deviceType === 'Fill Light'
  ) {
    return [1, 100];
  }
  return null;
}

function isColorDevice(deviceType: string): boolean {
  return (
    deviceType === 'Color Bulb' ||
    deviceType === 'Strip Light' ||
    deviceType === 'Strip Light 3' ||
    deviceType === 'Floor Lamp' ||
    deviceType === 'RGBICWW Strip Light' ||
    deviceType === 'RGBICWW Light Bars' ||
    deviceType === 'RGBICWW Floor Lamp' ||
    deviceType === 'RGBIC Neon Wire Rope Light' ||
    deviceType === 'RGBIC Neon Rope Light' ||
    deviceType === 'Light Strip' ||
    deviceType === 'Fill Light' ||
    deviceType === 'Permanent Outdoor Lights'
  );
}

function isColorTemperatureDevice(deviceType: string): boolean {
  return (
    deviceType === 'Color Bulb' ||
    deviceType === 'Floor Lamp' ||
    deviceType === 'Strip Light 3' ||
    deviceType === 'Ceiling Light' ||
    deviceType === 'Ceiling Light Pro' ||
    deviceType === 'RGBICWW Strip Light' ||
    deviceType === 'RGBICWW Light Bars' ||
    deviceType === 'RGBICWW Floor Lamp' ||
    deviceType === 'Light Strip' ||
    deviceType === 'Dimmer' ||
    deviceType === 'Fill Light' ||
    deviceType === 'Permanent Outdoor Lights'
  );
}

function isAirPurifierDevice(deviceType: string): boolean {
  return (
    deviceType === 'Air Purifier VOC' ||
    deviceType === 'Air Purifier Table VOC' ||
    deviceType === 'Air Purifier PM2.5' ||
    deviceType === 'Air Purifier Table PM2.5'
  );
}

function isPowLevelVacuum(deviceType: string): boolean {
  return (
    deviceType === 'Robot Vacuum Cleaner S1' ||
    deviceType === 'Robot Vacuum Cleaner S1 Plus' ||
    deviceType === 'K10+' ||
    deviceType === 'K10+ Pro'
  );
}

function isComboVacuum(deviceType: string): boolean {
  return deviceType === 'K10+ Pro Combo' || deviceType === 'Robot Vacuum Cleaner K10+ Pro Combo';
}

function isWaterLevelVacuum(deviceType: string): boolean {
  return (
    deviceType === 'K20+ Pro' ||
    deviceType === 'Robot Vacuum Cleaner K20+ Pro' ||
    deviceType === 'Robot Vacuum Cleaner K20 Plus Pro' ||
    deviceType === 'K11+' ||
    deviceType === 'Robot Vacuum Cleaner K11+' ||
    deviceType === 'Robot Vacuum Cleaner K11 Plus' ||
    deviceType === 'Robot Vacuum Cleaner K11 Plus Pro'
  );
}

function isFloorCleaningVacuum(deviceType: string): boolean {
  return (
    deviceType === 'Floor Cleaning Robot S10' ||
    deviceType === 'Robot Vacuum Cleaner S30' ||
    deviceType === 'S20' ||
    deviceType === 'Robot Vacuum Cleaner S20'
  );
}

function isCirculatorFan(deviceType: string): boolean {
  return (
    deviceType === 'Battery Circulator Fan' ||
    deviceType === 'Circulator Fan' ||
    deviceType === 'Standing Circulator Fan'
  );
}

export function isLightingCommandSupported(deviceType: string, command: string): boolean {
  const dt = canonicalizeDeviceType(deviceType);
  if (command === 'setBrightness') return isBrightnessDevice(dt);
  if (command === 'setColorTemperature') return isColorTemperatureDevice(dt);
  if (command === 'setColor') return isColorDevice(dt);
  return false;
}

function isNumericish(v: unknown): boolean {
  if (typeof v === 'number') return true;
  if (typeof v === 'string' && v.trim() !== '') return true;
  return false;
}

function validateSetBrightness(raw: string | undefined, deviceType: string): ValidateResult {
  const [min, max] = brightnessRange(deviceType) ?? [1, 100];
  if (raw === undefined || raw === '' || raw === 'default') {
    return {
      ok: false,
      error: `setBrightness requires an integer ${min}-${max} (percent). Example: "50".`,
    };
  }
  const parsed = parseStrictInt(raw);
  if (!parsed.ok) {
    return {
      ok: false,
      error: `setBrightness must be an integer ${min}-${max}, got ${JSON.stringify(raw)}. ${hintBrightnessRetry(min, max)}`,
    };
  }
  const n = parsed.value;
  if (n < min || n > max) {
    return {
      ok: false,
      error: `setBrightness must be an integer ${min}-${max}, got "${raw}". ${hintBrightnessRetry(min, max)}`,
    };
  }
  return { ok: true, normalized: String(n) };
}

function hintBrightnessRetry(min = 1, max = 100): string {
  return `Ask the user whether they meant a percentage (${min}-${max}). Example: "50".`;
}

// B-12: setColor accepts R:G:B, R,G,B, #RRGGBB, #RGB, or a CSS Level 4 named
// color. All forms are normalized to `R:G:B` (the only wire shape SwitchBot
// accepts) so the caller can POST the result unchanged.
const CUSTOM_COLORS: Record<string, [number, number, number]> = {
  warm: [255, 180, 100],
};

const NAMED_COLORS: Record<string, [number, number, number]> = {
  ...CSS_COLORS,
  ...CUSTOM_COLORS,
};

function validateSetColor(raw: string | undefined): ValidateResult {
  if (raw === undefined || raw === '' || raw === 'default') {
    return {
      ok: false,
      error: `setColor requires a color. Use a CSS color name (e.g. coral, teal, salmon), hex (#RRGGBB / #RGB), or R:G:B format.`,
    };
  }
  const trimmed = stripQuotes(raw.trim());

  // Named color.
  const named = NAMED_COLORS[trimmed.toLowerCase()];
  if (named) {
    return { ok: true, normalized: `${named[0]}:${named[1]}:${named[2]}` };
  }

  // Hex #RRGGBB or #RGB.
  if (trimmed.startsWith('#')) {
    const hex = trimmed.slice(1);
    if (/^[0-9a-fA-F]{6}$/.test(hex)) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      return { ok: true, normalized: `${r}:${g}:${b}` };
    }
    if (/^[0-9a-fA-F]{3}$/.test(hex)) {
      const r = parseInt(hex[0] + hex[0], 16);
      const g = parseInt(hex[1] + hex[1], 16);
      const b = parseInt(hex[2] + hex[2], 16);
      return { ok: true, normalized: `${r}:${g}:${b}` };
    }
    return {
      ok: false,
      error: `setColor "${raw}" is not valid hex. ${hintColorRetry()}`,
    };
  }

  // R:G:B or R,G,B — pick whichever separator appears.
  const sep = trimmed.includes(':') ? ':' : trimmed.includes(',') ? ',' : null;
  if (!sep) {
    return {
      ok: false,
      error: `setColor "${raw}" is not a recognized format. ${hintColorRetry()}`,
    };
  }
  const parts = trimmed.split(sep).map((s) => s.trim());
  if (parts.length !== 3) {
    return {
      ok: false,
      error: `setColor expects 3 components (R${sep}G${sep}B), got ${parts.length} (${JSON.stringify(raw)}). ${hintColorRetry()}`,
    };
  }
  const nums: number[] = [];
  for (const p of parts) {
    if (!/^-?\d+$/.test(p)) {
      return {
        ok: false,
        error: `setColor component "${p}" is not an integer. ${hintColorRetry()}`,
      };
    }
    const n = Number(p); // number-ok: regex-guarded above
    if (!Number.isInteger(n) || n < 0 || n > 255) {
      return {
        ok: false,
        error: `setColor components must be integers 0-255, got "${p}". ${hintColorRetry()}`,
      };
    }
    nums.push(n);
  }
  return { ok: true, normalized: `${nums[0]}:${nums[1]}:${nums[2]}` };
}

function hintColorRetry(): string {
  return `Expected "R:G:B" (e.g. "255:0:0"), "#RRGGBB", "#RGB", "R,G,B", or a named color.`;
}

function validateSetColorTemperature(raw: string | undefined): ValidateResult {
  if (raw === undefined || raw === '' || raw === 'default') {
    return {
      ok: false,
      error: `setColorTemperature requires an integer Kelvin value 2700-6500. Example: "4000".`,
    };
  }
  const parsed = parseStrictInt(raw);
  if (!parsed.ok) {
    return {
      ok: false,
      error: `setColorTemperature must be an integer 2700-6500, got ${JSON.stringify(raw)}.`,
    };
  }
  const n = parsed.value;
  if (n < 2700 || n > 6500) {
    return {
      ok: false,
      error: `setColorTemperature must be an integer 2700-6500, got "${raw}".`,
    };
  }
  return { ok: true, normalized: String(n) };
}

function validateAcSetAll(raw: string | undefined): ValidateResult {
  if (raw === undefined || raw === '' || raw === 'default') {
    return {
      ok: false,
      error: `setAll requires a parameter "<temp>,<mode>,<fan>,<on|off>". Example: "26,2,2,on".`,
    };
  }
  const stripped = stripQuotes(raw.trim());
  if (stripped.startsWith('{') || stripped.startsWith('[')) {
    return {
      ok: false,
      error: `setAll parameter must be a CSV string like "26,2,2,on", not JSON (got ${JSON.stringify(raw)}).`,
    };
  }
  const parts = stripped.split(',');
  if (parts.length !== 4) {
    return {
      ok: false,
      error: `setAll expects 4 comma-separated fields "<temp>,<mode>,<fan>,<on|off>", got ${parts.length} (${JSON.stringify(raw)}). Example: "26,2,2,on".`,
    };
  }
  const [tempStr, modeStr, fanStr, powerStr] = parts.map((s) => s.trim());

  const tempP = parseStrictInt(tempStr);
  if (!tempP.ok || tempP.value < 16 || tempP.value > 30) {
    return {
      ok: false,
      error: `setAll field 1 (temp) must be an integer 16-30, got "${tempStr}". Example: "26,2,2,on".`,
    };
  }
  const temp = tempP.value;
  const modeP = parseStrictInt(modeStr);
  if (!modeP.ok || modeP.value < 0 || modeP.value > 5) {
    return {
      ok: false,
      error: `setAll field 2 (mode) must be 0-5 (0/1=auto 2=cool 3=dry 4=fan 5=heat), got "${modeStr}". Example: "26,2,2,on".`,
    };
  }
  const mode = modeP.value;
  const fanP = parseStrictInt(fanStr);
  if (!fanP.ok || fanP.value < 1 || fanP.value > 4) {
    return {
      ok: false,
      error: `setAll field 3 (fan) must be 1-4 (1=auto 2=low 3=mid 4=high), got "${fanStr}". Example: "26,2,2,on".`,
    };
  }
  const fan = fanP.value;
  const power = powerStr.toLowerCase();
  if (power !== 'on' && power !== 'off') {
    return {
      ok: false,
      error: `setAll field 4 (power) must be "on" or "off", got "${powerStr}". Example: "26,2,2,on".`,
    };
  }
  return { ok: true, normalized: `${temp},${mode},${fan},${power}` };
}

function validateCurtainSetPosition(raw: string | undefined): ValidateResult {
  if (raw === undefined || raw === '' || raw === 'default') {
    return {
      ok: false,
      error: `setPosition requires a parameter. Expected: "<0-100>" or "<index>,<ff|0|1>,<0-100>". Example: "50" or "0,ff,50".`,
    };
  }
  const stripped = stripQuotes(raw.trim());
  if (!stripped.includes(',')) {
    const posP = parseStrictInt(stripped);
    if (!posP.ok || posP.value < 0 || posP.value > 100) {
      return {
        ok: false,
        error: `setPosition must be an integer 0-100, got "${raw}". Example: "50".`,
      };
    }
    return { ok: true, normalized: String(posP.value) };
  }
  const parts = stripped.split(',').map((s) => s.trim());
  if (parts.length !== 3) {
    return {
      ok: false,
      error: `setPosition tuple form expects 3 comma-separated fields "<index>,<ff|0|1>,<0-100>", got ${parts.length} (${JSON.stringify(raw)}).`,
    };
  }
  const [idxStr, modeStr, posStr] = parts;
  const idxP = parseStrictInt(idxStr);
  if (!idxP.ok || idxP.value < 0) {
    return {
      ok: false,
      error: `setPosition field 1 (index) must be a non-negative integer, got "${idxStr}".`,
    };
  }
  const idx = idxP.value;
  const modeLower = modeStr.toLowerCase();
  if (!['ff', '0', '1'].includes(modeLower)) {
    return {
      ok: false,
      error: `setPosition field 2 (mode) must be "ff", "0", or "1", got "${modeStr}". (ff=default, 0=performance, 1=silent)`,
    };
  }
  const posP = parseStrictInt(posStr);
  if (!posP.ok || posP.value < 0 || posP.value > 100) {
    return {
      ok: false,
      error: `setPosition field 3 (position) must be an integer 0-100, got "${posStr}".`,
    };
  }
  const pos = posP.value;
  return { ok: true, normalized: `${idx},${modeLower},${pos}` };
}

function validateBlindTiltSetPosition(raw: string | undefined): ValidateResult {
  if (raw === undefined || raw === '' || raw === 'default') {
    return {
      ok: false,
      error: `Blind Tilt setPosition requires a parameter. Expected: "<up|down>;<0-100>". Example: "up;50".`,
    };
  }
  const stripped = stripQuotes(raw.trim());
  const parts = stripped.split(';');
  if (parts.length !== 2) {
    return {
      ok: false,
      error: `Blind Tilt setPosition expects "<up|down>;<angle>", got ${JSON.stringify(raw)}. Example: "up;50".`,
    };
  }
  const dir = parts[0].trim().toLowerCase();
  if (!BLIND_DIRECTION.has(dir)) {
    return {
      ok: false,
      error: `Blind Tilt setPosition direction must be "up" or "down", got "${parts[0]}".`,
    };
  }
  const angleP = parseStrictInt(parts[1].trim());
  if (!angleP.ok || angleP.value < 0 || angleP.value > 100) {
    return {
      ok: false,
      error: `Blind Tilt setPosition angle must be an integer 0-100, got "${parts[1]}".`,
    };
  }
  const angle = angleP.value;
  if (angle % 2 !== 0) {
    return {
      ok: false,
      error: `Blind Tilt setPosition angle must be a multiple of 2, got "${parts[1]}". Example: "up;48".`,
    };
  }
  return { ok: true, normalized: `${dir};${angle}` };
}

function validateRelay2PmSetMode(raw: string | undefined): ValidateResult {
  if (raw === undefined || raw === '' || raw === 'default') {
    return {
      ok: false,
      error: `Relay Switch setMode requires a parameter. Expected: "<1|2>;<0|1|2|3>". Example: "1;1" (channel 1, edge mode).`,
    };
  }
  const stripped = stripQuotes(raw.trim());
  const parts = stripped.split(';');
  if (parts.length !== 2) {
    return {
      ok: false,
      error: `Relay Switch setMode expects "<channel>;<mode>", got ${JSON.stringify(raw)}. Example: "1;1".`,
    };
  }
  const chP = parseStrictInt(parts[0]);
  if (!chP.ok || (chP.value !== 1 && chP.value !== 2)) {
    return {
      ok: false,
      error: `Relay Switch setMode channel must be 1 or 2, got "${parts[0]}".`,
    };
  }
  const ch = chP.value;
  const modeP = parseStrictInt(parts[1]);
  if (!modeP.ok || modeP.value < 0 || modeP.value > 3) {
    return {
      ok: false,
      error: `Relay Switch setMode mode must be 0-3 (0=toggle 1=edge 2=detached 3=momentary), got "${parts[1]}".`,
    };
  }
  return { ok: true, normalized: `${ch};${modeP.value}` };
}

// ---- Relay Switch 2PM channel (turnOn/turnOff/toggle) -----------------------

function validateRelayChannel(raw: string | undefined): ValidateResult {
  if (raw === undefined || raw === '' || raw === 'default') {
    return {
      ok: false,
      error: `Relay Switch 2PM turnOn/turnOff/toggle requires a channel parameter: "1" or "2". Example: turnOff 1`,
    };
  }
  const n = stripQuotes(raw.trim());
  if (n !== '1' && n !== '2') {
    return {
      ok: false,
      error: `Relay Switch 2PM channel must be "1" or "2", got ${JSON.stringify(raw)}.`,
    };
  }
  return { ok: true, normalized: n };
}

// ---- Generic helpers --------------------------------------------------------

/**
 * Strip surrounding double-quotes from user input so that both `1` and `"1"`
 * are accepted interchangeably. This makes the CLI tolerant of users who
 * wrap numeric values in quotes (e.g. shell escaping `'"1"'`).
 */
function stripQuotes(s: string): string {
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1);
  }
  return s;
}

function parseStrictInt(raw: string): { ok: true; value: number } | { ok: false } {
  const cleaned = stripQuotes(raw);
  if (!/^[+-]?(?:0|[1-9]\d*)$/.test(cleaned)) return { ok: false };
  return { ok: true, value: Number(cleaned) }; // number-ok: regex-validated above
}

function validateIntRange(
  raw: string | undefined,
  command: string,
  min: number,
  max: number,
  label: string,
): ValidateResult {
  if (raw === undefined || raw === '' || raw === 'default') {
    return {
      ok: false,
      error: `${command} requires an integer ${min}-${max} (${label}). Example: "${Math.round((min + max) / 2)}".`,
    };
  }
  const parsed = parseStrictInt(raw);
  if (!parsed.ok) {
    return {
      ok: false,
      error: `${command} must be an integer ${min}-${max} (${label}), got ${JSON.stringify(raw)}.`,
    };
  }
  const n = parsed.value;
  if (n < min || n > max) {
    return {
      ok: false,
      error: `${command} must be an integer ${min}-${max} (${label}), got ${n}.`,
    };
  }
  return { ok: true, normalized: String(n) };
}

function validateEnum(
  raw: string | undefined,
  command: string,
  allowed: string[],
  hint?: string,
): ValidateResult {
  if (raw === undefined || raw === '' || raw === 'default') {
    return {
      ok: false,
      error: `${command} requires a parameter: ${allowed.join(' | ')}${hint ? ` (${hint})` : ''}. Example: "${allowed[0]}".`,
    };
  }
  const trimmed = stripQuotes(raw.trim()).toLowerCase();
  const match = allowed.find((a) => a.toLowerCase() === trimmed);
  if (!match) {
    return {
      ok: false,
      error: `${command} must be one of: ${allowed.join(', ')}. Got ${JSON.stringify(raw)}.`,
    };
  }
  return { ok: true, normalized: match };
}

function validateRgbTriplet(raw: string | undefined, command: string): ValidateResult {
  if (raw === undefined || raw === "" || raw === "default") {
    return { ok: false, error: `${command} requires an R:G:B parameter with components 0-255.` };
  }
  const parts = stripQuotes(raw.trim()).split(":");
  if (parts.length !== 3) {
    return { ok: false, error: `${command} requires an R:G:B parameter with components 0-255.` };
  }
  const rgb: number[] = [];
  for (const part of parts) {
    const value = parseStrictInt(part);
    if (!value.ok) {
      return { ok: false, error: `${command} requires integer RGB components 0-255.` };
    }
    rgb.push(value.value);
  }
  if (rgb.some((part) => part < 0 || part > 255)) {
    return { ok: false, error: `${command} requires RGB components 0-255.` };
  }
  return { ok: true, normalized: rgb.join(":") };
}

function validateExactEnum(
  raw: string | undefined,
  command: string,
  allowed: readonly string[],
): ValidateResult {
  if (raw === undefined || raw === "" || raw === "default") {
    return { ok: false, error: `${command} requires a parameter: ${allowed.join(" | ")}.` };
  }
  const value = stripQuotes(raw.trim());
  if (!allowed.includes(value)) {
    return { ok: false, error: `${command} must be exactly one of: ${allowed.join(", ")}. Got ${JSON.stringify(raw)}.` };
  }
  return { ok: true, normalized: value };
}

// ---- AI Art Frame -----------------------------------------------------------

function validateArtFrameUploadImage(raw: string | undefined): ValidateResult {
  if (raw === undefined || raw === "" || raw === "default") {
    return { ok: false, error: "uploadImage requires a JSON object with exactly one non-empty imageUrl or imageBase64 field." };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: "uploadImage expects a JSON object with exactly one non-empty imageUrl or imageBase64 field." };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: "uploadImage expects a JSON object with exactly one non-empty imageUrl or imageBase64 field." };
  }

  const hasImageUrl = Object.hasOwn(parsed, "imageUrl");
  const hasImageBase64 = Object.hasOwn(parsed, "imageBase64");
  const source = hasImageUrl ? (parsed as Record<string, unknown>).imageUrl : (parsed as Record<string, unknown>).imageBase64;
  if (hasImageUrl === hasImageBase64 || typeof source !== "string" || source.trim().length === 0) {
    return { ok: false, error: "uploadImage requires exactly one non-empty imageUrl or imageBase64 field." };
  }
  return { ok: true, normalized: JSON.stringify(parsed) };
}

// ---- Humidifier -------------------------------------------------------------

function validateHumidifierSetMode(raw: string | undefined): ValidateResult {
  if (raw === undefined || raw === '' || raw === 'default') {
    return {
      ok: false,
      error: `Humidifier setMode requires a parameter: "auto", "101", "102", "103", or 0-100 (humidity %). Example: "auto".`,
    };
  }
  const trimmed = stripQuotes(raw.trim()).toLowerCase();
  if (trimmed === 'auto') return { ok: true, normalized: 'auto' };
  if (['101', '102', '103'].includes(trimmed)) return { ok: true, normalized: trimmed };
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed); // number-ok: regex-guarded above
    if (n >= 0 && n <= 100) return { ok: true, normalized: String(n) };
  }
  return {
    ok: false,
    error: `Humidifier setMode must be "auto", "101" (34%), "102" (67%), "103" (100%), or 0-100. Got ${JSON.stringify(raw)}.`,
  };
}

function validateHumidifier2SetMode(raw: string | undefined): ValidateResult {
  if (raw === undefined || raw === '' || raw === 'default') {
    return {
      ok: false,
      error: `Humidifier2 setMode requires a JSON parameter: {"mode":1-8,"targetHumidify":0-100}. Example: '{"mode":7,"targetHumidify":50}'.`,
    };
  }
  let obj: unknown;
  try { obj = JSON.parse(raw); } catch {
    return {
      ok: false,
      error: `Humidifier2 setMode expects JSON: {"mode":1-8,"targetHumidify":0-100}. Got ${JSON.stringify(raw)}.`,
    };
  }
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
    return { ok: false, error: `Humidifier2 setMode expects a JSON object, got ${typeof obj}.` };
  }
  const o = obj as Record<string, unknown>;
  if (!isNumericish(o.mode)) {
    return { ok: false, error: `Humidifier2 setMode "mode" must be a number or numeric string, got ${JSON.stringify(o.mode)}.` };
  }
  const mode = Number(o.mode); // number-ok: isNumericish-guarded
  if (!Number.isInteger(mode) || mode < 1 || mode > 8) {
    return { ok: false, error: `Humidifier2 setMode "mode" must be 1-8, got ${JSON.stringify(o.mode)}.` };
  }
  if (!isNumericish(o.targetHumidify)) {
    return { ok: false, error: `Humidifier2 setMode "targetHumidify" must be a number or numeric string, got ${JSON.stringify(o.targetHumidify)}.` };
  }
  const hum = Number(o.targetHumidify); // number-ok: isNumericish-guarded
  if (!Number.isInteger(hum) || hum < 0 || hum > 100) {
    return { ok: false, error: `Humidifier2 setMode "targetHumidify" must be 0-100, got ${JSON.stringify(o.targetHumidify)}.` };
  }
  return { ok: true, normalized: JSON.stringify({ mode, targetHumidify: hum }) };
}

// ---- Air Purifier VOC -------------------------------------------------------

function validateAirPurifierSetMode(raw: string | undefined): ValidateResult {
  if (raw === undefined || raw === '' || raw === 'default') {
    return {
      ok: false,
      error: `Air Purifier setMode requires a JSON parameter: {"mode":1-4} or {"mode":1,"fanGear":1-3}. Example: '{"mode":2}'.`,
    };
  }
  let obj: unknown;
  try { obj = JSON.parse(raw); } catch {
    return {
      ok: false,
      error: `Air Purifier setMode expects JSON: {"mode":1-4,"fanGear":1-3}. Got ${JSON.stringify(raw)}.`,
    };
  }
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
    return { ok: false, error: `Air Purifier setMode expects a JSON object, got ${typeof obj}.` };
  }
  const o = obj as Record<string, unknown>;
  if (!isNumericish(o.mode)) {
    return { ok: false, error: `Air Purifier setMode "mode" must be a number or numeric string, got ${JSON.stringify(o.mode)}.` };
  }
  const mode = Number(o.mode); // number-ok: isNumericish-guarded
  if (!Number.isInteger(mode) || mode < 1 || mode > 4) {
    return { ok: false, error: `Air Purifier setMode "mode" must be 1-4 (1=normal 2=auto 3=sleep 4=pet), got ${JSON.stringify(o.mode)}.` };
  }
  const normalized: Record<string, number> = { mode };
  if (o.fanGear !== undefined) {
    if (mode !== 1) {
      return { ok: false, error: `Air Purifier setMode "fanGear" can only be set when "mode" is 1 (normal/fan mode).` };
    }
    if (!isNumericish(o.fanGear)) {
      return { ok: false, error: `Air Purifier setMode "fanGear" must be a number or numeric string, got ${JSON.stringify(o.fanGear)}.` };
    }
    const fg = Number(o.fanGear); // number-ok: isNumericish-guarded
    if (!Number.isInteger(fg) || fg < 1 || fg > 3) {
      return { ok: false, error: `Air Purifier setMode "fanGear" must be 1-3, got ${JSON.stringify(o.fanGear)}.` };
    }
    normalized.fanGear = fg;
  }
  return { ok: true, normalized: JSON.stringify(normalized) };
}

// ---- Robot Vacuums ----------------------------------------------------------

function parseVacuumCycles(raw: unknown, deviceType: string, field: string): number | string {
  // S30 documents an integer but gives no cycle bounds. Do not import the older models' cap.
  const unbounded = deviceType === 'Robot Vacuum Cleaner S30';
  const cycles = isNumericish(raw) ? Number(raw) : NaN;
  if (Number.isSafeInteger(cycles) && (unbounded || (cycles >= 1 && cycles <= 2639999))) return cycles;
  return `${field} must be ${unbounded ? 'a safe integer' : 'an integer 1-2639999'}, got ${JSON.stringify(raw)}.`;
}

function validateVacuumStartClean(raw: string | undefined, deviceType: string): ValidateResult {
  if (raw === undefined || raw === '' || raw === 'default') {
    const actions = isFloorCleaningVacuum(deviceType) ? 'sweep | sweep_mop' : 'sweep | mop';
    return {
      ok: false,
      error: `${deviceType} startClean requires a JSON parameter: {"action":"${actions.split(' | ')[0]}","param":{"fanLevel":1-4,"times":1}}. Example: '{"action":"${actions.split(' | ')[0]}","param":{"fanLevel":2,"times":1}}'.`,
    };
  }
  let obj: unknown;
  try { obj = JSON.parse(raw); } catch {
    return {
      ok: false,
      error: `${deviceType} startClean expects JSON. Got ${JSON.stringify(raw)}.`,
    };
  }
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
    return { ok: false, error: `${deviceType} startClean expects a JSON object.` };
  }
  const o = obj as Record<string, unknown>;
  const validActions = isFloorCleaningVacuum(deviceType)
    ? ['sweep', 'sweep_mop']
    : ['sweep', 'mop'];
  if (typeof o.action !== 'string' || !validActions.includes(o.action)) {
    return { ok: false, error: `${deviceType} startClean "action" must be one of: ${validActions.join(', ')}. Got ${JSON.stringify(o.action)}.` };
  }
  const normalized: Record<string, unknown> = { action: o.action };
  if (o.param !== undefined) {
    if (typeof o.param !== 'object' || o.param === null || Array.isArray(o.param)) {
      return { ok: false, error: `${deviceType} startClean "param" must be an object.` };
    }
    const p = o.param as Record<string, unknown>;
    const normalizedParam: Record<string, number> = {};
    if (p.fanLevel !== undefined) {
      if (!isNumericish(p.fanLevel)) {
        return { ok: false, error: `${deviceType} startClean "param.fanLevel" must be a number or numeric string, got ${JSON.stringify(p.fanLevel)}.` };
      }
      const fl = Number(p.fanLevel); // number-ok: isNumericish-guarded
      if (!Number.isInteger(fl) || fl < 1 || fl > 4) {
        return { ok: false, error: `${deviceType} startClean "param.fanLevel" must be 1-4, got ${JSON.stringify(p.fanLevel)}.` };
      }
      normalizedParam.fanLevel = fl;
    }
    if (p.waterLevel !== undefined) {
      if (!isFloorCleaningVacuum(deviceType)) {
        return { ok: false, error: `${deviceType} does not support startClean "param.waterLevel".` };
      }
      if (!isNumericish(p.waterLevel)) {
        return { ok: false, error: `${deviceType} startClean "param.waterLevel" must be a number or numeric string, got ${JSON.stringify(p.waterLevel)}.` };
      }
      const wl = Number(p.waterLevel); // number-ok: isNumericish-guarded
      if (!Number.isInteger(wl) || wl < 1 || wl > 2) {
        return { ok: false, error: `${deviceType} startClean "param.waterLevel" must be 1-2, got ${JSON.stringify(p.waterLevel)}.` };
      }
      normalizedParam.waterLevel = wl;
    }
    if (p.times !== undefined) {
      const cycles = parseVacuumCycles(p.times, deviceType, `${deviceType} startClean "param.times"`);
      if (typeof cycles === 'string') return { ok: false, error: cycles };
      normalizedParam.times = cycles;
    }
    normalized.param = normalizedParam;
  }
  return { ok: true, normalized: JSON.stringify(normalized) };
}

function validateVacuumChangeParam(raw: string | undefined, deviceType: string): ValidateResult {
  if (raw === undefined || raw === '' || raw === 'default') {
    return {
      ok: false,
      error: `changeParam requires a JSON parameter: {"fanLevel":1-4,"waterLevel":1-2,"times":1}. Example: '{"fanLevel":3,"waterLevel":1,"times":1}'.`,
    };
  }
  let obj: unknown;
  try { obj = JSON.parse(raw); } catch {
    return {
      ok: false,
      error: `changeParam expects JSON: {"fanLevel":1-4,"waterLevel":1-2,"times":...}. Got ${JSON.stringify(raw)}.`,
    };
  }
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
    return { ok: false, error: `changeParam expects a JSON object.` };
  }
  const p = obj as Record<string, unknown>;
  const normalized: Record<string, number> = {};
  if (p.fanLevel !== undefined) {
    if (!isNumericish(p.fanLevel)) {
      return { ok: false, error: `changeParam "fanLevel" must be a number or numeric string, got ${JSON.stringify(p.fanLevel)}.` };
    }
    const fl = Number(p.fanLevel); // number-ok: isNumericish-guarded
    if (!Number.isInteger(fl) || fl < 1 || fl > 4) {
      return { ok: false, error: `changeParam "fanLevel" must be 1-4, got ${JSON.stringify(p.fanLevel)}.` };
    }
    normalized.fanLevel = fl;
  }
  if (p.waterLevel !== undefined) {
    if (isComboVacuum(deviceType)) {
      return { ok: false, error: `${deviceType} changeParam does not support "waterLevel" according to the API docs.` };
    }
    if (!isNumericish(p.waterLevel)) {
      return { ok: false, error: `changeParam "waterLevel" must be a number or numeric string, got ${JSON.stringify(p.waterLevel)}.` };
    }
    const wl = Number(p.waterLevel); // number-ok: isNumericish-guarded
    if (!Number.isInteger(wl) || wl < 1 || wl > 2) {
      return { ok: false, error: `changeParam "waterLevel" must be 1-2, got ${JSON.stringify(p.waterLevel)}.` };
    }
    normalized.waterLevel = wl;
  }
  if (p.times !== undefined) {
    const cycles = parseVacuumCycles(p.times, deviceType, 'changeParam "times"');
    if (typeof cycles === 'string') return { ok: false, error: cycles };
    normalized.times = cycles;
  }
  if (deviceType === 'Robot Vacuum Cleaner K11 Plus Pro' && Object.keys(normalized).length === 0) {
    return { ok: false, error: 'K11+ Pro changeParam requires at least one supported parameter.' };
  }
  return { ok: true, normalized: JSON.stringify(normalized) };
}

// ---- Keypad -----------------------------------------------------------------

function validatePasscodeCreateKey(raw: string | undefined, enforceKeypadContract: boolean): ValidateResult {
  if (raw === undefined || raw === "" || raw === "default") {
    return {
      ok: false,
      error: "createKey requires a JSON object parameter.",
    };
  }
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    return { ok: false, error: `createKey expects a JSON object. Got ${JSON.stringify(raw)}.` };
  }
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) {
    return { ok: false, error: "createKey expects a JSON object." };
  }
  if (!enforceKeypadContract) return { ok: true };

  const name = "name" in obj ? obj.name : undefined;
  if (typeof name !== "string" || name.length === 0) {
    return { ok: false, error: "createKey \"name\" is required and must be a non-empty string." };
  }
  const type = "type" in obj ? obj.type : undefined;
  const validTypes = ["permanent", "timeLimit", "disposable", "urgent"];
  if (typeof type !== "string" || !validTypes.includes(type)) {
    return { ok: false, error: `createKey \"type\" must be one of: ${validTypes.join(", ")}. Got ${JSON.stringify(type)}.` };
  }
  const password = "password" in obj ? obj.password : undefined;
  if (typeof password !== "string" || !/^\d{6,12}$/.test(password)) {
    return { ok: false, error: `createKey \"password\" must be a 6-12 digit string. Got ${JSON.stringify(password)}.` };
  }
  if (type !== "timeLimit" && type !== "disposable") {
    return { ok: true };
  }

  const startTime = "startTime" in obj ? obj.startTime : undefined;
  const endTime = "endTime" in obj ? obj.endTime : undefined;
  if (!isKeypadUnixSeconds(startTime) || !isKeypadUnixSeconds(endTime)) {
    return { ok: false, error: "createKey timeLimit and disposable passcodes require 10-digit Unix-second startTime and endTime values." };
  }
  if (startTime >= endTime) {
    return { ok: false, error: "createKey startTime must be before endTime." };
  }
  return { ok: true };
}

function isKeypadUnixSeconds(value: unknown): value is number {
  return typeof value === "number"
    && Number.isSafeInteger(value)
    && value >= 1_000_000_000
    && value <= 9_999_999_999;
}

function validatePasscodeDeleteKey(raw: string | undefined, keypad: boolean): ValidateResult {
  if (raw === undefined || raw === '' || raw === 'default') {
    return {
      ok: false,
      error: `deleteKey requires a JSON parameter: {"id":<passcode_id>}. Example: '{"id":12345}'.`,
    };
  }
  let obj: unknown;
  try { obj = JSON.parse(raw); } catch {
    return { ok: false, error: `deleteKey expects a JSON object: {"id":<passcode_id>}. Got ${JSON.stringify(raw)}.` };
  }
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
    return { ok: false, error: `deleteKey expects a JSON object.` };
  }
  const { id } = obj as Record<string, unknown>;
  // Lock Vision documents a string parameter without a decimal-only constraint.
  const validId = typeof id === 'number'
    ? Number.isSafeInteger(id)
    : typeof id === 'string' && (keypad ? /^-?\d+$/.test(id) : id.trim().length > 0);
  if (!validId) {
    const stringFormat = keypad ? 'a decimal integer string' : 'a non-empty string';
    return { ok: false, error: `deleteKey requires "id" to be a safe integer or ${stringFormat}.` };
  }
  // Preserve the id's JSON type while allowing callers that pass the outer
  // object as a JSON string to send the same object as typed callers.
  return { ok: true, normalized: raw.trim() };
}
