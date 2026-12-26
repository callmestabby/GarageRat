'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { once } = require('events');
const { createHomey } = require('./mock-homey');
const { FakeDevice, FakeOta } = require('./fake-device');
const App = require('../app');
const Driver = require('../drivers/ratgdo/driver');
const Device = require('../drivers/ratgdo/device');
const api = require('../api');

const ID = 'aabbccddeeff';
const COVER = 30;
const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function until(check, timeout = 10000) {
  const end = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${check}`);
    await wait(10);
  }
}

/** The app with one paired device, connected to a fake ratgdo with a closed door. */
async function start(t, options = {}) {
  const board = new FakeDevice(options);
  await board.start();
  board.state(22, 'Door', [], { initial: true });
  board.state(21, 'Obstruction', [], { initial: true });
  board.state(27, 'Auto close at', [[2, 'string', '2026-07-01T20:30:00Z']], { initial: true });

  // Before the app starts, so its first look for updates does not go out to the internet
  const online = globalThis.fetch;
  globalThis.fetch = options.fetch ?? (async () => { throw new Error('offline'); });

  const homey = createHomey();
  homey.app = new App({ homey });
  const driver = new Driver({ homey });
  homey.drivers = { getDriver: () => driver };
  await homey.app.onInit();
  await driver.onInit();
  const device = new Device({
    homey,
    driver,
    data: { id: ID },
    settings: { address: '127.0.0.1', port: board.port, ...options.settings },
    capabilities: ['garagedoor_closed', 'door_state', 'door_position', 'button.stop', 'button.update_firmware'],
  });
  driver.devices.push(device);
  t.after(async () => {
    device.disconnect();
    globalThis.fetch = online;
    await board.stop();
  });
  if (options.connect !== false) {
    const available = once(device, 'available');
    await device.onInit();
    await available;
    // The first states come in one by one
    await until(() => ['garagedoor_closed', 'alarm_obstruction', 'auto_close_at']
      .every((capability) => device.getCapabilityValue(capability) !== null));
    assert.equal(device.getCapabilityValue('garagedoor_closed'), true);
  }
  const nextCommand = (type) => new Promise((resolve) => {
    board.onCommand = (received, message) => received === type && resolve(message);
  });
  const run = (kind, id, args = {}) => homey.cards[kind][id].run({ device, ...args });
  return {
    board, homey, driver, device, nextCommand, run,
  };
}

test('shows what the device has and reports', async (t) => {
  const { board, device, homey } = await start(t);
  for (const capability of ['alarm_obstruction', 'alarm_motion', 'opener_light', 'remotes_locked', 'auto_close_time', 'meter_openings', 'button.sync']) {
    assert.ok(device.hasCapability(capability), capability);
  }
  assert.ok(!device.hasCapability('parking_laser'));
  assert.equal(device.getCapabilityValue('alarm_obstruction'), false);
  assert.equal(device.getCapabilityValue('auto_close_at'), '22:30'); // in Homey's time zone
  assert.equal(device.getSetting('firmware'), 'ratgdo32, Security+ 2.0');

  board.state(21, 'Obstruction', [[2, 'bool', true]]);
  await until(() => device.getCapabilityValue('alarm_obstruction') === true);
  assert.deepEqual(homey.errors, []);
});

test('follows the door and starts Flows', async (t) => {
  const { board, homey, device } = await start(t);
  const { triggered, run } = homey.cards.triggers.door_became;
  assert.equal(triggered.length, 0, 'the state at the start is not a change');

  board.state(22, 'Door', [[3, 'float', 0.4], [5, 'uint', 1]]);
  await until(() => triggered.length === 1);
  assert.deepEqual(triggered[0], { tokens: { position: 40 }, state: { state: 'opening' } });
  assert.equal(await run({ state: 'opening' }, triggered[0].state), true);
  assert.equal(await run({ state: 'closed' }, triggered[0].state), false);
  assert.equal(device.getCapabilityValue('garagedoor_closed'), false);

  board.state(22, 'Door', [[3, 'float', 0.6]]);
  await until(() => triggered.length === 2);
  assert.equal(device.getCapabilityValue('door_state'), 'stopped');
  board.state(22, 'Door', [[3, 'float', 1]]);
  await until(() => triggered.length === 3);
  assert.equal(device.getCapabilityValue('door_state'), 'open');
  assert.deepEqual(homey.errors, []);
});

test('opens, closes, stops and moves the door', async (t) => {
  const { nextCommand, device, run } = await start(t);
  let next = nextCommand(COVER);
  await device.request('garagedoor_closed', false);
  let command = await next;
  assert.equal(command.bool(4), true);
  assert.equal(command.float(5), 1);
  // Nothing moved, so Homey's assumption is put right
  assert.equal(device.getCapabilityValue('garagedoor_closed'), false);
  await until(() => device.getCapabilityValue('garagedoor_closed') === true, 2000);

  next = nextCommand(COVER);
  await device.request('garagedoor_closed', true);
  command = await next;
  assert.equal(command.bool(4), true);
  assert.equal(command.float(5), 0);

  next = nextCommand(COVER);
  await run('actions', 'door_stop');
  command = await next;
  assert.equal(command.bool(8), true);
  assert.equal(command.bool(4), false);

  next = nextCommand(COVER);
  await run('actions', 'door_set_position', { position: 25 });
  assert.equal((await next).float(5), 0.25);
});

test('runs the other Flow cards', async (t) => {
  const { board, homey, device, nextCommand, run } = await start(t);
  let next = nextCommand(32);
  await run('actions', 'switch_opener_light', { state: 'toggle' });
  assert.equal((await next).bool(3), true);
  next = nextCommand(54);
  await run('actions', 'auto_close_set_time', { time: '10 min' });
  assert.equal((await next).string(2), '10 min');
  await assert.rejects(run('actions', 'auto_close_set_time', { time: '99 min' }));
  assert.equal(await run('conditions', 'is_alarm_obstruction'), false);
  assert.equal(await run('conditions', 'door_state_is', { state: 'closed' }), true);

  // Those for any entity
  const pick = async (kind, id, query) => (await homey.cards[kind][id].autocomplete.entity(query, { device }))[0];
  const entity = await pick('actions', 'entity_set_number', 'closing');
  next = nextCommand(51);
  await run('actions', 'entity_set_number', { entity, value: 12.5 });
  assert.equal((await next).float(2), 12.5);
  await assert.rejects(run('actions', 'entity_set_number', { entity, value: 1000 }), /180/);
  assert.equal(await pick('actions', 'entity_set_number', 'rolling'), undefined, 'the rolling code cannot be set');
  next = nextCommand(62);
  await run('actions', 'entity_press', { entity: await pick('actions', 'entity_press', 'toggle door') });
  await next;
  next = nextCommand(54);
  await run('actions', 'entity_select', { entity: await pick('actions', 'entity_select', 'log'), option: 'verbose' });
  assert.equal((await next).string(2), 'Verbose');

  const args = { entity: await pick('triggers', 'entity_changed', 'openings') };
  const card = homey.cards.triggers.entity_changed;
  board.state(25, 'Openings', [[2, 'float', 10]]);
  await until(() => device.getCapabilityValue('meter_openings') === 10);
  board.state(25, 'Openings', [[2, 'float', 11]]);
  await until(() => card.triggered.length === 1);
  assert.deepEqual(card.triggered[0].tokens, { value: '11', number: 11 });
  assert.equal(await card.run(args, card.triggered[0].state), true);
  assert.equal(await run('conditions', 'entity_above', { ...args, value: 10 }), true);
  assert.equal(await run('conditions', 'entity_is', { ...args, value: '11' }), true);
  assert.deepEqual(homey.errors, []);
});

test('does not send commands while offline', async (t) => {
  const { board, device, run } = await start(t);
  await board.stop();
  await until(() => !device.client.ready);
  await assert.rejects(device.request('garagedoor_closed', false), /not connected|offline|reach/i);
  await assert.rejects(run('actions', 'door_stop'));
});

test('refuses another device at the same address', async (t) => {
  const { driver, device } = await start(t, { connect: false });
  device.mock.data = { id: '001122334455' };
  await device.onInit();
  await until(() => device.mock.available !== true);
  assert.equal(device.client, null);
  assert.ok(driver);
});

test('pairs by address and from the network', async (t) => {
  const { board, driver, homey } = await start(t, { connect: false });
  const handlers = {};
  await driver.onPair({ setHandler: (name, handler) => { handlers[name] = handler; } });
  await handlers.manual({ address: `127.0.0.1:${board.port}`, encryptionKey: '' });
  const [manual] = await handlers.list_devices();
  assert.equal(manual.name, 'Garage');
  assert.deepEqual(manual.data, { id: ID });
  assert.equal(manual.settings.port, board.port);
  assert.ok(manual.capabilities.includes('alarm_obstruction'));
  await assert.rejects(handlers.manual({ address: 'http://x/y' }));

  homey.discovery.mock.results = {
    [ID]: {
      id: ID, address: '192.0.2.5', port: 6053, name: 'ratgdo32-ddeeff', txt: { mac: ID, friendly_name: 'My door' },
    },
  };
  await handlers.search();
  const [found] = await handlers.list_devices();
  assert.equal(found.name, 'My door');
  assert.deepEqual(found.data, { id: ID });
  assert.equal(found.settings.address, '192.0.2.5');
});

// These use the real OTA port of an ESP32
test('updates the firmware over the air', async (t) => {
  const image = Buffer.concat([Buffer.from([0xe9]), crypto.randomBytes(30000)]);
  const fetch = async (url) => (url.endsWith('-manifest.json')
    ? Response.json({
      version: '3570',
      builds: [{ chipFamily: 'ESP32', ota: { path: 'x.ota.bin', md5: crypto.createHash('md5').update(image).digest('hex') } }],
    })
    : new Response(image));
  const {
    board, homey, device, run,
  } = await start(t, { fetch });
  await until(() => homey.cards.triggers.firmware_update_available.triggered.length === 1);
  assert.equal(await run('conditions', 'firmware_update_exists'), true);
  const [description] = await api.getDevices({ homey });
  assert.equal(description.updateAvailable, true);
  assert.equal(description.customBuild, false);

  const install = (body) => api.installFirmware({ homey, params: { id: ID }, body });
  await assert.rejects(install({ firmware: 'v25iboard' }), /board/i);
  board.state(22, 'Door', [[3, 'float', 0.4], [5, 'uint', 1]]);
  await until(() => device.getCapabilityValue('door_state') === 'opening');
  await assert.rejects(install({}), /mov/i);
  board.state(22, 'Door', []);
  await until(() => device.getCapabilityValue('door_state') === 'closed');

  // The board restarts with the new version
  const ota = new FakeOta({
    onInstalled: () => {
      board.projectVersion = '3570';
      for (const { socket } of board.sessions) socket.destroy();
    },
  });
  await ota.start(3232);
  t.after(() => ota.stop());
  await run('actions', 'firmware_install');
  await assert.rejects(install({}), /already|running|progress/i);
  await until(() => device.update.state !== 'running', 20000);
  assert.deepEqual(device.update, { state: 'done', version: '3570' });
  assert.ok(ota.installed.equals(image));
  assert.deepEqual(homey.cards.triggers.firmware_updated.triggered[0].tokens, { version: '3570' });
  assert.equal(device.updateAvailable, false);
  assert.deepEqual(homey.errors, []);
});

test('asks before replacing a custom build', async (t) => {
  const { homey, device } = await start(t, { projectVersion: '2026.12.1' });
  assert.equal(device.isCustomBuild, true);
  await assert.rejects(api.installFirmware({ homey, params: { id: ID }, body: {} }));
  assert.equal(device.update.state, 'idle');
});
