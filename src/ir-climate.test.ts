import { describe, it, expect } from "vitest";
import {
  IR_DATA,
  IR_ORDERS,
  applyOrder,
  readIrState,
  sameState,
  toReadings,
  type IrState,
} from "./ir-climate.js";

const SAMSUNG = {
  Vendor: "SAMSUNG_AC",
  Model: -1,
  Command: "Control",
  Mode: "Cool",
  Power: "On",
  Celsius: "On",
  Temp: 24,
  FanSpeed: "Low",
  SwingV: "Off",
  SwingH: "Off",
  Quiet: "Off",
  Turbo: "Off",
  Econo: "Off",
  Light: "On",
  Filter: "Off",
  Clean: "Off",
  Beep: "Off",
  Sleep: -1,
  Clock: 600,
  iFeel: "Off",
  SensorTemp: 22,
};
const DAIKIN = { ...SAMSUNG, Vendor: "DAIKIN", Model: "X", Mode: "Heat", FanSpeed: "Med-High", SwingV: "Highest" };

const read = (o: unknown): IrState => {
  const state = readIrState(o);
  if (!state) throw new Error("not a state");
  return state;
};

describe("readIrState", () => {
  it("keeps every field but those of a moment", () => {
    const state = read(SAMSUNG);
    expect(state).toMatchObject({ Vendor: "SAMSUNG_AC", Model: -1, Turbo: "Off", Sleep: -1 });
    for (const field of ["Clock", "iFeel", "SensorTemp"]) expect(state).not.toHaveProperty(field);
  });

  it.each([
    ["an error text", "Wrong Vendor"],
    ["nothing", undefined],
    ["null", null],
    ["a list", [SAMSUNG]],
    ["a timer report", { ...SAMSUNG, Command: "Set Timer" }],
    ["no vendor", { ...SAMSUNG, Vendor: undefined }],
    ["no power", { ...SAMSUNG, Power: undefined }],
  ])("reads no state from %s", (_name, value) => {
    expect(readIrState(value)).toBeNull();
  });
});

describe("toReadings", () => {
  it("reads two vendors with the same keys, all of them declared", () => {
    expect(toReadings(read(SAMSUNG))).toEqual({
      power: true,
      setpoint: 24,
      operationMode: "cool",
      fanSpeed: "low",
      swingVertical: "off",
      swingHorizontal: "off",
      quiet: false,
      displayLight: true,
    });
    const other = toReadings(read(DAIKIN));
    expect(other).toMatchObject({ operationMode: "heat", fanSpeed: "high", swingVertical: "off" });
    expect(Object.keys(other).sort()).toEqual(IR_DATA.map((d) => d.key).sort());
  });

  it("converts Fahrenheit", () => {
    expect(toReadings(read({ ...SAMSUNG, Celsius: "Off", Temp: 77 })).setpoint).toBe(25);
  });

  it("leaves out a mode Sowel has no name for", () => {
    expect(toReadings(read({ ...SAMSUNG, Mode: "Off" }))).not.toHaveProperty("operationMode");
    expect(toReadings(read({ ...SAMSUNG, Mode: "constructor" }))).not.toHaveProperty("operationMode");
  });
});

describe("applyOrder", () => {
  it.each([
    ["power", false, { Power: "Off" }],
    ["setpoint", 21, { Temp: 21 }],
    ["operationMode", "heat", { Mode: "Heat" }],
    ["fanSpeed", "max", { FanSpeed: "Max" }],
    ["swingVertical", "auto", { SwingV: "Auto" }],
    ["swingHorizontal", "auto", { SwingH: "Auto" }],
    ["quiet", true, { Quiet: "On" }],
    ["displayLight", false, { Light: "Off" }],
  ])("%s changes one field", (key, value, change) => {
    const base = read(SAMSUNG);
    expect(applyOrder(base, key, value, undefined)).toEqual({ ...base, ...change });
  });

  it("covers every declared order", () => {
    const samples: Record<string, unknown> = { boolean: true, number: 20 };
    for (const o of IR_ORDERS) {
      const value = o.enumValues?.[0] ?? samples[o.type];
      expect(() => applyOrder(read(SAMSUNG), o.key, value, undefined)).not.toThrow();
    }
  });

  it("does not turn the unit on with the mode", () => {
    const off = read({ ...SAMSUNG, Power: "Off" });
    expect(applyOrder(off, "operationMode", "heat", undefined).Power).toBe("Off");
  });

  it("turns on a unit whose mode is Off with its last mode, or Auto", () => {
    const off = read({ ...SAMSUNG, Power: "Off", Mode: "Off" });
    expect(applyOrder(off, "power", true, "Heat")).toMatchObject({ Power: "On", Mode: "Heat" });
    expect(applyOrder(off, "power", true, undefined)).toMatchObject({ Power: "On", Mode: "Auto" });
  });

  it("sends the setpoint in °C to a unit in Fahrenheit", () => {
    const f = read({ ...SAMSUNG, Celsius: "Off", Temp: 77 });
    expect(applyOrder(f, "setpoint", 22, undefined)).toMatchObject({ Temp: 22, Celsius: "On" });
  });

  it.each([
    ["setpoint", 15],
    ["setpoint", 31],
    ["setpoint", "warm"],
    ["setpoint", null],
    ["operationMode", "constructor"],
    ["power", "maybe"],
    ["turbo", true],
  ])("refuses %s = %s", (key, value) => {
    expect(() => applyOrder(read(SAMSUNG), key, value, undefined)).toThrow();
  });
});

describe("sameState", () => {
  it("compares the fields both hold", () => {
    const a = read(SAMSUNG);
    const { Model: _model, ...withoutModel } = a;
    expect(sameState(a, withoutModel)).toBe(true);
    expect(sameState(a, { ...a, Temp: 25 })).toBe(false);
  });
});
