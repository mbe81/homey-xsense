'use strict';

/**
 * Tracks commands sent to the SBS50 and matches the results it publishes on
 * xsense/sbs50/<station>/device/<nr>/result (and .../station/result):
 *
 *   {"schemaVersion":1,"requestId":"ha-…","nodeId":"SBS500A1B2C3D_00000001",
 *    "cmd":"self_test","status":"accepted","stage":"accepted","reason":"none"}
 *   … "status":"rejected","stage":"validation","reason":"device_command_in_progress"
 *   … "status":"success","stage":"completed","reason":"none","evidence":"state_confirmed"
 *
 * wait(requestId) resolves with the first decisive result: accepted / success
 * (ok: true) or rejected / failed (ok: false), or { timedOut: true }.
 */

const OK_STATUSES = new Set(['accepted', 'success', 'completed']);

class CommandTracker {
  constructor({ timeoutMs = 10000 } = {}) {
    this.timeoutMs = timeoutMs;
    this.pending = new Map(); // requestId -> { resolve, timer }
  }

  static isResultTopic(topic) {
    return /^xsense\/sbs50\/[^/]+\/(device\/[^/]+|station)\/result$/.test(topic);
  }

  wait(requestId) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        resolve({ ok: null, timedOut: true });
      }, this.timeoutMs);
      this.pending.set(requestId, { resolve, timer });
    });
  }

  /** Handle a result message. Returns true if it matched a pending command. */
  handleResult(payload) {
    let result;
    try {
      result = JSON.parse(Buffer.isBuffer(payload) ? payload.toString('utf8') : payload);
    } catch (_) {
      return false;
    }
    const entry = result && this.pending.get(result.requestId);
    if (!entry) return false;
    const status = String(result.status || '').toLowerCase();
    const ok = OK_STATUSES.has(status);
    if (!ok && !['rejected', 'failed', 'error', 'timeout'].includes(status)) return true; // intermediate stage
    clearTimeout(entry.timer);
    this.pending.delete(result.requestId);
    entry.resolve({
      ok, status, stage: result.stage || null, reason: result.reason || null, timedOut: false,
    });
    return true;
  }

  cancelAll() {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.resolve({ ok: null, timedOut: true });
      this.pending.delete(id);
    }
  }
}

module.exports = CommandTracker;
