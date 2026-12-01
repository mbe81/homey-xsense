#!/usr/bin/env node
'use strict';

/**
 * Run the app's MQTT broker + discovery on your computer, without Homey.
 * Point the X-Sense app ("Connect to Home Assistant") at this computer's IP.
 *
 *   node scripts/dev-broker.js <password>
 *   PORT=1883 XSENSE_USER=xsense XSENSE_PASS=<password> node scripts/dev-broker.js
 *
 * A password is required: pass it as the first argument or in XSENSE_PASS.
 *
 * Every message is printed and appended to xsense-capture.log.
 * Type commands while it runs:
 *   test <nr>            run self test on detector <nr> (e.g. "test 3")
 *   mute <nr>            mute detector <nr>
 *   drill start [smoke|co]  /  drill stop
 *   status               show devices and their values
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const MqttBroker = require('../lib/MqttBroker');
const HaDiscovery = require('../lib/HaDiscovery');
const { buildCommand } = require('../lib/commands');

const port = Number(process.env.PORT) || 1883;
const username = process.env.XSENSE_USER || 'xsense';
const password = process.argv[2] || process.env.XSENSE_PASS;
if (!password) {
  console.error('Usage: node scripts/dev-broker.js <password>  (or set XSENSE_PASS)');
  process.exit(1);
}
const logFile = path.join(process.cwd(), 'xsense-capture.log');

const ips = Object.values(os.networkInterfaces()).flat()
  .filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);

const broker = new MqttBroker({ port, username, password });
const discovery = new HaDiscovery();
const ts = () => new Date().toISOString();
const log = (line) => {
  console.log(line);
  fs.appendFileSync(logFile, `${line}\n`);
};

broker.on('client', (c) => log(`${ts()} CONNECT ${c.clientId} from ${c.address} (MQTT level ${broker.connections.get(c.clientId)?.protocolLevel})`));
broker.on('clientGone', (c) => log(`${ts()} DISCONNECT ${c.clientId} (${c.reason})`));
broker.on('authFailed', (c) => log(`${ts()} AUTH FAILED client=${c.clientId} user=${c.username}`));
broker.on('subscribe', (s) => log(`${ts()} SUBSCRIBE ${s.clientId} ${s.filters.join(' ')}`));
broker.on('message', (topic, payload, meta) => {
  if (meta.clientId === null) return;
  log(`${ts()} ${meta.retain ? '[R] ' : ''}${topic} ${payload.toString('utf8').replace(/\s*\n\s*/g, ' ')}`);
  discovery.handleMessage(topic, payload);
});

discovery.on('device', (d) => log(`${ts()} >> device ${d.id} model=${d.model} caps=${discovery.capabilitiesFor(d.id).join(',')} cmds=${Object.keys(discovery.commandsFor(d.id)).join(',')}`));
discovery.on('state', (id, e, v) => log(`${ts()} >> ${id} ${e.capability} = ${v}`));
discovery.on('availability', (t, v) => log(`${ts()} >> availability ${t} = ${v}`));
discovery.on('warning', (w) => log(`${ts()} !! ${w}`));

async function send(deviceId, name, params) {
  const cmd = discovery.commandsFor(deviceId)[name];
  if (!cmd) return console.log(`No "${name}" command known for ${deviceId}`);
  if (!broker.hasSubscriber(cmd.topic)) {
    console.log(`Base station is not subscribed to ${cmd.topic} yet, waiting up to 60 s...`);
    if (!(await broker.waitForSubscriber(cmd.topic, 60000))) {
      return log(`${ts()} NOT SENT ${name}: base station did not subscribe to ${cmd.topic}`);
    }
  }
  const payload = buildCommand(cmd.cmd, params);
  log(`${ts()} SEND ${cmd.topic} ${payload}`);
  broker.publish(cmd.topic, payload);
  return undefined;
}

function findDevice(nr) {
  const suffix = `_${String(nr).padStart(8, '0')}`;
  return [...discovery.devices.keys()].find((id) => id.endsWith(suffix));
}

const station = () => [...discovery.devices.keys()].find((id) => HaDiscovery.isStation(id));

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const [what, arg, arg2] = line.trim().split(/\s+/);
  if (what === 'test' || what === 'mute') {
    const id = findDevice(arg);
    if (!id) return console.log(`Unknown detector ${arg}`);
    return send(id, what === 'test' ? 'self_test' : 'mute', {});
  }
  if (what === 'drill') {
    const id = station();
    if (!id) return console.log('No base station discovered yet');
    if (arg === 'start') return send(id, 'fire_drill', { action: 'start', alarmType: arg2 || 'smoke' });
    if (arg === 'stop') return send(id, 'fire_drill', { action: 'stop' });
  }
  if (what === 'status') {
    for (const d of discovery.devices.values()) {
      const vals = discovery.valuesFor(d.id).map(({ entity, value }) => `${entity.capability}=${value}`).join(' ');
      console.log(`${d.id} ${d.model || ''} station=${discovery.stationOnline(d.id)} ${vals}`);
    }
    console.log('clients:', JSON.stringify(broker.clients));
    return undefined;
  }
  if (what) console.log('Commands: test <nr> | mute <nr> | drill start [smoke|co] | drill stop | status');
  return undefined;
});

broker.publish('homeassistant/status', 'online', { retain: true });
broker.start().then(() => {
  console.log(`MQTT broker listening on port ${port}`);
  console.log(`Enter in the X-Sense app: address ${ips.join(' or ')}, port ${port}, user "${username}", password "${password}"`);
  console.log(`Logging to ${logFile}`);
  console.log('Commands: test <nr> | mute <nr> | drill start [smoke|co] | drill stop | status\n');
}).catch((err) => {
  console.error(`Failed to start: ${err.message}`);
  process.exit(1);
});

setInterval(() => {
  const m = process.memoryUsage();
  log(`${ts()} memory rss=${(m.rss / 1048576).toFixed(1)}MB heap=${(m.heapUsed / 1048576).toFixed(1)}MB clients=${broker.clients.length} devices=${discovery.devices.size}`);
}, 60000);
