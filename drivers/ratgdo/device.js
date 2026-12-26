'use strict';

const Homey = require('homey');
const { EspHomeClient, SetupError } = require('../../lib/esphome-client');
const { uploadFirmware, detectChip } = require('../../lib/ota');
const firmware = require('../../lib/firmware');
const {
  CAPABILITIES, capabilitiesFor, capabilityFor, doorState, describeState,
} = require('../../lib/entities');

// A short Wi-Fi dropout should not mark the device as unavailable
const UNAVAILABLE_DELAY = 30 * 1000;
// Homey shows a requested value right away; the door's real state goes back over it after this
const CORRECTION_DELAY = 500;
const RESTART_TIMEOUT = 4 * 60 * 1000;

class RatgdoDevice extends Homey.Device {
  async onInit() {
    this.listening = new Set();
    this.lastStates = new Map();
    this.update = { state: 'idle' };
    this.registerListeners();
    this.connect(this.getSettings());
  }

  async onUninit() {
    this.disconnect();
  }

  async onDeleted() {
    this.disconnect();
  }

  // Connection

  connect({ address, port, encryption_key: encryptionKey }) {
    this.disconnect();
    const client = new EspHomeClient({ host: address, port, encryptionKey });
    this.client = client;
    client.on('ready', (info, entities) => this.onReady(client, info, entities).catch(this.error));
    client.on('state', (entity, state) => this.onState(entity, state).catch(this.error));
    client.on('action', (name, data) => this.onAction(name, data));
    client.on('disconnected', (error) => this.onDisconnected(error));
    client.connect();
  }

  disconnect() {
    this.homey.clearTimeout(this.correctionTimer);
    this.homey.clearTimeout(this.unavailableTimer);
    this.unavailableTimer = null;
    this.client?.close();
    this.client?.removeAllListeners();
    this.client = null;
  }

  async onReady(client, info, entities) {
    if (info.mac !== this.getData().id) {
      this.disconnect();
      await this.setUnavailable(this.homey.__('error.other_device'));
      return;
    }
    this.homey.clearTimeout(this.unavailableTimer);
    this.unavailableTimer = null;
    this.info = info;
    this.log(`Connected to ${info.projectName} ${info.projectVersion}, ESPHome ${info.esphomeVersion}`);
    await this.syncCapabilities(entities);
    // States that came in while the capabilities were being added
    for (const entity of entities) {
      const state = client.state(entity);
      if (state !== undefined) await this.showState(entity, state);
    }
    await this.setSettings({
      firmware: firmware.firmwareForProject(info.projectName)?.name ?? (info.projectName || '-'),
      firmware_version: info.projectVersion || '-',
      esphome_version: info.esphomeVersion || '-',
    });
    await this.setAvailable();
    this.emit('connected', info);
    this.checkFirmware().catch((error) => this.log(`Update check failed: ${error.message}`));
  }

  onDisconnected(error) {
    this.log(`Disconnected: ${error.message}`);
    if (error instanceof SetupError) {
      this.setUnavailable(error.message).catch(this.error);
    } else if (!this.unavailableTimer) {
      this.unavailableTimer = this.homey.setTimeout(() => {
        this.setUnavailable(this.homey.__('error.offline')).catch(this.error);
      }, this.update.state === 'running' ? RESTART_TIMEOUT : UNAVAILABLE_DELAY);
    }
  }

  /** The device announced itself on the network, maybe from a new address. */
  onDiscovered(address, port) {
    if (this.client?.ready) return; // the address in use works
    if (address === this.getSetting('address') && port === this.getSetting('port')) return;
    this.log('The device has a new address');
    this.setSettings({ address, port }).catch(this.error);
    this.connect({ ...this.getSettings(), address, port });
  }

  async onSettings({ newSettings, changedKeys }) {
    if (changedKeys.some((key) => ['address', 'port', 'encryption_key'].includes(key))) {
      this.connect(newSettings);
    }
  }

  // From the device to Homey

  async syncCapabilities(entities) {
    const wanted = capabilitiesFor(entities);
    for (const capability of this.getCapabilities()) {
      if (!wanted.includes(capability)) await this.removeCapability(capability);
    }
    const options = this.driver.manifest.capabilitiesOptions ?? {};
    for (const capability of wanted) {
      if (this.hasCapability(capability)) continue;
      await this.addCapability(capability);
      if (options[capability]) await this.setCapabilityOptions(capability, options[capability]);
    }
    this.registerListeners();
  }

  async onState(entity, state) {
    const { text, number } = describeState(entity, state);
    const previous = this.lastStates.get(entity.id + entity.platform);
    this.lastStates.set(entity.id + entity.platform, text);
    await this.showState(entity, state);
    // Not for the first state after the app started: nothing changed then
    if (previous === undefined || previous === text || state === null) return;
    if (entity.platform === 'cover') {
      this.homey.flow.getDeviceTriggerCard('door_became')
        .trigger(this, { position: number }, { state: text }).catch(this.error);
    }
    this.homey.flow.getDeviceTriggerCard('entity_changed')
      .trigger(this, { value: text, number }, { entity: entity.key }).catch(this.error);
  }

  async showState(entity, state) {
    if (state === null) return;
    if (entity.platform === 'cover') {
      const door = doorState(state);
      await this.showValue('door_position', Math.round(state.position * 100));
      await this.showValue('door_state', door);
      await this.showValue('garagedoor_closed', door === 'closed');
      return;
    }
    const capability = capabilityFor(entity);
    if (!capability) return;
    const value = CAPABILITIES[capability].format === 'time' ? this.formatTime(state) : state;
    await this.showValue(capability, value);
  }

  async showValue(capability, value) {
    if (!this.hasCapability(capability) || this.getCapabilityValue(capability) === value) return;
    await this.setCapabilityValue(capability, value);
  }

  /** An ISO time in UTC as hours and minutes in Homey's time zone; "-" for none. */
  formatTime(iso) {
    const time = new Date(iso);
    if (Number.isNaN(time.getTime())) return '-';
    return time.toLocaleTimeString('en-GB', {
      hour: '2-digit', minute: '2-digit', timeZone: this.homey.clock.getTimezone(),
    });
  }

  onAction(name, data) {
    // The board configs report a failed first contact with the opener as a notification
    if (name === 'persistent_notification.create' && /_sync_failed$/.test(data.notification_id ?? '')) {
      this.homey.flow.getDeviceTriggerCard('opener_sync_failed').trigger(this).catch(this.error);
    }
  }

  // From Homey to the device

  registerListeners() {
    const listeners = {
      garagedoor_closed: (closed) => (closed ? this.closeDoor() : this.openDoor()),
      door_position: (position) => this.moveDoor(position),
      'button.stop': () => this.stopDoor(),
      'button.update_firmware': () => this.startUpdate(),
    };
    for (const [capability, spec] of Object.entries(CAPABILITIES)) {
      if (spec.write) listeners[capability] = (value) => this.write(capability, value);
      if (spec.button) listeners[capability] = () => this.press(capability);
    }
    for (const [capability, listener] of Object.entries(listeners)) {
      if (this.listening.has(capability) || !this.hasCapability(capability)) continue;
      this.listening.add(capability);
      this.registerCapabilityListener(capability, async (value) => {
        await listener(value);
        if (!capability.startsWith('button')) this.correctLater();
      });
    }
  }

  /**
   * Homey takes a requested value as the new one, so a door asked to close would show as closed
   * while it is still moving, or when the opener refused. Show what the device last reported again.
   */
  correctLater() {
    this.homey.clearTimeout(this.correctionTimer);
    this.correctionTimer = this.homey.setTimeout(() => {
      if (!this.client?.ready) return;
      for (const entity of this.client.entities.values()) {
        const state = this.client.state(entity);
        if (state !== undefined) this.showState(entity, state).catch(this.error);
      }
    }, CORRECTION_DELAY);
  }

  requireEntity(platform, ids) {
    if (!this.client?.ready) throw new Error(this.homey.__('error.offline'));
    const entity = this.client.find(platform, ids);
    if (!entity) throw new Error(this.homey.__('error.not_supported'));
    return entity;
  }

  openDoor() {
    this.client.setCoverPosition(this.requireEntity('cover'), 1);
  }

  closeDoor() {
    this.client.setCoverPosition(this.requireEntity('cover'), 0);
  }

  /** @param {number} percent 0 is closed, 100 is open */
  moveDoor(percent) {
    this.client.setCoverPosition(this.requireEntity('cover'), Math.min(100, Math.max(0, percent)) / 100);
  }

  stopDoor() {
    this.client.stopCover(this.requireEntity('cover'));
  }

  write(capability, value) {
    const { platform, ids, write } = CAPABILITIES[capability];
    write(this.client, this.requireEntity(platform, ids), value);
  }

  press(capability) {
    const { platform, ids } = CAPABILITIES[capability];
    this.client.pressButton(this.requireEntity(platform, ids));
  }

  /** The device's entities, for the Flow cards that work with any of them. */
  listEntities() {
    return this.client ? [...this.client.entities.values()] : [];
  }

  /** The entity a Flow card was set up with. Keys stay the same as long as the name does. */
  entityByKey(key) {
    if (!this.client?.ready) throw new Error(this.homey.__('error.offline'));
    const entity = this.client.entities.get(Number(key));
    if (!entity) throw new Error(this.homey.__('error.not_supported'));
    return entity;
  }

  // Firmware

  get firmwareId() {
    return firmware.firmwareForProject(this.info?.projectName)?.id;
  }

  /** Look up the latest release, and start the Flows for it once. */
  async checkFirmware() {
    if (!this.firmwareId) return null;
    const release = await this.homey.app.getRelease(this.firmwareId);
    this.latestVersion = release.version;
    if (this.updateAvailable && this.getStoreValue('announced_version') !== release.version) {
      await this.setStoreValue('announced_version', release.version);
      this.homey.flow.getDeviceTriggerCard('firmware_update_available')
        .trigger(this, { version: release.version }).catch(this.error);
    }
    return release;
  }

  /**
   * Whether this may be the user's own build. Its Wi-Fi name and password can be part of the firmware,
   * and the published one does not have them: the board would then drop off the network.
   */
  get isCustomBuild() {
    return Boolean(this.info) && (!this.firmwareId
      || firmware.releaseNumber(this.info.projectVersion) === null
      || Boolean(this.getSetting('encryption_key')));
  }

  get updateAvailable() {
    return Boolean(this.latestVersion && this.info && firmware.isNewer(this.latestVersion, this.info.projectVersion));
  }

  /**
   * Start installing firmware. Resolves when the checks are done and the upload is on its way; how it
   * ends shows in `this.update` and starts a Flow.
   *
   * @param {object} [options]
   * @param {string} [options.id] a published firmware, by default the one that is installed
   * @param {string} [options.url] an .ota.bin file elsewhere
   * @param {boolean} [options.confirmed] the user accepted the risk of replacing a custom build
   */
  async startUpdate({ id = this.firmwareId, url, confirmed = false } = {}) {
    if (this.update.state === 'running') throw new Error(this.homey.__('error.update_running'));
    const cover = this.requireEntity('cover');
    if (['opening', 'closing'].includes(this.client.state(cover)?.operation)) {
      throw new Error(this.homey.__('error.door_moving'));
    }
    if (!url && !id) throw new Error(this.homey.__('error.unknown_firmware'));
    const target = url ? null : firmware.findFirmware(id);
    if (!url && !target) throw new Error(this.homey.__('error.unknown_firmware'));
    const current = firmware.findFirmware(this.firmwareId);
    if (target && current && target.board !== current.board) throw new Error(this.homey.__('error.other_board'));

    if (this.isCustomBuild && !confirmed) throw new Error(this.homey.__('error.custom_build'));

    this.update = { state: 'running', step: 'download', progress: 0 };
    this.runUpdate({ target, url }).then((version) => {
      this.update = { state: 'done', version };
      this.homey.flow.getDeviceTriggerCard('firmware_updated').trigger(this, { version }).catch(this.error);
    }).catch((error) => {
      this.error('Update failed:', error);
      this.update = { state: 'failed', error: error.message };
      this.homey.flow.getDeviceTriggerCard('firmware_update_failed')
        .trigger(this, { error: error.message }).catch(this.error);
    }).finally(() => this.unsetWarning().catch(this.error));
  }

  async runUpdate({ target, url }) {
    const host = this.getSetting('address');
    const chip = await detectChip(host);
    if (target && target.chip !== chip) throw new Error(this.homey.__('error.other_board'));
    const release = target ? await this.homey.app.getRelease(target.id, { refresh: true }) : { url };
    const image = await firmware.downloadImage(release);

    // Downloading takes a while, and the restart would lose track of a moving door
    const cover = this.requireEntity('cover');
    if (['opening', 'closing'].includes(this.client.state(cover)?.operation)) {
      throw new Error(this.homey.__('error.door_moving'));
    }

    this.update = { state: 'running', step: 'upload', progress: 0 };
    let shown = -1;
    try {
      await uploadFirmware({
        host,
        chip,
        image,
        password: this.getSetting('ota_password'),
        onProgress: (fraction) => {
          this.update.progress = Math.round(fraction * 100);
          if (this.update.progress < shown + 10) return;
          shown = this.update.progress;
          this.setWarning(this.homey.__('update.uploading', { progress: shown })).catch(this.error);
        },
      });
    } catch (error) {
      if (!error.mayHaveCompleted) throw error;
    }

    this.update = { state: 'running', step: 'restart', progress: 100 };
    this.setWarning(this.homey.__('update.restarting')).catch(this.error);
    const info = await this.waitForRestart();
    if (target && info.projectVersion !== release.version) throw new Error(this.homey.__('error.not_installed'));
    return info.projectVersion || '-';
  }

  /** Resolves with the device info once the device is back after a disconnect. */
  waitForRestart() {
    return new Promise((resolve, reject) => {
      const onReady = (info) => {
        this.homey.clearTimeout(timer);
        resolve(info);
      };
      const timer = this.homey.setTimeout(() => {
        this.off('connected', onReady);
        reject(new Error(this.homey.__('error.no_restart')));
      }, RESTART_TIMEOUT);
      this.once('connected', onReady);
    });
  }

  describe() {
    const current = firmware.findFirmware(this.firmwareId);
    return {
      id: this.getData().id,
      name: this.getName(),
      address: this.getSetting('address'),
      online: Boolean(this.client?.ready),
      firmware: this.firmwareId ?? null,
      firmwareName: current?.name ?? this.info?.projectName ?? null,
      version: this.info?.projectVersion ?? null,
      latestVersion: this.latestVersion ?? null,
      updateAvailable: this.updateAvailable,
      customBuild: this.isCustomBuild,
      // Another board's firmware could leave this one offline for good, so only offer its own
      choices: firmware.FIRMWARES.filter(({ board }) => !current || board === current.board)
        .map(({ id, name }) => ({ id, name })),
      update: this.update,
    };
  }
}

module.exports = RatgdoDevice;
