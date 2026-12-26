'use strict';

// Used by the firmware page in the app's settings

module.exports = {
  async getDevices({ homey }) {
    return homey.app.getDevices().map((device) => device.describe());
  },

  async checkFirmware({ homey, params }) {
    const device = homey.app.getDevice(params.id);
    await device.checkFirmware();
    return device.describe();
  },

  async installFirmware({ homey, params, body }) {
    const device = homey.app.getDevice(params.id);
    await device.startUpdate({
      id: body.firmware || undefined, url: body.url || undefined, confirmed: body.confirmed === true,
    });
    return device.describe();
  },
};
