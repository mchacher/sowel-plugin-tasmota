/**
 * Air conditioners behind a Tasmota IR bridge (sowel spec 262).
 *
 * Pure functions around the `IRHVAC` object, which Tasmota writes the same way
 * for every brand. An infrared frame carries the whole state of the unit, so a
 * command is always the last state with one field changed.
 */

import type { DiscoveredDevice } from "./tasmota-parser.js";

/** A complete `IRHVAC` object, without the fields that describe a moment. */
export type IrState = Record<string, string | number | boolean>;

/** Sent back, these would set the unit's clock or a sensor reading of the past. */
const MOMENT_FIELDS = new Set(["Clock", "SensorTemp", "iFeel"]);

const MIN_SETPOINT = 16;
const MAX_SETPOINT = 30;

/** Sowel value → Tasmota value. */
const MODES: Record<string, string> = {
  auto: "Auto",
  heat: "Heat",
  cool: "Cool",
  dry: "Dry",
  fan: "Fan",
};
const FAN_SPEEDS: Record<string, string> = {
  auto: "Auto",
  min: "Min",
  low: "Low",
  medium: "Medium",
  high: "High",
  max: "Max",
};
const SWINGS: Record<string, string> = { off: "Off", auto: "Auto" };

const ENUM_FIELDS: Record<string, { field: string; values: Record<string, string> }> = {
  operationMode: { field: "Mode", values: MODES },
  fanSpeed: { field: "FanSpeed", values: FAN_SPEEDS },
  swingVertical: { field: "SwingV", values: SWINGS },
  swingHorizontal: { field: "SwingH", values: SWINGS },
};
const BOOLEAN_FIELDS: Record<string, string> = {
  power: "Power",
  quiet: "Quiet",
  displayLight: "Light",
};

/** `IRHVAC` does not say what a unit supports: the same keys for every brand. */
export const IR_DATA: DiscoveredDevice["data"] = [
  { key: "power", type: "boolean", category: "on_off_state" },
  { key: "setpoint", type: "number", category: "setpoint", unit: "°C" },
  {
    key: "operationMode",
    type: "enum",
    category: "operation_mode",
    enumValues: Object.keys(MODES),
  },
  { key: "fanSpeed", type: "enum", category: "generic", enumValues: Object.keys(FAN_SPEEDS) },
  { key: "swingVertical", type: "enum", category: "generic", enumValues: Object.keys(SWINGS) },
  { key: "swingHorizontal", type: "enum", category: "generic", enumValues: Object.keys(SWINGS) },
  { key: "quiet", type: "boolean", category: "generic" },
  { key: "displayLight", type: "boolean", category: "generic" },
];

export const IR_ORDERS: DiscoveredDevice["orders"] = [
  { key: "power", type: "boolean", category: "toggle_power" },
  {
    key: "setpoint",
    type: "number",
    category: "set_setpoint",
    min: MIN_SETPOINT,
    max: MAX_SETPOINT,
    step: 1,
    unit: "°C",
  },
  {
    key: "operationMode",
    type: "enum",
    category: "set_operation_mode",
    enumValues: Object.keys(MODES),
  },
  { key: "fanSpeed", type: "enum", enumValues: Object.keys(FAN_SPEEDS) },
  { key: "swingVertical", type: "enum", enumValues: Object.keys(SWINGS) },
  { key: "swingHorizontal", type: "enum", enumValues: Object.keys(SWINGS) },
  { key: "quiet", type: "boolean" },
  { key: "displayLight", type: "boolean" },
];

export function isIrOrder(key: string): boolean {
  return IR_ORDERS.some((o) => o.key === key);
}

function lower(value: unknown): string {
  return String(value).toLowerCase();
}

/**
 * Read an `IRHVAC` object. Null when it is not the state of a unit: an error
 * text, a timer or sensor report, an object without vendor or power.
 */
export function readIrState(irhvac: unknown): IrState | null {
  if (!irhvac || typeof irhvac !== "object" || Array.isArray(irhvac)) return null;
  const state: IrState = {};
  for (const [key, value] of Object.entries(irhvac)) {
    if (MOMENT_FIELDS.has(key)) continue;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      state[key] = value;
    }
  }
  if (typeof state.Vendor !== "string" || state.Vendor === "" || state.Power === undefined) {
    return null;
  }
  if (state.Command !== undefined && lower(state.Command) !== "control") return null;
  return state;
}

/** The unit's last mode, or undefined when it is `Off`. */
export function activeMode(state: IrState): string | undefined {
  return typeof state.Mode === "string" && lower(state.Mode) !== "off" ? state.Mode : undefined;
}

function toCelsius(state: IrState): number | undefined {
  if (typeof state.Temp !== "number") return undefined;
  if (state.Celsius === undefined || lower(state.Celsius) !== "off") return state.Temp;
  return Math.round((((state.Temp - 32) * 5) / 9) * 10) / 10;
}

function enumReading(key: string, raw: string): string | undefined {
  if (key.startsWith("swing")) {
    // A vane held in a fixed position does not swing.
    return raw === "auto" ? "auto" : "off";
  }
  // The one Tasmota speed with no order of its own.
  if (key === "fanSpeed" && raw === "med-high") return "high";
  return Object.hasOwn(ENUM_FIELDS[key].values, raw) ? raw : undefined;
}

/** The readings of a state. A value Sowel has no name for is left out. */
export function toReadings(state: IrState): Record<string, unknown> {
  const readings: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(BOOLEAN_FIELDS)) {
    if (state[field] !== undefined) readings[key] = ["on", "true", "1"].includes(lower(state[field]));
  }
  const setpoint = toCelsius(state);
  if (setpoint !== undefined) readings.setpoint = setpoint;
  for (const [key, { field }] of Object.entries(ENUM_FIELDS)) {
    if (state[field] === undefined) continue;
    const value = enumReading(key, lower(state[field]));
    if (value !== undefined) readings[key] = value;
  }
  return readings;
}

function toOnOff(key: string, value: unknown): boolean {
  if (["true", "on"].includes(lower(value))) return true;
  if (["false", "off"].includes(lower(value))) return false;
  throw new Error(`Invalid value for ${key}: ${String(value)}`);
}

/**
 * The next complete state: `base` with the requested field changed.
 * `lastMode` is what a unit whose mode is `Off` goes back to when turned on.
 * Throws on a value the order does not accept.
 */
export function applyOrder(
  base: IrState,
  key: string,
  value: unknown,
  lastMode: string | undefined,
): IrState {
  if (key === "setpoint") {
    const temp = Math.round(Number(value));
    if (!(temp >= MIN_SETPOINT && temp <= MAX_SETPOINT)) {
      throw new Error(`Setpoint out of range (${MIN_SETPOINT} to ${MAX_SETPOINT}): ${String(value)}`);
    }
    return { ...base, Temp: temp, Celsius: "On" };
  }
  if (Object.hasOwn(ENUM_FIELDS, key)) {
    const { field, values } = ENUM_FIELDS[key];
    if (!Object.hasOwn(values, String(value))) {
      throw new Error(`Invalid value for ${key}: ${String(value)}`);
    }
    return { ...base, [field]: values[String(value)] };
  }
  if (Object.hasOwn(BOOLEAN_FIELDS, key)) {
    const on = toOnOff(key, value);
    const next: IrState = { ...base, [BOOLEAN_FIELDS[key]]: on ? "On" : "Off" };
    // Tasmota reads a mode `Off` as a unit turned off.
    if (key === "power" && on && !activeMode(base)) next.Mode = lastMode ?? "Auto";
    return next;
  }
  throw new Error(`Unknown air conditioner order: ${key}`);
}

/** Whether two states ask the same of the unit, on the fields both hold. */
export function sameState(a: IrState, b: IrState): boolean {
  return Object.keys(a).every((k) => b[k] === undefined || lower(a[k]) === lower(b[k]));
}
