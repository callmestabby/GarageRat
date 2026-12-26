'use strict';

// Uploads firmware over Wi-Fi with ESPHome's own OTA protocol, the one `esphome upload` uses.
// Reference: esphome/espota2.py. The device checks the image's MD5 before it switches to it, and
// goes on with the firmware it has if anything fails before that.

const net = require('net');
const zlib = require('zlib');
const crypto = require('crypto');

const PORTS = { ESP32: 3232, ESP8266: 8266 };
const MAGIC = Buffer.from([0x6c, 0x26, 0xf7, 0x5c, 0x45]);
const BLOCK_SIZE = 8192;

const FEATURE_COMPRESSION = 0x01;
const FEATURE_SHA256_AUTH = 0x02;

const OK = 0x00;
const REQUEST_AUTH_MD5 = 0x01;
const REQUEST_AUTH_SHA256 = 0x02;
const HEADER_OK = 0x40;
const AUTH_OK = 0x41;
const PREPARE_OK = 0x42;
const MD5_OK = 0x43;
const RECEIVE_OK = 0x44;
const UPDATE_END_OK = 0x45;
const SUPPORTS_COMPRESSION = 0x46;
const CHUNK_OK = 0x47;

const ERRORS = {
  0x80: 'the device did not accept the connection',
  0x81: 'the device could not prepare its flash memory; restart it and try again',
  0x82: 'the update password is not correct',
  0x83: 'writing to flash memory failed',
  0x84: 'the device could not finish the update',
  0x85: 'press the reset button on the board once, then try again',
  0x86: 'the board was flashed with a wrong flash size; install over USB instead',
  0x87: 'the firmware is for a board with another flash size',
  0x88: 'the board does not have enough space for this firmware',
  0x89: 'the update partition is too small for this firmware; install over USB instead',
  0x8a: 'the board has no update partition; install over USB instead',
  0x8b: 'the firmware was damaged on the way; try again',
  0x8d: 'the firmware signature is not valid',
  0x93: 'the device does not accept an older version',
  0x94: 'the device only accepts encrypted updates; use ESPHome Device Builder',
  0x95: 'another update is in progress',
  0xff: 'the device reported an unknown error',
};

const CONNECT_TIMEOUT = 10000;
const REPLY_TIMEOUT = 60000;
// Longer than the device's own data timeout, so that its session is gone before a retry
const DATA_TIMEOUT = 160000;

/** A failure that may go away by itself, before the device has received any firmware. */
class ConnectionError extends Error {}

class Connection {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.timeout = REPLY_TIMEOUT;
    socket.on('data', (data) => {
      this.buffer = Buffer.concat([this.buffer, data]);
      this._wake?.();
    });
    socket.on('error', (error) => {
      this.error = error;
    });
    socket.on('close', () => {
      this.error ??= new Error('the device closed the connection');
      this._wake?.();
    });
  }

  static open(host, port) {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host, port });
      const timer = setTimeout(() => socket.destroy(new Error('connection timed out')), CONNECT_TIMEOUT);
      const fail = (error) => {
        clearTimeout(timer);
        reject(new ConnectionError(`Could not connect for the update: ${error.message}`));
      };
      socket.once('error', fail);
      socket.once('connect', () => {
        clearTimeout(timer);
        socket.off('error', fail);
        socket.setNoDelay(true);
        resolve(new Connection(socket));
      });
    });
  }

  write(data) {
    this.socket.write(data);
  }

  async read(length) {
    const deadline = Date.now() + this.timeout;
    while (this.buffer.length < length) {
      if (this.error) throw new ConnectionError(`Update connection lost: ${this.error.message}`);
      const left = deadline - Date.now();
      if (left <= 0) throw new ConnectionError('The device stopped answering during the update');
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, left);
        this._wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      this._wake = null;
    }
    const data = this.buffer.subarray(0, length);
    this.buffer = this.buffer.subarray(length);
    return data;
  }

  /** Read a one byte reply and require it to be one of the expected ones. */
  async expect(...expected) {
    const [reply] = await this.read(1);
    if (expected.includes(reply)) return reply;
    const reason = ERRORS[reply] ?? `unexpected reply 0x${reply.toString(16).padStart(2, '0')}`;
    throw new Error(`Update failed: ${reason}`);
  }
}

async function authenticate(connection, request, password) {
  if (!password) throw new Error('This device asks for an update password');
  const [algorithm, length] = request === REQUEST_AUTH_SHA256 ? ['sha256', 64] : ['md5', 32];
  const nonce = (await connection.read(length)).toString('ascii');
  const clientNonce = crypto.randomBytes(length / 2).toString('hex');
  connection.write(clientNonce);
  connection.write(crypto.createHash(algorithm).update(password + nonce + clientNonce).digest('hex'));
  await connection.expect(AUTH_OK);
}

async function openSession(host, port, password) {
  const connection = await Connection.open(host, port);
  try {
    connection.write(MAGIC);
    await connection.expect(OK);
    const [version] = await connection.read(1);
    if (version !== 1 && version !== 2) throw new Error(`Update failed: unsupported update protocol ${version}`);
    connection.write(Buffer.from([FEATURE_COMPRESSION | FEATURE_SHA256_AUTH]));
    const compressed = await connection.expect(HEADER_OK, SUPPORTS_COMPRESSION) === SUPPORTS_COMPRESSION;
    const auth = await connection.expect(AUTH_OK, REQUEST_AUTH_MD5, REQUEST_AUTH_SHA256);
    if (auth !== AUTH_OK) await authenticate(connection, auth, password);
    return { connection, version, compressed };
  } catch (error) {
    connection.socket.destroy();
    throw error;
  }
}

/**
 * Upload a firmware image. Resolves once the device has accepted it and is about to restart.
 *
 * @param {object} options
 * @param {string} options.host
 * @param {'ESP32'|'ESP8266'} options.chip
 * @param {Buffer} options.image the contents of an .ota.bin file
 * @param {string} [options.password] only for a custom config with an OTA password
 * @param {(fraction: number) => void} [options.onProgress]
 */
async function uploadFirmware({
  host, chip, port = PORTS[chip], image, password = '', onProgress = () => {}, retries = 3, retryDelay = 5000,
}) {
  let session;
  for (let attempt = 0; !session; attempt++) {
    try {
      session = await openSession(host, port, password);
    } catch (error) {
      if (!(error instanceof ConnectionError) || attempt >= retries) throw error;
      await new Promise((resolve) => setTimeout(resolve, retryDelay));
    }
  }

  const { connection, version, compressed } = session;
  try {
    // An ESP8266 keeps the gzip file and unpacks it as it restarts; a 1 MB board has no room for more
    const upload = compressed ? zlib.gzipSync(image, { level: 9 }) : image;
    const size = Buffer.alloc(4);
    size.writeUInt32BE(upload.length);
    connection.timeout = DATA_TIMEOUT;
    connection.write(size);
    await connection.expect(PREPARE_OK);
    connection.write(crypto.createHash('md5').update(upload).digest('hex'));
    await connection.expect(MD5_OK);

    for (let offset = 0; offset < upload.length; offset += BLOCK_SIZE) {
      const block = upload.subarray(offset, offset + BLOCK_SIZE);
      if (version >= 2) {
        connection.write(block);
        await connection.expect(CHUNK_OK);
      } else {
        // Version 1 sends no replies here, so wait for the socket instead
        if (connection.error) throw new ConnectionError(`Update connection lost: ${connection.error.message}`);
        await new Promise((resolve) => connection.socket.write(block, resolve));
      }
      onProgress(Math.min(1, (offset + block.length) / upload.length));
    }

    try {
      await connection.expect(RECEIVE_OK);
      await connection.expect(UPDATE_END_OK);
    } catch (error) {
      // The device has the whole image, so a lost reply does not tell whether it installed it
      if (error instanceof ConnectionError) error.mayHaveCompleted = true;
      throw error;
    }
    connection.write(Buffer.from([OK]));
    connection.socket.end();
  } catch (error) {
    connection.socket.destroy();
    throw error;
  }
}

/** Which chip the device has, from the update port that is open. */
async function detectChip(host) {
  const probes = Object.entries(PORTS).map(async ([chip, port]) => {
    const connection = await Connection.open(host, port);
    connection.socket.destroy();
    return chip;
  });
  try {
    return await Promise.any(probes);
  } catch {
    throw new Error('The device does not accept updates over Wi-Fi');
  }
}

module.exports = { uploadFirmware, detectChip, PORTS };
