'use strict';

/**
 * Build an X-Sense SBS50 command payload, matching the command templates the
 * base station publishes in its discovery configs:
 *   {"requestId":"ha-20261201173112000000","cmd":"self_test","params":{}}
 */
let counter = 0;

/**
 * Request id in the same format Home Assistant produces with
 * now().strftime('%Y%m%d%H%M%S%f'): "ha-" + local time + 6 digit microseconds.
 */
function requestId(date = new Date()) {
  const p = (n, len = 2) => String(n).padStart(len, '0');
  counter = (counter + 1) % 1000; // keeps ids unique within one millisecond
  return `ha-${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}`
    + `${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`
    + `${p(date.getMilliseconds(), 3)}${p(counter, 3)}`;
}

function buildCommand(cmd, params = {}) {
  return JSON.stringify({ requestId: requestId(), cmd, params });
}

/** Fire drill duration options as published by the SBS50 select entity. */
const DRILL_DURATIONS = {
  '30 sec': 30, '60 sec': 60, '90 sec': 90, '2 min': 120, '5 min': 300,
};

module.exports = { buildCommand, requestId, DRILL_DURATIONS };
