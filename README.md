# doimus-keba

Doimus plugin for **Keba KeContact P20/P30** charging stations (including BMW Wallbox, which is a Keba P30) over the local **UDP Smart Home Interface** — no cloud account is needed.

## Setup

1. Enable the UDP Smart Home Interface on the charging station with its DIP switches (per the installation manual — on a P30, DSW1.3 must be ON).
2. Find the charger's LAN IP address in your router's device list.
3. Install the plugin in Doimus, open its settings and enter the charger's IP address. Tap the connection test: the charger appears as an **EV Charger** (`car_charger`) device.
4. Keep the charger on your trusted LAN — the UDP interface has no authentication.
5. The plugin listens on UDP port 7090, the same port the charger uses. Do not run another Keba UDP client (e.g. the Home Assistant Keba integration) on the same hub host at the same time.

## Config

| Field | Required | Description |
|---|---|---|
| Charging station IP address | no | LAN address of the Keba charger (manual entry — UDP discovery is not supported). |
| Name | no | Device name (default `Keba Charging Station`). |
| RFID tag for authorize / deauthorize | no | Advanced. Hex tag sent as a simulated card (default `00845500`). |
| Poll interval (seconds) | no | How often to request report 2 and report 3 (default 5, range 5–300 — matches the official app). |

## Devices

Each charger is registered as a `car_charger` device:

| Capability / state | Description |
|---|---|
| `on` (toggle) | **Charging** switch: on enables the charging process (`ena 1`), off disables it (`ena 0`). |
| `max_current` (stepper) | Maximum charging current (`currtime`, 6 A up to the hardware maximum `Curr HW`). |
| `connector_status` | `preparing`, `idle`, `waiting_for_ev`, `charging`, `error`, `offline`, `unknown`. |
| `charging` / `outlet_in_use` | Charging state (`State=3`) and plug state (`Plug>0`). |
| `power` / `current` / `voltage` | Charging power (W), L1 current (A) and L1 voltage (V) from report 3. |
| `session_energy_wh` / `lifetime_energy_kwh` | Session energy (`E pres`) and total energy (`E total`). |
| `max_current` / `min_current` / `max_current_limit` | Current limit and its bounds (A). |
| `firmware_version` | Station firmware version. |
| `authorize` / `deauthorize` (commands) | Automation-only commands that send `start <rfid> <class>` / `stop <rfid>`; not shown as UI buttons. |

## Notes and limitations

- **Local only:** talks to the charger's UDP Smart Home Interface on port 7090 with no authentication. Keep it on your trusted LAN.
- **P20/P30 only:** P40 charging stations use a different protocol and are not supported.
- **No discovery:** set the IP manually; the protocol has no reliable scan. If the IP is empty, the plugin logs an error and registers nothing.
- **Charging toggle:** `on` sends `ena 1` and off sends `ena 0`. On stations that require RFID authorization, use the `authorize` / `deauthorize` commands (or your card) first.
- **Hibernation / report 3:** stations without an integrated meter may not answer report 3; status and energy fields then stay empty while report 2 still works.
- **Failsafe mode** and the LED display are not configured by this plugin.
- **Not affiliated with Keba.** This is an independent Doimus plugin.

## References

Protocol references consulted (independent implementation, no upstream code included):

- [Home Assistant keba integration](https://github.com/home-assistant/core/tree/dev/homeassistant/components/keba)
- [keba-kecontact](https://github.com/dannerph/keba-kecontact)

## Tests

```bash
npm test
```

## License

MIT — see [LICENSE.md](./LICENSE.md). Protocol references are credited in [NOTICE](./NOTICE).
