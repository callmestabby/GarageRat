'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { createHomey } = require('./mock-homey');
const Driver = require('../drivers/ratgdo/driver');
const { CAPABILITIES, DOOR_CAPABILITIES, APP_CAPABILITIES } = require('../lib/entities');
const { isNewer, fetchRelease, downloadImage } = require('../lib/firmware');
const manifest = require('../app.json');

const ROOT = path.join(__dirname, '..');

test('every Flow card that needs a listener has one', async () => {
  const homey = createHomey();
  await new Driver({ homey }).onInit();
  for (const [kind, cards] of Object.entries(homey.cards)) {
    for (const [id, card] of Object.entries(cards)) {
      const args = (card.definition.args ?? []).filter(({ type }) => type !== 'device');
      if (kind !== 'triggers' || args.length) assert.ok(card.run, `${kind} ${id} has no run listener`);
      for (const { name, type } of args) {
        if (type === 'autocomplete') assert.ok(card.autocomplete[name], `${kind} ${id} has no list for ${name}`);
      }
    }
  }
});

test('every translation that is used exists', () => {
  const homey = createHomey();
  const files = ['app.js', 'api.js', 'drivers/ratgdo/device.js', 'drivers/ratgdo/driver.js', 'drivers/ratgdo/pair/start.html', 'settings/index.html'];
  let count = 0;
  for (const file of files) {
    const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
    const keys = [...source.matchAll(/(?:__\(\s*'([\w.]+)'\s*[,)]|data-i18n="([\w.]+)")/g)].map(([, a, b]) => a ?? b);
    // The settings page has a shorthand for its own part
    if (file.startsWith('settings')) {
      keys.push(...[...source.matchAll(/\bt\('(\w+)'/g)].map(([, key]) => `settings.${key}`));
      keys.push(...['download', 'upload', 'restart'].map((step) => `settings.${step}`));
    }
    for (const key of keys) homey.__(key);
    count += keys.length;
  }
  assert.ok(count > 10);
});

test('every capability is defined and has its picture', () => {
  const homey = createHomey();
  for (const id of [...DOOR_CAPABILITIES, ...APP_CAPABILITIES, ...Object.keys(CAPABILITIES)]) {
    assert.ok(homey.isCapability(id), id);
  }
  for (const [id, { icon }] of Object.entries(manifest.capabilities)) {
    if (icon) assert.ok(fs.existsSync(path.join(ROOT, icon)), `${id}: ${icon}`);
  }
});

test('knows a newer release, and checks what it downloads', async () => {
  assert.equal(isNewer('3570', '3500'), true);
  assert.equal(isNewer('3570', '3570'), false);
  assert.equal(isNewer('3570', '2026.12.1'), false);
  const respond = (body) => async () => new Response(body);
  await assert.rejects(fetchRelease('v32board', respond('{"version":"3570","builds":[]}')), /not valid/);
  await assert.rejects(downloadImage({ url: 'http://x/y', md5: 'f'.repeat(32) }, respond('abc')), /damaged/);
  await assert.rejects(downloadImage({ url: 'http://x/y' }, respond('<html>')), /not a firmware file/);
  await assert.rejects(downloadImage({ url: 'file:///x' }), /http/);
});
