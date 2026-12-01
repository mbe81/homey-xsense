'use strict';

const net = require('net');
const crypto = require('crypto');
const { EventEmitter } = require('events');

/**
 * Minimal, dependency-free MQTT broker (MQTT 3.1, 3.1.1 and 5.0).
 *
 * Built for a single purpose: receive Home Assistant discovery/state messages
 * from an X-Sense base station on the local network. It supports what a
 * typical publisher needs:
 *   CONNECT (with username/password), PUBLISH (QoS 0/1/2), SUBSCRIBE,
 *   UNSUBSCRIBE, PINGREQ, DISCONNECT, retained messages and keep-alive.
 * Outgoing messages to subscribers are always sent with QoS 0.
 * Will (last will) messages are published when a client disappears without
 * a DISCONNECT. Persistent sessions are not supported.
 *
 * Events:
 *   'message'      (topic, payload: Buffer, { retain, clientId })
 *   'client'       ({ clientId, address, connectedAt })        — connected
 *   'clientGone'   ({ clientId, address, reason })              — disconnected
 *   'subscribe'    ({ clientId, filters })
 *   'authFailed'   ({ clientId, address, username })
 *   'error'        (Error)                                      — server error
 */

const MAX_PACKET_SIZE = 256 * 1024;
const CONNECT_TIMEOUT_MS = 10000;

const TYPE = {
  CONNECT: 1,
  CONNACK: 2,
  PUBLISH: 3,
  PUBACK: 4,
  PUBREC: 5,
  PUBREL: 6,
  PUBCOMP: 7,
  SUBSCRIBE: 8,
  SUBACK: 9,
  UNSUBSCRIBE: 10,
  UNSUBACK: 11,
  PINGREQ: 12,
  PINGRESP: 13,
  DISCONNECT: 14,
};

// ---------------------------------------------------------------------------
// Encoding helpers
// ---------------------------------------------------------------------------

function encodeVarint(n) {
  const bytes = [];
  do {
    let byte = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) byte |= 0x80;
    bytes.push(byte);
  } while (n > 0);
  return Buffer.from(bytes);
}

function encodeString(str) {
  const buf = Buffer.from(str, 'utf8');
  const len = Buffer.alloc(2);
  len.writeUInt16BE(buf.length, 0);
  return Buffer.concat([len, buf]);
}

function packet(firstByte, body) {
  return Buffer.concat([Buffer.from([firstByte]), encodeVarint(body.length), body]);
}

function u16(n) {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n, 0);
  return b;
}

/** MQTT topic filter matching with + and # wildcards. */
function topicMatches(filter, topic) {
  if (filter === topic) return true;
  const f = filter.split('/');
  const t = topic.split('/');
  // Topics starting with $ are not matched by wildcards at the first level.
  if (topic.startsWith('$') && (f[0] === '#' || f[0] === '+')) return false;
  for (let i = 0; i < f.length; i++) {
    if (f[i] === '#') return true;
    if (i >= t.length) return false;
    if (f[i] !== '+' && f[i] !== t[i]) return false;
  }
  return f.length === t.length;
}

function safeEqual(a, b) {
  const ab = Buffer.from(String(a ?? ''), 'utf8');
  const bb = Buffer.from(String(b ?? ''), 'utf8');
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

// ---------------------------------------------------------------------------
// Reader for packet bodies
// ---------------------------------------------------------------------------

class Reader {
  constructor(buf) {
    this.buf = buf;
    this.pos = 0;
  }

  remaining() {
    return this.buf.length - this.pos;
  }

  byte() {
    if (this.pos + 1 > this.buf.length) throw new Error('Malformed packet');
    return this.buf[this.pos++];
  }

  u16() {
    if (this.pos + 2 > this.buf.length) throw new Error('Malformed packet');
    const v = this.buf.readUInt16BE(this.pos);
    this.pos += 2;
    return v;
  }

  bytes(n) {
    if (this.pos + n > this.buf.length) throw new Error('Malformed packet');
    const v = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return v;
  }

  binary() {
    return this.bytes(this.u16());
  }

  string() {
    return this.binary().toString('utf8');
  }

  varint() {
    let mult = 1;
    let value = 0;
    for (let i = 0; i < 4; i++) {
      const b = this.byte();
      value += (b & 0x7f) * mult;
      if ((b & 0x80) === 0) return value;
      mult *= 128;
    }
    throw new Error('Malformed variable byte integer');
  }

  /** Skip MQTT 5 properties block. */
  skipProperties() {
    const len = this.varint();
    this.bytes(len);
  }

  rest() {
    const v = this.buf.subarray(this.pos);
    this.pos = this.buf.length;
    return v;
  }
}

// ---------------------------------------------------------------------------
// Client connection
// ---------------------------------------------------------------------------

class Connection {
  constructor(broker, socket) {
    this.broker = broker;
    this.socket = socket;
    this.address = socket.remoteAddress;
    this.buffer = Buffer.alloc(0);
    this.connected = false;
    this.clientId = null;
    this.protocolLevel = 4;
    this.keepAlive = 0;
    this.subscriptions = new Map(); // filter -> qos
    this.keepAliveTimer = null;
    this.closed = false;
    this.will = null;

    this.connectTimer = setTimeout(() => this.close('connect timeout'), CONNECT_TIMEOUT_MS);

    socket.setNoDelay(true);
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('error', () => this.close('socket error'));
    socket.on('close', () => this.close('socket closed'));
  }

  get isV5() {
    return this.protocolLevel === 5;
  }

  _onData(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    this._resetKeepAlive();

    while (this.buffer.length >= 2 && !this.closed) {
      // Decode remaining length
      let mult = 1;
      let length = 0;
      let i = 1;
      let complete = false;
      for (; i < 5 && i < this.buffer.length; i++) {
        const b = this.buffer[i];
        length += (b & 0x7f) * mult;
        mult *= 128;
        if ((b & 0x80) === 0) {
          complete = true;
          break;
        }
      }
      if (!complete) {
        if (i >= 5) return this.close('malformed length');
        return; // need more bytes
      }
      if (length > MAX_PACKET_SIZE) return this.close('packet too large');

      const headerLen = i + 1;
      if (this.buffer.length < headerLen + length) return; // need more bytes

      const first = this.buffer[0];
      const body = this.buffer.subarray(headerLen, headerLen + length);
      this.buffer = this.buffer.subarray(headerLen + length);

      try {
        this._handle(first >> 4, first & 0x0f, body);
      } catch (err) {
        this.close(`protocol error: ${err.message}`);
      }
    }
  }

  _handle(type, flags, body) {
    if (!this.connected && type !== TYPE.CONNECT) {
      this.close('packet before CONNECT');
      return;
    }

    switch (type) {
      case TYPE.CONNECT:
        return this._onConnect(body);
      case TYPE.PUBLISH:
        return this._onPublish(flags, body);
      case TYPE.PUBREL: {
        const id = new Reader(body).u16();
        return this._send(packet(0x70, u16(id)));
      }
      case TYPE.SUBSCRIBE:
        return this._onSubscribe(body);
      case TYPE.UNSUBSCRIBE:
        return this._onUnsubscribe(body);
      case TYPE.PINGREQ:
        return this._send(Buffer.from([0xd0, 0x00]));
      case TYPE.DISCONNECT:
        this.will = null; // clean disconnect: discard the will
        return this.close('client disconnect');
      case TYPE.PUBACK:
      case TYPE.PUBREC:
      case TYPE.PUBCOMP:
        return undefined; // we only send QoS 0, ignore
      default:
        return this.close(`unsupported packet type ${type}`);
    }
  }

  _onConnect(body) {
    if (this.connected) {
      this.close('second CONNECT');
      return;
    }
    const r = new Reader(body);
    const protocolName = r.string();
    const level = r.byte();
    if (!['MQTT', 'MQIsdp'].includes(protocolName) || ![3, 4, 5].includes(level)) {
      // 0x01 = unacceptable protocol version
      this._send(packet(0x20, Buffer.from([0x00, 0x01])));
      this.close(`unsupported protocol ${protocolName} v${level}`);
      return;
    }
    this.protocolLevel = level;

    const flags = r.byte();
    this.keepAlive = r.u16();
    if (this.isV5) r.skipProperties();

    this.clientId = r.string() || `anon-${crypto.randomBytes(4).toString('hex')}`;
    if (flags & 0x04) {
      // Will flag: remember the will message, published on unexpected disconnect
      if (this.isV5) r.skipProperties();
      const topic = r.string();
      const payload = Buffer.from(r.binary());
      this.will = { topic, payload, retain: (flags & 0x20) !== 0 };
    }
    const username = flags & 0x80 ? r.string() : undefined;
    const password = flags & 0x40 ? r.binary().toString('utf8') : undefined;

    clearTimeout(this.connectTimer);

    if (!this.broker._authenticate(username, password)) {
      // v3: 0x04 bad username/password, v5: 0x86
      const rc = this.isV5 ? Buffer.from([0x00, 0x86, 0x00]) : Buffer.from([0x00, 0x04]);
      this._send(packet(0x20, rc));
      this.broker.emit('authFailed', { clientId: this.clientId, address: this.address, username });
      this.close('authentication failed');
      return;
    }

    // Take over an existing session with the same client id
    const existing = this.broker.connections.get(this.clientId);
    if (existing && existing !== this) existing.close('session taken over');

    this.connected = true;
    this.connectedAt = new Date();
    this.broker.connections.set(this.clientId, this);

    const ack = this.isV5 ? Buffer.from([0x00, 0x00, 0x00]) : Buffer.from([0x00, 0x00]);
    this._send(packet(0x20, ack));
    this._resetKeepAlive();

    this.broker.emit('client', {
      clientId: this.clientId,
      address: this.address,
      connectedAt: this.connectedAt,
    });
  }

  _onPublish(flags, body) {
    const qos = (flags >> 1) & 0x03;
    const retain = (flags & 0x01) === 1;
    const r = new Reader(body);
    const topic = r.string();
    const packetId = qos > 0 ? r.u16() : null;
    if (this.isV5) r.skipProperties();
    const payload = Buffer.from(r.rest()); // copy: the receive buffer is reused

    if (qos === 1) this._send(packet(0x40, u16(packetId)));
    else if (qos === 2) this._send(packet(0x50, u16(packetId)));

    this.broker._route(topic, payload, retain, this.clientId);
  }

  _onSubscribe(body) {
    const r = new Reader(body);
    const packetId = r.u16();
    if (this.isV5) r.skipProperties();
    const granted = [];
    const newFilters = [];
    while (r.remaining() > 0) {
      const filter = r.string();
      r.byte(); // requested options / qos
      this.subscriptions.set(filter, 0);
      newFilters.push(filter);
      granted.push(0x00); // granted QoS 0
    }
    const parts = [u16(packetId)];
    if (this.isV5) parts.push(Buffer.from([0x00]));
    parts.push(Buffer.from(granted));
    this._send(packet(0x90, Buffer.concat(parts)));

    this.broker.emit('subscribe', { clientId: this.clientId, filters: newFilters });

    // Deliver retained messages for the new subscriptions
    for (const [topic, payload] of this.broker.retained) {
      if (newFilters.some((f) => topicMatches(f, topic))) {
        this.deliver(topic, payload, true);
      }
    }
  }

  _onUnsubscribe(body) {
    const r = new Reader(body);
    const packetId = r.u16();
    if (this.isV5) r.skipProperties();
    const codes = [];
    while (r.remaining() > 0) {
      this.subscriptions.delete(r.string());
      codes.push(0x00);
    }
    const parts = [u16(packetId)];
    if (this.isV5) parts.push(Buffer.from([0x00]), Buffer.from(codes));
    this._send(packet(0xb0, Buffer.concat(parts)));
  }

  deliver(topic, payload, retain) {
    const parts = [encodeString(topic)];
    if (this.isV5) parts.push(Buffer.from([0x00])); // no properties
    parts.push(payload);
    this._send(packet(0x30 | (retain ? 1 : 0), Buffer.concat(parts)));
  }

  wantsTopic(topic) {
    for (const filter of this.subscriptions.keys()) {
      if (topicMatches(filter, topic)) return true;
    }
    return false;
  }

  _send(buf) {
    if (!this.closed && this.socket.writable) this.socket.write(buf);
  }

  _resetKeepAlive() {
    if (!this.connected || !this.keepAlive) return;
    clearTimeout(this.keepAliveTimer);
    this.keepAliveTimer = setTimeout(
      () => this.close('keep-alive timeout'),
      this.keepAlive * 1500,
    );
  }

  close(reason) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.connectTimer);
    clearTimeout(this.keepAliveTimer);
    this.socket.destroy();
    if (this.connected && this.broker.connections.get(this.clientId) === this) {
      this.broker.connections.delete(this.clientId);
    }
    if (this.connected) {
      this.broker.emit('clientGone', { clientId: this.clientId, address: this.address, reason });
      if (this.will && reason !== 'session taken over') {
        this.broker._route(this.will.topic, this.will.payload, this.will.retain, this.clientId);
      }
    }
    this.broker.sockets.delete(this);
  }
}

// ---------------------------------------------------------------------------
// Broker
// ---------------------------------------------------------------------------

class MqttBroker extends EventEmitter {
  /**
   * @param {object} options
   * @param {number} options.port
   * @param {string} [options.host]       bind address, default all interfaces
   * @param {string} [options.username]   required username (empty = no auth)
   * @param {string} [options.password]
   * @param {number} [options.maxRetained] cap on retained topics
   */
  constructor({ port = 1883, host, username = '', password = '', maxRetained = 1000 } = {}) {
    super();
    this.port = port;
    this.host = host;
    this.username = username;
    this.password = password;
    this.maxRetained = maxRetained;
    this.connections = new Map(); // clientId -> Connection (authenticated)
    this.sockets = new Set(); // all sockets incl. unauthenticated
    this.retained = new Map(); // topic -> Buffer
    this.server = null;
  }

  start() {
    return new Promise((resolve, reject) => {
      const server = net.createServer((socket) => {
        this.sockets.add(new Connection(this, socket));
      });
      const onError = (err) => {
        server.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        server.on('error', (err) => this.emit('error', err));
        this.server = server;
        resolve(server.address().port);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.port, this.host);
    });
  }

  stop() {
    for (const conn of [...this.sockets]) conn.close('broker stopping');
    if (!this.server) return Promise.resolve();
    const server = this.server;
    this.server = null;
    return new Promise((resolve) => server.close(() => resolve()));
  }

  get listening() {
    return !!this.server;
  }

  /** Is any connected client subscribed to this topic? */
  hasSubscriber(topic) {
    for (const conn of this.connections.values()) {
      if (conn.wantsTopic(topic)) return true;
    }
    return false;
  }

  /**
   * Resolve true as soon as a client is subscribed to the topic, or false
   * after the timeout. Useful right after a client (re)connects: the SBS50
   * subscribes to its command topics ~40 seconds after connecting.
   */
  waitForSubscriber(topic, timeoutMs) {
    if (this.hasSubscriber(topic)) return Promise.resolve(true);
    return new Promise((resolve) => {
      const onSubscribe = () => {
        if (!this.hasSubscriber(topic)) return;
        clearTimeout(timer);
        this.removeListener('subscribe', onSubscribe);
        resolve(true);
      };
      const timer = setTimeout(() => {
        this.removeListener('subscribe', onSubscribe);
        resolve(false);
      }, timeoutMs);
      this.on('subscribe', onSubscribe);
    });
  }

  get clients() {
    return [...this.connections.values()].map((c) => ({
      clientId: c.clientId,
      address: c.address,
      connectedAt: c.connectedAt,
      protocolLevel: c.protocolLevel,
      subscriptions: [...c.subscriptions.keys()],
    }));
  }

  /** Publish a message from the broker itself. */
  publish(topic, payload, { retain = false } = {}) {
    this._route(topic, Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload)), retain, null);
  }

  _authenticate(username, password) {
    if (!this.username && !this.password) return true;
    return safeEqual(username, this.username) && safeEqual(password, this.password);
  }

  _route(topic, payload, retain, clientId) {
    if (retain) {
      if (payload.length === 0) {
        this.retained.delete(topic);
      } else {
        this.retained.delete(topic); // re-insert to keep insertion order = recency
        this.retained.set(topic, payload);
        if (this.retained.size > this.maxRetained) {
          this.retained.delete(this.retained.keys().next().value);
        }
      }
    }

    for (const conn of this.connections.values()) {
      if (conn.clientId !== clientId && conn.wantsTopic(topic)) {
        conn.deliver(topic, payload, false);
      }
    }

    this.emit('message', topic, payload, { retain, clientId });
  }
}

module.exports = MqttBroker;
module.exports.topicMatches = topicMatches;
