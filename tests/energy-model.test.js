const test = require('node:test');
const assert = require('node:assert/strict');
const { computeEquipmentLoads, integrateEnergyTick } = require('../js/energy/energy-model.js');
const { evaluateRules } = require('../js/controllers/rule-engine.js');
const { createActuators } = require('../js/controllers/actuators.js');
const { createInitialZones } = require('../js/config/scenarios.js');
const { createSimulationApp } = require('../js/main.js');

test('integrateEnergyTick accumulates session E_kWh = Σ P * Δt and counterfactual savings', () => {
  const ZONES = createInitialZones();
  const actuators = createActuators();
  const S = {
    scenario: 'normal',
    energy: 0, energyKwh: 0, savedKwh: 0, loadShedActive: false,
    faults: { smoke: false, hvacFail: false },
    auto: { autoDim: true, occAC: true, loadShed: true, nightMode: false, mrAutoOff: true }
  };

  const load = computeEquipmentLoads({ S, ZONES, actuators, sensorRng: () => 0.5, deterministic: true });
  assert.ok(load.totalKw > 0);
  assert.ok(load.unautomatedKw > load.totalKw);

  const dtHours = 0.5;
  integrateEnergyTick({ S, load, dtHours });
  assert.ok(Math.abs(S.energyKwh - load.totalKw * dtHours) < 1e-9);
  assert.ok(Math.abs(S.savedKwh - (load.unautomatedKw - load.totalKw) * dtHours) < 1e-9);
});

test('Energy load drops when occupancy drops or daylight dimming lowers Zone A light percentage', () => {
  const ZONES = createInitialZones();
  const actuators = createActuators();
  const S = {
    scenario: 'normal',
    energy: 0, energyKwh: 0, savedKwh: 0, loadShedActive: false,
    faults: { smoke: false, hvacFail: false },
    auto: { autoDim: true, occAC: true, loadShed: true, nightMode: false, mrAutoOff: true }
  };

  actuators.zoneALightPct.current = 100;
  const highLightLoad = computeEquipmentLoads({ S, ZONES, actuators, sensorRng: () => 0.5, deterministic: true });

  actuators.zoneALightPct.current = 30;
  const dimmedLoad = computeEquipmentLoads({ S, ZONES, actuators, sensorRng: () => 0.5, deterministic: true });

  assert.ok(dimmedLoad.lightPwr < highLightLoad.lightPwr);
  assert.ok(dimmedLoad.totalKw < highLightLoad.totalKw);
});

test('Enabling loadShed visibly reduces floor power draw during peak Meeting Rush demand', () => {
  const app = createSimulationApp({ headless: true });
  app.setScenario('rush', true, true);
  app.runSimulationTick(true, true);

  const withShedActive = app.S.loadShedActive;
  const energyWithShed = app.S.energy;
  const lightWithShed = app.S.lightPwr;

  // Toggle loadShed OFF
  app.toggleSwitch(null, 'loadShed');
  const energyWithoutShed = app.S.energy;
  const lightWithoutShed = app.S.lightPwr;

  assert.equal(withShedActive, true);
  assert.equal(app.S.loadShedActive, false);
  assert.ok(energyWithShed < energyWithoutShed, `Expected shed load (${energyWithShed} kW) < unshed (${energyWithoutShed} kW)`);
  assert.ok(lightWithShed < lightWithoutShed);
});

test('Zone power breakdown plus aux equals totalKw, damper=0 never subtracts blower power, and invalid dt adds 0 energy', () => {
  const ZONES = createInitialZones();
  const actuators = createActuators();
  const S = {
    scenario: 'normal', energy: 0, energyKwh: 1.5, savedKwh: 0.25, loadShedActive: false,
    faults: { smoke: false, hvacFail: false },
    auto: { autoDim: true, occAC: true, loadShed: true, nightMode: false, mrAutoOff: true }
  };

  ZONES.B.damper = 0;
  const loadZero = computeEquipmentLoads({ S, ZONES, actuators });
  ZONES.B.damper = 15;
  const loadBase = computeEquipmentLoads({ S, ZONES, actuators });
  assert.equal(loadZero.hvacPwr, loadBase.hvacPwr);

  const zoneSum = Object.values(loadBase.zonePwr).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs((zoneSum + loadBase.otherPwr) - loadBase.totalKw) <= 0.05,
    `Expected zoneSum(${zoneSum}) + aux(${loadBase.otherPwr}) ≈ totalKw(${loadBase.totalKw})`);

  // Zero, negative, and NaN dtHours must not modify cumulative energy
  integrateEnergyTick({ S, load: loadBase, dtHours: 0 });
  integrateEnergyTick({ S, load: loadBase, dtHours: -2 });
  integrateEnergyTick({ S, load: loadBase, dtHours: NaN });
  assert.equal(S.energyKwh, 1.5);
  assert.equal(S.savedKwh, 0.25);
});

test('loadShed hysteresis avoids chattering between 16.5 kW and 18.0 kW', () => {
  const ZONES = createInitialZones();
  const actuators = createActuators();
  const S = {
    scenario: 'normal', energy: 18.2, energyKwh: 0, savedKwh: 0, loadShedActive: false,
    vacantCutoffApplied: false,
    faults: { smoke: false, hvacFail: false, commLoss: false, sensorStale: false },
    thresholds: { srvTemp: 27.0, noiseB: 65, co2B: 550 },
    auto: { autoDim: true, occAC: true, loadShed: true, nightMode: false, mrAutoOff: true },
    rules: require('../js/controllers/rule-engine.js').createDefaultRules()
  };

  evaluateRules({ S, ZONES, actuators });
  assert.equal(S.loadShedActive, true);

  // Drop into deadband (17.0 kW is between 16.5 release and 18.0 trip) -> stays ON
  S.energy = 17.0;
  evaluateRules({ S, ZONES, actuators });
  assert.equal(S.loadShedActive, true);

  // Drop below 16.5 kW -> releases cleanly
  S.energy = 16.2;
  evaluateRules({ S, ZONES, actuators });
  assert.equal(S.loadShedActive, false);
});
