'use strict';

const crypto = require('crypto');
const Homey = require('homey');
const MqttBroker = require('./lib/MqttBroker');
const HaDiscovery = require('./lib/HaDiscovery');
const { buildCommand } = require('./lib/commands');
const CommandTracker = require('./lib/CommandTracker');

const DEFAULT_PORT = 1883;
const DEFAULT_USERNAME = 'xsense';
const DISCOVERY_PREFIX = 'homeassistant';
const RECENT_LIMIT = 50;
const PERSIST_DELAY_MS = 5000;
const COMMAND_WAIT_MS = 60000;
const COMMAND_RESULT_MS = 10000;
const RETRY_MIN_MS = 15000;
const RETRY_MAX_MS = 5 * 60000;
const UPDATE_ROUND_MS = 60000; // the SBS50 needs ~40 s to announce everything
const AUTO_PORT_FIRST = 1884; // free ports tried when 1883 is taken on first setup
const AUTO_PORT_LAST = 1899;
const AUTH_FAILURE_RECENT_MS = 3 * 60000;

// No look-alike characters (0/O, 1/l/I) so the password is easy to type.
const PASSWORD_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';

function generatePassword(length = 12) {
  let out = '';
  while (out.length < length) {
    const byte = crypto.randomBytes(1)[0];
    // Rejection sampling keeps every character equally likely.
    if (byte < 256 - (256 % PASSWORD_ALPHABET.length)) out += PASSWORD_ALPHABET[byte % PASSWORD_ALPHABET.length];
  }
  return out;
}

class XSenseLocalApp extends Homey.App {
  async onInit() {
    this.recent = []; // ring buffer of recent messages for the settings page
    this.lastError = null;
    this.broker = null;
    this.brokerOp = Promise.resolve(); // serializes broker start/stop
    this.commands = new CommandTracker({ timeoutMs: COMMAND_RESULT_MS });
    this.startAttempts = 0;
    this.nextRetryAt = null;

    this._ensureDefaultSettings();

    this.discovery = new HaDiscovery({ prefix: DISCOVERY_PREFIX });
    this.discovery.setMaxListeners(100); // one listener per paired device
    this.discovery.on('warning', (msg) => this.log('[discovery]', msg)); // unexpected data: always log
    this.discovery.on('device', (device) => {
      this.debug(`Discovered ${device.model || 'device'} ${device.id} (${this.discovery.capabilitiesFor(device.id).join(', ')})`);
      this._schedulePersist();
    });

    // Restore entities discovered in earlier runs, so devices work before the
    // base station republishes its discovery configs.
    this.discovery.importConfigs(this.homey.settings.get('entities'));

    this.homey.settings.on('set', (key) => {
      if (!['port', 'username', 'password'].includes(key)) return;
      // Port saved by the automatic fallback: the broker already runs on it.
      if (key === 'port' && this.broker && this.broker.port === Number(this.homey.settings.get('port'))) return;
      if (key === 'port') this.autoPortFrom = null;
      this.startAttempts = 0;
      this._scheduleRestart(500); // settings are often saved in quick succession
    });

    this._registerFlowCards();
    await this._restartBroker();
  }

  /** Verbose logging, only when "Debug logging" is enabled in the app settings. */
  debug(...args) {
    if (this.homey.settings.get('debug')) this.log('[debug]', ...args);
  }

  /** Flow cards (filtered by capability, so each lists only matching devices). */
  _registerFlowCards() {
    const flow = this.homey.flow;
    flow.getActionCard('self_test').registerRunListener(({ device }) => device.selfTest());
    flow.getActionCard('mute').registerRunListener(({ device }) => device.mute());
    flow.getConditionCard('is_muted')
      .registerRunListener(({ device }) => device.getCapabilityValue('xsense_muted') === true);
    flow.getActionCard('fire_drill_start')
      .registerRunListener(({ device, tone, duration }) => device.startFireDrill(tone, duration));
    flow.getActionCard('fire_drill_stop').registerRunListener(({ device }) => device.stopFireDrill());
  }

  async onUninit() {
    this.stopping = true;
    clearTimeout(this.persistTimer);
    clearTimeout(this.restartTimer);
    this.commands.cancelAll();
    this._persist();
    await this.brokerOp;
    if (this.broker) await this.broker.stop();
  }

  _ensureDefaultSettings() {
    const s = this.homey.settings;
    if (!s.get('port')) s.set('port', DEFAULT_PORT);
    if (!s.get('username')) s.set('username', DEFAULT_USERNAME);
    if (!s.get('password')) {
      // Generate a password the user copies into the X-Sense app.
      s.set('password', generatePassword());
    }
  }

  _createBroker(port) {
    const s = this.homey.settings;
    const broker = new MqttBroker({
      port,
      username: s.get('username'),
      password: s.get('password'),
    });

    // Home Assistant "birth" message: integrations that follow the HA
    // convention republish their discovery configs when they see this.
    broker.publish(`${DISCOVERY_PREFIX}/status`, 'online', { retain: true });

    broker.on('message', (topic, payload, meta) => this._onMessage(topic, payload, meta));
    broker.on('client', (c) => {
      this.lastClientConnect = Date.now();
      this.lastAuthFailure = null;
      if (!this.homey.settings.get('stationSeen')) this.homey.settings.set('stationSeen', true);
      this.log(`Client connected: ${c.clientId} from ${c.address}`);
    });
    broker.on('subscribe', (sub) => this.debug(`Client ${sub.clientId} subscribed to ${sub.filters.join(', ')}`));
    broker.on('clientGone', (c) => this.log(`Client disconnected: ${c.clientId} (${c.reason})`));
    broker.on('authFailed', (c) => {
      this.lastAuthFailure = { at: Date.now(), clientId: c.clientId, username: c.username ?? '' };
      this.log(`Login rejected for client "${c.clientId}" from ${c.address} (username "${c.username ?? ''}")`);
    });
    broker.on('error', (err) => {
      // Server error after it was listening: start again after a short delay.
      this.lastError = err.message;
      this.error('Broker error:', err);
      this._scheduleRestart(XSenseLocalApp.RETRY_MIN_MS);
    });
    return broker;
  }

  /**
   * Has a base station ever been set up? Until then nothing depends on the
   * port, so a busy port can be replaced automatically.
   */
  _stationSeen() {
    return !!this.homey.settings.get('stationSeen') || this.discovery.devices.size > 0;
  }

  async _startBroker() {
    const port = Number(this.homey.settings.get('port')) || DEFAULT_PORT;
    const candidates = [port];
    if (!this._stationSeen()) {
      const { AUTO_PORT_FIRST: first, AUTO_PORT_LAST: last } = XSenseLocalApp;
      for (let p = first; p <= last; p++) if (p !== port) candidates.push(p);
    }

    let lastErr = null;
    for (const candidate of candidates) {
      const broker = this._createBroker(candidate);
      try {
        await broker.start();
      } catch (err) {
        broker.removeAllListeners();
        lastErr = err;
        if (err.code !== 'EADDRINUSE') break; // only try other ports when the port is taken
        continue;
      }
      this.broker = broker;
      this.lastError = null;
      this.startAttempts = 0;
      this.nextRetryAt = null;
      if (candidate !== port) {
        // First-time setup and the port was taken: use the free one we found.
        this.log(`Port ${port} is in use, using port ${candidate} instead`);
        this.autoPortFrom = port;
        this.homey.settings.set('port', candidate); // listener sees the broker already runs on it
      }
      this.log(`MQTT broker listening on port ${candidate}`);
      return;
    }

    this.broker = null;
    this.lastError = lastErr && lastErr.code === 'EADDRINUSE'
      ? this.homey.__('errors.port_in_use', { port })
      : (lastErr ? lastErr.message : 'unknown error');
    // Keep trying: the port may become free (e.g. another app restarting).
    const delay = Math.min(XSenseLocalApp.RETRY_MAX_MS, XSenseLocalApp.RETRY_MIN_MS * 2 ** this.startAttempts);
    this.startAttempts += 1;
    this.nextRetryAt = Date.now() + delay;
    this.error(`Failed to start MQTT broker (retry in ${Math.round(delay / 1000)} s):`, lastErr && lastErr.message);
    this._scheduleRestart(delay);
  }

  /** (Re)start the broker after a delay; a newer request replaces an older one. */
  _scheduleRestart(delayMs) {
    if (this.stopping) return;
    clearTimeout(this.restartTimer);
    this.restartTimer = setTimeout(() => {
      this._restartBroker();
    }, delayMs);
  }

  /** Stop the running broker (if any) and start a new one, one at a time. */
  _restartBroker() {
    this.brokerOp = this.brokerOp.then(async () => {
      if (this.stopping) return;
      clearTimeout(this.restartTimer);
      if (this.broker) {
        const old = this.broker;
        this.broker = null;
        await old.stop();
      }
      await this._startBroker();
    }).catch((err) => this.error('Broker restart failed:', err)); // keep the chain usable
    return this.brokerOp;
  }

  /**
   * Ask the base station to send all discovery configs and states again.
   * The SBS50 subscribes to the Home Assistant birth topic and republishes
   * everything (~40 s for 7 detectors; the station itself comes last).
   */
  requestUpdate() {
    if (!this.broker) throw new Error(this.homey.__('errors.not_connected'));
    this.log('Requesting a full update from the base station');
    this.broker.publish(`${DISCOVERY_PREFIX}/status`, 'online', { retain: true });
    this.lastUpdateRequest = Date.now();
  }

  /** True while the base station is probably still announcing its devices. */
  _updating() {
    const since = Math.max(this.lastUpdateRequest || 0, this.lastClientConnect || 0);
    return Date.now() - since < UPDATE_ROUND_MS;
  }

  /** Change the broker port (used by the pairing screen). */
  setPort(port) {
    const n = Number(port);
    if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(this.homey.__('settings.invalid_port'));
    this.homey.settings.set('port', n); // triggers a restart via the settings listener
  }

  _onMessage(topic, payload, meta) {
    if (meta.clientId === null) return; // our own messages
    const text = payload.toString('utf8');
    this.recent.push({
      time: new Date().toISOString(),
      topic,
      payload: text.length > 500 ? `${text.slice(0, 500)}…` : text,
      retain: meta.retain,
    });
    if (this.recent.length > RECENT_LIMIT) this.recent.shift();

    if (CommandTracker.isResultTopic(topic)) {
      this.debug(`Command result on ${topic}: ${text}`);
      this.commands.handleResult(payload);
      return;
    }

    try {
      this.discovery.handleMessage(topic, payload);
    } catch (err) {
      this.error(`Failed to handle message on ${topic}:`, err);
    }
  }

  /**
   * Send a command to the base station, using the command topic it announced
   * for this device (e.g. self_test, mute, fire_drill).
   */
  async sendCommand(deviceId, name, params = {}) {
    const command = this.discovery.commandsFor(deviceId)[name];
    if (!command) throw new Error(this.homey.__('errors.no_command'));
    // The base station subscribes to its command topics ~40 s after
    // (re)connecting; wait for that instead of losing the command.
    const subscribed = this.broker && await this.broker.waitForSubscriber(command.topic, COMMAND_WAIT_MS);
    if (!subscribed) throw new Error(this.homey.__('errors.not_connected'));
    const payload = buildCommand(command.cmd, params);
    const { requestId } = JSON.parse(payload);
    const result = this.commands.wait(requestId);
    this.log(`Sending ${command.cmd} to ${deviceId}`);
    this.debug(`Command payload on ${command.topic}: ${payload}`);
    this.broker.publish(command.topic, payload);

    // The base station answers with accepted / rejected within a second.
    const r = await result;
    if (r.timedOut) {
      this.log(`No result for ${command.cmd} (${requestId}) within ${COMMAND_RESULT_MS / 1000} s`);
      return; // the command was delivered; older firmware may not report results
    }
    if (!r.ok) {
      this.log(`${command.cmd} for ${deviceId} rejected: ${r.reason || r.status}`);
      const known = `errors.reason_${r.reason}`;
      const text = this.homey.__(known);
      throw new Error(text && text !== known
        ? text
        : this.homey.__('errors.rejected', { reason: r.reason || r.status }));
    }
  }

  _schedulePersist() {
    clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => this._persist(), PERSIST_DELAY_MS);
  }

  _persist() {
    try {
      this.homey.settings.set('entities', this.discovery.exportConfigs());
    } catch (err) {
      this.error('Failed to persist entities:', err);
    }
  }

  /** Used by the settings page via api.js */
  async getStatus() {
    let address = null;
    try {
      address = (await this.homey.cloud.getLocalAddress()).split(':')[0];
    } catch (_) {
      // not available
    }
    const devices = [...this.discovery.devices.values()].map((d) => ({
      id: d.id,
      name: d.name,
      model: d.model,
      capabilities: this.discovery.capabilitiesFor(d.id),
      commands: Object.keys(this.discovery.commandsFor(d.id)),
      values: Object.fromEntries(
        this.discovery.valuesFor(d.id).map(({ entity, value }) => [entity.capability || entity.objectId, value]),
      ),
    }));
    return {
      listening: !!this.broker?.listening,
      address,
      port: Number(this.homey.settings.get('port')) || DEFAULT_PORT,
      username: this.homey.settings.get('username'),
      clients: this.broker ? this.broker.clients : [],
      devices,
      recent: [...this.recent].reverse(),
      lastError: this.lastError,
      retryAt: this.nextRetryAt ? new Date(this.nextRetryAt).toISOString() : null,
      updating: this._updating(),
      autoPortFrom: this.autoPortFrom || null,
      // The station tried to log in with the wrong username/password recently.
      authFailed: !!(this.lastAuthFailure && Date.now() - this.lastAuthFailure.at < AUTH_FAILURE_RECENT_MS
        && !(this.broker && this.broker.clients.length)),
    };
  }
}

// Retry and fallback-port settings (static so tests can shorten them).
XSenseLocalApp.RETRY_MIN_MS = RETRY_MIN_MS;
XSenseLocalApp.RETRY_MAX_MS = RETRY_MAX_MS;
XSenseLocalApp.AUTO_PORT_FIRST = AUTO_PORT_FIRST;
XSenseLocalApp.AUTO_PORT_LAST = AUTO_PORT_LAST;

module.exports = XSenseLocalApp;
