# ratgdo for Homey

Homey app for [ratgdo](https://ratcloud.llc) garage door boards that run the standard [ESPHome firmware for ratgdo](https://github.com/ratgdo/esphome-ratgdo). It is a separate, unofficial project and changes nothing in that firmware. It talks to the board directly over your own network, with no cloud, broker or Home Assistant in between. It runs on Homey Self-Hosted Server and Homey Pro, version 12.9.0 or later.

The app is not in the Homey App Store; you install it yourself with the Homey CLI.

## Install it on your Homey

You need [Node.js](https://nodejs.org/) 24 or later on a computer that can reach your Homey over the local network.

```bash
npm install --global homey
homey login
homey select        # pick your Homey
git clone https://github.com/callmestabby/homey-ratgdo-app.git
cd homey-ratgdo-app
homey app install
```

To update, run `git pull` and `homey app install` again.

**`× 400` without a message:** the CLI could not reach your Homey on the local network and used Athom's cloud tunnel, which did not take app uploads when this was tested. The line above the error then shows an address ending in `homeyshs.net`. Run `homey api diagnose`, and make sure your computer can reach a Self-Hosted Server on TCP ports 4859 and 4860.

## Add your ratgdo

The board must run the ESPHome firmware. A new board, or one with the HomeKit or MQTT firmware, needs the [web installer](https://ratgdo.github.io/esphome-ratgdo/) over USB once. After that, updates go over Wi-Fi.

In Homey, add a device, pick **ratgdo**, then search the network or enter the board's IP address.

The search uses mDNS, which usually does not reach a Self-Hosted Server in a Docker container on a bridge network. Use host networking, or enter the address. In that case give the board a fixed address in your router, because Homey cannot follow it to a new one.

Homey must be able to reach the board on TCP port 6053, and for firmware updates on 3232 (ESP32) or 8266 (ESP8266).

## Flows

Only what the board's firmware has shows up on the device. A dry contact board, for example, has no light or motion sensor.

| | When | And | Then |
|---|---|---|---|
| Door | opened, closed, became open / closed / opening / closing / stopped, position changed | is closed, is in a state, is open further than | open, close, toggle, stop, move to a position |
| Obstruction | detected, cleared | is obstructed | |
| Close refused, moved by hand | started, ended | is so | |
| Motion | started, stopped | is active | |
| Light, remote lockout, learn mode, laser, LED | turned on, turned off | is on | on, off, toggle |
| Auto close | paused, resumed, state, time or closing time changed | is paused, is in a state | pause, resume, set the time |
| Vehicle | detected, arriving, leaving, distance changed | is detected, arriving, leaving | |
| Wall buttons, motor, inputs | on, off | is on | |
| Opener battery, openings, paired devices, encoder, voltage, Wi-Fi signal | changed | battery is in a state | |
| Anything else | an entity changed | an entity is, is above | press, switch, set a number, pick an option |
| Firmware | update available, installed, failed, opener does not respond | update available | install the latest |

- To act on a door that has really closed, use **The door is now closed**. Homey's own **Closed** card can run as soon as Homey asks the door to close.
- The rolling code counter and client ID can be read but not set, because the opener ignores a board with the wrong values.
- Clearing the opener's paired devices is not available, because it cannot be undone.

> [!WARNING]
> A Flow can close the door with nobody there. Check that the obstruction sensors work before you make one.

## Flash firmware over Wi-Fi

In Homey, open the settings of the ratgdo app, pick a firmware and press **Install**. You can also give the web address of your own `.ota.bin` file. The app only offers firmware for the board you have, and refuses to start while the door moves.

From a computer, without Homey (Node.js 22 or later, nothing to install):

```bash
node tools/flash.js list
node tools/flash.js info 192.168.1.50
node tools/flash.js flash 192.168.1.50
```

If you built the firmware yourself with your Wi-Fi password in it, install your own `.ota.bin` file. The published firmware does not have that password, and the board then opens its own `ratgdo` Wi-Fi network to set it up again.

## Develop

```bash
npm test               # no hardware or packages needed
npm run test:live      # compares the firmware list with what ratgdo publishes
homey app validate
homey app run          # shows the log; needs Docker, and removes the app when you stop it
```

The tests run the app against a fake ratgdo that speaks ESPHome's API and update protocols.

| Path | What it is |
|---|---|
| `lib/esphome-client.js`, `noise.js`, `protobuf.js` | ESPHome's native API, plain and encrypted |
| `lib/ota.js`, `lib/firmware.js` | the update protocol, and the published firmware |
| `lib/entities.js` | which entity becomes which Homey capability |
| `drivers/ratgdo/` | pairing, the device and the Flow cards |
| `.homeycompose/`, `*.compose.json` | the manifest; the Homey CLI builds `app.json` from these, so do not edit `app.json` |

## License

GPL-2.0, see [LICENSE](LICENSE). The pictures of the board come from [esphome-ratgdo](https://github.com/ratgdo/esphome-ratgdo).
