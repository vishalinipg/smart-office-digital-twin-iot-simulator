'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createActuators, stepActuators, moveToward } = require('../js/controllers/actuators.js');

test('moveToward handles normal steps, clamping, zero dt, and non-finite inputs', () => {
  assert.equal(moveToward(10, 50, 15), 25);
  assert.equal(moveToward(45, 50, 15), 50);
  assert.equal(moveToward(50, 20, 12), 38);
  assert.equal(moveToward(10, 50, 0), 10);
  assert.equal(moveToward(10, 50, -5), 10);
  assert.equal(moveToward(NaN, 50, 5), 5);
  assert.equal(moveToward(12, NaN, 5), 12);
});

test('stepActuators tracks floating-point _raw progress so small timesteps never stall', () => {
  const act = createActuators();
  const ZONES = { B: { damper: 15 } };
  act.zoneALightPct.target = 100; // rate 12.5/s; dt=0.03 -> 0.375/step (rounds to 0 if stored rounded!)
  for (let i = 0; i < 40; i++) {
    stepActuators(act, {}, ZONES, 0.03);
  }
  assert.equal(act.zoneALightPct._raw, 55);
  assert.equal(act.zoneALightPct.current, 55);
});

test('stepActuators handles dt=0 sync, null actuators, hvacFail lock, and clamp bounds', () => {
  stepActuators(null, {}, null, 1);

  const act = createActuators();
  const ZONES = { B: { damper: 0 } };
  act.zoneBDamperPct.target = 250;
  stepActuators(act, {}, ZONES, 0);
  assert.equal(ZONES.B.damper, 15);
  assert.equal(act.zoneBDamperPct.current, 15);

  stepActuators(act, { hvacFail: true }, ZONES, 0);
  assert.equal(act.serverCooling.current, 0);
  assert.equal(act.serverCooling._raw, 0);
  assert.equal(act.serverCooling.target, 0);

  stepActuators(act, {}, ZONES, 20);
  assert.equal(act.zoneBDamperPct.current, 100);
  assert.equal(ZONES.B.damper, 100);

  act.zoneALightPct.target = -40;
  stepActuators(act, {}, ZONES, 20);
  assert.equal(act.zoneALightPct.current, 0);
});
