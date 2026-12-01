'use strict';

const test = require('node:test');
const assert = require('node:assert');
const mqtt = require('mqtt');
const MqttBroker = require('../lib/MqttBroker');
const { topicMatches } = require('../lib/MqttBroker');

function connect(port, opts = {}) {
  return new Promise((resolve, reject) => {
    const client = mqtt.connect(`mqtt://127.0.0.1:${port}`, { reconnectPeriod: 0, connectTimeout: 2000, ...opts });
    client.once('connect', () => resolve(client));
    client.once('error', (err) => { client.end(true); reject(err); });
  });
}

async function withBroker(fn, opts = {}) {
  const broker = new MqttBroker({ port: 0, host: '127.0.0.1', username: 'xsense', password: 'secret', ...opts });
  const port = await broker.start();
  try {
    await fn(broker, port);
  } finally {
    await broker.stop();
  }
}

test('topic matching', () => {
  assert.ok(topicMatches('homeassistant/#', 'homeassistant/binary_sensor/a/b/state'));
  assert.ok(topicMatches('homeassistant/+/a/+/state', 'homeassistant/binary_sensor/a/b/state'));
  assert.ok(!topicMatches('homeassistant/+/state', 'homeassistant/binary_sensor/a/state'));
  assert.ok(topicMatches('#', 'a/b'));
  assert.ok(!topicMatches('#', '$SYS/x'));
  assert.ok(topicMatches('a/#', 'a'));
});

for (const protocolVersion of [4, 5]) {
  test(`MQTT v${protocolVersion}: rejects wrong password`, async () => {
    await withBroker(async (broker, port) => {
      const failed = new Promise((resolve) => broker.once('authFailed', resolve));
      await assert.rejects(connect(port, { protocolVersion, username: 'xsense', password: 'wrong' }));
      const info = await failed;
      assert.strictEqual(info.username, 'xsense');
    });
  });

  test(`MQTT v${protocolVersion}: receives QoS 0/1/2 publishes with retain flag`, async () => {
    await withBroker(async (broker, port) => {
      const received = [];
      broker.on('message', (topic, payload, meta) => received.push({ topic, payload: payload.toString(), ...meta }));
      const client = await connect(port, { protocolVersion, username: 'xsense', password: 'secret', clientId: 'SBS50test' });
      await client.publishAsync('homeassistant/binary_sensor/x/x_smokealarm/config', '{"a":1}', { qos: 1, retain: true });
      await client.publishAsync('homeassistant/binary_sensor/x/x_smokealarm/state', '{"status":"Cleared"}', { qos: 0 });
      await client.publishAsync('q2/topic', 'two', { qos: 2 });
      await new Promise((r) => setTimeout(r, 100));
      await client.endAsync();

      assert.deepStrictEqual(received.map((m) => [m.topic, m.payload, m.retain, m.clientId]), [
        ['homeassistant/binary_sensor/x/x_smokealarm/config', '{"a":1}', true, 'SBS50test'],
        ['homeassistant/binary_sensor/x/x_smokealarm/state', '{"status":"Cleared"}', false, 'SBS50test'],
        ['q2/topic', 'two', false, 'SBS50test'],
      ]);
      assert.ok(broker.retained.has('homeassistant/binary_sensor/x/x_smokealarm/config'));
    });
  });

  test(`MQTT v${protocolVersion}: subscribers get retained + live messages`, async () => {
    await withBroker(async (broker, port) => {
      broker.publish('homeassistant/status', 'online', { retain: true });
      const client = await connect(port, { protocolVersion, username: 'xsense', password: 'secret' });
      const got = [];
      client.on('message', (topic, payload) => got.push(`${topic}=${payload}`));
      await client.subscribeAsync('homeassistant/status', { qos: 1 });
      await new Promise((r) => setTimeout(r, 50));
      broker.publish('homeassistant/status', 'offline');
      await new Promise((r) => setTimeout(r, 50));
      await client.unsubscribeAsync('homeassistant/status');
      broker.publish('homeassistant/status', 'ignored');
      await new Promise((r) => setTimeout(r, 50));
      await client.endAsync();
      assert.deepStrictEqual(got, ['homeassistant/status=online', 'homeassistant/status=offline']);
    });
  });
}

test('keeps connection alive with pings and tracks clients', async () => {
  await withBroker(async (broker, port) => {
    const client = await connect(port, { username: 'xsense', password: 'secret', clientId: 'pinger', keepalive: 1 });
    await new Promise((r) => setTimeout(r, 2500));
    assert.ok(client.connected, 'still connected after keep-alive period');
    assert.deepStrictEqual(broker.clients.map((c) => c.clientId), ['pinger']);
    const gone = new Promise((resolve) => broker.once('clientGone', resolve));
    await client.endAsync();
    const info = await gone;
    assert.strictEqual(info.clientId, 'pinger');
    assert.strictEqual(broker.clients.length, 0);
  });
});

test('handles packets split across TCP chunks and large payloads', async () => {
  await withBroker(async (broker, port) => {
    const big = 'x'.repeat(100000);
    const received = new Promise((resolve) => broker.on('message', (t, p) => resolve(p.toString())));
    const client = await connect(port, { username: 'xsense', password: 'secret' });
    await client.publishAsync('big', big, { qos: 1 });
    assert.strictEqual((await received).length, big.length);
    await client.endAsync();
  });
});

test('reports port in use', async () => {
  await withBroker(async (broker, port) => {
    const other = new MqttBroker({ port, host: '127.0.0.1' });
    await assert.rejects(other.start(), (err) => err.code === 'EADDRINUSE');
  });
});

test('publishes the last will when a client drops without DISCONNECT', async () => {
  await withBroker(async (broker, port) => {
    const client = await connect(port, {
      username: 'xsense',
      password: 'secret',
      clientId: 'station',
      will: { topic: 'xsense/sbs50/X/availability', payload: Buffer.from('offline'), retain: true, qos: 1 },
    });
    const will = new Promise((resolve) => broker.on('message', (t, p, meta) => {
      if (t === 'xsense/sbs50/X/availability') resolve({ payload: p.toString(), ...meta });
    }));
    client.stream.destroy(); // simulate power loss
    const msg = await will;
    assert.deepStrictEqual(msg, { payload: 'offline', retain: true, clientId: 'station' });
    client.end(true);
  });
});

test('no last will on clean disconnect', async () => {
  await withBroker(async (broker, port) => {
    const client = await connect(port, {
      username: 'xsense', password: 'secret', will: { topic: 'w', payload: Buffer.from('x') },
    });
    let got = false;
    broker.on('message', (t) => { if (t === 'w') got = true; });
    await client.endAsync();
    await new Promise((r) => setTimeout(r, 100));
    assert.strictEqual(got, false);
  });
});

test('emits subscribe events', async () => {
  await withBroker(async (broker, port) => {
    const subs = new Promise((resolve) => broker.once('subscribe', resolve));
    const client = await connect(port, { username: 'xsense', password: 'secret', clientId: 'sub' });
    await client.subscribeAsync(['xsense/sbs50/X/station/cmd', 'xsense/sbs50/X/device/+/cmd']);
    assert.deepStrictEqual(await subs, { clientId: 'sub', filters: ['xsense/sbs50/X/station/cmd', 'xsense/sbs50/X/device/+/cmd'] });
    await client.endAsync();
  });
});

test('waitForSubscriber resolves when a client subscribes, false on timeout', async () => {
  await withBroker(async (broker, port) => {
    assert.strictEqual(await broker.waitForSubscriber('x/cmd', 50), false);
    const client = await connect(port, { username: 'xsense', password: 'secret' });
    const waiting = broker.waitForSubscriber('x/device/3/cmd', 2000);
    setTimeout(() => client.subscribe('x/device/+/cmd'), 100);
    assert.strictEqual(await waiting, true);
    assert.strictEqual(broker.hasSubscriber('x/device/3/cmd'), true);
    await client.endAsync();
  });
});
