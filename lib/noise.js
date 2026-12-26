'use strict';

// Noise_NNpsk0_25519_ChaChaPoly_SHA256, the encryption of ESPHome's native API. The published ratgdo
// firmware does not use it, but a board adopted in ESPHome Device Builder usually gets a key.

const crypto = require('crypto');

const PROTOCOL_NAME = 'Noise_NNpsk0_25519_ChaChaPoly_SHA256';
const PRIVATE_KEY_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
const PUBLIC_KEY_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const TAG_LENGTH = 16;
const KEY_LENGTH = 32;
const EMPTY = Buffer.alloc(0);

const sha256 = (...parts) => crypto.createHash('sha256').update(Buffer.concat(parts)).digest();
const hmac = (key, ...parts) => crypto.createHmac('sha256', key).update(Buffer.concat(parts)).digest();

function hkdf(chainingKey, input, outputs) {
  const secret = hmac(chainingKey, input);
  const results = [];
  let previous = EMPTY;
  for (let i = 1; i <= outputs; i++) {
    previous = hmac(secret, previous, Buffer.from([i]));
    results.push(previous);
  }
  return results;
}

class CipherState {
  constructor(key) {
    this.key = key;
    this.counter = 0n;
  }

  _nonce() {
    const nonce = Buffer.alloc(12);
    nonce.writeBigUInt64LE(this.counter, 4);
    this.counter += 1n;
    return nonce;
  }

  encrypt(plaintext, additionalData = EMPTY) {
    const cipher = crypto.createCipheriv('chacha20-poly1305', this.key, this._nonce(), { authTagLength: TAG_LENGTH });
    cipher.setAAD(additionalData, { plaintextLength: plaintext.length });
    return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  }

  decrypt(ciphertext, additionalData = EMPTY) {
    if (ciphertext.length < TAG_LENGTH) throw new Error('Encrypted message is too short');
    const end = ciphertext.length - TAG_LENGTH;
    const decipher = crypto.createDecipheriv('chacha20-poly1305', this.key, this._nonce(), { authTagLength: TAG_LENGTH });
    decipher.setAAD(additionalData, { plaintextLength: end });
    decipher.setAuthTag(ciphertext.subarray(end));
    return Buffer.concat([decipher.update(ciphertext.subarray(0, end)), decipher.final()]);
  }
}

/** One side of the handshake. The initiator writes message 1 and reads message 2. */
class NoiseHandshake {
  constructor({ psk, prologue, ephemeralPrivateKey = crypto.randomBytes(KEY_LENGTH) }) {
    if (psk.length !== KEY_LENGTH) throw new Error('The encryption key must be 32 bytes');
    this.psk = psk;
    this.hash = sha256(Buffer.from(PROTOCOL_NAME)); // the name is longer than a hash
    this.chainingKey = this.hash;
    this.privateKey = crypto.createPrivateKey({
      key: Buffer.concat([PRIVATE_KEY_PREFIX, ephemeralPrivateKey]), format: 'der', type: 'pkcs8',
    });
    this.publicKey = crypto.createPublicKey(this.privateKey)
      .export({ format: 'der', type: 'spki' }).subarray(PUBLIC_KEY_PREFIX.length);
    this._mixHash(prologue);
  }

  _mixHash(data) {
    this.hash = sha256(this.hash, data);
  }

  _mixKey(input) {
    const [chainingKey, key] = hkdf(this.chainingKey, input, 2);
    this.chainingKey = chainingKey;
    this.cipher = new CipherState(key);
  }

  _mixPsk() {
    const [chainingKey, hashInput, key] = hkdf(this.chainingKey, this.psk, 3);
    this.chainingKey = chainingKey;
    this._mixHash(hashInput);
    this.cipher = new CipherState(key);
  }

  _mixEphemeral(publicKey) {
    this._mixHash(publicKey);
    this._mixKey(publicKey);
  }

  _mixSharedSecret() {
    const publicKey = crypto.createPublicKey({
      key: Buffer.concat([PUBLIC_KEY_PREFIX, this.remotePublicKey]), format: 'der', type: 'spki',
    });
    this._mixKey(crypto.diffieHellman({ privateKey: this.privateKey, publicKey }));
  }

  _seal(payload) {
    const ciphertext = this.cipher.encrypt(payload, this.hash);
    this._mixHash(ciphertext);
    return Buffer.concat([this.publicKey, ciphertext]);
  }

  _open(ciphertext) {
    const payload = this.cipher.decrypt(ciphertext, this.hash);
    this._mixHash(ciphertext);
    return payload;
  }

  /** Message 1: -> psk, e */
  writeFirst(payload = EMPTY) {
    this._mixPsk();
    this._mixEphemeral(this.publicKey);
    return this._seal(payload);
  }

  readFirst(message) {
    this._mixPsk();
    this.remotePublicKey = Buffer.from(message.subarray(0, KEY_LENGTH));
    this._mixEphemeral(this.remotePublicKey);
    return this._open(message.subarray(KEY_LENGTH));
  }

  /** Message 2: <- e, ee */
  writeSecond(payload = EMPTY) {
    this._mixEphemeral(this.publicKey);
    this._mixSharedSecret();
    return this._seal(payload);
  }

  readSecond(message) {
    this.remotePublicKey = Buffer.from(message.subarray(0, KEY_LENGTH));
    this._mixEphemeral(this.remotePublicKey);
    this._mixSharedSecret();
    return this._open(message.subarray(KEY_LENGTH));
  }

  /** The two transport ciphers, once both messages are through. */
  split() {
    const [first, second] = hkdf(this.chainingKey, EMPTY, 2);
    return { initiatorToResponder: new CipherState(first), responderToInitiator: new CipherState(second) };
  }
}

/** Decode the base64 key as ESPHome writes it in a config. */
function parseKey(text) {
  const key = Buffer.from(String(text).trim(), 'base64');
  if (key.length !== KEY_LENGTH) throw new Error('The encryption key must be 32 bytes, written as base64');
  return key;
}

module.exports = { NoiseHandshake, parseKey };
