'use strict';

// A ratgdo to test against: ESPHome's native API and OTA protocol on local ports. The entities are
// those of base.yaml, the Security+ 2.0 firmware.

const net = require('net');
const zlib = require('zlib');
const crypto = require('crypto');
const { Message, encode, encodeVarint, readVarint } = require('../lib/protobuf');
const { NoiseHandshake, parseKey } = require('../lib/noise');

const LIST_TYPES = {
  binary_sensor: 12, cover: 13, light: 15, sensor: 16, switch: 17, text_sensor: 18, number: 49, select: 52, lock: 58, button: 61,
};

const ENTITIES = [
  ['cover', 'Door'], ['light', 'Light'], ['lock', 'Lock remotes'],
  ['binary_sensor', 'Obstruction'], ['binary_sensor', 'Motion'], ['binary_sensor', 'Close refused'],
  ['binary_sensor', 'Button'], ['binary_sensor', 'Light button'], ['binary_sensor', 'Motor'],
  ['binary_sensor', 'Dry contact open'], ['binary_sensor', 'Dry contact close'], ['binary_sensor', 'Dry contact light'],
  ['switch', 'Learn'], ['switch', 'Auto close hold'], ['switch', 'LED'],
  ['select', 'Auto close time', [[6, 'string', 'Off'], [6, 'string', '10 min'], [6, 'string', 'Other']]],
  ['select', 'Log level', [[6, 'string', 'Normal'], [6, 'string', 'Verbose']]],
  ['sensor', 'Openings'], ['sensor', 'Paired Devices'], ['sensor', 'WiFi Signal'],
  ['text_sensor', 'Auto close state'], ['text_sensor', 'Auto close at'], ['text_sensor', 'Opener battery'],
  ['text_sensor', 'Firmware Version'],
  ['number', 'Closing duration', [[6, 'float', 0], [7, 'float', 180], [8, 'float', 0.1]]],
  ['number', 'Rolling code counter', [[6, 'float', 0], [7, 'float', 1000]]],
  ['button', 'Restart'], ['button', 'Sync'], ['button', 'Toggle door'],
].map(([platform, name, extra = []], index) => ({
  platform, name, extra, key: 0xf0000001 + index,
}));

const listen = (server, port = 0) => new Promise((resolve) => {
  server.listen(port, '127.0.0.1', () => resolve(server.address().port));
});

class FakeDevice {
  constructor({ encryptionKey, projectName = 'ratgdo.v32board_secplus2', projectVersion = '3500', entities = ENTITIES } = {}) {
    Object.assign(this, {
      encryptionKey, projectName, projectVersion, entities,
    });
    this.commands = [];
    this.sessions = new Set();
    this.initial = [];
    this.server = net.createServer((socket) => this.accept(socket));
  }

  async start(port) {
    this.port = await listen(this.server, port);
  }

  async stop() {
    for (const { socket } of this.sessions) socket.destroy();
    await new Promise((resolve) => { this.server.close(resolve); });
  }

  key(name) {
    return this.entities.find((entity) => entity.name === name).key;
  }

  /** Send a state to every client; with initial, also to those that connect later. */
  state(type, name, fields, { initial = false } = {}) {
    const message = [type, [[1, 'fixed32', this.key(name)], ...fields]];
    if (initial) this.initial.push(message);
    for (const session of this.sessions) if (session.subscribed) session.send(...message);
  }

  accept(socket) {
    const session = { socket, buffer: Buffer.alloc(0), stage: this.encryptionKey ? 0 : 2 };
    this.sessions.add(session);
    socket.on('error', () => {});
    socket.on('close', () => this.sessions.delete(session));
    const writeNoise = (payload) => socket.write(Buffer.concat([Buffer.from([1, payload.length >> 8, payload.length & 255]), payload]));
    session.send = (type, fields = []) => {
      const data = encode(fields);
      if (!session.ciphers) {
        socket.write(Buffer.concat([Buffer.from([0]), encodeVarint(data.length), encodeVarint(type), data]));
        return;
      }
      const header = Buffer.from([type >> 8, type & 255, data.length >> 8, data.length & 255]);
      writeNoise(session.ciphers.responderToInitiator.encrypt(Buffer.concat([header, data])));
    };
    socket.on('data', (data) => {
      session.buffer = Buffer.concat([session.buffer, data]);
      while (session.buffer.length) {
        if (session.buffer[0] !== (this.encryptionKey ? 1 : 0)) {
          // What the firmware does with a plaintext client: it answers in its own framing and closes
          if (this.encryptionKey) writeNoise(Buffer.from('\x01Bad indicator byte', 'latin1'));
          socket.end();
          return;
        }
        if (this.encryptionKey) {
          if (session.buffer.length < 3) return;
          const end = 3 + session.buffer.readUInt16BE(1);
          if (session.buffer.length < end) return;
          const frame = session.buffer.subarray(3, end);
          session.buffer = session.buffer.subarray(end);
          if (session.stage === 0) {
            writeNoise(Buffer.from('\x01ratgdo\0aabbccddeeff\0', 'latin1'));
            session.stage = 1;
          } else if (session.stage === 1) {
            const handshake = new NoiseHandshake({ psk: parseKey(this.encryptionKey), prologue: Buffer.from('NoiseAPIInit\0\0') });
            try {
              handshake.readFirst(frame.subarray(1));
            } catch {
              writeNoise(Buffer.from('\x01Handshake MAC failure', 'latin1'));
              socket.end();
              return;
            }
            writeNoise(Buffer.concat([Buffer.from([0]), handshake.writeSecond()]));
            session.ciphers = handshake.split();
            session.stage = 2;
          } else {
            const plain = session.ciphers.initiatorToResponder.decrypt(frame);
            this.handle(session, plain.readUInt16BE(0), new Message(plain.subarray(4)));
          }
        } else {
          const size = readVarint(session.buffer, 1);
          const type = size && readVarint(session.buffer, size.next);
          if (!type || session.buffer.length < type.next + size.value) return;
          const message = new Message(session.buffer.subarray(type.next, type.next + size.value));
          session.buffer = session.buffer.subarray(type.next + size.value);
          this.handle(session, type.value, message);
        }
      }
    });
  }

  handle(session, type, message) {
    if (type === 1) session.send(2, [[1, 'uint', 1], [2, 'uint', 20], [3, 'string', 'fake'], [4, 'string', 'ratgdo32']]);
    else if (type === 7) session.send(8);
    else if (type === 9) {
      session.send(10, [[2, 'string', 'ratgdo32-ddeeff'], [3, 'string', 'AA:BB:CC:DD:EE:FF'], [4, 'string', '2026.12.2'],
        [8, 'string', this.projectName], [9, 'string', this.projectVersion], [13, 'string', 'Garage']]);
    } else if (type === 11) {
      for (const { platform, key, name, extra } of this.entities) {
        session.send(LIST_TYPES[platform], [[2, 'fixed32', key], [3, 'string', name], ...extra]);
      }
      session.send(19);
    } else if (type === 20) {
      session.subscribed = true;
      for (const [stateType, fields] of this.initial) session.send(stateType, fields);
    } else if (type >= 30) {
      this.commands.push({ type, message });
      this.onCommand?.(type, message);
    }
  }
}

/** The OTA side of the firmware: ota_esphome.cpp. Keeps what was installed in `installed`. */
class FakeOta {
  constructor({ password, compression = false, version = 2, failAt, onInstalled } = {}) {
    Object.assign(this, {
      password, compression, version, failAt, onInstalled,
    });
    this.server = net.createServer((socket) => {
      socket.on('error', () => {});
      this.serve(socket).catch(() => socket.destroy());
    });
  }

  async start(port) {
    this.port = await listen(this.server, port);
  }

  stop() {
    this.server.close();
  }

  async serve(socket) {
    const iterator = socket.iterator({ destroyOnReturn: false });
    let buffer = Buffer.alloc(0);
    const read = async (length) => {
      while (buffer.length < length) {
        const { value, done } = await iterator.next();
        if (done) throw new Error('closed');
        buffer = Buffer.concat([buffer, value]);
      }
      const data = buffer.subarray(0, length);
      buffer = buffer.subarray(length);
      return data;
    };
    const reply = (...bytes) => socket.write(Buffer.from(bytes));

    if (!(await read(5)).equals(Buffer.from([0x6c, 0x26, 0xf7, 0x5c, 0x45]))) {
      reply(0x80);
      return;
    }
    reply(0x00, this.version);
    const [features] = await read(1);
    const compressed = this.compression && (features & 1) !== 0;
    reply(compressed ? 0x46 : 0x40);
    if (this.password) {
      const nonce = crypto.randomBytes(32).toString('hex');
      reply(0x02);
      socket.write(nonce);
      const clientNonce = (await read(64)).toString();
      const answer = (await read(64)).toString();
      if (answer !== crypto.createHash('sha256').update(this.password + nonce + clientNonce).digest('hex')) {
        reply(0x82);
        return;
      }
    }
    reply(0x41);
    const size = (await read(4)).readUInt32BE(0);
    reply(0x42);
    const md5 = (await read(32)).toString();
    reply(0x43);
    const chunks = [];
    for (let received = 0; received < size;) {
      const chunk = Buffer.from(await read(Math.min(8192, size - received)));
      received += chunk.length;
      chunks.push(chunk);
      if (this.failAt && received >= this.failAt) {
        reply(0x83);
        return;
      }
      if (this.version >= 2) reply(0x47);
    }
    reply(0x44);
    const upload = Buffer.concat(chunks);
    if (crypto.createHash('md5').update(upload).digest('hex') !== md5) {
      reply(0x8b);
      return;
    }
    reply(0x45);
    await read(1);
    this.installed = compressed ? zlib.gunzipSync(upload) : upload;
    this.onInstalled?.();
  }
}

module.exports = { FakeDevice, FakeOta, ENTITIES };
