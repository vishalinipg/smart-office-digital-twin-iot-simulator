const test = require('node:test');
const assert = require('node:assert/strict');
const { SENSOR_REGISTRY } = require('../js/config/sensors.js');
const { createInitialZones } = require('../js/config/scenarios.js');
const { clampReading, createSensorStates, resetSensorStates, sampleSensors } = require('../js/simulation/sensor-models.js');
const { createSimulationApp } = require('../js/main.js');

test('All 36 endpoints sample cleanly and STALE vs OFFLINE states remain distinct', () => {
  const ZONES = createInitialZones();
  const states = createSensorStates(SENSOR_REGISTRY);
  const S = {
    tick: 1, elapsedSimSec: 2,
    pm25: 14, co: 8, energy: 18, hvacPwr: 4, irIn: 50, press: 1013, tvoc: 120, ups: 24.1, pf: 0.94,
    faults: { smoke: false, hvacFail: false, commLoss: false, sensorStale: false },
    thresholds: { srvTemp: 27.0, noiseB: 65, co2B: 550 }
  };

  // Baseline online sample
  const f1 = sampleSensors({ registry: SENSOR_REGISTRY, sensorStates: states, S, ZONES, sensorRng: () => 0.5, deterministic: true, dtSeconds: 2 });
  assert.equal(f1.length, 36);
  assert.ok(f1.every(f => f.status === 'ONLINE'));

  // Sensor freeze -> Zone C + g-tvoc become STALE, NOT OFFLINE; staleDurationSec uses dtSeconds
  S.faults.sensorStale = true;
  S.tick = 2; S.elapsedSimSec = 902;
  const fStale = sampleSensors({ registry: SENSOR_REGISTRY, sensorStates: states, S, ZONES, sensorRng: () => 0.5, deterministic: true, dtSeconds: 900 });
  assert.equal(states['c-temp'].status, 'STALE');
  assert.equal(states['c-temp'].staleDurationSec, 900);
  assert.equal(states['g-tvoc'].status, 'STALE');
  assert.equal(states['d-temp'].status, 'ONLINE');
  assert.ok(fStale.find(f => f.spec.id === 'c-temp').formatted.includes('[STALE]'));

  // Comm loss -> Zone C/D hub endpoints become OFFLINE (distinct from STALE)
  S.faults.commLoss = true;
  S.tick = 3; S.elapsedSimSec = 962;
  sampleSensors({ registry: SENSOR_REGISTRY, sensorStates: states, S, ZONES, sensorRng: () => 0.5, deterministic: true, dtSeconds: 60 });
  assert.equal(states['c-temp'].status, 'OFFLINE');
  assert.equal(states['d-temp'].status, 'OFFLINE');
  assert.equal(states['a-temp'].status, 'ONLINE');

  // Recovery returns all endpoints to ONLINE and clears staleDurationSec
  S.faults.commLoss = false;
  S.faults.sensorStale = false;
  sampleSensors({ registry: SENSOR_REGISTRY, sensorStates: states, S, ZONES, sensorRng: () => 0.5, deterministic: true, dtSeconds: 2 });
  assert.equal(states['c-temp'].status, 'ONLINE');
  assert.equal(states['c-temp'].staleDurationSec, 0);
  assert.equal(states['d-temp'].status, 'ONLINE');

  // Reset helper restores initial state
  resetSensorStates(states);
  assert.equal(states['a-temp'].rawValue, null);
  assert.equal(states['a-temp'].lastTick, 0);
});

test('clampReading bounds physical ranges safely', () => {
  assert.equal(clampReading(150, '%'), 100);
  assert.equal(clampReading(-10, '%'), 0);
  assert.equal(clampReading(1.4, 'PF'), 1);
  assert.equal(clampReading(-2, 'ppm'), 0);
  assert.equal(clampReading(99999, 'ppm'), 5000);
});

test('CO2 and server temp endpoints sample from trueCo2/trueTemp without double-noising', () => {
  const app = createSimulationApp({ headless: true });
  app.setScenario('rush', true, true);
  app.ZONES.A.trueCo2 = 600;
  app.ZONES.A.co2 = 750; // simulate already-noisy display value
  app.ZONES.E.trueTemp = 39.2;
  app.ZONES.E.temp = 41.0;

  const frames = sampleSensors({
    registry: SENSOR_REGISTRY, sensorStates: app.sensorStates, S: app.S, ZONES: app.ZONES,
    sensorRng: () => 0.5, deterministic: true, dtSeconds: 0, advanceTick: false
  });
  assert.equal(frames.find(f => f.spec.id === 'a-co2').value, 600);
  assert.equal(frames.find(f => f.spec.id === 'e-temp').value, 39.2);
});
