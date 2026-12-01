'use strict';

const XSenseDevice = require('../../lib/XSenseDevice');

// Capabilities that fire their own flow trigger when they turn on.
const TRIGGERS_ON = {
  alarm_xsense_fault: 'fault_detected',
  alarm_xsense_end_of_life: 'end_of_life_detected',
  xsense_muted: 'muted',
};

/** One device class for detectors and the base station. */
class XSenseLocalDevice extends XSenseDevice {
  async onInit() {
    await super.onInit();
    this._initDone = true;
  }

  async onCapabilityChanged(cap, value, previous, { initial }) {
    if (initial) return;
    if (cap === 'xsense_fire_drill') {
      const card = value ? 'fire_drill_started' : 'fire_drill_stopped';
      await this.homey.flow.getDeviceTriggerCard(card).trigger(this).catch(this.error);
      return;
    }
    const trigger = TRIGGERS_ON[cap];
    if (trigger && value === true) {
      await this.homey.flow.getDeviceTriggerCard(trigger).trigger(this).catch(this.error);
    }
  }

  async onPseudoValue(cap, value) {
    if (cap !== 'self_test_problem') return;
    // The result is a retained message that can be delivered again after a
    // reconnect: only trigger once per test (request id).
    const key = value.requestId || JSON.stringify(value);
    if (this.getStoreValue('lastSelfTest') === key) return;
    const first = this.getStoreValue('lastSelfTest') === undefined;
    await this.setStoreValue('lastSelfTest', key);
    if (first && !this._initDone) return; // don't trigger for an old result on first start
    await this.homey.flow.getDeviceTriggerCard('self_test_completed')
      .trigger(this, {
        passed: value.passed,
        reason: value.reason,
        low_battery: value.lowBattery,
        fault: value.fault,
        end_of_life: value.endOfLife,
      })
      .catch(this.error);
  }

  async selfTest() {
    await this.sendCommand('self_test');
  }

  async mute() {
    await this.sendCommand('mute');
  }

  /** Start a fire drill; optionally set the duration first (seconds). */
  async startFireDrill(tone = 'smoke', durationS = null) {
    if (durationS) await this.sendCommand('fire_drill_duration', { durationS: Number(durationS) });
    await this.sendCommand('fire_drill', { action: 'start', alarmType: tone });
  }

  async stopFireDrill() {
    await this.sendCommand('fire_drill', { action: 'stop' });
  }
}

module.exports = XSenseLocalDevice;
