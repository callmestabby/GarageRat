'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { once } = require('events');
const { NoiseHandshake } = require('../lib/noise');
const { EspHomeClient, inspect } = require('../lib/esphome-client');
const { uploadFirmware } = require('../lib/ota');
const { FakeDevice, FakeOta } = require('./fake-device');

const KEY = crypto.randomBytes(32).toString('base64');
const IMAGE = Buffer.concat([Buffer.from([0xe9]), crypto.randomBytes(50000)]);

test('the Noise handshake matches the published test vector', () => {
  // cacophony's vector for Noise_NNpsk0_25519_ChaChaPoly_SHA256
  const hex = (text) => Buffer.from(text, 'hex');
  const common = { psk: hex('54686973206973206d7920417573747269616e20706572737065637469766521'), prologue: hex('4a6f686e2047616c74') };
  const initiator = new NoiseHandshake({ ...common, ephemeralPrivateKey: hex('893e28b9dc6ca8d611ab664754b8ceb7bac5117349a4439a6b0569da977c464a') });
  const responder = new NoiseHandshake({ ...common, ephemeralPrivateKey: hex('bbdb4cdbd309f1a1f2e1456967fe288cadd6f712d65dc7b7793d5e63da6b375b') });

  const first = initiator.writeFirst(hex('4c756477696720766f6e204d69736573'));
  assert.equal(first.toString('hex'), 'ca35def5ae56cec33dc2036731ab14896bc4c75dbb07a61f879f8e3afa4c794479b962b8aff8485742ac32f905ba45369e2465fb59e138a93d67a0d1266b6a54');
  assert.equal(responder.readFirst(first).toString(), 'Ludwig von Mises');
  const second = responder.writeSecond(hex('4d757272617920526f746862617264'));
  assert.equal(second.toString('hex'), '95ebc60d2b1fa672c1f46a8aa265ef51bfe38e7ccb39ec5be34069f144808843d6062704d5a9c422a8e834423f8c1feada7e8d0d910a1a2cd030fb584221e3');
  assert.equal(initiator.readSecond(second).toString(), 'Murray Rothbard');
  assert.equal(initiator.hash.toString('hex'), 'f4d03dc34495c95729ea6de9e1b59004b59733102488b3e24bc441e0be208eaf');
  assert.equal(
    initiator.split().initiatorToResponder.encrypt(hex('462e20412e20486179656b')).toString('hex'),
    'e632c3763d7669067383433197a3baddf146e9e70ad4b4e9e59e0f',
  );
});

for (const encryptionKey of ['', KEY]) {
  test(`connects, reads states and sends commands ${encryptionKey ? 'with' : 'without'} encryption`, async (t) => {
    const device = new FakeDevice({ encryptionKey });
    await device.start();
    device.state(22, 'Door', [[3, 'float', 0.5], [5, 'uint', 2]], { initial: true });
    const client = new EspHomeClient({ host: '127.0.0.1', port: device.port, encryptionKey });
    t.after(async () => {
      client.close();
      await device.stop();
    });
    client.connect();
    const [info, entities] = await once(client, 'ready');
    assert.equal(info.mac, 'aabbccddeeff');
    assert.equal(info.projectName, 'ratgdo.v32board_secplus2');
    assert.equal(entities.length, device.entities.length);
    assert.deepEqual(client.find('select', ['auto_close_time']).options, ['Off', '10 min', 'Other']);

    const [cover, state] = await once(client, 'state');
    assert.equal(cover.id, 'door');
    assert.deepEqual(state, { position: 0.5, operation: 'closing' });

    device.state(21, 'Obstruction', [[2, 'bool', true]]);
    assert.equal((await once(client, 'state'))[1], true);
    device.state(21, 'Obstruction', []); // proto3 leaves out false
    assert.equal((await once(client, 'state'))[1], false);
    device.state(21, 'Obstruction', [[3, 'bool', true]]);
    assert.equal((await once(client, 'state'))[1], null);

    const command = () => new Promise((resolve) => {
      device.onCommand = (type, message) => resolve({ type, message });
    });
    let next = command();
    client.setCoverPosition(cover, 0);
    let { type, message } = await next;
    assert.equal(type, 30);
    assert.equal(message.fixed32(1), cover.key);
    assert.equal(message.bool(4), true);
    assert.equal(message.float(5), 0);
    next = command();
    client.setLock(client.find('lock'), true);
    ({ type, message } = await next);
    assert.equal(type, 60);
    assert.equal(message.uint(2), 1);

    // The time, which ratgdo needs for "Auto close at"
    next = command();
    for (const session of device.sessions) session.send(36);
    ({ type, message } = await next);
    assert.equal(type, 37);
    assert.ok(Math.abs(message.fixed32(1) - Date.now() / 1000) < 5);
  });
}

test('explains a wrong or missing encryption key', async (t) => {
  const encrypted = new FakeDevice({ encryptionKey: KEY });
  await encrypted.start();
  const plain = new FakeDevice();
  await plain.start();
  t.after(() => Promise.all([encrypted.stop(), plain.stop()]));
  const at = (device, encryptionKey) => inspect({ host: '127.0.0.1', port: device.port, encryptionKey });
  await assert.rejects(at(encrypted, ''), /needs an encryption key/);
  await assert.rejects(at(encrypted, crypto.randomBytes(32).toString('base64')), /key is not correct/);
  await assert.rejects(at(encrypted, 'short'), /32 bytes/);
});

test('installs firmware', async (t) => {
  for (const options of [{}, { compression: true }, { version: 1 }, { password: 'secret' }]) {
    await t.test(JSON.stringify(options), async () => {
      const ota = new FakeOta(options);
      await ota.start();
      const progress = [];
      await uploadFirmware({
        host: '127.0.0.1', port: ota.port, image: IMAGE, password: options.password, onProgress: (value) => progress.push(value),
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      ota.stop();
      assert.ok(ota.installed.equals(IMAGE));
      assert.equal(progress.at(-1), 1);
    });
  }
});

test('reports why an installation failed', async () => {
  const upload = async (options, extra) => {
    const ota = new FakeOta(options);
    await ota.start();
    try {
      await uploadFirmware({ host: '127.0.0.1', port: ota.port, image: IMAGE, ...extra });
    } finally {
      ota.stop();
      assert.equal(ota.installed, undefined);
    }
  };
  await assert.rejects(upload({ password: 'secret' }, { password: 'wrong' }), /password is not correct/);
  await assert.rejects(upload({ password: 'secret' }), /asks for an update password/);
  await assert.rejects(upload({ failAt: 20000 }), /writing to flash memory failed/);
  await assert.rejects(uploadFirmware({ host: '127.0.0.1', port: 1, image: IMAGE, retries: 1, retryDelay: 1 }), /Could not connect/);
});
