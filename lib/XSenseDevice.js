'use strict';

const Homey = require('homey');
const { maintenanceActionsFor } = require('./maintenance');

// The SBS50 repeats every status every 15 minutes. Mark a device
// unavailable when two rounds in a row were missed.
const STALE_AFTER_MS = 35 * 60 * 1000;
const STALE_CHECK_INTERVAL_MS = 60 * 1000;

/**
 * Shared logic for X-Sense devices fed by Home Assistant discovery:
 * capability sync, value updates, availability and commands.
 */
class XSenseDevice extends Homey.Device {
  async onInit() {
    this.deviceId = this.getData().id;
    this.discovery = this.homey.app.discovery;
    this.lastSeen = null;
    this.startedAt = Date.now();
    this.selfOnline = null; // from the device's own "online" entity
    this.multiValues = new Map(); // capability -> Map(entityKey -> boolean)

    await this._syncCapabilities();

    // Apply values already known (e.g. received before this device was paired).
    for (const { entity, value } of this.discovery.valuesFor(this.deviceId)) {
      await this._applyValue(entity, value, { initial: true });
    }
    await this._updateAvailability();

    this._onState = (deviceId, entity, value) => {
      if (deviceId !== this.deviceId) return;
      this._applyValue(entity, value).catch((err) => this.error('Failed to apply value:', err));
    };
    this._onSeen = (deviceId) => {
      if (deviceId === this.deviceId) this._markSeen();
    };
    this._onDevice = (device) => {
      if (device.id !== this.deviceId) return;
      this._syncCapabilities().catch((err) => this.error('Failed to sync capabilities:', err));
    };
    this._onAvailability = () => {
      this._updateAvailability().catch(this.error);
    };
    this.discovery.on('state', this._onState);
    this.discovery.on('seen', this._onSeen);
    this.discovery.on('device', this._onDevice);
    this.discovery.on('availability', this._onAvailability);

    this.staleTimer = this.homey.setInterval(() => this._checkStale(), STALE_CHECK_INTERVAL_MS);
  }

  async _syncCapabilities() {
    const wanted = this.discovery.capabilitiesFor(this.deviceId);
    const discovered = this.discovery.devices.get(this.deviceId);
    if (discovered?.model && this.getStoreValue('model') !== discovered.model) {
      await this.setStoreValue('model', discovered.model);
    }
    for (const cap of wanted) {
      if (!this.hasCapability(cap)) {
        this.homey.app.debug(`${this.getName()}: adding capability ${cap}`);
        await this.addCapability(cap);
      }
    }
    await this._syncMaintenanceActions();
    if (discovered) await this._updateInfoSettings(discovered);
  }

  /** Buttons in the device settings for the commands the base station offers (self test, mute). */
  async _syncMaintenanceActions() {
    const commands = Object.keys(this.discovery.commandsFor(this.deviceId));
    for (const { command, capability, options } of maintenanceActionsFor(commands)) {
      if (!this.hasCapability(capability)) {
        await this.addCapability(capability);
        await this.setCapabilityOptions(capability, options).catch((err) => this.error(`Failed to set options for ${capability}:`, err));
      }
      if (!this._buttonListeners) this._buttonListeners = new Set();
      if (!this._buttonListeners.has(capability)) {
        this._buttonListeners.add(capability);
        this.registerCapabilityListener(capability, () => this.sendCommand(command));
      }
    }
  }

  /** Read-only "Device information" labels in the device settings. */
  async _updateInfoSettings(discovered) {
    const info = XSenseDevice.describe(discovered.id, discovered);
    const changed = {};
    for (const [key, value] of Object.entries(info)) {
      if (value != null && this.getSetting(key) !== undefined && this.getSetting(key) !== value) changed[key] = value;
    }
    if (Object.keys(changed).length) {
      await this.setSettings(changed).catch((err) => this.error('Failed to update device info:', err));
    }
  }

  /**
   * Device information labels from an SBS50 id. Serial numbers are shown as
   * in the X-Sense app, including leading zeros:
   *   "SBS500A1B2C3D"           → serial "0A1B2C3D", base station "SBS50 0A1B2C3D"
   *   "SBS500A1B2C3D_00000003"  → serial "00000003", base station "SBS50 0A1B2C3D"
   */
  static describe(id, discovered = {}) {
    const m = /^(SBS\d{2})([0-9A-F]+)(?:_(\d+))?$/i.exec(id);
    return {
      info_model: discovered.model || null,
      info_firmware: discovered.swVersion || null,
      info_serial: m ? (m[3] || m[2]) : id,
      info_station: m ? `${m[1]} ${m[2]}` : null,
    };
  }


  /**
   * Handle a parsed value. Subclasses can override onPseudoValue for
   * values that don't map to a capability (self test result, settings).
   */
  async _applyValue(entity, value, { initial = false } = {}) {
    this._markSeen();
    const cap = entity.capability;
    if (!cap) return;

    if (cap === 'online') {
      this.selfOnline = value;
      await this._updateAvailability();
      return;
    }
    if (cap === 'self_test_problem' || cap.startsWith('setting:')) {
      await this.onPseudoValue(cap, value, { initial, entity });
      return;
    }

    // Several entities can feed one boolean capability (e.g. smoke and CO
    // fault on a combined detector): the capability is true if any is true.
    let next = value;
    if (typeof value === 'boolean') {
      const sources = this.multiValues.get(cap) || new Map();
      sources.set(entity.key, value);
      this.multiValues.set(cap, sources);
      next = [...sources.values()].some(Boolean);
    }

    if (!this.hasCapability(cap)) await this.addCapability(cap);
    const previous = this.getCapabilityValue(cap);
    if (previous === next) return;

    await this.setCapabilityValue(cap, next);
    await this.onCapabilityChanged(cap, next, previous, { initial });
  }

  /** Hook for subclasses. */
  async onCapabilityChanged() {}

  /** Hook for subclasses. */
  async onPseudoValue() {}

  _markSeen() {
    this.lastSeen = Date.now();
    this._updateAvailability().catch(this.error);
  }

  async _updateAvailability() {
    const stationOnline = this.discovery.stationOnline(this.deviceId);
    const stale = Date.now() - (this.lastSeen ?? this.startedAt) > STALE_AFTER_MS;

    let reason = null;
    if (stationOnline === false) reason = this.homey.__('device.station_offline');
    else if (this.selfOnline === false) reason = this.homey.__('device.offline');
    else if (stale) reason = this.homey.__('device.no_data');

    if (reason) {
      if (this.getAvailable() || this._unavailableReason !== reason) {
        this._unavailableReason = reason;
        await this.setUnavailable(reason);
      }
    } else if (!this.getAvailable()) {
      this._unavailableReason = null;
      await this.setAvailable();
    }
  }

  _checkStale() {
    this._updateAvailability().catch(this.error);
  }

  /** Send a command published by the base station for this device. */
  async sendCommand(name, params = {}) {
    await this.homey.app.sendCommand(this.deviceId, name, params);
  }

  async onUninit() {
    this._cleanup();
  }

  async onDeleted() {
    this._cleanup();
  }

  _cleanup() {
    if (this.staleTimer) this.homey.clearInterval(this.staleTimer);
    this.staleTimer = null;
    if (this._onState) this.discovery.off('state', this._onState);
    if (this._onSeen) this.discovery.off('seen', this._onSeen);
    if (this._onDevice) this.discovery.off('device', this._onDevice);
    if (this._onAvailability) this.discovery.off('availability', this._onAvailability);
  }
}

module.exports = XSenseDevice;
