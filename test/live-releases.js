'use strict';

// Compares the app's list of firmware with what the ratgdo project publishes. Needs the internet, so
// it is not part of "npm test"; run it with "npm run test:live".

const test = require('node:test');
const assert = require('node:assert/strict');
const { FIRMWARES, fetchRelease } = require('../lib/firmware');

const BASE_URL = 'https://ratgdo.github.io/esphome-ratgdo/';

for (const { id, project } of FIRMWARES) {
  test(id, { concurrency: true }, async () => {
    const [release, response] = await Promise.all([fetchRelease(id), fetch(`${BASE_URL}${id}.yaml`)]);
    assert.match(release.version, /^\d{3,}$/);
    assert.ok(response.ok, `HTTP ${response.status}`);
    assert.equal(/project:\s+name: (\S+)/.exec(await response.text())?.[1], project);
    const image = await fetch(release.url, { method: 'HEAD' });
    assert.ok(image.ok, `${release.url}: HTTP ${image.status}`);
  });
}
