'use strict';

// A client for ESPHome's native API (TCP port 6053), limited to the entity types ratgdo uses.
// Message and field numbers: esphome/components/api/api.proto

const net = require('net');
const { EventEmitter } = require('events');
const { Message, encode, encodeVarint, readVarint } = require('./protobuf');
const { NoiseHandshake, parseKey } = require('./noise');

const DEFAULT_PORT = 6053;
// 1.14 is the first version that leaves out object_id; the app derives IDs from the names
const API_VERSION = [1, 14];

const CONNECT_TIMEOUT = 15000;
const PING_INTERVAL = 20000;
const SILENCE_TIMEOUT = 65000;
const RECONNECT_MIN = 3000;
const RECONNECT_MAX = 60000;
const MAX_MESSAGE_SIZE = 256 * 1024;

const TYPE = {
  HELLO_REQUEST: 1,
  HELLO_RESPONSE: 2,
  AUTHENTICATION_REQUEST: 3,
  AUTHENTICATION_RESPONSE: 4,
  DISCONNECT_REQUEST: 5,
  DISCONNECT_RESPONSE: 6,
  PING_REQUEST: 7,
  PING_RESPONSE: 8,
  DEVICE_INFO_REQUEST: 9,
  DEVICE_INFO_RESPONSE: 10,
  LIST_ENTITIES_REQUEST: 11,
  LIST_ENTITIES_DONE: 19,
  SUBSCRIBE_STATES: 20,
  COVER_COMMAND: 30,
  LIGHT_COMMAND: 32,
  SWITCH_COMMAND: 33,
  SUBSCRIBE_ACTIONS: 34,
  ACTION_REQUEST: 35,
  GET_TIME_REQUEST: 36,
  GET_TIME_RESPONSE: 37,
  NUMBER_COMMAND: 51,
  SELECT_COMMAND: 54,
  LOCK_COMMAND: 60,
  BUTTON_COMMAND: 62,
};

// The entity category is not at the same field in each list message
const LIST_MESSAGES = {
  12: { platform: 'binary_sensor', category: 9 },
  13: { platform: 'cover', category: 11 },
  15: { platform: 'light', category: 15 },
  16: { platform: 'sensor', category: 13, extra: (m) => ({ unit: m.string(6) }) },
  17: { platform: 'switch', category: 8 },
  18: { platform: 'text_sensor', category: 7 },
  49: {
    platform: 'number',
    category: 10,
    extra: (m) => ({
      min: m.float(6), max: m.float(7), step: m.float(8), unit: m.string(11),
    }),
  },
  52: { platform: 'select', category: 8, extra: (m) => ({ options: m.strings(6) }) },
  58: { platform: 'lock', category: 7 },
  61: { platform: 'button', category: 7 },
};

const number = (value) => (Number.isFinite(value) ? value : null);
const COVER_OPERATIONS = ['idle', 'opening', 'closing'];

// Each returns the entity's state, or null while the device does not know it
const STATE_MESSAGES = {
  21: (m) => (m.bool(3) ? null : m.bool(2)),
  22: (m) => ({ position: m.float(3), operation: COVER_OPERATIONS[m.uint(5)] ?? 'idle' }),
  24: (m) => m.bool(2),
  25: (m) => (m.bool(3) ? null : number(m.float(2))),
  26: (m) => (m.bool(4) ? null : m.bool(2)),
  27: (m) => (m.bool(3) ? null : m.string(2)),
  50: (m) => (m.bool(3) ? null : number(m.float(2))),
  53: (m) => (m.bool(3) ? null : m.string(2)),
  59: (m) => ({ 1: true, 2: false }[m.uint(2)] ?? null), // locked, unlocked
};

/** An entity's ID, from its name as ESPHome does it: "Auto close hold" is auto_close_hold. */
const entityId = (name) => name.toLowerCase().replace(/[^a-z0-9_-]/g, '_');

const normalizeMac = (mac) => String(mac).toLowerCase().replace(/[^0-9a-f]/g, '');

/** An error that will not go away by itself, such as a wrong key. */
class SetupError extends Error {}

/**
 * Events:
 *   ready(deviceInfo, entities)  connected, entities listed; states follow
 *   state(entity, state)         an entity's state, also the first one after connecting
 *   action(name, data)           the firmware called a Home Assistant action
 *   disconnected(error)          the connection closed, or could not be made
 */
class EspHomeClient extends EventEmitter {
  constructor({
    host, port = DEFAULT_PORT, encryptionKey = '', reconnect = true, clientName = 'Homey ratgdo',
  }) {
    super();
    this.host = host;
    this.port = port;
    this.encryptionKey = encryptionKey;
    this.reconnect = reconnect;
    this.clientName = clientName;
    this.entities = new Map();
    this.states = new Map();
    this.deviceInfo = null;
    this.ready = false;
    this._retries = 0;
  }

  connect() {
    this._stopped = false;
    clearTimeout(this._reconnectTimer);
    this._teardown();

    this._buffer = Buffer.alloc(0);
    this._ciphers = null;
    this._pending = new Map();
    this._stage = this.encryptionKey ? 'noise-hello' : 'open';
    let key;
    try {
      key = this.encryptionKey ? parseKey(this.encryptionKey) : null;
    } catch (error) {
      setImmediate(() => this._closed(new SetupError(error.message)));
      return;
    }

    const socket = net.connect({ host: this.host, port: this.port });
    this._socket = socket;
    socket.setNoDelay(true);
    this._connectTimer = setTimeout(() => socket.destroy(new Error('Connection timed out')), CONNECT_TIMEOUT);
    socket.on('connect', () => {
      if (key) {
        // An empty hello, then the first handshake message
        this._handshake = new NoiseHandshake({
          psk: key, prologue: Buffer.concat([Buffer.from('NoiseAPIInit'), Buffer.from([0, 0])]),
        });
        this._writeNoiseFrame(Buffer.alloc(0));
        this._writeNoiseFrame(Buffer.concat([Buffer.from([0]), this._handshake.writeFirst()]));
      } else {
        this._hello();
      }
    });
    socket.on('data', (data) => {
      this._lastData = Date.now();
      try {
        this._buffer = Buffer.concat([this._buffer, data]);
        this._readFrames();
      } catch (error) {
        socket.destroy(error);
      }
    });
    let failure = null;
    socket.on('error', (error) => {
      failure = error;
    });
    socket.on('close', () => {
      if (this._socket !== socket) return; // replaced by a newer connection
      this._closed(failure ?? new Error('The device closed the connection'));
    });
  }

  /** Close the connection and stay disconnected. */
  close() {
    this._stopped = true;
    clearTimeout(this._reconnectTimer);
    if (this.ready) this._send(TYPE.DISCONNECT_REQUEST);
    this._teardown();
  }

  _teardown() {
    clearTimeout(this._connectTimer);
    clearInterval(this._pingTimer);
    this.ready = false;
    const socket = this._socket;
    this._socket = null;
    if (socket) {
      if (socket.connecting) socket.destroy();
      else socket.end(() => socket.destroy());
    }
  }

  _closed(error) {
    this._teardown();
    if (this._stopped) return;
    if (this.reconnect) {
      const delay = Math.min(RECONNECT_MIN * 2 ** this._retries, RECONNECT_MAX);
      this._retries += 1;
      this._reconnectTimer = setTimeout(() => this.connect(), delay);
    }
    this.emit('disconnected', error);
  }

  // Frames

  _writeNoiseFrame(payload) {
    const header = Buffer.from([1, payload.length >> 8, payload.length & 0xff]);
    this._socket?.write(Buffer.concat([header, payload]));
  }

  _send(type, fields = []) {
    if (!this._socket) throw new Error('The device is not connected');
    const data = encode(fields);
    if (this._ciphers) {
      const header = Buffer.alloc(4);
      header.writeUInt16BE(type, 0);
      header.writeUInt16BE(data.length, 2);
      this._writeNoiseFrame(this._ciphers.initiatorToResponder.encrypt(Buffer.concat([header, data])));
    } else {
      this._socket.write(Buffer.concat([Buffer.from([0]), encodeVarint(data.length), encodeVarint(type), data]));
    }
  }

  _readFrames() {
    while (this._socket && this._buffer.length > 0) {
      const encrypted = this._buffer[0] === 1;
      if (encrypted !== Boolean(this.encryptionKey)) {
        throw new SetupError(encrypted
          ? 'This device needs an encryption key'
          : 'This device does not use encryption; remove the encryption key');
      }
      if (this._buffer[0] > 1) throw new Error('This is not an ESPHome device');

      if (encrypted) {
        if (this._buffer.length < 3) return;
        const end = 3 + this._buffer.readUInt16BE(1);
        if (this._buffer.length < end) return;
        const frame = this._buffer.subarray(3, end);
        this._buffer = this._buffer.subarray(end);
        this._onNoiseFrame(frame);
      } else {
        const size = readVarint(this._buffer, 1);
        if (!size) return;
        if (size.value > MAX_MESSAGE_SIZE) throw new Error('Message is too large');
        const type = readVarint(this._buffer, size.next);
        if (!type) return;
        const end = type.next + size.value;
        if (this._buffer.length < end) return;
        const data = this._buffer.subarray(type.next, end);
        this._buffer = this._buffer.subarray(end);
        this._onMessage(type.value, data);
      }
    }
  }

  _onNoiseFrame(frame) {
    if (this._stage === 'noise-hello') {
      if (frame[0] !== 1) throw new Error('The device uses an unknown encryption protocol');
      this._stage = 'noise-handshake';
    } else if (this._stage === 'noise-handshake') {
      if (frame[0] !== 0) {
        const reason = frame.subarray(1).toString('utf8');
        throw new SetupError(/mac/i.test(reason) ? 'The encryption key is not correct' : `Encryption failed: ${reason}`);
      }
      try {
        this._handshake.readSecond(frame.subarray(1));
      } catch {
        throw new SetupError('The encryption key is not correct');
      }
      this._ciphers = this._handshake.split();
      this._stage = 'open';
      this._hello();
    } else {
      const plain = this._ciphers.responderToInitiator.decrypt(frame);
      this._onMessage(plain.readUInt16BE(0), plain.subarray(4, 4 + plain.readUInt16BE(2)));
    }
  }

  // Messages

  _hello() {
    this._send(TYPE.HELLO_REQUEST, [
      [1, 'string', this.clientName], [2, 'uint', API_VERSION[0]], [3, 'uint', API_VERSION[1]],
    ]);
    // ESPHome before 2026.1 waits for this; newer versions ignore it
    this._send(TYPE.AUTHENTICATION_REQUEST);
    this._send(TYPE.DEVICE_INFO_REQUEST);
  }

  _onMessage(type, data) {
    const message = new Message(data);
    const list = LIST_MESSAGES[type];
    if (list) {
      const name = message.string(3);
      const entity = {
        key: message.fixed32(2),
        platform: list.platform,
        name,
        id: entityId(name),
        category: ['', 'config', 'diagnostic'][message.uint(list.category)] ?? '',
        ...list.extra?.(message),
      };
      this._pending.set(entity.key, entity);
      return;
    }
    const readState = STATE_MESSAGES[type];
    if (readState) {
      const entity = this.entities.get(message.fixed32(1));
      if (!entity) return;
      const state = readState(message);
      this.states.set(entity.key, state);
      this.emit('state', entity, state);
      return;
    }

    switch (type) {
      case TYPE.HELLO_RESPONSE:
        if (message.uint(1) !== 1) throw new SetupError(`Unsupported ESPHome API version ${message.uint(1)}`);
        break;
      case TYPE.AUTHENTICATION_RESPONSE:
        if (message.bool(1)) {
          throw new SetupError('This firmware uses an API password, which is no longer supported by ESPHome');
        }
        break;
      case TYPE.DEVICE_INFO_RESPONSE:
        this.deviceInfo = {
          name: message.string(2),
          mac: normalizeMac(message.string(3)),
          esphomeVersion: message.string(4),
          model: message.string(6),
          projectName: message.string(8),
          projectVersion: message.string(9),
          friendlyName: message.string(13),
        };
        this._send(TYPE.LIST_ENTITIES_REQUEST);
        break;
      case TYPE.LIST_ENTITIES_DONE:
        this._onConnected();
        break;
      case TYPE.PING_REQUEST:
        this._send(TYPE.PING_RESPONSE);
        break;
      case TYPE.DISCONNECT_REQUEST:
        this._send(TYPE.DISCONNECT_RESPONSE);
        this._socket.end();
        break;
      case TYPE.GET_TIME_REQUEST:
        // ratgdo needs the time to tell when the opener will close the door
        this._send(TYPE.GET_TIME_RESPONSE, [[1, 'fixed32', Math.floor(Date.now() / 1000)]]);
        break;
      case TYPE.ACTION_REQUEST:
        this.emit('action', message.string(1), Object.fromEntries(
          message.messages(2).map((entry) => [entry.string(1), entry.string(2)]),
        ));
        break;
      default:
        break;
    }
  }

  _onConnected() {
    clearTimeout(this._connectTimer);
    this._retries = 0;
    this.entities = this._pending;
    this.states = new Map();
    this.ready = true;
    this._pingTimer = setInterval(() => {
      if (Date.now() - this._lastData > SILENCE_TIMEOUT) {
        this._socket?.destroy(new Error('The device stopped responding'));
      } else {
        this._send(TYPE.PING_REQUEST);
      }
    }, PING_INTERVAL);
    this.emit('ready', this.deviceInfo, [...this.entities.values()]);
    if (!this.ready) return; // closed by a listener
    this._send(TYPE.SUBSCRIBE_STATES);
    this._send(TYPE.SUBSCRIBE_ACTIONS);
  }

  // Entities

  /** The first entity of a platform with one of the IDs, or of any ID without them. */
  find(platform, ids) {
    for (const entity of this.entities.values()) {
      if (entity.platform === platform && (!ids || ids.includes(entity.id))) return entity;
    }
    return undefined;
  }

  state(entity) {
    return entity && this.states.get(entity.key);
  }

  _command(entity, type, fields = []) {
    if (!this.ready) throw new Error('The device is not connected');
    this._send(type, [[1, 'fixed32', entity.key], ...fields]);
  }

  /** @param {number} position 0 is closed, 1 is open */
  setCoverPosition(entity, position) {
    this._command(entity, TYPE.COVER_COMMAND, [[4, 'bool', true], [5, 'float', position]]);
  }

  stopCover(entity) {
    this._command(entity, TYPE.COVER_COMMAND, [[8, 'bool', true]]);
  }

  setLight(entity, on) {
    this._command(entity, TYPE.LIGHT_COMMAND, [[2, 'bool', true], [3, 'bool', on]]);
  }

  setSwitch(entity, on) {
    this._command(entity, TYPE.SWITCH_COMMAND, [[2, 'bool', on]]);
  }

  setLock(entity, locked) {
    this._command(entity, TYPE.LOCK_COMMAND, [[2, 'uint', locked ? 1 : 0]]);
  }

  setNumber(entity, value) {
    this._command(entity, TYPE.NUMBER_COMMAND, [[2, 'float', value]]);
  }

  setSelect(entity, option) {
    this._command(entity, TYPE.SELECT_COMMAND, [[2, 'string', option]]);
  }

  pressButton(entity) {
    this._command(entity, TYPE.BUTTON_COMMAND);
  }
}

/** Connect once and return what the device is, for pairing and the command line. */
async function inspect(options) {
  const client = new EspHomeClient({ ...options, reconnect: false });
  try {
    return await new Promise((resolve, reject) => {
      client.once('ready', (deviceInfo, entities) => resolve({ deviceInfo, entities }));
      client.once('disconnected', reject);
      client.connect();
    });
  } finally {
    client.close();
  }
}

module.exports = {
  EspHomeClient, SetupError, inspect, normalizeMac, entityId, DEFAULT_PORT,
};
