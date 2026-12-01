'use strict';

const { EventEmitter } = require('events');

/**
 * Home Assistant MQTT discovery parser, tuned for the X-Sense SBS50.
 *
 * Example topics sent by an SBS50 (firmware with "Connect to Home Assistant"):
 *   homeassistant/binary_sensor/SBS500A1B2C3D_00000003/SBS500A1B2C3D_00000003_smokealarm/config
 *   homeassistant/binary_sensor/SBS500A1B2C3D_00000003/SBS500A1B2C3D_00000003_smokealarm/state
 *   homeassistant/button/SBS500A1B2C3D_00000003/SBS500A1B2C3D_00000003_self_test/config
 *   homeassistant/siren/SBS500A1B2C3D/SBS500A1B2C3D_fire_drill/config
 *   xsense/sbs50/SBS500A1B2C3D/availability                (online/offline)
 *
 * Events:
 *   'device'       (device)                       — new device or entity discovered
 *   'state'        (deviceId, entity, value)      — parsed state for an entity
 *   'availability' (topic, payload)               — station availability changed
 *   'warning'      (message)
 */

// Home Assistant discovery abbreviations we care about
const ABBREVIATIONS = {
  stat_t: 'state_topic',
  cmd_t: 'command_topic',
  cmd_tpl: 'command_template',
  val_tpl: 'value_template',
  pl_on: 'payload_on',
  pl_off: 'payload_off',
  dev_cla: 'device_class',
  uniq_id: 'unique_id',
  unit_of_meas: 'unit_of_measurement',
  obj_id: 'object_id',
  dev: 'device',
  avty: 'availability',
  avty_t: 'availability_topic',
  ops: 'options',
};

const DEVICE_ABBREVIATIONS = {
  ids: 'identifiers',
  mf: 'manufacturer',
  mdl: 'model',
  sw: 'sw_version',
  hw: 'hw_version',
};

/**
 * Known X-Sense entity ids (the part after the device id), mapped to Homey
 * capabilities or pseudo capabilities handled by the devices:
 *   online             → device availability
 *   self_test_problem  → self test result (flow trigger)
 *   setting:*          → device setting
 */
const KNOWN_ENTITIES = {
  online: 'online',
  battery: 'alarm_battery',
  lifeend: 'alarm_xsense_end_of_life',
  smokealarm: 'alarm_smoke',
  coalarm: 'alarm_co',
  heatalarm: 'alarm_heat',
  smokefault: 'alarm_xsense_fault',
  cofault: 'alarm_xsense_fault',
  heatfault: 'alarm_xsense_fault',
  muted: 'xsense_muted',
  test_problem: 'self_test_problem',
  co_ppm: 'measure_co',
  wifi_rssi: 'measure_xsense_wifi_rssi',
  fire_drill: 'xsense_fire_drill',
  fire_drill_duration: 'setting:fire_drill_duration',
};

function expand(obj, map) {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) out[map[k] || k] = v;
  return out;
}

/**
 * Normalize a discovery config: expand abbreviations and the '~' base topic.
 */
function normalizeConfig(raw) {
  const cfg = expand(raw, ABBREVIATIONS);
  if (cfg.device) cfg.device = expand(cfg.device, DEVICE_ABBREVIATIONS);
  const base = cfg['~'];
  if (base) {
    for (const [k, v] of Object.entries(cfg)) {
      if (typeof v === 'string' && k.endsWith('_topic')) {
        if (v.startsWith('~')) cfg[k] = base + v.slice(1);
        else if (v.endsWith('~')) cfg[k] = v.slice(0, -1) + base;
      }
    }
  }
  return cfg;
}

/**
 * Evaluate the subset of Jinja templates used for simple JSON payloads:
 *   {{ value_json.status }}, {{ value_json['status'] }}, {{ value_json.a.b }},
 *   {{ value }}, optionally followed by filters like "| int" (ignored).
 * Returns the raw string payload when there is no template, and undefined
 * for templates it can't evaluate.
 */
function evaluateTemplate(template, payload) {
  if (!template) return payload;
  const inner = /^\s*\{\{\s*([^}|]+?)\s*(\|[^}]*)?\}\}\s*$/.exec(template);
  if (!inner) return undefined;
  const expr = inner[1].trim();
  if (expr === 'value') return payload;
  if (!expr.startsWith('value_json')) return undefined;

  let json;
  try {
    json = JSON.parse(payload);
  } catch (_) {
    return undefined;
  }

  const path = [];
  const re = /\.([A-Za-z0-9_]+)|\[\s*['"]([^'"]+)['"]\s*\]|\[\s*(\d+)\s*\]/g;
  let m;
  const rest = expr.slice('value_json'.length);
  while ((m = re.exec(rest)) !== null) path.push(m[1] ?? m[2] ?? Number(m[3]));

  let value = json;
  for (const key of path) {
    if (value == null) return undefined;
    value = value[key];
  }
  if (value == null) return undefined;
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

/**
 * Extract the state from a payload for an entity, including the special
 * templates the SBS50 uses.
 */
function extractRaw(entity, payload) {
  // Self test result, e.g. {"problem":false,"reason":"none","requestId":"ha-…",
  // "coFault":false,"lowPower":false,"lifeEnd":false}: keep the whole object.
  if (entity.capability === 'self_test_problem') return payload;
  // Siren without template: JSON payload {"state":"ON"|"OFF", ...}
  if (entity.component === 'siren' && !entity.valueTemplate) {
    try {
      const json = JSON.parse(payload);
      if (json && typeof json === 'object' && 'state' in json) return String(json.state);
    } catch (_) {
      // plain payload
    }
    return payload.trim();
  }
  return evaluateTemplate(entity.valueTemplate, payload);
}

/** The entity id without the device prefix, e.g. "smokealarm". */
function localIdFor(nodeId, objectId) {
  if (nodeId && objectId.startsWith(`${nodeId}_`)) return objectId.slice(nodeId.length + 1);
  return objectId;
}

/** Extract the command name from a command template ("cmd":"self_test"). */
function commandNameFor(cfg) {
  const m = /"cmd"\s*:\s*"([A-Za-z0-9_]+)"/.exec(cfg.command_template || '');
  return m ? m[1] : null;
}

/**
 * Map a discovered entity to a Homey capability.
 * Known X-Sense entity ids first, then generic Home Assistant device classes.
 */
function capabilityFor(entity) {
  if (entity.component === 'button' || entity.component === 'alarm_control_panel') return null;
  if (KNOWN_ENTITIES[entity.localId]) return KNOWN_ENTITIES[entity.localId];

  const id = (entity.localId || '').toLowerCase();
  const cls = (entity.deviceClass || '').toLowerCase();

  if (entity.component === 'binary_sensor') {
    if (cls === 'connectivity') return 'online';
    if (id.includes('fault')) return 'alarm_xsense_fault';
    if (cls === 'battery') return 'alarm_battery';
    if (cls === 'smoke') return 'alarm_smoke';
    if (cls === 'carbon_monoxide' || cls === 'gas') return 'alarm_co';
    if (cls === 'heat') return 'alarm_heat';
    if (cls === 'moisture' || id.includes('water') || id.includes('leak')) return 'alarm_water';
    if (cls === 'tamper') return 'alarm_tamper';
    if (cls === 'motion' || cls === 'occupancy') return 'alarm_motion';
    if (cls === 'door' || cls === 'opening' || cls === 'window') return 'alarm_contact';
    if (cls === 'problem') return 'alarm_xsense_fault';
    return null;
  }

  if (entity.component === 'sensor') {
    if (cls === 'temperature') return 'measure_temperature';
    if (cls === 'humidity') return 'measure_humidity';
    if (cls === 'battery') return 'measure_battery';
    if (cls === 'carbon_monoxide') return 'measure_co';
    if (cls === 'signal_strength') return 'measure_xsense_wifi_rssi';
    return null;
  }

  return null;
}

const SETTING_CAPABILITIES = (cap) => cap && cap.startsWith('setting:');

/**
 * Convert a raw value to the value for the capability.
 * Returns undefined when the value can't be interpreted.
 */
function convertValue(entity, raw) {
  if (raw === undefined || raw === null) return undefined;
  const cap = entity.capability;
  if (!cap) return undefined;
  if (SETTING_CAPABILITIES(cap)) return String(raw);

  if (cap === 'self_test_problem') {
    try {
      const json = JSON.parse(raw);
      if (!json || typeof json !== 'object' || !('problem' in json)) return undefined;
      const faults = Object.entries(json).filter(([k, v]) => /fault$/i.test(k) && v === true);
      return {
        passed: !json.problem,
        reason: json.reason != null ? String(json.reason) : '',
        requestId: json.requestId != null ? String(json.requestId) : null,
        lowBattery: json.lowPower === true,
        fault: faults.length > 0,
        endOfLife: json.lifeEnd === true,
      };
    } catch (_) {
      return undefined;
    }
  }

  if (entity.component === 'binary_sensor' || entity.component === 'siren') {
    const on = entity.payloadOn ?? 'ON';
    const off = entity.payloadOff ?? 'OFF';
    const v = String(raw).trim();
    if (v === String(on)) return true;
    if (v === String(off)) return false;
    // Lenient fallback for unexpected casing / common words
    const lower = v.toLowerCase();
    if (['on', 'true', '1', 'detected', 'alarm', 'low', 'online', 'fault', 'eol', 'xsense_muted'].includes(lower)) return true;
    if (['off', 'false', '0', 'cleared', 'normal', 'ok', 'offline'].includes(lower)) return false;
    return undefined;
  }

  const num = Number.parseFloat(raw);
  return Number.isFinite(num) ? num : undefined;
}

class HaDiscovery extends EventEmitter {
  constructor({ prefix = 'homeassistant', maxPendingStates = 500 } = {}) {
    super();
    this.prefix = prefix;
    this.maxPendingStates = maxPendingStates;
    this.devices = new Map(); // deviceId -> device
    this.entitiesByStateTopic = new Map(); // state topic -> [entity]
    this.pendingStates = new Map(); // state topic -> raw payload (state seen before its config)
    this.lastValues = new Map(); // entity key -> converted value
    this.availabilityTopics = new Set(); // plain online/offline topics (station LWT)
    this.availability = new Map(); // availability topic -> 'online' | 'offline'
  }

  /**
   * Handle an MQTT message. Returns true when the topic was recognized.
   * @param {string} topic
   * @param {Buffer|string} payloadBuf
   */
  handleMessage(topic, payloadBuf) {
    const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf.toString('utf8') : String(payloadBuf);
    let handled = false;

    if (this.availabilityTopics.has(topic) || /\/availability$/.test(topic)) {
      const value = payload.trim();
      const previous = this.availability.get(topic);
      this.availability.set(topic, value);
      if (previous !== value) this.emit('availability', topic, value);
      handled = true;
    }

    const stateEntities = this.entitiesByStateTopic.get(topic);
    if (stateEntities) {
      for (const entity of stateEntities) this._applyState(entity, payload);
      return true;
    }

    const parts = topic.split('/');
    if (parts[0] === this.prefix && parts[parts.length - 1] === 'config' && (parts.length === 4 || parts.length === 5)) {
      this._handleConfig(parts, payload);
      return true;
    }

    if (handled) return true;

    // State for a topic whose config we haven't seen yet: remember the latest.
    if (topic.endsWith('/state')) {
      this.pendingStates.delete(topic);
      this.pendingStates.set(topic, payload);
      if (this.pendingStates.size > this.maxPendingStates) {
        this.pendingStates.delete(this.pendingStates.keys().next().value);
      }
      return true;
    }
    return false;
  }

  _handleConfig(parts, payload) {
    const component = parts[1];
    const nodeId = parts.length === 5 ? parts[2] : null;
    const objectId = parts[parts.length - 2];

    if (!payload.trim()) {
      this._removeEntity(component, nodeId, objectId);
      return;
    }

    let raw;
    try {
      raw = JSON.parse(payload);
    } catch (err) {
      this.emit('warning', `Invalid discovery JSON on ${parts.join('/')}: ${err.message}`);
      return;
    }
    this.addEntityFromConfig(component, nodeId, objectId, raw);
  }

  /**
   * Register an entity from a (raw) discovery config. Also used to restore
   * persisted entities at startup.
   */
  addEntityFromConfig(component, nodeId, objectId, raw) {
    const cfg = normalizeConfig(raw);
    const dev = cfg.device || {};
    const identifiers = Array.isArray(dev.identifiers) ? dev.identifiers : [dev.identifiers].filter(Boolean);
    const deviceId = String(identifiers[0] || nodeId || objectId);

    // Station availability: availability entries without a value template
    const availability = Array.isArray(cfg.availability) ? cfg.availability : [];
    const plainAvailability = availability
      .filter((a) => a && a.topic && !a.value_template)
      .map((a) => a.topic);
    if (cfg.availability_topic) plainAvailability.push(cfg.availability_topic);
    for (const t of plainAvailability) this.availabilityTopics.add(t);

    const entity = {
      key: String(cfg.unique_id || `${component}/${nodeId || ''}/${objectId}`),
      component,
      nodeId,
      objectId,
      localId: localIdFor(nodeId, objectId),
      deviceId,
      name: cfg.name || objectId,
      deviceClass: cfg.device_class || null,
      stateTopic: cfg.state_topic || null,
      commandTopic: cfg.command_topic || null,
      command: commandNameFor(cfg),
      options: Array.isArray(cfg.options) ? cfg.options : null,
      valueTemplate: cfg.value_template || null,
      payloadOn: cfg.payload_on ?? null,
      payloadOff: cfg.payload_off ?? null,
      unit: cfg.unit_of_measurement || null,
      availabilityTopics: plainAvailability,
      raw,
    };
    entity.capability = capabilityFor(entity);

    let device = this.devices.get(deviceId);
    const isNewDevice = !device;
    if (!device) {
      device = { id: deviceId, entities: new Map(), availabilityTopics: new Set() };
      this.devices.set(deviceId, device);
    }
    device.name = dev.name || device.name || deviceId;
    device.model = dev.model || device.model || null;
    device.manufacturer = dev.manufacturer || device.manufacturer || null;
    device.swVersion = dev.sw_version || device.swVersion || null;
    for (const t of plainAvailability) device.availabilityTopics.add(t);

    const previous = device.entities.get(entity.key);
    if (previous) this._unindex(previous);
    const changed = !previous
      || previous.capability !== entity.capability
      || previous.commandTopic !== entity.commandTopic;
    device.entities.set(entity.key, entity);
    this._index(entity);

    if (isNewDevice || changed) this.emit('device', device);

    // Apply a state that arrived before the config
    if (entity.stateTopic && this.pendingStates.has(entity.stateTopic)) {
      const pending = this.pendingStates.get(entity.stateTopic);
      this.pendingStates.delete(entity.stateTopic);
      this._applyState(entity, pending);
    }
    return entity;
  }

  _index(entity) {
    if (!entity.stateTopic) return;
    const list = this.entitiesByStateTopic.get(entity.stateTopic) || [];
    list.push(entity);
    this.entitiesByStateTopic.set(entity.stateTopic, list);
  }

  _unindex(entity) {
    if (!entity.stateTopic) return;
    const list = (this.entitiesByStateTopic.get(entity.stateTopic) || []).filter((e) => e.key !== entity.key);
    if (list.length) this.entitiesByStateTopic.set(entity.stateTopic, list);
    else this.entitiesByStateTopic.delete(entity.stateTopic);
  }

  _removeEntity(component, nodeId, objectId) {
    for (const device of [...this.devices.values()]) {
      for (const [key, entity] of device.entities) {
        if (entity.component === component && entity.nodeId === nodeId && entity.objectId === objectId) {
          device.entities.delete(key);
          this._unindex(entity);
          this.lastValues.delete(key);
        }
      }
      if (device.entities.size === 0) this.devices.delete(device.id);
    }
  }

  _applyState(entity, payload) {
    const raw = extractRaw(entity, payload);
    entity.lastSeen = Date.now();
    if (!entity.capability) {
      this.emit('seen', entity.deviceId, entity);
      return;
    }
    const value = convertValue(entity, raw);
    if (value === undefined) {
      this.emit('warning', `Unrecognized value "${raw}" for ${entity.key} (payload: ${payload.slice(0, 200)})`);
      this.emit('seen', entity.deviceId, entity);
      return;
    }
    this.lastValues.set(entity.key, value);
    this.emit('state', entity.deviceId, entity, value);
  }

  /** True when the device id belongs to a base station (no "_<number>" suffix). */
  static isStation(deviceId) {
    return !/_\d+$/.test(deviceId);
  }

  /** Homey capabilities for a device (excluding pseudo capabilities). */
  capabilitiesFor(deviceId) {
    const device = this.devices.get(deviceId);
    if (!device) return [];
    const caps = new Set();
    for (const e of device.entities.values()) {
      const cap = e.capability;
      if (cap && cap !== 'online' && cap !== 'self_test_problem' && !SETTING_CAPABILITIES(cap)) caps.add(cap);
    }
    return [...caps];
  }

  /** Command entities for a device: { localId: { topic, cmd, options } } */
  commandsFor(deviceId) {
    const device = this.devices.get(deviceId);
    const out = {};
    if (!device) return out;
    for (const e of device.entities.values()) {
      if (e.commandTopic && e.command) {
        out[e.localId] = { topic: e.commandTopic, cmd: e.command, options: e.options };
      }
    }
    return out;
  }

  /**
   * Is the station this device belongs to online? null when unknown.
   * Only the station's main availability topic counts
   * (xsense/sbs50/<id>/availability); feature topics such as
   * .../fire_drill/availability only say that one feature is unavailable.
   */
  stationOnline(deviceId) {
    const device = this.devices.get(deviceId);
    if (!device) return null;
    const all = [...device.availabilityTopics];
    const main = all.filter((t) => /^xsense\/[^/]+\/[^/]+\/availability$/.test(t));
    let known = false;
    for (const t of (main.length ? main : all)) {
      const v = this.availability.get(t);
      if (v === 'offline') return false;
      if (v === 'online') known = true;
    }
    return known ? true : null;
  }

  /** Current known values for a device: [{ entity, value }] */
  valuesFor(deviceId) {
    const device = this.devices.get(deviceId);
    if (!device) return [];
    const out = [];
    for (const e of device.entities.values()) {
      if (this.lastValues.has(e.key)) out.push({ entity: e, value: this.lastValues.get(e.key) });
    }
    return out;
  }

  /** Serializable snapshot of all configs, for persistence. */
  exportConfigs() {
    const out = [];
    for (const device of this.devices.values()) {
      for (const e of device.entities.values()) {
        out.push({ component: e.component, nodeId: e.nodeId, objectId: e.objectId, config: e.raw });
      }
    }
    return out;
  }

  importConfigs(list) {
    for (const item of list || []) {
      try {
        this.addEntityFromConfig(item.component, item.nodeId, item.objectId, item.config);
      } catch (err) {
        this.emit('warning', `Failed to restore entity: ${err.message}`);
      }
    }
  }
}

module.exports = HaDiscovery;
module.exports.evaluateTemplate = evaluateTemplate;
module.exports.capabilityFor = capabilityFor;
module.exports.convertValue = convertValue;
module.exports.normalizeConfig = normalizeConfig;
