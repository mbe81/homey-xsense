'use strict';

const test = require('node:test');
const assert = require('node:assert');
const CommandTracker = require('../lib/CommandTracker');

// Real results captured from an SBS50
const ACCEPTED = '{"schemaVersion":1,"requestId":"ha-20261201184408355003","nodeId":"SBS500A1B2C3D_00000001","cmd":"self_test","status":"accepted","stage":"accepted","reason":"none"}';
const REJECTED = '{"schemaVersion":1,"requestId":"ha-20261201184410955004","nodeId":"SBS500A1B2C3D_00000001","cmd":"self_test","status":"rejected","stage":"validation","reason":"device_command_in_progress"}';
const SUCCESS = '{"schemaVersion":1,"requestId":"ha-20261201184408355003","nodeId":"SBS500A1B2C3D_00000001","cmd":"self_test","status":"success","stage":"completed","reason":"none","evidence":"state_confirmed"}';

test('result topics', () => {
  assert.ok(CommandTracker.isResultTopic('xsense/sbs50/SBS500A1B2C3D/device/00000001/result'));
  assert.ok(CommandTracker.isResultTopic('xsense/sbs50/SBS500A1B2C3D/station/result'));
  assert.ok(!CommandTracker.isResultTopic('xsense/sbs50/SBS500A1B2C3D/device/00000001/cmd'));
  assert.ok(!CommandTracker.isResultTopic('xsense/sbs50/SBS500A1B2C3D_00000001/self_test/state'));
});

test('accepted resolves ok; later success is ignored', async () => {
  const t = new CommandTracker({ timeoutMs: 1000 });
  const p = t.wait('ha-20261201184408355003');
  assert.strictEqual(t.handleResult(ACCEPTED), true);
  assert.deepStrictEqual(await p, { ok: true, status: 'accepted', stage: 'accepted', reason: 'none', timedOut: false });
  assert.strictEqual(t.handleResult(SUCCESS), false); // no longer pending
});

test('rejected resolves not ok with reason', async () => {
  const t = new CommandTracker({ timeoutMs: 1000 });
  const p = t.wait('ha-20261201184410955004');
  t.handleResult(Buffer.from(REJECTED));
  const r = await p;
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, 'device_command_in_progress');
});

test('unknown request ids and garbage are ignored; timeout resolves', async () => {
  const t = new CommandTracker({ timeoutMs: 50 });
  const p = t.wait('ha-1');
  assert.strictEqual(t.handleResult(ACCEPTED), false);
  assert.strictEqual(t.handleResult('not json'), false);
  assert.deepStrictEqual(await p, { ok: null, timedOut: true });
  assert.strictEqual(t.pending.size, 0);
});
