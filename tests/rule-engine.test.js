const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateRules, createDefaultRules, applyZoneAutomation } = require('../js/controllers/rule-engine.js');
const { createActuators, stepActuators } = require('../js/controllers/actuators.js');
const { createInitialZones } = require('../js/config/scenarios.js');

function makeState() {
  return {
    scenario: 'normal',
    vacantCutoffApplied: false,
    faults: { smoke: false, hvacFail: false, commLoss: false, sensorStale: false },
    thresholds: { srvTemp: 27.0, noiseB: 65, co2B: 550 },
    auto: { autoDim: true, occAC: true, loadShed: true, nightMode: false, mrAutoOff: true },
    rules: createDefaultRules()
  };
}

test('boostOnCo2 triggers above threshold and holds active across hysteresis deadband', () => {
  const S = makeState();
  const ZONES = createInitialZones();
  const actuators = createActuators();

  // Trip rule above 550
  ZONES.B.co2 = 570;
  evaluateRules({ S, ZONES, actuators });
  assert.equal(S.rules.find(r => r.id === 'boostOnCo2').lastFired, true);
  assert.equal(actuators.zoneBDamperPct.target, 55);

  // Drop into deadband (between 510 and 550): hysteresis keeps boost armed
  ZONES.B.co2 = 530;
  evaluateRules({ S, ZONES, actuators });
  assert.equal(S.rules.find(r => r.id === 'boostOnCo2').lastFired, true);
  assert.equal(actuators.zoneBDamperPct.target, 55);

  // Drop below 510 (threshold - 40): hysteresis releases boost back to 15%
  ZONES.B.co2 = 505;
  evaluateRules({ S, ZONES, actuators });
  assert.equal(S.rules.find(r => r.id === 'boostOnCo2').lastFired, false);
  assert.equal(actuators.zoneBDamperPct.target, 15);
});

test('coolOnSrv ramps cooling actuator with lag and respects hvacFail lock', () => {
  const S = makeState();
  const ZONES = createInitialZones();
  const actuators = createActuators();

  ZONES.E.temp = 28.5;
  evaluateRules({ S, ZONES, actuators });
  assert.equal(actuators.serverCooling.target, 1.0);
  const initialCooling = actuators.serverCooling.current;
  stepActuators(actuators, S.faults, ZONES);
  assert.ok(actuators.serverCooling.current > initialCooling && actuators.serverCooling.current < 1.0);

  // Inject HVAC failure -> target & current forced to 0, zone status HVAC FAULT
  S.faults.hvacFail = true;
  evaluateRules({ S, ZONES, actuators });
  stepActuators(actuators, S.faults, ZONES);
  applyZoneAutomation({ S, ZONES, actuators });
  assert.equal(actuators.serverCooling.current, 0);
  assert.equal(ZONES.E.ac, 'HVAC FAULT');
});

test('vacantOff cuts Zone B AC and lights cleanly when unoccupied and restores when occupied', () => {
  const S = makeState();
  const ZONES = createInitialZones();
  const actuators = createActuators();

  ZONES.B.occ = 0;
  evaluateRules({ S, ZONES, actuators });
  applyZoneAutomation({ S, ZONES, actuators });
  assert.equal(ZONES.B.ac, 'AUTO OFF');
  assert.equal(ZONES.B.lights, 'AUTO OFF');

  ZONES.B.occ = 4;
  evaluateRules({ S, ZONES, actuators });
  applyZoneAutomation({ S, ZONES, actuators });
  assert.equal(ZONES.B.acOn, true);
  assert.equal(ZONES.B.lightsOn, true);
});
