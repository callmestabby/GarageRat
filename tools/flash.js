#!/usr/bin/env node

'use strict';

// Flash a ratgdo over Wi-Fi from a computer, without Homey. Needs Node.js 22 and nothing else.

const fs = require('fs');
const readline = require('readline/promises');
const { parseArgs } = require('util');
const { inspect, DEFAULT_PORT } = require('../lib/esphome-client');
const { uploadFirmware, detectChip } = require('../lib/ota');
const firmware = require('../lib/firmware');

const USAGE = `Flash a ratgdo over Wi-Fi.

  node tools/flash.js list                     List the published firmware
  node tools/flash.js info <address>           Show what a ratgdo runs
  node tools/flash.js flash <address>          Install the latest release of the same firmware

Options for flash:
  --firmware <id>     Install another firmware from the list
  --file <path>       Install an .ota.bin file
  --url <url>         Install an .ota.bin file from a web address
  --password <text>   The OTA password, for your own build
  --yes               Do not ask for confirmation

Options for info and flash:
  --key <base64>      The API encryption key, for your own build

The board must already run ESPHome and be on your network. Install a new board over USB first:
https://ratgdo.github.io/esphome-ratgdo/`;

async function confirm(question) {
  const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await prompt.question(`${question} [y/N] `)).trim());
  } finally {
    prompt.close();
  }
}

function describe(info) {
  const known = firmware.firmwareForProject(info.projectName);
  console.log(`${info.friendlyName || info.name} (${info.mac})`);
  console.log(`  Firmware: ${known?.name ?? (info.projectName || 'unknown')}, release ${info.projectVersion || 'unknown'}`);
  console.log(`  ESPHome:  ${info.esphomeVersion}`);
  return known;
}

async function flash(host, options) {
  const connection = { host, port: DEFAULT_PORT, encryptionKey: options.key };
  const { deviceInfo } = await inspect(connection);
  const current = describe(deviceInfo);
  const chip = await detectChip(host);

  let image;
  let label;
  if (options.file) {
    image = firmware.checkImage(fs.readFileSync(options.file));
    label = options.file;
  } else if (options.url) {
    image = await firmware.downloadImage({ url: options.url });
    label = options.url;
  } else {
    const target = options.firmware ? firmware.findFirmware(options.firmware) : current;
    if (!target) throw new Error('Pick a firmware with --firmware; "list" shows them');
    if (target.chip !== chip) throw new Error(`${target.name} is for an ${target.chip}, this board has an ${chip}`);
    if (current && target.board !== current.board) {
      console.log(`\nWARNING: this board runs firmware for another board (${current.name}).`);
      console.log('The wrong firmware can leave the board without Wi-Fi, and it then needs USB to recover.');
    }
    const release = await firmware.fetchRelease(target.id);
    image = await firmware.downloadImage(release);
    label = `${target.name}, release ${release.version}`;
  }
  if (firmware.releaseNumber(deviceInfo.projectVersion) === null || options.key) {
    console.log('\nWARNING: this looks like your own build or an old one. If its Wi-Fi name and password are part of');
    console.log('the build, the published firmware does not have them, and the board opens its own "ratgdo" Wi-Fi');
    console.log('network to set them up again.');
  }

  if (!options.yes && !await confirm(`\nInstall ${label} on ${host}? The door must not be moving.`)) return;

  await uploadFirmware({
    host,
    chip,
    image,
    password: options.password,
    onProgress: (fraction) => {
      if (process.stdout.isTTY) process.stdout.write(`\rInstalling ${Math.round(fraction * 100)}%`);
    },
  });
  console.log('\nInstalled. The board restarts now, which takes about a minute.');
}

async function main() {
  const { values, positionals: [command, host] } = parseArgs({
    allowPositionals: true,
    options: {
      firmware: { type: 'string' },
      file: { type: 'string' },
      url: { type: 'string' },
      key: { type: 'string', default: '' },
      password: { type: 'string', default: '' },
      yes: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  });
  if (command === 'list') {
    for (const { id, name } of firmware.FIRMWARES) console.log(`${id.padEnd(40)}${name}`);
  } else if (command === 'info' && host) {
    describe((await inspect({ host, encryptionKey: values.key })).deviceInfo);
  } else if (command === 'flash' && host) {
    await flash(host, values);
  } else {
    console.log(USAGE);
    if (!values.help) process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(`\n${error.message}`);
  process.exitCode = 1;
});
