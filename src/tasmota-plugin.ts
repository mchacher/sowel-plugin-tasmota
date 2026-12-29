/**
 * Tasmota plugin — auto-discovers Tasmota devices via MQTT LWT
 * and exposes relays, shutters and IR air conditioners to Sowel.
 */

import { MqttConnector } from "./mqtt-connector.js";
import {
  IR_DATA,
  IR_ORDERS,
  activeMode,
  applyOrder,
  isIrOrder,
  readIrState,
  sameState,
  toReadings,
  type IrState,
} from "./ir-climate.js";
import {
  buildDiscoveredDevice,
  extractCapabilities,
  parseJson,
  parseStatePayload,
  type DiscoveredDevice,
  type TasmotaCapabilities,
} from "./tasmota-parser.js";

// ============================================================
// Local type definitions (no imports from Sowel source)
// ============================================================

export interface Logger {
  child(bindings: Record<string, unknown>): Logger;
  info(obj: Record<string, unknown>, msg: string): void;
  info(msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  warn(msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
  debug(obj: Record<string, unknown>, msg: string): void;
}

export interface EventBus {
  emit(event: unknown): void;
}

export interface DeviceManager {
  upsertFromDiscovery(integrationId: string, source: string, discovered: unknown): void;
  updateDeviceData(
    integrationId: string,
    sourceDeviceId: string,
    payload: Record<string, unknown>,
  ): void;
  updateDeviceStatus(integrationId: string, sourceDeviceId: string, status: string): void;
}

/** The plugin's own settings, by short key. */
export interface SettingsStore {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
}

/** The air conditioner behind one IR bridge (sowel spec 262). */
interface IrUnit {
  /** Last state received from the remote or from the bridge. */
  known: IrState;
  /** Last mode other than `Off`. */
  lastMode?: string;
  /** Last command, until it is answered: the next one builds on it. */
  sent?: { state: IrState; at: number };
}

interface Device {
  id: string;
  integrationId: string;
  sourceDeviceId: string;
  name: string;
}

export class TasmotaEngine {
  private readonly integrationId: string;
  private readonly baseTopic: string;
  private readonly mqtt: MqttConnector;
  private readonly deviceManager: DeviceManager;
  private readonly logger: Logger;
  private readonly capabilities = new Map<string, TasmotaCapabilities>();
  /** Timestamp (ms) of the last STATUS 0 request per device (backoff). */
  private readonly lastDiscoveryRequest = new Map<string, number>();
  private static readonly DISCOVERY_BACKOFF_MS = 30_000;
  /**
   * Buffer for STATUS 0 responses which Tasmota splits across multiple topics:
   *   stat/<device>/STATUS    → { Status: {...} }       (core info)
   *   stat/<device>/STATUS11  → { StatusSTS: {...} }    (state: is there a relay?)
   *   stat/<device>/STATUS13  → { StatusSHT: {...} }    (shutter config, if any)
   * We merge them and emit a single DiscoveredDevice after a short idle period.
   */
  private readonly pendingDiscovery = new Map<
    string,
    { payload: Record<string, unknown>; timer: ReturnType<typeof setTimeout> }
  >();
  private static readonly DISCOVERY_BUFFER_MS = 800;

  /** Relays and shutters of each device: announced again with the IR keys. */
  private readonly definitions = new Map<string, DiscoveredDevice>();
  /** Per bridge; null once looked up and not found in the settings. */
  private readonly irUnits = new Map<string, IrUnit | null>();
  /** Bridge + vendor pairs already reported as ignored. */
  private readonly ignoredVendors = new Set<string>();
  /** A command without an answer after this long is considered lost. */
  private static readonly IR_ANSWER_MS = 5_000;

  constructor(
    integrationId: string,
    baseTopic: string,
    mqtt: MqttConnector,
    deviceManager: DeviceManager,
    logger: Logger,
    private readonly settings: SettingsStore,
  ) {
    this.integrationId = integrationId;
    this.baseTopic = baseTopic;
    this.mqtt = mqtt;
    this.deviceManager = deviceManager;
    this.logger = logger;
  }

  start(): void {
    this.forgetIrUnit();
    this.mqtt.subscribe(`${this.baseTopic}/tele/+/LWT`, (topic, payload) =>
      this.onLwt(topic, payload),
    );
    this.mqtt.subscribe(`${this.baseTopic}/tele/+/STATE`, (topic, payload) =>
      this.onState(topic, payload),
    );
    this.mqtt.subscribe(`${this.baseTopic}/stat/+/RESULT`, (topic, payload) =>
      this.onState(topic, payload),
    );
    // What an IR bridge receives from a remote.
    this.mqtt.subscribe(`${this.baseTopic}/tele/+/RESULT`, (topic, payload) =>
      this.onState(topic, payload),
    );
    // Tasmota response to `Status 0` comes as multiple messages:
    //  stat/<device>/STATUS    → { Status: {...} }     — core info (Topic, FriendlyName, Module)
    //  stat/<device>/STATUS10  → { StatusSNS: {...} }  — sensors + shutter position
    //  stat/<device>/STATUS11  → { StatusSTS: {...} }  — current state (POWER)
    //  stat/<device>/STATUS13  → { StatusSHT: {...} }  — shutter config (if shutters exist)
    // We buffer STATUS + STATUS11 + STATUS13 for full device discovery.
    this.mqtt.subscribe(`${this.baseTopic}/stat/+/STATUS`, (topic, payload) =>
      this.onDiscoveryMessage(topic, payload),
    );
    this.mqtt.subscribe(`${this.baseTopic}/stat/+/STATUS13`, (topic, payload) =>
      this.onDiscoveryMessage(topic, payload),
    );
    this.mqtt.subscribe(`${this.baseTopic}/stat/+/STATUS10`, (topic, payload) =>
      this.onStatus11(topic, payload),
    );
    this.mqtt.subscribe(`${this.baseTopic}/stat/+/STATUS11`, (topic, payload) =>
      this.onStatus11(topic, payload),
    );
    this.logger.info({ baseTopic: this.baseTopic }, "Tasmota subscriptions installed");
  }

  executeOrder(device: Device, orderKey: string, value: unknown): void {
    const deviceTopic = device.sourceDeviceId;
    if (isIrOrder(orderKey)) {
      this.sendIrOrder(deviceTopic, orderKey, value);
      return;
    }

    const powerMatch = /^power(\d+)$/.exec(orderKey);
    if (powerMatch) {
      const n = parseInt(powerMatch[1], 10);
      const payload = String(value).toUpperCase();
      this.mqtt.publish(`${this.baseTopic}/cmnd/${deviceTopic}/POWER${n}`, payload);
      return;
    }

    const shutterStateMatch = /^shutter(\d*)_state$/.exec(orderKey);
    if (shutterStateMatch) {
      const n = shutterStateMatch[1] === "" ? 1 : parseInt(shutterStateMatch[1], 10);
      const str = String(value).toUpperCase();
      const cmd = str === "OPEN" ? "ShutterOpen" : str === "CLOSE" ? "ShutterClose" : "ShutterStop";
      this.mqtt.publish(`${this.baseTopic}/cmnd/${deviceTopic}/${cmd}${n}`, "");
      return;
    }

    const shutterPosMatch = /^shutter(\d*)_position$/.exec(orderKey);
    if (shutterPosMatch) {
      const n = shutterPosMatch[1] === "" ? 1 : parseInt(shutterPosMatch[1], 10);
      this.mqtt.publish(`${this.baseTopic}/cmnd/${deviceTopic}/ShutterPosition${n}`, String(value));
      return;
    }

    this.logger.warn({ orderKey, deviceId: device.id }, "Unknown Tasmota order key");
  }

  // ── Handlers ──────────────────────────────────────────────

  private deviceFromTopic(topic: string, expectedSegments: string[]): string | null {
    const parts = topic.split("/");
    if (parts.length !== 4) return null;
    if (parts[0] !== this.baseTopic) return null;
    if (parts[1] !== expectedSegments[0]) return null;
    if (parts[3] !== expectedSegments[1] && !parts[3].startsWith(expectedSegments[1])) {
      return null;
    }
    return parts[2];
  }

  private onLwt(topic: string, payload: Buffer): void {
    try {
      const deviceTopic = this.deviceFromTopic(topic, ["tele", "LWT"]);
      if (!deviceTopic) return;
      const value = payload.toString("utf-8").trim();

      if (value === "Online") {
        // Skip STATUS request if we already know the device (capabilities cached).
        // Otherwise Tasmota devices that disconnect/reconnect frequently (flaky ones)
        // would trigger a STATUS request every time, spamming the broker.
        if (this.capabilities.has(deviceTopic)) {
          this.logger.debug({ device: deviceTopic }, "Tasmota device back online (already known)");
          this.deviceManager.updateDeviceStatus(this.integrationId, deviceTopic, "online");
          return;
        }
        this.logger.info({ device: deviceTopic }, "Tasmota device online — requesting STATUS");
        this.mqtt.publish(`${this.baseTopic}/cmnd/${deviceTopic}/STATUS`, "0");
        this.mqtt.publish(`${this.baseTopic}/cmnd/${deviceTopic}/STATUS`, "11");
      } else if (value === "Offline") {
        this.deviceManager.updateDeviceStatus(this.integrationId, deviceTopic, "offline");
      }
    } catch (err) {
      this.logger.error({ err, topic } as Record<string, unknown>, "LWT handler error");
    }
  }

  /**
   * Accumulate STATUS + STATUS11 + STATUS13 messages (and any future STATUS<N> used for discovery)
   * and emit a single processStatus0 call once messages settle.
   */
  private onDiscoveryMessage(topic: string, payload: Buffer): void {
    try {
      const parts = topic.split("/");
      if (parts.length !== 4 || parts[0] !== this.baseTopic || parts[1] !== "stat") return;
      const deviceTopic = parts[2];
      const data = parseJson(payload);
      if (!data || typeof data !== "object") return;

      let pending = this.pendingDiscovery.get(deviceTopic);
      if (pending) {
        clearTimeout(pending.timer);
      } else {
        pending = { payload: {}, timer: null as never };
      }
      Object.assign(pending.payload, data as Record<string, unknown>);
      pending.timer = setTimeout(() => {
        const finalPayload = this.pendingDiscovery.get(deviceTopic)?.payload;
        this.pendingDiscovery.delete(deviceTopic);
        if (finalPayload) this.processStatus0(deviceTopic, finalPayload);
      }, TasmotaEngine.DISCOVERY_BUFFER_MS);
      this.pendingDiscovery.set(deviceTopic, pending);
    } catch (err) {
      this.logger.error({ err, topic } as Record<string, unknown>, "Discovery handler error");
    }
  }

  private onStatus11(topic: string, payload: Buffer): void {
    try {
      const parts = topic.split("/");
      if (parts.length !== 4 || parts[0] !== this.baseTopic || parts[1] !== "stat") return;
      const deviceTopic = parts[2];
      // Part of a discovery under way (STATUS always comes first).
      if (parts[3] === "STATUS11" && this.pendingDiscovery.has(deviceTopic)) {
        this.onDiscoveryMessage(topic, payload);
      }
      this.applyStateUpdate(deviceTopic, payload);
    } catch (err) {
      this.logger.error({ err, topic } as Record<string, unknown>, "STATUS11 handler error");
    }
  }

  private onState(topic: string, payload: Buffer): void {
    try {
      const parts = topic.split("/");
      if (parts.length !== 4 || parts[0] !== this.baseTopic) return;
      const deviceTopic = parts[2];
      this.applyStateUpdate(deviceTopic, payload);
    } catch (err) {
      this.logger.error({ err, topic } as Record<string, unknown>, "STATE handler error");
    }
  }

  private applyStateUpdate(deviceTopic: string, payload: Buffer): void {
    const data = parseJson(payload);
    if (!data || typeof data !== "object") return;

    // Some Tasmota configurations publish the STATUS 0 response on stat/<device>/RESULT
    // (when SetOption4=1) instead of stat/<device>/STATUS0. Detect the envelope by shape
    // and treat it as a discovery response.
    const dataObj = data as Record<string, unknown>;
    const statusEnvelope = dataObj.Status;
    if (
      statusEnvelope &&
      typeof statusEnvelope === "object" &&
      (statusEnvelope as Record<string, unknown>).Topic
    ) {
      this.processStatus0(deviceTopic, dataObj);
      return;
    }

    // Before the unknown device branch: a first press on the remote is not lost.
    this.readIrMessage(deviceTopic, dataObj);

    // If we don't know this device yet, request STATUS 0 to discover it.
    if (!this.capabilities.has(deviceTopic)) {
      const now = Date.now();
      const lastReq = this.lastDiscoveryRequest.get(deviceTopic) ?? 0;
      if (now - lastReq < TasmotaEngine.DISCOVERY_BACKOFF_MS) {
        return;
      }
      this.lastDiscoveryRequest.set(deviceTopic, now);
      this.logger.debug(
        { device: deviceTopic },
        "State received for unknown device — requesting STATUS 0",
      );
      this.mqtt.publish(`${this.baseTopic}/cmnd/${deviceTopic}/STATUS`, "0");
      return;
    }

    const caps = this.capabilities.get(deviceTopic);
    const parsed = parseStatePayload(data, caps);
    if (Object.keys(parsed).length === 0) return;

    this.deviceManager.updateDeviceData(this.integrationId, deviceTopic, parsed);
  }

  private processStatus0(deviceTopic: string, data: Record<string, unknown>): void {
    if (this.capabilities.has(deviceTopic)) return; // already discovered
    const discovered = buildDiscoveredDevice(data);
    if (!discovered) {
      this.logger.warn({ device: deviceTopic }, "Could not build DiscoveredDevice from STATUS 0");
      return;
    }
    const withSourceId = { ...discovered, ieeeAddress: deviceTopic };
    this.capabilities.set(deviceTopic, extractCapabilities(data));
    this.definitions.set(deviceTopic, withSourceId);
    this.announce(deviceTopic);
    this.deviceManager.updateDeviceStatus(this.integrationId, deviceTopic, "online");
    this.logger.info(
      {
        device: deviceTopic,
        relays: discovered.data.filter((d) => d.key.startsWith("power")).length,
        shutters: discovered.data.filter((d) => d.key.includes("shutter")).length,
      },
      "Tasmota device discovered",
    );
  }

  /** Announce everything the device has: Sowel deletes the keys left out. */
  private announce(deviceTopic: string): void {
    const definition = this.definitions.get(deviceTopic);
    if (!definition) return;
    const unit = this.irUnit(deviceTopic);
    this.deviceManager.upsertFromDiscovery(
      this.integrationId,
      this.integrationId,
      unit
        ? {
            ...definition,
            data: [...definition.data, ...IR_DATA],
            orders: [...definition.orders, ...IR_ORDERS],
          }
        : definition,
    );
    if (unit) {
      this.deviceManager.updateDeviceData(this.integrationId, deviceTopic, toReadings(unit.known));
    }
  }

  // ── IR air conditioners (sowel spec 262) ──────────────────

  /** The unit of a bridge, read from the settings the first time. */
  private irUnit(deviceTopic: string): IrUnit | null {
    const cached = this.irUnits.get(deviceTopic);
    if (cached !== undefined) return cached;

    let unit: IrUnit | null = null;
    const raw = this.settings.get(`ir_state.${deviceTopic}`);
    if (raw) {
      const saved = parseJson(raw) as { known?: unknown; lastMode?: unknown } | null;
      const known = readIrState(saved?.known);
      if (known) {
        const lastMode = typeof saved?.lastMode === "string" ? saved.lastMode : undefined;
        unit = { known, lastMode };
      } else {
        this.logger.warn(
          { device: deviceTopic },
          "Saved air conditioner state cannot be read, press a button on the remote",
        );
      }
    }
    this.irUnits.set(deviceTopic, unit);
    return unit;
  }

  /**
   * The state comes from the remote (`IrReceived.IRHVAC`) or from the bridge's
   * answer to a command (`IRHVAC`), never from the command itself.
   */
  private readIrMessage(deviceTopic: string, message: Record<string, unknown>): void {
    const received = message.IrReceived as { IRHVAC?: unknown } | null | undefined;
    const fromRemote = received?.IRHVAC !== undefined;
    const irhvac = fromRemote ? received?.IRHVAC : message.IRHVAC;
    if (irhvac === undefined) return;

    const unit = this.irUnit(deviceTopic);
    if (typeof irhvac === "string") {
      this.logger.warn(
        { device: deviceTopic, answer: irhvac.slice(0, 200) },
        "The IR bridge refused a command",
      );
      if (unit) unit.sent = undefined;
      return;
    }

    const state = readIrState(irhvac);
    if (!state) return;

    if (unit && unit.known.Vendor !== state.Vendor) {
      const pair = `${deviceTopic}/${state.Vendor}`;
      if (!this.ignoredVendors.has(pair)) {
        this.ignoredVendors.add(pair);
        this.logger.info(
          { device: deviceTopic, vendor: state.Vendor, kept: unit.known.Vendor },
          "Air conditioner of another vendor ignored",
        );
      }
      return;
    }

    const next: IrUnit = {
      known: state,
      lastMode: activeMode(state) ?? unit?.lastMode,
      sent: unit?.sent,
    };
    // An answer to an earlier command leaves the last one waiting.
    if (fromRemote || (next.sent && sameState(next.sent.state, state))) next.sent = undefined;
    this.irUnits.set(deviceTopic, next);
    this.saveIrUnit(deviceTopic, next);

    if (!unit) {
      this.logger.info(
        { device: deviceTopic, vendor: state.Vendor },
        "Air conditioner recognised behind the IR bridge",
      );
      this.announce(deviceTopic);
    } else if (this.definitions.has(deviceTopic)) {
      this.deviceManager.updateDeviceData(this.integrationId, deviceTopic, toReadings(state));
    }
  }

  private saveIrUnit(deviceTopic: string, { known, lastMode }: IrUnit): void {
    const key = `ir_state.${deviceTopic}`;
    const value = JSON.stringify({ known, lastMode });
    try {
      if (this.settings.get(key) !== value) this.settings.set(key, value);
    } catch (err) {
      this.logger.error({ err, device: deviceTopic }, "Could not save the air conditioner state");
    }
  }

  private sendIrOrder(deviceTopic: string, orderKey: string, value: unknown): void {
    const unit = this.irUnit(deviceTopic);
    if (!unit) {
      throw new Error(
        `The state of the air conditioner behind ${deviceTopic} is not known yet: press a button on its remote, in front of the bridge`,
      );
    }
    const now = Date.now();
    const waiting = unit.sent && now - unit.sent.at < TasmotaEngine.IR_ANSWER_MS;
    const base = waiting && unit.sent ? unit.sent.state : unit.known;
    const state = applyOrder(base, orderKey, value, activeMode(base) ?? unit.lastMode);
    // SendStore: Tasmota keeps the state it needs for the remotes that send toggles.
    this.mqtt.publish(
      `${this.baseTopic}/cmnd/${deviceTopic}/IRHVAC`,
      JSON.stringify({ ...state, StateMode: "SendStore" }),
    );
    unit.sent = { state, at: now };
  }

  /** `ir_forget` holds the Topic of a bridge whose air conditioner changed. */
  private forgetIrUnit(): void {
    try {
      const deviceTopic = this.settings.get("ir_forget")?.trim();
      if (!deviceTopic) return;
      const key = `ir_state.${deviceTopic}`;
      if (this.settings.get(key)) {
        this.settings.set(key, "");
        this.logger.info({ device: deviceTopic }, "Air conditioner forgotten");
      } else {
        this.logger.warn({ device: deviceTopic }, "No air conditioner to forget for this Topic");
      }
      this.settings.set("ir_forget", "");
    } catch (err) {
      this.logger.error({ err }, "Could not forget the air conditioner");
    }
  }
}

// Re-export for the tests / external use
export type { DiscoveredDevice };
