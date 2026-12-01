'use strict';

/** "SBS500A1B2C3D" → "SBS50 0A1B2C3D" (model + serial). */
function stationName(clientId) {
  const m = /^(SBS\d{2})([0-9A-F]+)$/i.exec(clientId || '');
  return m ? `${m[1]} ${m[2]}` : clientId;
}

/**
 * Pairing session shared by all drivers:
 *   connect      — custom view: shows broker details, waits for the base station
 *   list_devices — devices of the driver's type
 *
 * @param {Homey.Driver} driver  driver with a pairCandidates() method
 * @param {PairSession} session
 */
function setupPairSession(driver, session) {
  const { app } = driver.homey;
  let skipOffered = false; // auto-skip the connect view only once per session

  session.setHandler('connection', async () => {
    const status = await app.getStatus();
    return {
      listening: status.listening,
      address: status.address,
      port: status.port,
      username: status.username,
      password: driver.homey.settings.get('password'),
      lastError: status.lastError,
      retryAt: status.retryAt,
      stations: status.clients.map((c) => ({ clientId: c.clientId, name: stationName(c.clientId) })),
      discovered: status.devices.length,
      found: driver.pairCandidates().length,
      // A full announcement round takes ~40 s after connecting or a refresh.
      updating: status.updating,
      autoPortFrom: status.autoPortFrom,
      authFailed: status.authFailed,
    };
  });

  // Skip the connect view when a base station is connected and devices of
  // this type are known. Only once, so "back" from the list still works.
  session.setHandler('should_skip', async () => {
    if (skipOffered) return false;
    skipOffered = true;
    const connected = !!app.broker && app.broker.clients.length > 0;
    return connected && driver.pairCandidates().length > 0;
  });

  session.setHandler('set_port', async (port) => {
    app.setPort(port);
    return true;
  });

  session.setHandler('refresh', async () => {
    app.requestUpdate();
    return true;
  });

  session.setHandler('list_devices', async () => driver.onPairListDevices());
}

module.exports = { setupPairSession };
