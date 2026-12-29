# Sowel Plugin — Tasmota

Auto-discovers [Tasmota](https://tasmota.github.io/)-flashed devices (Sonoff, ESP-based) via MQTT and exposes their relays, shutters and infrared air conditioners to [Sowel](https://github.com/mchacher/sowel).

## Features

- **Auto-discovery** via MQTT LWT (`tele/<device>/LWT = Online`)
- **Relays** (`POWERn`) — exposed as generic on/off switches
- **Shutters** (`Shuttern`) — position 0-100% + open/close/stop
- **Air conditioners** behind an IR bridge (`IRHVAC`) — exposed as a thermostat that follows the original remote, for every brand Tasmota supports
- **Offline detection** via LWT (`Offline`)
- Shutter-absorbed relays are NOT double-exposed

## Tasmota device requirements

1. Tasmota firmware installed (any recent version)
2. MQTT configured against the same broker Sowel uses
3. `FullTopic` set to `tasmota/%prefix%/%topic%/` — this is **not** the Tasmota default, which is `%prefix%/%topic%/` (`tasmota/cmnd/DEVICE/...`, `tasmota/tele/DEVICE/...`, `tasmota/stat/DEVICE/...`)
4. Unique `Topic` per device (e.g. `SONOFF_4CH_PRO_PISCINE`, `SONOFF_MINI_RADIATEUR_SDB`)

No additional Tasmota configuration is required (no `SetOption19`, no HA discovery).

## IR bridges and air conditioners

A bridge with the `tasmota-ir` firmware, an IR LED and an IR receiver makes an air conditioner a Sowel thermostat:

1. Wait for the bridge to appear in Sowel's devices.
2. Press any button of the air conditioner's remote in front of the bridge. The plugin reads the vendor, the model and the state: there is nothing to configure.
3. Create a thermostat from the device. The bridge does not measure the room: bind another sensor for its temperature.

Good to know:

- An infrared command carries the whole state of the unit. The plugin sends the last state it knows with only the requested field changed, and keeps that state across restarts.
- Setting the mode does not turn the unit on: `power` does.
- Infrared has no acknowledgement: if the unit did not see the command, the state shown is wrong until the next one.
- One air conditioner per bridge. The first vendor recognised is kept, others are ignored. After replacing the unit, write the bridge's Topic in `ir_forget` and restart the integration.
- If the console shows `"Protocol":"UNKNOWN"` for the remote, raise the receive tolerance: `SetOption44 40` (default 25).

## Settings

| Key              | Required | Default            | Description                   |
| ---------------- | :------: | ------------------ | ----------------------------- |
| `mqtt_url`       |    ✓     | `mqtt://host.docker.internal:1883` | Broker URL (`mqtt://host:port`) |
| `mqtt_username`  |          | —                  | Broker auth username          |
| `mqtt_password`  |          | —                  | Broker auth password          |
| `mqtt_client_id` |          | `sowel-tasmota`    | MQTT client ID                |
| `base_topic`     |          | `tasmota`          | Tasmota MQTT prefix           |
| `ir_forget`      |          | —                  | Topic of the IR bridge whose air conditioner must be forgotten at the next start; emptied by the plugin |

## How it works

On startup:

1. Subscribes to `<base>/tele/+/LWT`, `<base>/tele/+/STATE`, `<base>/tele/+/RESULT`, `<base>/stat/+/RESULT`, `<base>/stat/+/STATUS`, `STATUS10`, `STATUS11`, `STATUS13`
2. When a device publishes `Online` (LWT), plugin sends `STATUS 0` + `STATUS 11` to learn its capabilities
3. Parses the response to detect relays (from `FriendlyName`, none if the state holds no `POWER`) and shutters (from `StatusSHT`)
4. Calls `deviceManager.upsertFromDiscovery` with the device definition
5. Updates device data on every `STATE` / `RESULT` message

When Sowel sends an order (e.g. turn on POWER3):

1. Plugin publishes `<base>/cmnd/<device>/POWER3` with payload `ON`
2. Tasmota acts and publishes the new state on `<base>/stat/<device>/RESULT`
3. Plugin receives that and calls `deviceManager.updateDeviceData`

## Order keys

| Order key            | Type   | Values               | Effect                              |
| -------------------- | ------ | -------------------- | ----------------------------------- |
| `powerN`             | enum   | `ON`, `OFF`          | Toggle relay N                      |
| `shutter_state`      | enum   | `OPEN`, `CLOSE`, `STOP` | Shutter action (1-shutter devices) |
| `shutter_position`   | number | 0–100                | Shutter target position in %        |
| `shutterN_state`     | enum   | `OPEN`, `CLOSE`, `STOP` | Shutter N action (multi-shutter)   |
| `shutterN_position`  | number | 0–100                | Shutter N target position in %      |
| `power`              | boolean | `true`, `false`     | Air conditioner on or off           |
| `setpoint`           | number | 16–30                | Target temperature in °C            |
| `operationMode`      | enum   | `auto`, `heat`, `cool`, `dry`, `fan` | Mode                |
| `fanSpeed`           | enum   | `auto`, `min`, `low`, `medium`, `high`, `max` | Fan speed  |
| `swingVertical`      | enum   | `off`, `auto`        | Vertical swing                      |
| `swingHorizontal`    | enum   | `off`, `auto`        | Horizontal swing                    |
| `quiet`              | boolean | `true`, `false`     | Quiet mode                          |
| `displayLight`       | boolean | `true`, `false`     | Display of the unit                 |

## Development

```bash
npm install
npm run build
npm test
```

## License

AGPL-3.0
