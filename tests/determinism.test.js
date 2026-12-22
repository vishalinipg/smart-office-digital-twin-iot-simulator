const test = require('node:test');
const assert = require('node:assert/strict');
const { createSimulationApp } = require('../js/main.js');
const { DEFAULT_SEED } = require('../js/simulation/rng.js');

test('Occupant animation loop does not perturb sensor telemetry RNG sequences', () => {
  const appBaseline = createSimulationApp({ headless: true, seed: DEFAULT_SEED });
  const appAnimated = createSimulationApp({ headless: true, seed: DEFAULT_SEED });

  // Advance canvas occupant movement 500 frames ONLY on appAnimated
  for (let frame = 0; frame < 500; frame++) {
    for (let i = 0; i < appAnimated.people.length; i++) {
      appAnimated.people[i].update(appAnimated.ZONES);
    }
  }

  // Run 5 simulation ticks on both
  for (let t = 0; t < 5; t++) {
    appBaseline.runSimulationTick(true, false);
    appAnimated.runSimulationTick(true, false);
  }

  assert.equal(appBaseline.S.temp, appAnimated.S.temp);
  assert.equal(appBaseline.ZONES.B.co2, appAnimated.ZONES.B.co2);
  assert.equal(appBaseline.ZONES.E.temp, appAnimated.ZONES.E.temp);
  assert.equal(appBaseline.S.energy, appAnimated.S.energy);
  assert.equal(appBaseline.S.energyKwh, appAnimated.S.energyKwh);
  assert.equal(appBaseline.broker.getStats().published, appAnimated.broker.getStats().published);
});

test('resetDefaults restores identical occupant coordinates and telemetry sequences', () => {
  const app = createSimulationApp({ headless: true });

  app.resetDefaults();
  const occ1 = app.people.map(p => [p.zone, p.x, p.y]);
  app.runSimulationTick(true, false);
  app.runSimulationTick(true, false);
  const snap1 = { temp: app.S.temp, co2: app.S.co2, kwh: app.S.energyKwh };

  app.setScenario('rush');
  app.toggleFault('smoke');
  app.runSimulationTick(true, false);

  app.resetDefaults();
  const occ2 = app.people.map(p => [p.zone, p.x, p.y]);
  app.runSimulationTick(true, false);
  app.runSimulationTick(true, false);
  const snap2 = { temp: app.S.temp, co2: app.S.co2, kwh: app.S.energyKwh };

  assert.deepEqual(occ1, occ2);
  assert.deepEqual(snap1, snap2);
});
