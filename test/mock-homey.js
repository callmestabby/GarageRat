'use strict';

// The parts of the Homey Apps SDK this app uses, enough to run it outside Homey.

const Module = require('module');
const { EventEmitter } = require('events');
const manifest = require('../app.json');
const locale = require('../locales/en.json');

class Base extends EventEmitter {
  log() {}

  error(...args) {
    this.homey.errors.push(args);
  }
}

class Device extends Base {
  constructor({ homey, driver, data, settings, capabilities }) {
    super();
    Object.assign(this, { homey, driver });
    this.mock = {
      data, settings: { ...settings }, capabilities: [...capabilities], values: {}, store: {}, listeners: {}, available: true, warnings: [],
    };
  }

  getData() { return this.mock.data; }

  getName() { return 'Garage'; }

  getSettings() { return { ...this.mock.settings }; }

  getSetting(key) { return this.mock.settings[key] ?? null; }

  async setSettings(settings) { Object.assign(this.mock.settings, settings); }

  getStoreValue(key) { return this.mock.store[key]; }

  async setStoreValue(key, value) { this.mock.store[key] = value; }

  getCapabilities() { return [...this.mock.capabilities]; }

  hasCapability(capability) { return this.mock.capabilities.includes(capability); }

  async addCapability(capability) {
    if (!this.homey.isCapability(capability)) throw new Error(`Invalid capability: ${capability}`);
    this.mock.capabilities.push(capability);
  }

  async removeCapability(capability) {
    this.mock.capabilities = this.mock.capabilities.filter((entry) => entry !== capability);
  }

  async setCapabilityOptions() {}

  getCapabilityValue(capability) { return this.mock.values[capability] ?? null; }

  async setCapabilityValue(capability, value) {
    if (!this.hasCapability(capability)) throw new Error(`Invalid capability: ${capability}`);
    const type = manifest.capabilities[capability]?.type;
    if (type && type !== 'enum') {
      if (typeof value !== type) throw new Error(`${capability} needs a ${type}, not ${value}`);
    } else if (type && !manifest.capabilities[capability].values.some(({ id }) => id === value)) {
      throw new Error(`${capability} has no value ${value}`);
    }
    this.mock.values[capability] = value;
    this.emit('value', capability, value);
  }

  registerCapabilityListener(capability, listener) { this.mock.listeners[capability] = listener; }

  /** What Homey does when a user or Flow sets a capability: it takes the value as the new one. */
  async request(capability, value) {
    await this.mock.listeners[capability](value);
    if (!capability.startsWith('button')) this.mock.values[capability] = value;
  }

  async setAvailable() {
    this.mock.available = true;
    this.emit('available');
  }

  async setUnavailable(reason) { this.mock.available = reason; }

  async setWarning(text) { this.mock.warnings.push(text); }

  async unsetWarning() {}
}

class Driver extends Base {
  constructor({ homey }) {
    super();
    this.homey = homey;
    this.manifest = manifest.drivers[0];
    this.devices = [];
  }

  getDevices() { return this.devices; }
}

class App extends Base {
  constructor({ homey }) {
    super();
    this.homey = homey;
  }
}

class Card extends EventEmitter {
  constructor(definition) {
    super();
    this.definition = definition;
    this.autocomplete = {};
    this.triggered = [];
  }

  registerRunListener(listener) {
    this.run = listener;
    return this;
  }

  registerArgumentAutocompleteListener(name, listener) {
    this.autocomplete[name] = listener;
    return this;
  }

  async trigger(device, tokens = {}, state = {}) {
    for (const { name, type } of this.definition.tokens ?? []) {
      if (typeof tokens[name] !== type) throw new Error(`${this.definition.id}: tag ${name} must be a ${type}`);
    }
    this.triggered.push({ tokens, state });
    this.emit('triggered', tokens, state);
  }
}

function createHomey() {
  const cards = {};
  for (const kind of ['triggers', 'conditions', 'actions']) {
    cards[kind] = Object.fromEntries(manifest.flow[kind].map((card) => [card.id, new Card(card)]));
  }
  const card = (kind) => (id) => {
    if (!cards[kind][id]) throw new Error(`Invalid Flow card: ${id}`);
    return cards[kind][id];
  };
  const discovery = new EventEmitter();
  discovery.results = {};
  discovery.getDiscoveryResults = () => discovery.results;
  const homey = {
    manifest,
    cards,
    errors: [],
    discovery: { mock: discovery, getStrategy: () => discovery },
    clock: { getTimezone: () => 'Europe/Amsterdam' },
    flow: {
      getDeviceTriggerCard: card('triggers'), getConditionCard: card('conditions'), getActionCard: card('actions'),
    },
    isCapability: (id) => id.split('.')[0] in manifest.capabilities
      || ['garagedoor_closed', 'button', 'alarm_motion', 'measure_voltage', 'measure_signal_strength'].includes(id.split('.')[0]),
    setTimeout: (...args) => setTimeout(...args),
    clearTimeout: (timer) => clearTimeout(timer),
    setInterval: (...args) => setInterval(...args).unref(),
    clearInterval: (timer) => clearInterval(timer),
    __: (key, tokens = {}) => {
      const text = key.split('.').reduce((node, part) => node?.[part], locale);
      if (typeof text !== 'string') throw new Error(`Missing translation: ${key}`);
      return text.replace(/__(\w+?)__/g, (match, name) => tokens[name]);
    },
  };
  return homey;
}

const load = Module._load;
Module._load = (request, ...args) => (request === 'homey' ? { App, Driver, Device } : load(request, ...args));

module.exports = { createHomey };
