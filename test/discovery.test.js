'use strict';

const test = require('node:test');
const assert = require('node:assert');

/** Compare two lists ignoring order. */
function assertSameSet(actual, expected) {
  assert.deepStrictEqual([...actual].sort(), [...expected].sort());
}
const HaDiscovery = require('../lib/HaDiscovery');
const { evaluateTemplate } = require('../lib/HaDiscovery');

const BASE = 'SBS500A1B2C3D';
const DEV = `${BASE}_00000002`;

// Shape documented by users of the X-Sense SBS50 MQTT feature
function config(object, extra = {}) {
  return JSON.stringify({
    name: `${object} status`,
    unique_id: `${DEV}_${object}`,
    state_topic: `homeassistant/binary_sensor/${DEV}/${DEV}_${object}/state`,
    value_template: '{{ value_json.status }}',
    payload_on: 'Detected',
    payload_off: 'Cleared',
    qos: 1,
    retain: true,
    device: {
      identifiers: [DEV],
      name: `Smoke Alarm(${DEV})`,
      manufacturer: 'X-SENSE',
      model: 'XS01-M',
      sw_version: 'v1.9.0',
    },
    ...extra,
  });
}

function publishConfig(d, object, extra) {
  d.handleMessage(`homeassistant/binary_sensor/${DEV}/${DEV}_${object}/config`, Buffer.from(config(object, extra)));
}

function publishState(d, object, status) {
  d.handleMessage(`homeassistant/binary_sensor/${DEV}/${DEV}_${object}/state`, Buffer.from(JSON.stringify({ status })));
}

test('template evaluation', () => {
  assert.strictEqual(evaluateTemplate('{{ value_json.status }}', '{"status":"Detected"}'), 'Detected');
  assert.strictEqual(evaluateTemplate("{{ value_json['status'] }}", '{"status":"Cleared"}'), 'Cleared');
  assert.strictEqual(evaluateTemplate('{{ value_json.a.b | int }}', '{"a":{"b":42}}'), '42');
  assert.strictEqual(evaluateTemplate('{{ value }}', 'ON'), 'ON');
  assert.strictEqual(evaluateTemplate(null, 'raw'), 'raw');
  assert.strictEqual(evaluateTemplate('{{ value_json.x }}', 'not json'), undefined);
});

test('discovers an XS01-M with all documented entities', () => {
  const d = new HaDiscovery();
  const devices = [];
  d.on('device', (dev) => devices.push(dev.id));

  publishConfig(d, 'smokealarm', { device_class: 'smoke' });
  publishConfig(d, 'battery', { device_class: 'battery', payload_on: 'Low', payload_off: 'Normal' });
  publishConfig(d, 'lifeend');
  publishConfig(d, 'smokefault', { device_class: 'smoke' }); // known id wins over device class
  publishConfig(d, 'online', { device_class: 'connectivity', payload_on: 'Online', payload_off: 'Offline' });

  assert.ok(devices.includes(DEV));
  const device = d.devices.get(DEV);
  assert.strictEqual(device.model, 'XS01-M');
  assertSameSet(d.capabilitiesFor(DEV), [
    'alarm_battery', 'alarm_xsense_end_of_life', 'alarm_xsense_fault', 'alarm_smoke',
  ]);
});

test('emits states for smoke alarm and online status', () => {
  const d = new HaDiscovery();
  publishConfig(d, 'smokealarm', { device_class: 'smoke' });
  publishConfig(d, 'online', { device_class: 'connectivity', payload_on: 'Online', payload_off: 'Offline' });

  const states = [];
  d.on('state', (id, entity, value) => states.push([id, entity.capability, value]));
  publishState(d, 'smokealarm', 'Detected');
  publishState(d, 'smokealarm', 'Cleared');
  publishState(d, 'online', 'Offline');

  assert.deepStrictEqual(states, [
    [DEV, 'alarm_smoke', true],
    [DEV, 'alarm_smoke', false],
    [DEV, 'online', false],
  ]);
});

test('state before config is applied once config arrives', () => {
  const d = new HaDiscovery();
  const states = [];
  d.on('state', (id, entity, value) => states.push([entity.capability, value]));
  publishState(d, 'smokealarm', 'Detected');
  assert.strictEqual(states.length, 0);
  publishConfig(d, 'smokealarm', { device_class: 'smoke' });
  assert.deepStrictEqual(states, [['alarm_smoke', true]]);
});

test('CO and heat detectors', () => {
  const d = new HaDiscovery();
  const co = 'SBS500A1B2C3D_00000003';
  d.handleMessage(`homeassistant/binary_sensor/${co}/${co}_coalarm/config`, Buffer.from(JSON.stringify({
    unique_id: `${co}_coalarm`,
    state_topic: `homeassistant/binary_sensor/${co}/${co}_coalarm/state`,
    value_template: '{{ value_json.status }}',
    payload_on: 'Detected',
    payload_off: 'Cleared',
    device: { identifiers: [co], model: 'XC01-M' },
  })));
  const heat = 'SBS500A1B2C3D_00000004';
  d.handleMessage(`homeassistant/binary_sensor/${heat}/${heat}_heatalarm/config`, Buffer.from(JSON.stringify({
    unique_id: `${heat}_heatalarm`,
    state_topic: `homeassistant/binary_sensor/${heat}/${heat}_heatalarm/state`,
    device_class: 'heat',
    device: { identifiers: [heat], model: 'XH02-M' },
  })));
  assert.deepStrictEqual(d.capabilitiesFor(co), ['alarm_co']);
  assert.deepStrictEqual(d.capabilitiesFor(heat), ['alarm_heat']);

  // No template / payload_on: HA defaults ON / OFF
  const states = [];
  d.on('state', (id, e, v) => states.push(v));
  d.handleMessage(`homeassistant/binary_sensor/${heat}/${heat}_heatalarm/state`, Buffer.from('ON'));
  assert.deepStrictEqual(states, [true]);
});

test('abbreviated configs and ~ base topic', () => {
  const d = new HaDiscovery();
  d.handleMessage('homeassistant/sensor/node1/temp/config', Buffer.from(JSON.stringify({
    '~': 'homeassistant/sensor/node1/temp',
    stat_t: '~/state',
    dev_cla: 'temperature',
    uniq_id: 'node1_temp',
    unit_of_meas: '°C',
    val_tpl: '{{ value_json.temperature }}',
    dev: { ids: ['node1'], mdl: 'STH51' },
  })));
  const states = [];
  d.on('state', (id, e, v) => states.push([id, e.capability, v]));
  d.handleMessage('homeassistant/sensor/node1/temp/state', Buffer.from('{"temperature":21.5}'));
  assert.deepStrictEqual(states, [['node1', 'measure_temperature', 21.5]]);
});

test('export and import configs (persistence)', () => {
  const d = new HaDiscovery();
  publishConfig(d, 'smokealarm', { device_class: 'smoke' });
  const saved = JSON.parse(JSON.stringify(d.exportConfigs()));

  const restored = new HaDiscovery();
  restored.importConfigs(saved);
  assert.deepStrictEqual(restored.capabilitiesFor(DEV), ['alarm_smoke']);
  const states = [];
  restored.on('state', (id, e, v) => states.push(v));
  publishState(restored, 'smokealarm', 'Detected');
  assert.deepStrictEqual(states, [true]);
});

test('empty config removes entity', () => {
  const d = new HaDiscovery();
  publishConfig(d, 'smokealarm', { device_class: 'smoke' });
  d.handleMessage(`homeassistant/binary_sensor/${DEV}/${DEV}_smokealarm/config`, Buffer.alloc(0));
  assert.strictEqual(d.devices.size, 0);
});

test('unknown values are reported, not applied', () => {
  const d = new HaDiscovery();
  publishConfig(d, 'smokealarm', { device_class: 'smoke' });
  const warnings = [];
  const states = [];
  d.on('warning', (w) => warnings.push(w));
  d.on('state', () => states.push(1));
  publishState(d, 'smokealarm', 'Weird');
  assert.strictEqual(states.length, 0);
  assert.strictEqual(warnings.length, 1);
});

test('ignores non-discovery topics', () => {
  const d = new HaDiscovery();
  assert.strictEqual(d.handleMessage('other/topic', Buffer.from('x')), false);
  assert.strictEqual(d.handleMessage('homeassistant/status', Buffer.from('online')), false);
});
