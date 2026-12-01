'use strict';

/**
 * Integration tests: the real app, driver and device code on a fake Homey,
 * with a simulated base station (mqtt client) replaying a real SBS50 capture.
 */

const fakeHomey = require('./helpers/fake-homey');
const test = require('node:test');
const assert = require('node:assert');
const net = require('net');
const mqtt = require('mqtt');
const capture = require('./fixtures/sbs50-capture.json');

const XSenseLocalApp = require('../app');
const XSenseDriver = require('../drivers/xsense/driver');
const XSenseLocalDevice = require('../drivers/xsense/device');

const STATION = 'SBS500A1B2C3D';

// Everything a test starts is cleaned up afterwards, also when it fails.
let cleanups = [];
test.afterEach(async () => {
  const list = cleanups.reverse();
  cleanups = [];
  for (const fn of list) await Promise.resolve().then(fn).catch(() => {});
});
const tick = (ms = 100) => new Promise((r) => setTimeout(r, ms));

async function freePort() {
  const srv = net.createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
}

/** Start the app on a free port. */
async function startApp(settings = {}) {
  const homey = fakeHomey.createHomey({ settings: { port: await freePort(), ...settings } });
  const app = new XSenseLocalApp();
  homey.app = app;
  cleanups.push(() => app.onUninit());
  await app.onInit();
  return { homey, app };
}

/**
 * Simulated SBS50: connects, subscribes to its command topics and answers
 * commands like the real one ("accepted", or "rejected" while busy).
 */
async function connectStation(homey, { password, replay = true, answer = true } = {}) {
  const client = mqtt.connect(`mqtt://127.0.0.1:${homey.settings.get('port')}`, {
    username: homey.settings.get('username'),
    password: password ?? homey.settings.get('password'),
    clientId: STATION,
    reconnectPeriod: 0,
    will: { topic: `xsense/sbs50/${STATION}/availability`, payload: Buffer.from('offline'), retain: true },
  });
  cleanups.push(() => client.end(true));
  await new Promise((resolve, reject) => {
    client.once('connect', resolve);
    client.once('error', reject);
  });
  client.received = [];
  let busyUntil = 0;
  client.on('message', (topic, payload) => {
    if (!topic.endsWith('/cmd')) return;
    const { requestId, cmd, params } = JSON.parse(payload);
    client.received.push({ cmd, params });
    if (!answer) return;
    const busy = Date.now() < busyUntil;
    if (!busy && cmd === 'self_test') busyUntil = Date.now() + 1000;
    const result = busy
      ? { status: 'rejected', stage: 'validation', reason: 'device_command_in_progress' }
      : { status: 'accepted', stage: 'accepted', reason: 'none' };
    client.publish(topic.replace(/cmd$/, 'result'), JSON.stringify({ schemaVersion: 1, requestId, cmd, ...result }));
  });
  await client.subscribeAsync([`xsense/sbs50/${STATION}/device/+/cmd`, `xsense/sbs50/${STATION}/station/cmd`]);
  if (replay) {
    for (const m of capture) await client.publishAsync(m.topic, m.payload, { qos: 1, retain: m.retain });
    await tick(200);
  }
  return client;
}

async function pairSession(homey) {
  const driver = new XSenseDriver('xsense');
  const handlers = {};
  await driver.onPair({ setHandler: (name, fn) => { handlers[name] = fn; } });
  return handlers;
}

async function addDevice(entry) {
  const device = new XSenseLocalDevice({
    data: entry.data,
    capabilities: entry.capabilities,
    capabilitiesOptions: entry.capabilitiesOptions,
    name: entry.name,
    store: entry.store,
  });
  cleanups.push(() => device._cleanup());
  await device.onInit();
  return device;
}

async function stop(app, ...clients) {
  for (const c of clients) c.end(true);
  await app.onUninit();
}

test('first start: default settings and an easy-to-type password', async () => {
  const { homey, app } = await startApp();
  assert.strictEqual(homey.settings.get('username'), 'xsense');
  assert.match(homey.settings.get('password'), /^[A-HJ-NP-Za-km-z2-9]{12}$/);
  const status = await app.getStatus();
  assert.strictEqual(status.listening, true);
  assert.strictEqual(status.address, '192.168.1.50');
  await stop(app);
});

test('pairing: connect screen, skip, and one list with every device', async () => {
  const { homey, app } = await startApp();
  let pair = await pairSession(homey);
  assert.strictEqual(await pair.should_skip(), false, 'no station yet');
  await assert.rejects(pair.list_devices(), /No detectors received yet/);

  const station = await connectStation(homey);
  const connection = await pair.connection();
  assert.deepStrictEqual(connection.stations, [{ clientId: STATION, name: 'SBS50 0A1B2C3D' }]);
  assert.strictEqual(connection.found, 3);

  pair = await pairSession(homey);
  assert.strictEqual(await pair.should_skip(), true);
  assert.strictEqual(await pair.should_skip(), false, 'only once, so "back" works');

  const list = await pair.list_devices();
  assert.deepStrictEqual(list.map((d) => [d.name, d.icon]), [
    ['SBS50 0A1B2C3D', '/icons/station.svg'],
    ['XC01-M #1', '/icons/co.svg'],
    ['XS0B-MR #3', '/icons/smoke.svg'],
  ]);
  await stop(app, station);
});

test('devices: values, device information and flow triggers', async () => {
  const { homey, app } = await startApp();
  const station = await connectStation(homey);
  const list = await (await pairSession(homey)).list_devices();
  const base = await addDevice(list[0]);
  const smoke = await addDevice(list[2]);

  assert.strictEqual(smoke.getCapabilityValue('alarm_smoke'), false);
  assert.strictEqual(smoke.getCapabilityValue('xsense_muted'), false);
  assert.deepStrictEqual(smoke._settings, {
    info_model: 'XS0B-MR', info_firmware: 'v1.4.0', info_serial: '00000003', info_station: 'SBS50 0A1B2C3D',
  });
  assert.strictEqual(base._settings.info_serial, '0A1B2C3D');
  assert.strictEqual(base._settings.info_station, 'SBS50 0A1B2C3D');
  assert.strictEqual(typeof base.getCapabilityValue('measure_xsense_wifi_rssi'), 'number');

  const prefix = `homeassistant/binary_sensor/${STATION}_00000003/${STATION}_00000003`;
  await station.publishAsync(`${prefix}_smokealarm/state`, '{"status":"Detected"}');
  await station.publishAsync(`${prefix}_smokefault/state`, '{"status":"Fault"}');
  await station.publishAsync(`xsense/sbs50/${STATION}_00000003/self_test/state`,
    '{"problem":false,"reason":"none","requestId":"ha-1","coFault":false,"lowPower":true,"lifeEnd":false}');
  // the same (retained) result again after a reconnect must not trigger twice
  await station.publishAsync(`xsense/sbs50/${STATION}_00000003/self_test/state`,
    '{"problem":false,"reason":"none","requestId":"ha-1","coFault":false,"lowPower":true,"lifeEnd":false}');
  await tick(200);

  assert.strictEqual(smoke.getCapabilityValue('alarm_smoke'), true);
  assert.strictEqual(smoke.getCapabilityValue('alarm_xsense_fault'), true);
  assert.deepStrictEqual(homey.triggered, [
    { id: 'fault_detected', device: 'XS0B-MR #3', tokens: undefined },
    {
      id: 'self_test_completed',
      device: 'XS0B-MR #3',
      tokens: { passed: true, reason: 'none', low_battery: true, fault: false, end_of_life: false },
    },
  ]);
  await stop(app, station);
  base._cleanup();
  smoke._cleanup();
});

test('availability: station power loss (last will) makes every device unavailable', async () => {
  const { homey, app } = await startApp();
  const station = await connectStation(homey);
  const list = await (await pairSession(homey)).list_devices();
  const smoke = await addDevice(list[2]);
  assert.strictEqual(smoke.getAvailable(), true);

  station.stream.destroy(); // no DISCONNECT: broker publishes the will
  await tick(200);
  assert.strictEqual(smoke.getAvailable(), false);
  assert.strictEqual(smoke._unavailableMessage, 'The base station is offline');

  const back = await connectStation(homey, { replay: false });
  await back.publishAsync(`xsense/sbs50/${STATION}/availability`, 'online', { retain: true });
  await tick(200);
  assert.strictEqual(smoke.getAvailable(), true);
  smoke._cleanup();
  await stop(app, station, back);
});

test('commands: accepted, rejected while busy, fire drill with duration', async () => {
  const { homey, app } = await startApp();
  const station = await connectStation(homey);
  const list = await (await pairSession(homey)).list_devices();
  const base = await addDevice(list[0]);
  const smoke = await addDevice(list[2]);

  await homey.cards.self_test.run({ device: smoke });
  await assert.rejects(homey.cards.self_test.run({ device: smoke }), /Another command is still running/);
  await tick(1100); // the simulated detector is busy for 1 s after a self test
  await homey.cards.mute.run({ device: smoke });
  await homey.cards.fire_drill_start.run({ device: base, tone: 'co', duration: '60' });
  await homey.cards.fire_drill_stop.run({ device: base });

  assert.deepStrictEqual(station.received, [
    { cmd: 'self_test', params: {} },
    { cmd: 'self_test', params: {} },
    { cmd: 'mute', params: {} },
    { cmd: 'fire_drill_duration', params: { durationS: 60 } },
    { cmd: 'fire_drill', params: { action: 'start', alarmType: 'co' } },
    { cmd: 'fire_drill', params: { action: 'stop' } },
  ]);
  base._cleanup();
  smoke._cleanup();
  await stop(app, station);
});

test('commands wait until the station subscribes to its command topic', async () => {
  const { homey, app } = await startApp();
  const station = await connectStation(homey);
  const list = await (await pairSession(homey)).list_devices();
  const smoke = await addDevice(list[2]);
  await station.unsubscribeAsync(`xsense/sbs50/${STATION}/device/+/cmd`);

  const sent = homey.cards.mute.run({ device: smoke });
  await tick(300);
  assert.strictEqual(station.received.length, 0);
  await station.subscribeAsync(`xsense/sbs50/${STATION}/device/+/cmd`); // like the SBS50 after ~40 s
  await sent;
  assert.deepStrictEqual(station.received, [{ cmd: 'mute', params: {} }]);
  smoke._cleanup();
  await stop(app, station);
});

test('setup: a busy port is replaced automatically before any station was connected', async () => {
  const busy = await freePort();
  const blocker = net.createServer();
  await new Promise((r) => blocker.listen(busy, r));
  cleanups.push(() => new Promise((r) => blocker.close(r)));
  const { homey, app } = await startApp({ port: busy });
  const status = await app.getStatus();
  assert.strictEqual(status.listening, true);
  assert.strictEqual(status.autoPortFrom, busy);
  assert.notStrictEqual(homey.settings.get('port'), busy);
  await tick(700); // the saved port must not trigger a restart
  assert.strictEqual(app.broker.port, homey.settings.get('port'));
  await stop(app);
  await new Promise((r) => blocker.close(r));
});

test('setup: a busy port is kept (and retried) once a station was connected', async () => {
  const busy = await freePort();
  const blocker = net.createServer();
  await new Promise((r) => blocker.listen(busy, r));
  cleanups.push(() => new Promise((r) => blocker.close(r)));
  const { homey, app } = await startApp({ port: busy, stationSeen: true });
  const status = await app.getStatus();
  assert.strictEqual(status.listening, false);
  assert.strictEqual(status.lastError, `Port ${busy} is already in use by another app.`);
  assert.ok(status.retryAt);
  assert.strictEqual(homey.settings.get('port'), busy);

  // choosing another port in the connect screen starts the broker
  const pair = await pairSession(homey);
  await assert.rejects(pair.set_port('abc'), /Invalid port/);
  const other = await freePort();
  await pair.set_port(other);
  await tick(800);
  assert.strictEqual((await pair.connection()).listening, true);
  assert.strictEqual(app.broker.port, other);
  await stop(app);
  await new Promise((r) => blocker.close(r));
});

test('setup: the broker starts by itself once a busy port becomes free', async () => {
  const { RETRY_MIN_MS } = XSenseLocalApp;
  XSenseLocalApp.RETRY_MIN_MS = 200;
  cleanups.push(() => { XSenseLocalApp.RETRY_MIN_MS = RETRY_MIN_MS; });
  const busy = await freePort();
  const blocker = net.createServer();
  await new Promise((r) => blocker.listen(busy, r));
  const { homey, app } = await startApp({ port: busy, stationSeen: true });
  assert.strictEqual((await app.getStatus()).listening, false);

  await new Promise((r) => blocker.close(r));
  await tick(600); // first retry after 200 ms
  const status = await app.getStatus();
  assert.strictEqual(status.listening, true);
  assert.strictEqual(status.lastError, null);
  assert.strictEqual(status.retryAt, null);
  assert.strictEqual(app.broker.port, busy);
  assert.strictEqual(homey.settings.get('port'), busy);
  await stop(app);
});

test('setup: when every fallback port is busy too, it reports the error and retries', async () => {
  const { AUTO_PORT_FIRST, AUTO_PORT_LAST } = XSenseLocalApp;
  cleanups.push(() => { Object.assign(XSenseLocalApp, { AUTO_PORT_FIRST, AUTO_PORT_LAST }); });
  const blockers = [];
  const ports = [];
  for (let i = 0; i < 2; i++) {
    const port = await freePort();
    const blocker = net.createServer();
    await new Promise((r) => blocker.listen(port, r));
    cleanups.push(() => new Promise((r) => blocker.close(r)));
    blockers.push(blocker);
    ports.push(port);
  }
  // Fallback range of one port, which is busy as well.
  XSenseLocalApp.AUTO_PORT_FIRST = ports[1];
  XSenseLocalApp.AUTO_PORT_LAST = ports[1];
  const { homey, app } = await startApp({ port: ports[0] });
  const status = await app.getStatus();
  assert.strictEqual(status.listening, false);
  assert.strictEqual(status.lastError, `Port ${ports[0]} is already in use by another app.`);
  assert.ok(status.retryAt);
  assert.strictEqual(status.autoPortFrom, null);
  assert.strictEqual(homey.settings.get('port'), ports[0], 'the configured port is kept');
  await stop(app);
});

test('maintenance actions: self test and mute buttons in the device settings', async () => {
  const { homey, app } = await startApp();
  const station = await connectStation(homey);
  const list = await (await pairSession(homey)).list_devices();
  const [base, co, smoke] = list;
  assert.ok(!base.capabilities.some((c) => c.startsWith('button.')), 'not for the base station');
  for (const entry of [co, smoke]) {
    assert.ok(entry.capabilities.includes('button.self_test'));
    assert.ok(entry.capabilities.includes('button.mute'));
    assert.strictEqual(entry.capabilitiesOptions['button.self_test'].maintenanceAction, true);
    assert.strictEqual(entry.capabilitiesOptions['button.mute'].maintenanceAction, true);
  }

  const device = await addDevice(smoke);
  await device.triggerCapabilityListener('button.self_test');
  await tick(1100); // the simulated detector is busy for 1 s after a self test
  await device.triggerCapabilityListener('button.mute');
  assert.deepStrictEqual(station.received, [
    { cmd: 'self_test', params: {} },
    { cmd: 'mute', params: {} },
  ]);
  await stop(app, station);
});

test('maintenance actions are added to devices paired without them', async () => {
  const { homey, app } = await startApp();
  const station = await connectStation(homey);
  const [, , smoke] = await (await pairSession(homey)).list_devices();
  const device = await addDevice({
    ...smoke,
    capabilities: smoke.capabilities.filter((c) => !c.startsWith('button.')),
    capabilitiesOptions: {},
  });
  assert.ok(device.hasCapability('button.self_test'));
  assert.strictEqual(device._capOptions['button.self_test'].maintenanceAction, true);
  await device.triggerCapabilityListener('button.self_test');
  assert.deepStrictEqual(station.received, [{ cmd: 'self_test', params: {} }]);
  await stop(app, station);
});

test('setup: a wrong password from the station is reported', async () => {
  const { homey, app } = await startApp();
  await assert.rejects(connectStation(homey, { password: 'wrong', replay: false }));
  await tick(100);
  assert.strictEqual((await app.getStatus()).authFailed, true);
  const station = await connectStation(homey, { replay: false });
  assert.strictEqual((await app.getStatus()).authFailed, false);
  assert.strictEqual(homey.settings.get('stationSeen'), true);
  await stop(app, station);
});

test('request update publishes the Home Assistant birth message', async () => {
  const { homey, app } = await startApp();
  const station = await connectStation(homey, { replay: false });
  const got = [];
  station.on('message', (t, p) => { if (t === 'homeassistant/status') got.push(p.toString()); });
  await station.subscribeAsync('homeassistant/status');
  await tick(100);
  await (await pairSession(homey)).refresh();
  await tick(100);
  assert.deepStrictEqual(got, ['online', 'online']); // retained on subscribe + the request
  await stop(app, station);
});

test('debug logging is off by default', async () => {
  const { homey, app } = await startApp();
  const station = await connectStation(homey);
  assert.ok(!app.logs.some((l) => l.includes('[debug]')));
  homey.settings.set('debug', true);
  await (await pairSession(homey)).refresh();
  await station.subscribeAsync('homeassistant/status');
  await tick(100);
  assert.ok(app.logs.some((l) => l.includes('[debug]')));
  await stop(app, station);
});
