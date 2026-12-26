<p align="center"><img src="docs/logo.svg" alt="Garage Rat logo: a standing rat" width="140"></p>

<h1 align="center">Garage Rat</h1>

<p align="center"><b>The streamlined way to use a ratgdo with Homey.</b><br>Your garage door, under local control.</p>

<p align="center"><img src="assets/images/xlarge.png" alt="A rat in front of a garage at dusk, with the door partly open" width="700"></p>

> [!IMPORTANT]
> **Your ratgdo must run the ESPHome firmware for ratgdo.** Garage Rat does not work with the HomeKit or MQTT firmware. If your board has one of those, or is new, [flash it first](#1-flash-the-esphome-firmware).

Garage Rat connects [Homey](https://homey.app) to a [ratgdo](https://ratcloud.llc) garage door board directly over your own network, with no cloud, MQTT broker or Home Assistant in between. It runs on Homey Self-Hosted Server and Homey Pro, version 12.9.0 or later.

## Why Garage Rat

General ESPHome solutions have to work with any device. Garage Rat is made for one, the ratgdo, so there is less to set up and more that fits your garage door:

- **Quick to set up.** Find the board on your network or enter its address. There is no YAML to write and there are no entities to map.
- **Flow cards that speak garage door.** For example "The door changed to a state", "An obstruction was detected" and "The opener refused to close the door".
- **Firmware updates from Homey.** The app knows which ratgdo board you have, offers only firmware that fits it, and installs it over Wi-Fi.
- **Only what your board has.** Vehicle sensors, auto close or the opener battery show up when your firmware supports them.

It uses the standard firmware as it is, so you can keep using the board with Home Assistant or its own web page.

## 1. Flash the ESPHome firmware

Skip this if your ratgdo already runs the [ESPHome firmware for ratgdo](https://github.com/ratgdo/esphome-ratgdo).

1. Open the official **[ratgdo web installer](https://ratgdo.github.io/esphome-ratgdo/)** in a current Chrome, Edge or Firefox on a computer.
2. Choose your opener's protocol and your board. The page has photos of the boards and shows the wiring diagram.
3. Connect the board over USB, install the firmware and connect it to your Wi-Fi.

This is needed only once. After that, Garage Rat can [update the firmware over Wi-Fi](#update-the-firmware-over-wi-fi).

It works for the ESP32 boards, such as the ratgdo32 and ratgdo32 disco, and for the older ESP8266 boards. Choose exactly the board you have, because each one needs its own firmware.

More help from the ratgdo project: [installation steps](https://github.com/ratgdo/esphome-ratgdo#readme), [web page guide](https://ratgdo.github.io/esphome-ratgdo/webui_documentation.html).

## 2. Install Garage Rat on your Homey

The app is not in the Homey App Store yet, so you install it with the Homey CLI.

You need [Node.js](https://nodejs.org/) 24 or later on a computer that can reach your Homey over the local network.

```bash
npm install --global homey
homey login
homey select        # pick your Homey
git clone https://github.com/callmestabby/GarageRat.git
cd GarageRat
homey app install
```

To update, run `git pull` and `homey app install` again.

**`× 400` without a message:** the CLI could not reach your Homey on the local network and used Athom's cloud tunnel, which did not take app uploads when this was tested. The line above the error then shows an address ending in `homeyshs.net`. Run `homey api diagnose`, and make sure your computer can reach a Self-Hosted Server on TCP ports 4859 and 4860.

## 3. Add your ratgdo

In Homey, add a device, pick **Garage Rat**, then search the network or enter the board's IP address.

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

- To act on a door that has really closed, use **The door changed to a state** and pick closed. Homey's own **Closed** card can run as soon as Homey asks the door to close.
- The rolling code counter and client ID can be read but not set, because the opener ignores a board with the wrong values.
- Clearing the opener's paired devices is not available, because it cannot be undone.

> [!WARNING]
> A Flow can close the door with nobody there. Check that the obstruction sensors work before you make one.

## Update the firmware over Wi-Fi

This works once the board runs the ESPHome firmware.

In Homey, open the settings of the Garage Rat app, pick a firmware and press **Install**. You can also give the web address of your own `.ota.bin` file. The app only offers firmware for the board you have, and refuses to start while the door moves.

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

Garage Rat is a separate, unofficial project, not made by the makers of ratgdo or Homey.

GPL-2.0, see [LICENSE](LICENSE). The picture of the board is a drawing based on a photo in [esphome-ratgdo](https://github.com/ratgdo/esphome-ratgdo).
