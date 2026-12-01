'use strict';

const test = require('node:test');
const assert = require('node:assert');

/** Compare two lists ignoring order. */
function assertSameSet(actual, expected) {
  assert.deepStrictEqual([...actual].sort(), [...expected].sort());
}
const HaDiscovery = require('../lib/HaDiscovery');
const { buildCommand } = require('../lib/commands');
const capture = require('./fixtures/sbs50-capture.json');

// Real messages captured from an SBS50 base station (1 CO detector,
// 1 smoke detector and the station itself).
const STATION = 'SBS500A1B2C3D';
const CO = `${STATION}_00000001`;
const SMOKE = `${STATION}_00000003`;

function load() {
  const d = new HaDiscovery();
  const warnings = [];
  d.on('warning', (w) => warnings.push(w));
  for (const m of capture) d.handleMessage(m.topic, Buffer.from(m.payload));
  return { d, warnings };
}

test('real capture: no warnings, three devices', () => {
  const { d, warnings } = load();
  assert.deepStrictEqual(warnings, []);
  assert.deepStrictEqual([...d.devices.keys()].sort(), [STATION, CO, SMOKE].sort());
  assert.strictEqual(d.devices.get(CO).model, 'XC01-M');
  assert.strictEqual(d.devices.get(SMOKE).model, 'XS0B-MR');
  assert.strictEqual(d.devices.get(STATION).model, 'SBS50');
});

test('real capture: capabilities per device', () => {
  const { d } = load();
  assertSameSet(d.capabilitiesFor(CO), [
    'alarm_battery', 'alarm_co', 'alarm_xsense_end_of_life', 'alarm_xsense_fault', 'measure_co', 'xsense_muted',
  ]);
  assertSameSet(d.capabilitiesFor(SMOKE), [
    'alarm_battery', 'alarm_xsense_end_of_life', 'alarm_xsense_fault', 'alarm_smoke', 'xsense_muted',
  ]);
  assertSameSet(d.capabilitiesFor(STATION), ['xsense_fire_drill', 'measure_xsense_wifi_rssi']);
});

test('real capture: self test status is not mapped to the fault alarm', () => {
  const { d } = load();
  const entity = [...d.devices.get(SMOKE).entities.values()].find((e) => e.localId === 'test_problem');
  assert.strictEqual(entity.capability, 'self_test_problem');

  const states = [];
  d.on('state', (id, e, v) => states.push([id, e.capability, v]));
  // Real self test result captured from an XC01-M
  d.handleMessage(entity.stateTopic, Buffer.from(
    '{"problem":false,"reason":"none","requestId":"ha-20261201184408355003","coFault":false,"lowPower":false,"lifeEnd":false}',
  ));
  d.handleMessage(entity.stateTopic, Buffer.from('{"problem":true,"reason":"sensor"}'));
  assert.deepStrictEqual(states, [
    [SMOKE, 'self_test_problem', {
      passed: true, reason: 'none', requestId: 'ha-20261201184408355003', lowBattery: false, fault: false, endOfLife: false,
    }],
    [SMOKE, 'self_test_problem', {
      passed: false, reason: 'sensor', requestId: null, lowBattery: false, fault: false, endOfLife: false,
    }],
  ]);
  d.handleMessage(entity.stateTopic, Buffer.from('{"problem":true,"coFault":true,"lowPower":true,"lifeEnd":false}'));
  assert.deepStrictEqual(
    (({ lowBattery, fault, endOfLife }) => ({ lowBattery, fault, endOfLife }))(states[2][2]),
    { lowBattery: true, fault: true, endOfLife: false },
  );
});

test('real capture: initial values', () => {
  const { d } = load();
  const values = Object.fromEntries(d.valuesFor(CO).map(({ entity, value }) => [entity.localId, value]));
  assert.deepStrictEqual(values, {
    online: true, battery: false, lifeend: false, coalarm: false, cofault: false, muted: false, co_ppm: 0,
  });
  const station = Object.fromEntries(d.valuesFor(STATION).map(({ entity, value }) => [entity.localId, value]));
  assert.strictEqual(station.fire_drill, false);
  assert.strictEqual(station.fire_drill_duration, '30 sec');
  assert.strictEqual(typeof station.wifi_rssi, 'number');
});

test('real capture: commands', () => {
  const { d } = load();
  assert.deepStrictEqual(d.commandsFor(SMOKE).self_test.topic, `xsense/sbs50/${STATION}/device/00000003/cmd`);
  assert.strictEqual(d.commandsFor(SMOKE).self_test.cmd, 'self_test');
  assert.strictEqual(d.commandsFor(SMOKE).mute.cmd, 'mute');
  assert.strictEqual(d.commandsFor(STATION).fire_drill.topic, `xsense/sbs50/${STATION}/station/cmd`);
  assert.strictEqual(d.commandsFor(STATION).fire_drill_duration.cmd, 'fire_drill_duration');

  const payload = JSON.parse(buildCommand('xsense_fire_drill', { action: 'start', alarmType: 'smoke' }));
  assert.match(payload.requestId, /^ha-\d{20}$/);
  assert.deepStrictEqual({ cmd: payload.cmd, params: payload.params }, {
    cmd: 'xsense_fire_drill', params: { action: 'start', alarmType: 'smoke' },
  });
});

test('real capture: station availability (last will) affects all devices', () => {
  const { d } = load();
  assert.strictEqual(d.stationOnline(SMOKE), true);
  const events = [];
  d.on('availability', (t, v) => events.push(v));
  d.on('state', (id, e, v) => { if (id === STATION) events.push(`${e.capability}=${v}`); });
  d.handleMessage(`xsense/sbs50/${STATION}/availability`, Buffer.from('offline'));
  assert.strictEqual(d.stationOnline(SMOKE), false);
  assert.strictEqual(d.stationOnline(STATION), false);
  assert.deepStrictEqual(events, ['offline', 'online=false']);
});

test('real capture: alarm and recovery', () => {
  const { d } = load();
  const states = [];
  d.on('state', (id, e, v) => states.push(`${e.capability}=${v}`));
  const topic = `homeassistant/binary_sensor/${SMOKE}/${SMOKE}_smokealarm/state`;
  d.handleMessage(topic, Buffer.from('{\n\t"status":\t"Detected"\n}'));
  d.handleMessage(topic, Buffer.from('{\n\t"status":\t"Cleared"\n}'));
  d.handleMessage(`xsense/sbs50/${STATION}/fire_drill/state`, Buffer.from('{"state":"ON","tone":"smoke","stopReason":"none"}'));
  assert.deepStrictEqual(states, ['alarm_smoke=true', 'alarm_smoke=false', 'xsense_fire_drill=true']);
});

test('real capture: persistence round trip keeps commands', () => {
  const { d } = load();
  const restored = new HaDiscovery();
  restored.importConfigs(JSON.parse(JSON.stringify(d.exportConfigs())));
  assertSameSet(restored.capabilitiesFor(CO), d.capabilitiesFor(CO).sort());
  assert.deepStrictEqual(Object.keys(restored.commandsFor(SMOKE)).sort(), ['mute', 'self_test']);
});

test('real capture: base station signal strength', () => {
  const { d } = load();
  const values = Object.fromEntries(d.valuesFor(STATION).map(({ entity, value }) => [entity.capability, value]));
  assert.strictEqual(typeof values.measure_xsense_wifi_rssi, 'number');
  assertSameSet(d.capabilitiesFor(STATION), ['xsense_fire_drill', 'measure_xsense_wifi_rssi']);
});

test('real capture: fire drill availability does not mark the station offline', () => {
  const { d } = load();
  d.handleMessage(`xsense/sbs50/${STATION}/fire_drill/availability`, Buffer.from('offline'));
  assert.strictEqual(d.stationOnline(STATION), true);
  assert.strictEqual(d.stationOnline(SMOKE), true);
  d.handleMessage(`xsense/sbs50/${STATION}/availability`, Buffer.from('offline'));
  assert.strictEqual(d.stationOnline(STATION), false);
});
