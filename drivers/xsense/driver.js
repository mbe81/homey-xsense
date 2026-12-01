'use strict';

const Homey = require('homey');
const HaDiscovery = require('../../lib/HaDiscovery');
const { setupPairSession } = require('../../lib/pairing');
const { maintenanceActionsFor } = require('../../lib/maintenance');

/** Device type, decided by the capabilities the base station announced. */
function deviceType(id, capabilities) {
  if (HaDiscovery.isStation(id)) return 'station';
  if (capabilities.includes('alarm_smoke')) return 'smoke'; // incl. combined smoke + CO
  if (capabilities.includes('alarm_co')) return 'co';
  if (capabilities.includes('alarm_heat')) return 'heat';
  return null;
}

class XSenseDriver extends Homey.Driver {
  async onPair(session) {
    setupPairSession(this, session);
  }

  /** All discovered devices: the base station first, then detectors by number. */
  pairCandidates() {
    const { discovery } = this.homey.app;
    return [...discovery.devices.values()]
      .map((device) => ({ device, capabilities: discovery.capabilitiesFor(device.id) }))
      .map((d) => ({ ...d, type: deviceType(d.device.id, d.capabilities) }))
      .filter(({ type, capabilities }) => type && capabilities.length > 0)
      .sort((a, b) => (a.type === 'station') - (b.type === 'station') || a.device.id.localeCompare(b.device.id))
      .sort((a, b) => (b.type === 'station') - (a.type === 'station'))
      .map(({ device, capabilities, type }) => {
        const actions = maintenanceActionsFor(Object.keys(discovery.commandsFor(device.id)));
        return {
          name: XSenseDriver.displayName(device),
          icon: `/icons/${type}.svg`,
          data: { id: device.id },
          capabilities: [...capabilities, ...actions.map((a) => a.capability)],
          capabilitiesOptions: Object.fromEntries(actions.map((a) => [a.capability, a.options])),
          store: { model: device.model || null, type },
        };
      });
  }

  async onPairListDevices() {
    const devices = this.pairCandidates();
    if (devices.length === 0) {
      throw new Error(this.homey.__('pair.no_devices'));
    }
    return devices;
  }

  /**
   * Base stations don't send device names, only ids like
   * "SBS500A1B2C3D_00000003". Build a readable default name:
   *   "XS0B-MR #3" (detector serial number as shown in the X-Sense app)
   *   "SBS50 0A1B2C3D" (base station model + serial)
   */
  static displayName(device) {
    const number = /_(\d+)$/.exec(device.id);
    if (number) return `${device.model || 'X-Sense'} #${Number(number[1])}`;
    return `${device.model || 'SBS50'} ${device.id.replace(/^SBS\d{2}/i, '')}`;
  }
}

module.exports = XSenseDriver;
module.exports.deviceType = deviceType;
