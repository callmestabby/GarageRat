'use strict';

// The firmware the ratgdo project publishes for its web installer, and which file fits which board.

const crypto = require('crypto');

const BASE_URL = 'https://ratgdo.github.io/esphome-ratgdo/';
const TIMEOUT = 60000;
const MAX_IMAGE_SIZE = 4 * 1024 * 1024;
const IMAGE_MAGIC = 0xe9; // the first byte of every ESP32 and ESP8266 image

const PROTOCOLS = {
  secplus2: 'Security+ 2.0',
  secplusv1: 'Security+ 1.0',
  drycontact: 'Dry contact',
};

const BOARDS = [
  { id: 'v32disco', name: 'ratgdo32 disco', chip: 'ESP32', drycontact: true, encoder: true },
  { id: 'v32board', name: 'ratgdo32', chip: 'ESP32', drycontact: true, encoder: true },
  { id: 'v25iboard', name: 'ratgdo v2.5i', chip: 'ESP8266', drycontact: true, encoder: true },
  { id: 'v25board_esp8266_d1_mini', project: 'v25board_esp8266', name: 'ratgdo v2.5, D1 Mini', chip: 'ESP8266' },
  { id: 'v25board_esp8266_d1_mini_lite', project: 'v25board_esp8266_lite', name: 'ratgdo v2.5, D1 Mini lite', chip: 'ESP8266' },
  { id: 'v25board_esp32_d1_mini', project: 'v25board_esp32', name: 'ratgdo v2.5, ESP32 D1 Mini', chip: 'ESP32' },
  { id: 'v2board_esp8266_d1_mini', name: 'ratgdo v2.0, D1 Mini', chip: 'ESP8266', secplus2Only: true },
  { id: 'v2board_esp8266_d1_mini_lite', name: 'ratgdo v2.0, D1 Mini lite', chip: 'ESP8266', secplus2Only: true },
  { id: 'v2board_esp32_d1_mini', name: 'ratgdo v2.0, ESP32 D1 Mini', chip: 'ESP32', secplus2Only: true },
];

function* listFirmwares() {
  for (const board of BOARDS) {
    for (const [protocol, protocolName] of Object.entries(PROTOCOLS)) {
      if (protocol === 'secplusv1' && board.secplus2Only) continue;
      if (protocol === 'drycontact' && !board.drycontact) continue;
      for (const encoder of board.encoder ? [false, true] : [false]) {
        const suffix = (protocol === 'secplus2' ? '' : `_${protocol}`) + (encoder ? '_enc' : '');
        // The project name spells out Security+ 2.0, except on v2.0 boards and with an encoder
        const projectSuffix = protocol === 'secplus2' && !encoder && !board.secplus2Only ? '_secplus2' : suffix;
        yield {
          id: board.id + suffix,
          project: `ratgdo.${board.project ?? board.id}${projectSuffix}`,
          board: board.id,
          chip: board.chip,
          name: `${board.name}, ${protocolName}${encoder ? ' with encoder' : ''}`,
        };
      }
    }
  }
}

const FIRMWARES = [...listFirmwares()];

const findFirmware = (id) => FIRMWARES.find((firmware) => firmware.id === id);

/** The published firmware a device runs, from its project name; undefined for a custom one. */
const firmwareForProject = (project) => FIRMWARES.find((firmware) => firmware.project === project);

/** The release a device runs. Builds that are not from a release have no usable number. */
function releaseNumber(projectVersion) {
  return /^\d{3,}$/.test(projectVersion) ? Number(projectVersion) : null;
}

/** Whether the published release is newer. Unknown for a build without a release number, so false. */
const isNewer = (latest, projectVersion) => Number(latest) > (releaseNumber(projectVersion) ?? Infinity);

async function get(url, fetchImpl) {
  let response;
  try {
    response = await fetchImpl(url, { signal: AbortSignal.timeout(TIMEOUT) });
  } catch (error) {
    throw new Error(`Could not download ${url}: ${error.cause?.message ?? error.message}`);
  }
  if (!response.ok) throw new Error(`Could not download ${url}: HTTP ${response.status}`);
  return response;
}

/** The latest release of a firmware: { version, chip, url, md5 }. */
async function fetchRelease(id, fetchImpl = fetch) {
  const firmware = findFirmware(id);
  if (!firmware) throw new Error(`Unknown firmware: ${id}`);
  const manifest = await (await get(`${BASE_URL}${id}-manifest.json`, fetchImpl)).json();
  const build = manifest.builds?.find((entry) => entry.chipFamily === firmware.chip && entry.ota);
  if (!build || !/^\d+$/.test(manifest.version) || !/^[0-9a-f]{32}$/.test(build.ota.md5)) {
    throw new Error(`The release information for ${firmware.name} is not valid`);
  }
  return {
    version: manifest.version,
    chip: firmware.chip,
    url: new URL(build.ota.path, BASE_URL).href,
    md5: build.ota.md5,
  };
}

function checkImage(image, md5) {
  if (image.length > MAX_IMAGE_SIZE) throw new Error('The firmware file is too large');
  if (md5 && crypto.createHash('md5').update(image).digest('hex') !== md5) {
    throw new Error('The downloaded firmware is damaged; try again');
  }
  if (image[0] !== IMAGE_MAGIC) throw new Error('This is not a firmware file; use the .ota.bin file');
  return image;
}

/** Download a firmware image and check it. Without an MD5 only its form is checked. */
async function downloadImage({ url, md5 }, fetchImpl = fetch) {
  if (!/^https?:$/.test(new URL(url).protocol)) throw new Error('The address must start with http:// or https://');
  const response = await get(url, fetchImpl);
  if (Number(response.headers.get('content-length')) > MAX_IMAGE_SIZE) throw new Error('The firmware file is too large');
  return checkImage(Buffer.from(await response.arrayBuffer()), md5);
}

module.exports = {
  FIRMWARES, findFirmware, firmwareForProject, releaseNumber, isNewer, fetchRelease, downloadImage, checkImage,
};
