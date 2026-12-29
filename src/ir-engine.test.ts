import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MqttConnector } from "./mqtt-connector.js";
import { TasmotaEngine } from "./tasmota-plugin.js";

/** Sowel spec 262: the engine with an IR bridge, on a fake broker. */

const STATE = {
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
  Light: "On",
};
const IR_KEYS = [
  "power",
  "setpoint",
  "operationMode",
  "fanSpeed",
  "swingVertical",
  "swingHorizontal",
  "quiet",
  "displayLight",
];

function setup(saved: Record<string, string> = {}) {
  const handlers = new Map<string, (topic: string, payload: Buffer) => void>();
  const published: { topic: string; payload: string }[] = [];
  const mqtt = {
    subscribe: (pattern: string, handler: (topic: string, payload: Buffer) => void) =>
      handlers.set(pattern, handler),
    publish: (topic: string, payload: string) => published.push({ topic, payload }),
  } as unknown as MqttConnector;
  const devices = {
    upsertFromDiscovery: vi.fn(),
    updateDeviceData: vi.fn(),
    updateDeviceStatus: vi.fn(),
  };
  const logger = { child: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const settings = {
    values: saved,
    get: (key: string) => settings.values[key],
    set: vi.fn((key: string, value: string) => {
      settings.values[key] = value;
    }),
  };
  const engine = new TasmotaEngine("tasmota", "tasmota", mqtt, devices, logger, settings);
  engine.start();

  const say = (prefix: string, bridge: string, suffix: string, message: unknown) => {
    const handler = handlers.get(`tasmota/${prefix}/+/${suffix}`);
    if (!handler) throw new Error(`not subscribed: ${prefix}/${suffix}`);
    handler(`tasmota/${prefix}/${bridge}/${suffix}`, Buffer.from(JSON.stringify(message)));
  };
  return {
    settings,
    logger,
    devices,
    published,
    discover: (bridge = "ir", state: object = {}, names = ["Tasmota"]) => {
      say("stat", bridge, "STATUS", { Status: { Topic: bridge, FriendlyName: names } });
      say("stat", bridge, "STATUS11", { StatusSTS: state });
      vi.advanceTimersByTime(1000);
    },
    remote: (change: object = {}, bridge = "ir") =>
      say("tele", bridge, "RESULT", { IrReceived: { IRHVAC: { ...STATE, ...change } } }),
    answer: (irhvac: unknown, bridge = "ir") => say("stat", bridge, "RESULT", { IRHVAC: irhvac }),
    order: (key: string, value: unknown, bridge = "ir") =>
      engine.executeOrder(
        { id: "1", integrationId: "tasmota", sourceDeviceId: bridge, name: bridge },
        key,
        value,
      ),
    commands: (bridge = "ir") =>
      published
        .filter((p) => p.topic === `tasmota/cmnd/${bridge}/IRHVAC`)
        .map((p) => JSON.parse(p.payload)),
    keys: (bridge = "ir") =>
      devices.upsertFromDiscovery.mock.calls
        .map((c) => c[2])
        .filter((d) => d.friendlyName === bridge)
        .at(-1)
        ?.data.map((d: { key: string }) => d.key),
    readings: (bridge = "ir") =>
      devices.updateDeviceData.mock.calls.filter((c) => c[1] === bridge).map((c) => c[2]),
  };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("recognition", () => {
  it("adds the thermostat, and no relay, when the remote is used after the discovery", () => {
    const t = setup();
    t.discover();
    expect(t.keys()).toEqual([]);
    t.remote();
    expect(t.keys()).toEqual(IR_KEYS);
    expect(t.readings().at(-1)).toMatchObject({ power: true, setpoint: 24 });
  });

  it("keeps a first message that arrives before the discovery", () => {
    const t = setup();
    t.remote({ Temp: 19 });
    expect(t.devices.updateDeviceData).not.toHaveBeenCalled();
    t.discover();
    expect(t.keys()).toEqual(IR_KEYS);
    expect(t.readings().at(-1)).toMatchObject({ setpoint: 19 });
  });

  it("recognises the unit from the answer to another client's command", () => {
    const t = setup();
    t.discover();
    t.answer(STATE);
    expect(t.keys()).toEqual(IR_KEYS);
  });

  it("announces relays and thermostat together", () => {
    const t = setup();
    t.discover("ir", { POWER: "ON" });
    t.remote();
    expect(t.keys()).toEqual(["power1", ...IR_KEYS]);
  });

  it("ignores another vendor, with one log line", () => {
    const t = setup();
    t.discover();
    t.remote();
    const before = t.readings().length;
    t.logger.info.mockClear();
    t.remote({ Vendor: "DAIKIN", Temp: 30 });
    t.remote({ Vendor: "DAIKIN", Temp: 29 });
    expect(t.readings()).toHaveLength(before);
    expect(t.logger.info).toHaveBeenCalledTimes(1);
  });
});

describe("commands", () => {
  function ready(saved?: Record<string, string>) {
    const t = setup(saved);
    t.discover();
    t.remote();
    t.devices.updateDeviceData.mockClear();
    return t;
  }

  it("sends the complete state with one change, and publishes no reading", () => {
    const t = ready();
    t.order("setpoint", 22);
    expect(t.commands()).toEqual([{ ...STATE, Temp: 22, StateMode: "SendStore" }]);
    expect(t.devices.updateDeviceData).not.toHaveBeenCalled();
    t.answer({ ...STATE, Temp: 22 });
    expect(t.readings().at(-1)).toMatchObject({ setpoint: 22 });
  });

  it("applies both a mode and a setpoint sent together", () => {
    const t = ready();
    t.order("operationMode", "heat");
    t.order("setpoint", 20);
    expect(t.commands().at(-1)).toMatchObject({ Mode: "Heat", Temp: 20 });
  });

  it("keeps three changes when only the first command was answered", () => {
    const t = ready();
    t.order("operationMode", "heat");
    t.order("setpoint", 20);
    t.answer({ ...STATE, Mode: "Heat" });
    t.order("quiet", true);
    expect(t.commands().at(-1)).toMatchObject({ Mode: "Heat", Temp: 20, Quiet: "On" });
  });

  it("starts again from the known state after an error, 5 s of silence or the remote", () => {
    const t = ready();
    t.order("setpoint", 20);
    t.answer("Wrong Vendor, Mode or FanSpeed");
    t.order("quiet", true);
    expect(t.commands().at(-1)).toMatchObject({ Temp: 24, Quiet: "On" });

    vi.advanceTimersByTime(5_000);
    t.order("fanSpeed", "max");
    expect(t.commands().at(-1)).toMatchObject({ Quiet: "Off", FanSpeed: "Max" });

    t.remote({ Temp: 26 });
    t.order("displayLight", false);
    expect(t.commands().at(-1)).toMatchObject({ Temp: 26, FanSpeed: "Low", Light: "Off" });
  });

  it("turns on with the mode used before Off", () => {
    const t = ready();
    t.remote({ Mode: "Dry" });
    t.remote({ Mode: "Off", Power: "Off" });
    t.order("power", true);
    expect(t.commands().at(-1)).toMatchObject({ Mode: "Dry", Power: "On" });
  });

  it("asks for the remote while no state is known", () => {
    const t = setup();
    t.discover();
    expect(() => t.order("power", true)).toThrow(/remote/);
    expect(t.commands()).toEqual([]);
  });
});

describe("after a restart", () => {
  it("announces every key again and starts from the saved state", () => {
    const first = setup();
    first.discover();
    first.remote({ Temp: 18 });

    const second = setup(first.settings.values);
    second.discover();
    expect(second.keys()).toEqual(IR_KEYS);
    second.order("quiet", true);
    expect(second.commands().at(-1)).toMatchObject({ Temp: 18, Quiet: "On" });
  });

  it("writes the state only when it changes", () => {
    const t = setup();
    t.remote();
    t.remote({ Clock: 700 });
    expect(t.settings.set).toHaveBeenCalledTimes(1);
  });

  it.each(["{broken", "null", '{"known":"x"}'])("treats %s as absent", (raw) => {
    const t = setup({ "ir_state.ir": raw });
    t.discover();
    expect(t.keys()).toEqual([]);
    expect(t.logger.warn).toHaveBeenCalledTimes(1);
    t.remote();
    expect(t.keys()).toEqual(IR_KEYS);
  });

  it("goes on when the state cannot be saved", () => {
    const t = setup();
    t.settings.set.mockImplementation(() => {
      throw new Error("disk full");
    });
    t.discover();
    t.remote();
    expect(t.readings().at(-1)).toMatchObject({ setpoint: 24 });
  });

  it("forgets the unit named in ir_forget, once", () => {
    const first = setup();
    first.remote();
    const second = setup({ ...first.settings.values, ir_forget: " ir " });
    expect(second.settings.values.ir_forget).toBe("");
    second.discover();
    expect(second.keys()).toEqual([]);
    second.remote({ Vendor: "DAIKIN" });
    expect(second.keys()).toEqual(IR_KEYS);
  });
});

describe("several devices", () => {
  it("keeps two bridges apart and leaves a relay device as it was", () => {
    const t = setup();
    t.discover("a");
    t.discover("b");
    t.discover("plug", { POWER1: "ON", POWER2: "OFF" }, ["One", "Two"]);
    t.remote({}, "a");
    t.remote({ Vendor: "DAIKIN", Temp: 28 }, "b");
    t.order("quiet", true, "a");
    t.order("quiet", true, "b");
    expect(t.commands("a").at(-1)).toMatchObject({ Vendor: "SAMSUNG_AC", Temp: 24 });
    expect(t.commands("b").at(-1)).toMatchObject({ Vendor: "DAIKIN", Temp: 28 });

    expect(t.keys("plug")).toEqual(["power1", "power2"]);
    t.order("power2", "on", "plug");
    expect(t.published.at(-1)).toEqual({ topic: "tasmota/cmnd/plug/POWER2", payload: "ON" });
  });
});
