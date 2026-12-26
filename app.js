'use strict';

const Homey = require('homey');
const { fetchRelease } = require('./lib/firmware');

const CHECK_INTERVAL = 12 * 60 * 60 * 1000;
const CACHE_TIME = 60 * 60 * 1000;

class RatgdoApp extends Homey.App {
  async onInit() {
    this.releases = new Map();
    this.homey.setInterval(() => {
      for (const device of this.getDevices()) {
        device.checkFirmware().catch((error) => this.log(`Update check failed: ${error.message}`));
      }
    }, CHECK_INTERVAL);
  }

  getDevices() {
    return this.homey.drivers.getDriver('ratgdo').getDevices();
  }

  getDevice(id) {
    const device = this.getDevices().find((entry) => entry.getData().id === id);
    if (!device) throw new Error(this.homey.__('error.no_device'));
    return device;
  }

  /** The latest release of a firmware, looked up at most once an hour. */
  async getRelease(id, { refresh = false } = {}) {
    const cached = this.releases.get(id);
    if (!refresh && cached && Date.now() - cached.time < CACHE_TIME) return cached.release;
    const release = await fetchRelease(id);
    this.releases.set(id, { release, time: Date.now() });
    return release;
  }
}

module.exports = RatgdoApp;
