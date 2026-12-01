'use strict';

/**
 * Minimal fake of the Homey Apps SDK (the "homey" module) for tests.
 * Requiring this file makes require('homey') resolve to it.
 */

const Module = require('module');
const path = require('path');
const { EventEmitter } = require('events');

const originalResolve = Module._resolveFilename;
Module._resolveFilename = function resolve(request, ...rest) {
  if (request === 'homey') return __filename;
  return originalResolve.call(this, request, ...rest);
};

const locales = require(path.join(__dirname, '..', '..', 'locales', 'en.json'));

function translate(key, tokens = {}) {
  const value = key.split('.').reduce((o, k) => (o == null ? o : o[k]), locales);
  if (typeof value !== 'string') return key;
  return value.replace(/__(\w+)__/g, (m, t) => (t in tokens ? String(tokens[t]) : m));
}

let current = null;

/** Create a fresh fake Homey instance and make it current. */
function createHomey({ settings = {} } = {}) {
  const store = new Map(Object.entries(settings));
  const settingsEvents = new EventEmitter();
  const cards = {};
  const triggered = [];
  const card = (id) => {
    if (!cards[id]) {
      cards[id] = {
        id,
        registerRunListener(fn) { this.run = fn; return this; },
        async trigger(device, tokens) { triggered.push({ id, device: device.getName(), tokens }); },
      };
    }
    return cards[id];
  };
  const homey = {
    app: null,
    settings: {
      get: (k) => (store.has(k) ? store.get(k) : null),
      set: (k, v) => { store.set(k, v); settingsEvents.emit('set', k); },
      on: (e, fn) => settingsEvents.on(e, fn),
    },
    __: translate,
    cloud: { getLocalAddress: async () => '192.168.1.50:80' },
    flow: { getDeviceTriggerCard: card, getActionCard: card, getConditionCard: card },
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (t) => clearInterval(t),
    // test helpers
    cards,
    triggered,
  };
  current = homey;
  return homey;
}

class App {
  constructor() {
    this.homey = current;
    this.logs = [];
  }

  log(...args) { this.logs.push(args.join(' ')); }

  error(...args) { this.logs.push(`ERROR ${args.join(' ')}`); }
}

class Driver {
  constructor(id) {
    this.homey = current;
    this.id = id;
  }

  log() {}

  error() {}
}

class Device {
  constructor({
    data, capabilities = [], capabilitiesOptions = {}, name = 'device', settings = {}, store = {},
  }) {
    this.homey = current;
    this._capOptions = { ...capabilitiesOptions };
    this._listeners = {};
    this._data = data;
    this._caps = new Map(capabilities.map((c) => [c, null]));
    this._available = true;
    this._unavailableReason = null;
    this._name = name;
    this._store = { ...store };
    // label settings from driver.compose.json start empty
    this._settings = { info_model: '', info_firmware: '', info_serial: '', info_station: '', ...settings };
  }

  getData() { return this._data; }

  getName() { return this._name; }

  hasCapability(c) { return this._caps.has(c); }

  async addCapability(c) { this._caps.set(c, null); }

  async removeCapability(c) { this._caps.delete(c); }

  async setCapabilityOptions(c, o) {
    if (!this._caps.has(c)) throw new Error(`Invalid capability: ${c}`);
    this._capOptions[c] = o;
  }

  registerCapabilityListener(c, fn) {
    if (!this._caps.has(c)) throw new Error(`Invalid capability: ${c}`);
    this._listeners[c] = fn;
  }

  /** Test helper: what Homey does when the user presses a button / changes a value. */
  async triggerCapabilityListener(c, value = true) { return this._listeners[c](value, {}); }

  getCapabilities() { return [...this._caps.keys()]; }

  getCapabilityValue(c) { return this._caps.get(c); }

  async setCapabilityValue(c, v) { this._caps.set(c, v); }

  getAvailable() { return this._available; }

  async setAvailable() { this._available = true; this._unavailableMessage = null; }

  async setUnavailable(msg) { this._available = false; this._unavailableMessage = msg; }

  getStoreValue(k) { return this._store[k]; }

  async setStoreValue(k, v) { this._store[k] = v; }

  getSetting(k) { return this._settings[k]; }

  async setSettings(s) { Object.assign(this._settings, s); }

  log() {}

  error() {}
}

module.exports = {
  App, Driver, Device, createHomey, translate,
};
