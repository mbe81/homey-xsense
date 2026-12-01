# X-Sense Local for Homey

Local, cloud-free integration of X-Sense smoke, CO and heat alarms with Homey Pro.

The X-Sense SBS50 base station (firmware 1.7.1+) can publish detector status to an
MQTT broker on your network using Home Assistant MQTT discovery. This app runs a
small built-in MQTT broker on Homey, so the base station talks to Homey directly —
no Home Assistant, Mosquitto or X-Sense cloud involved.

## Setup

1. Install the app on your Homey Pro.
2. Add a device: **Devices → + → X-Sense Local**. The first screen shows the connection
   details: address, port, username and a generated password (with a copy button).
3. In the X-Sense app: base station settings → **Connect to Home Assistant**, and enter
   those values. The address must be Homey's IP address (hostnames are not accepted).
   Tip: give Homey a fixed IP / DHCP reservation in your router.
4. The pairing screen shows when the base station connects and how many devices it has
   announced (a full round takes up to a minute). Tap **Continue** and pick the base
   station and detectors to add.

Once a base station is connected, adding more devices goes straight to the device list.

If port 1883 is already in use on Homey, the app picks the next free port (from 1884) on
first setup; the screen always shows the port to use.

**App settings** (optional) show the same connection details and let you change the port,
username and password. They also list the connected base station, the discovered devices
and the messages it sends, which helps when troubleshooting.

**Device names:** the base station doesn't send names, so devices are named after model and
number: detectors like `XS0B-MR #3`, the base station like `SBS50 0A1B2C3D` (model + serial).
The number is the detector's serial number in the X-Sense app (`#3` = `00000003`): tap the gear
icon next to the detector and open its device information. It is not the order of the X-Sense
app's device list. You can rename devices in Homey; the device settings keep showing the serial
number and base station under *Device information*.

## What is supported

Verified against a real SBS50 with XC01-M (CO) and XS0B-MR (smoke) detectors.

**Detectors**

| Base station entity | Homey |
|---|---|
| `smokealarm` / `coalarm` / `heatalarm` | `alarm_smoke` / `alarm_co` / `alarm_heat` |
| `battery` (`Low`/`Normal`) | `alarm_battery` |
| `smokefault`, `cofault` (`Fault`/`Normal`) | `alarm_xsense_fault` (any fault → on), flow trigger |
| `lifeend` (`EOL`/`Normal`) | `alarm_xsense_end_of_life`, flow trigger |
| `xsense_muted` (`Muted`/`Normal`) | `xsense_muted`, flow trigger + condition |
| `co_ppm` | `measure_co` |
| `test_problem` (self test result) | flow trigger *A self test completed* (tokens *passed*, *reason*) |
| `online` (`Online`/`Offline`) | device available / unavailable |
| buttons `self_test`, `mute` | flow actions *Run a self test*, *Mute the alarm*, and buttons in the device settings (maintenance actions) |

**Base station**

| Base station entity | Homey |
|---|---|
| `xsense_fire_drill` siren | `xsense_fire_drill` + flow actions *Start/Stop a fire drill* (smoke or CO tone) and triggers |
| `fire_drill_duration` select | duration argument of *Start a fire drill* |
| `wifi_rssi` | `measure_xsense_wifi_rssi` |
| `xsense/sbs50/<id>/availability` (last will) | base station and all its detectors unavailable when offline |

Commands are sent to the command topics the base station announces
(`xsense/sbs50/<id>/device/<nr>/cmd`, `xsense/sbs50/<id>/station/cmd`) as
`{"requestId":"ha-…","cmd":"self_test","params":{}}`.

The base station repeats all states every 15 minutes; a device becomes unavailable when
nothing is received for 35 minutes. After (re)connecting, the base station subscribes to its
command topics after ~40 seconds; commands sent in that window wait (up to 60 s).

### Limitations

- Water leak detectors are not (yet) supported by the base station's MQTT feature.
- Initial pairing of detectors still requires the X-Sense app/cloud.
- The base station sends no detector names. Homey identifies a detector by
  base station + device number (`SBS500A1B2C3D_00000003`); if a detector is removed and
  re-added in the X-Sense app its number can change, and it must be added again in Homey.
- The connection is plain MQTT (no TLS) on the local network; that is what the base station
  supports. Use the generated password and keep the broker on your LAN.

### Logging

The app logs only important events (broker started/failed, base station connected or
disconnected, rejected logins, commands). Enable **Debug logging** in the app settings for
details such as discovered entities, subscriptions and command payloads.

## Development

```sh
npm install        # dev dependency only (mqtt client for tests)
npm test           # unit tests + integration tests (app, driver and devices on a fake
                   # Homey runtime, with a simulated base station replaying a real capture)
npx homey app run  # run on your Homey
```

Test against the real base station without Homey:

```sh
node scripts/dev-broker.js <password>
```

The password is required. You can also set it with `XSENSE_PASS`; `PORT` (default 1883)
and `XSENSE_USER` (default `xsense`) are optional.

Point the X-Sense app at your computer's IP. All messages are printed and written to
`xsense-capture.log`. While it runs you can type `status`, `test <nr>`, `mute <nr>`,
`drill start [smoke|co]` and `drill stop`.

The app has no runtime dependencies. `lib/MqttBroker.js` is a minimal MQTT 3.1/3.1.1/5
broker (CONNECT with auth, PUBLISH QoS 0–2, SUBSCRIBE, retained messages, keep-alive).

### Before publishing to the Homey App Store

Run `npx homey app validate --level publish`.

## Disclaimer

This is an independent community project. It is not affiliated with, endorsed by or supported
by X-Sense. "X-Sense" and the product names mentioned are trademarks of their respective owners
and are used only to describe compatible devices.

## License

Released under the [MIT License](LICENSE).

---

*Made with pride, built with Claude.*
