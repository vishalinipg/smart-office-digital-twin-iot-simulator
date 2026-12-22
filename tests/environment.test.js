const test = require('node:test');
const assert = require('node:assert/strict');
const { createSimulationApp } = require('../js/main.js');
const {
  CO2_MODEL,
  THERMAL_MODEL,
  OUTDOOR_CO2_PPM,
  integrateZoneCo2,
  integrateServerTemp,
  stepEnvironment
} = require('../js/simulation/environment.js');
const { createActuators } = require('../js/controllers/actuators.js');
const { SCENARIOS, createInitialZones } = require('../js/config/scenarios.js');

// ─── 1. CO2 equilibrium under constant occupancy ───

test('CO2 converges to analytical equilibrium under constant occupancy and ventilation', () => {
  // Zone B: 240 m³, 16 occupants, 15% damper -> ACH = 0.5 + 15 * 0.05 = 1.25 h⁻¹
  const genPpmPerSec = ((16 * CO2_MODEL.EXHALATION_L_PER_SEC) / (240 * 1000)) * 1e6;
  const ach = CO2_MODEL.MIN_INFILTRATION_ACH + 15 * CO2_MODEL.DAMPER_ACH_PER_PCT;
  const expectedEq = OUTDOOR_CO2_PPM + genPpmPerSec / (ach / 3600);

  let cLow = 400;
  let cHigh = 1800;
  for (let i = 0; i < 60; i++) {
    cLow = integrateZoneCo2(cLow, 16, 240, 15, 600);
    cHigh = integrateZoneCo2(cHigh, 16, 240, 15, 600);
  }
  assert.ok(Math.abs(cLow - expectedEq) < 1.0, `Expected low start (${cLow}) ≈ eq (${expectedEq})`);
  assert.ok(Math.abs(cHigh - expectedEq) < 1.0, `Expected high start (${cHigh}) ≈ eq (${expectedEq})`);
});

// ─── 2. CO2 decrease with increased ventilation ───

test('CO2 decreases faster and settles lower when damper ventilation increases', () => {
  const lowVent = integrateZoneCo2(900, 16, 240, 15, 300);
  const highVent = integrateZoneCo2(900, 16, 240, 55, 300);
  assert.ok(highVent < lowVent, `Expected 55% damper (${highVent}) < 15% damper (${lowVent})`);
  assert.ok(highVent < 900, `Expected boosted ventilation to drop CO2 from 900, got ${highVent}`);
});

// ─── 3. Zero damper handling & clamping ───

test('Zero damper is honored distinctly from default 15% and out-of-range dampers clamp', () => {
  const damperZero = integrateZoneCo2(800, 0, 240, 0, 600);
  const damperDefault = integrateZoneCo2(800, 0, 240, 15, 600);
  const damperNegative = integrateZoneCo2(800, 0, 240, -50, 600);
  const damperOver = integrateZoneCo2(800, 0, 240, 250, 600);
  const damper100 = integrateZoneCo2(800, 0, 240, 100, 600);

  // Zero damper still retains intentional minimum infiltration (0.5 ACH), decaying more slowly than 15%
  assert.ok(damperZero < 800, 'Expected minimum infiltration at 0% damper to decay vacant CO2');
  assert.ok(damperZero > damperDefault, `Expected 0% damper (${damperZero}) to retain more CO2 than 15% (${damperDefault})`);
  assert.equal(damperNegative, damperZero);
  assert.equal(damperOver, damper100);
});

// ─── 4. Invalid and non-finite inputs ───

test('Invalid and non-finite inputs never produce NaN or Infinity', () => {
  const badValues = [NaN, Infinity, -Infinity, null, undefined, 'bad'];
  for (const v of badValues) {
    const c = integrateZoneCo2(v, v, v, v, 60);
    assert.ok(Number.isFinite(c), `Expected finite CO2 for input ${String(v)}, got ${c}`);
    assert.ok(c >= CO2_MODEL.MIN_PPM && c <= CO2_MODEL.MAX_PPM);

    const t = integrateServerTemp(v, { occ: v, coolingEffort: v, baseTempC: v, dtSeconds: 60 });
    assert.ok(Number.isFinite(t), `Expected finite temp for input ${String(v)}, got ${t}`);
    assert.ok(t >= THERMAL_MODEL.MIN_TEMP_C && t <= THERMAL_MODEL.MAX_TEMP_C);
  }

  // Non-positive or invalid dtSeconds returns clamped current state unchanged
  assert.equal(integrateZoneCo2(512, 10, 240, 15, 0), 512);
  assert.equal(integrateZoneCo2(512, 10, 240, 15, -30), 512);
  assert.equal(integrateZoneCo2(512, 10, 240, 15, NaN), 512);
  assert.equal(integrateZoneCo2(512, -5, -100, 15, 60), integrateZoneCo2(512, 0, CO2_MODEL.DEFAULT_VOLUME_M3, 15, 60));

  assert.equal(integrateServerTemp(23.5, { dtSeconds: 0 }), 23.5);
  assert.equal(integrateServerTemp(23.5, { dtSeconds: -10 }), 23.5);
  assert.equal(integrateServerTemp(23.5, { coolingEffort: 5, dtSeconds: 60 }), integrateServerTemp(23.5, { coolingEffort: 1, dtSeconds: 60 }));
  assert.equal(integrateServerTemp(23.5, { coolingEffort: -2, dtSeconds: 60 }), integrateServerTemp(23.5, { coolingEffort: 0, dtSeconds: 60 }));
});

// ─── 5. Long-duration simulation stability ───

test('Long-duration 24h simulation remains finite and within physical clamps', () => {
  const zones = createInitialZones();
  const S = { scenario: 'rush', simHour: 10, faults: { smoke: false, hvacFail: false }, loadShedActive: false };
  const actuators = createActuators();

  for (let tick = 0; tick < 96; tick++) { // 96 * 900s = 24 hours
    S.simHour = (S.simHour + 0.25) % 24;
    stepEnvironment({ S, ZONES: zones, SCENARIOS, actuators, sensorRng: () => 0.5, dtSeconds: 900, deterministic: false, advanceTick: true });
    for (const k of ['A', 'B', 'C', 'D']) {
      assert.ok(Number.isFinite(zones[k].trueCo2) && zones[k].trueCo2 >= CO2_MODEL.MIN_PPM && zones[k].trueCo2 <= CO2_MODEL.MAX_PPM);
      assert.ok(Number.isFinite(zones[k].co2));
    }
    assert.ok(Number.isFinite(zones.E.trueTemp) && zones.E.trueTemp >= THERMAL_MODEL.MIN_TEMP_C && zones.E.trueTemp <= THERMAL_MODEL.MAX_TEMP_C);
  }
});

// ─── 6. Deterministic reproducibility ───

test('Deterministic mode reproduces identical true state and sensor readings', () => {
  const run = () => {
    const zones = createInitialZones();
    const S = { scenario: 'rush', simHour: 11, faults: { smoke: false, hvacFail: false }, loadShedActive: false };
    const actuators = createActuators();
    stepEnvironment({ S, ZONES: zones, SCENARIOS, actuators, sensorRng: () => 0.99, dtSeconds: 60, deterministic: true, initialize: true });
    for (let i = 0; i < 10; i++) {
      stepEnvironment({ S, ZONES: zones, SCENARIOS, actuators, sensorRng: () => (i % 2 === 0 ? 0.01 : 0.99), dtSeconds: 60, deterministic: true, advanceTick: true });
    }
    return { co2A: zones.A.trueCo2, co2B: zones.B.trueCo2, tempE: zones.E.trueTemp, sensB: zones.B.co2, sensE: zones.E.temp };
  };

  assert.deepEqual(run(), run());
});

// ─── 7. Sensor noise does NOT feed back into underlying environmental state ───

test('Sensor noise never feeds back into trueCo2 or Zone E trueTemp (no random-walk drift)', () => {
  const zonesClean = createInitialZones();
  const zonesNoisy = createInitialZones();
  const sClean = { scenario: 'rush', simHour: 11, faults: { smoke: false, hvacFail: false }, loadShedActive: false };
  const sNoisy = { scenario: 'rush', simHour: 11, faults: { smoke: false, hvacFail: false }, loadShedActive: false };
  const act = createActuators();

  stepEnvironment({ S: sClean, ZONES: zonesClean, SCENARIOS, actuators: act, sensorRng: () => 0.5, dtSeconds: 0, deterministic: true, initialize: true });
  stepEnvironment({ S: sNoisy, ZONES: zonesNoisy, SCENARIOS, actuators: act, sensorRng: () => 1.0, dtSeconds: 0, deterministic: false, initialize: true });

  for (let i = 0; i < 100; i++) {
    // Feed extreme constant max noise (+1.0) on noisy run every single tick
    stepEnvironment({ S: sClean, ZONES: zonesClean, SCENARIOS, actuators: act, sensorRng: () => 0.5, dtSeconds: 2, deterministic: true, advanceTick: true });
    stepEnvironment({ S: sNoisy, ZONES: zonesNoisy, SCENARIOS, actuators: act, sensorRng: () => 1.0, dtSeconds: 2, deterministic: false, advanceTick: true });
  }

  // True physical state MUST match identically with zero accumulated noise drift
  assert.equal(zonesNoisy.B.trueCo2, zonesClean.B.trueCo2);
  assert.equal(zonesNoisy.E.trueTemp, zonesClean.E.trueTemp);
  // Exposed sensor reading DOES carry the single-sample measurement offset
  assert.ok(zonesNoisy.B.co2 >= zonesClean.B.co2);
  assert.ok(zonesNoisy.E.temp >= zonesClean.E.temp);
});

// ─── 8. Paused simulation preserves environmental values ───

test('Paused updates (advanceTick=false) preserve trueCo2 and trueTemp without resetting to baselines', () => {
  const app = createSimulationApp({ headless: true });
  app.setScenario('rush', true, true);
  app.toggleDayCycle(); // 900s ticks to move clearly away from scenario baselines

  for (let i = 0; i < 4; i++) app.runSimulationTick(true, true);
  const savedCo2B = app.ZONES.B.trueCo2;
  const savedTempE = app.ZONES.E.trueTemp;
  assert.notEqual(Math.round(savedCo2B), SCENARIOS.rush.co2B);

  // Trigger multiple non-advancing UI/control refreshes
  app.setSimHour(14.0, false);
  app.toggleFault('smoke');
  app.toggleSwitch(null, 'autoDim');
  app.runSimulationTick(false, true);

  assert.equal(app.ZONES.B.trueCo2, savedCo2B);
  assert.equal(app.ZONES.E.trueTemp, savedTempE);
});

// ─── 9. Comparable results across different timestep sizes ───

test('Equivalent total simulated durations yield identical CO2 and Zone E temp across timestep sizes', () => {
  // 900s total duration: 450 x 2s vs 15 x 60s vs 1 x 900s
  let co2_2s = 500, co2_60s = 500;
  for (let i = 0; i < 450; i++) co2_2s = integrateZoneCo2(co2_2s, 16, 240, 15, 2);
  for (let i = 0; i < 15; i++) co2_60s = integrateZoneCo2(co2_60s, 16, 240, 15, 60);
  const co2_900s = integrateZoneCo2(500, 16, 240, 15, 900);

  assert.ok(Math.abs(co2_2s - co2_900s) < 1e-6, `2s (${co2_2s}) vs 900s (${co2_900s})`);
  assert.ok(Math.abs(co2_60s - co2_900s) < 1e-6, `60s (${co2_60s}) vs 900s (${co2_900s})`);

  let t_2s = 28.5, t_60s = 28.5;
  const opts = { occ: 1, scenario: 'overheat', coolingEffort: 0.8, hvacFail: false, baseTempC: 29.4 };
  for (let i = 0; i < 450; i++) t_2s = integrateServerTemp(t_2s, { ...opts, dtSeconds: 2 });
  for (let i = 0; i < 15; i++) t_60s = integrateServerTemp(t_60s, { ...opts, dtSeconds: 60 });
  const t_900s = integrateServerTemp(28.5, { ...opts, dtSeconds: 900 });

  assert.ok(Math.abs(t_2s - t_900s) < 1e-6, `2s (${t_2s}) vs 900s (${t_900s})`);
  assert.ok(Math.abs(t_60s - t_900s) < 1e-6, `60s (${t_60s}) vs 900s (${t_900s})`);
});

// ─── 10. Zone E thermal response under normal cooling, HVAC failure, and load shedding ───

test('Server room cools under active HVAC, climbs on HVAC failure, and stays protected during load shedding', () => {
  const app = createSimulationApp({ headless: true });
  app.setScenario('overheat', true, true);
  app.toggleDayCycle(); // 900s per tick
  const startTemp = app.ZONES.E.trueTemp;

  // Normal cooling pulls Zone E down
  for (let i = 0; i < 3; i++) app.runSimulationTick(true, true);
  assert.ok(app.ZONES.E.trueTemp < startTemp, `Expected cooled temp (${app.ZONES.E.trueTemp}) < ${startTemp}`);

  // Confirm loadShed offset warms comfort zone D without disabling Zone E cooling
  const preFault = app.ZONES.E.trueTemp;
  app.S.loadShedActive = true;
  const zonesNoShed = createInitialZones();
  const zonesShed = createInitialZones();
  const act = createActuators();
  stepEnvironment({ S: { scenario: 'rush', simHour: 12, faults: { smoke: false, hvacFail: false }, loadShedActive: false }, ZONES: zonesNoShed, SCENARIOS, actuators: act, sensorRng: () => 0.5, dtSeconds: 60, deterministic: true, initialize: true });
  stepEnvironment({ S: { scenario: 'rush', simHour: 12, faults: { smoke: false, hvacFail: false }, loadShedActive: true }, ZONES: zonesShed, SCENARIOS, actuators: act, sensorRng: () => 0.5, dtSeconds: 60, deterministic: true, initialize: true });
  assert.ok(zonesShed.D.temp > zonesNoShed.D.temp);
  assert.equal(zonesShed.E.trueTemp, zonesNoShed.E.trueTemp);

  // Inject HVAC failure -> temperature climbs steadily across advancing ticks
  app.toggleFault('hvacFail');
  for (let i = 0; i < 3; i++) app.runSimulationTick(true, true);
  assert.ok(app.ZONES.E.trueTemp > preFault, `Expected fault temp (${app.ZONES.E.trueTemp}) > ${preFault}`);
  assert.equal(app.ZONES.E.ac, 'HVAC FAULT');
});

// ─── 11. Voluntarily turning OFF AC gradually raises temp & humidity; ON cools them back down ───

test('Turning AC OFF gradually raises zone temperature and humidity; turning ON cools and dehumidifies', () => {
  const zones = createInitialZones();
  zones.A.occ = 18;
  zones.A.acOn = true;
  const S = { scenario: 'normal', simHour: 14.5, faults: { smoke: false, hvacFail: false }, auto: { occAC: true, nightMode: false }, loadShedActive: false };
  const act = createActuators();

  stepEnvironment({ S, ZONES: zones, SCENARIOS, actuators: act, sensorRng: () => 0.5, dtSeconds: 0, deterministic: true, initialize: true });
  const cooledTemp = zones.A.trueTemp;
  const cooledHum = S.trueHum;

  // Voluntarily shut off Zone A AC at warm afternoon peak (14:30)
  zones.A.acOn = false;
  for (let i = 0; i < 6; i++) {
    stepEnvironment({ S, ZONES: zones, SCENARIOS, actuators: act, sensorRng: () => 0.5, dtSeconds: 900, deterministic: true, advanceTick: true });
  }
  const warmTemp = zones.A.trueTemp;
  const humidRh = S.trueHum;
  assert.ok(warmTemp > cooledTemp + 2.5, `Expected AC-OFF temp (${warmTemp}) to climb well above ${cooledTemp}`);
  assert.ok(humidRh > cooledHum + 1.0, `Expected AC-OFF humidity (${humidRh}) to rise above ${cooledHum}`);

  // Turn AC back ON -> gradually cools & dehumidifies back down
  zones.A.acOn = true;
  stepEnvironment({ S, ZONES: zones, SCENARIOS, actuators: act, sensorRng: () => 0.5, dtSeconds: 1800, deterministic: true, advanceTick: true });
  assert.ok(zones.A.trueTemp < warmTemp - 2.0, `Expected AC-ON temp (${zones.A.trueTemp}) to drop from ${warmTemp}`);
  assert.ok(S.trueHum < humidRh, `Expected AC-ON humidity (${S.trueHum}) to drop from ${humidRh}`);
});

// ─── 12. Manual Zone E AC shutoff is respected by automation and heats server room ───

test('Manual Zone E AC shutoff is respected by rule engine and causes server temp to climb', () => {
  const app = createSimulationApp({ headless: true });
  app.setScenario('normal', true, true);
  app.toggleDayCycle(); // 900s ticks
  const startTempE = app.ZONES.E.trueTemp;

  app.S.selectedZone = 'E';
  app.toggleSelectedZoneDevice('ac');
  assert.equal(app.ZONES.E.acOn, false);
  for (let i = 0; i < 3; i++) app.runSimulationTick(true, true);
  assert.equal(app.ZONES.E.acOn, false, 'coolOnSrv must not override manual AC-OFF');
  assert.ok(app.ZONES.E.trueTemp > startTempE + 1.5, `Expected manual AC-OFF server temp (${app.ZONES.E.trueTemp}) > ${startTempE}`);
});

// ─── 13. Diurnal temperature curve peaks in afternoon and cools toward night ───

test('Diurnal outdoor & indoor temperature peaks around afternoon and cools gradually toward night', () => {
  const { getOutdoorConditions } = require('../js/simulation/environment.js');
  const dawn = getOutdoorConditions(3.0, 23.2, 58);
  const morning = getOutdoorConditions(8.5, 23.2, 58);
  const afternoon = getOutdoorConditions(14.5, 23.2, 58);
  const evening = getOutdoorConditions(20.5, 23.2, 58);
  const midnight = getOutdoorConditions(0.0, 23.2, 58);

  assert.ok(morning.outdoorTempC > dawn.outdoorTempC);
  assert.ok(afternoon.outdoorTempC > morning.outdoorTempC);
  assert.ok(evening.outdoorTempC < afternoon.outdoorTempC);
  assert.ok(midnight.outdoorTempC < evening.outdoorTempC);
  // Cooler night has higher outdoor RH than warm afternoon
  assert.ok(dawn.outdoorHumPct > afternoon.outdoorHumPct);
});

// ─── 14. Lights OFF darkens rooms at night; realistic male/female office ratio ───

test('Turning lights off drops lux at night and occupancy generates realistic male/female mix', () => {
  const zones = createInitialZones();
  const S = { scenario: 'night', simHour: 22.0, faults: { smoke: false, hvacFail: false }, auto: { occAC: true, nightMode: true }, loadShedActive: false };
  const act = createActuators();
  zones.A.lightsOn = true;
  zones.A.occ = 2;
  stepEnvironment({ S, ZONES: zones, SCENARIOS, actuators: act, sensorRng: () => 0.5, dtSeconds: 60, deterministic: true, initialize: true });
  const litLux = zones.A.lux;
  zones.A.lightsOn = false;
  stepEnvironment({ S, ZONES: zones, SCENARIOS, actuators: act, sensorRng: () => 0.5, dtSeconds: 60, deterministic: true, advanceTick: true });
  assert.ok(zones.A.lux < litLux - 40, `Expected lights-OFF night lux (${zones.A.lux}) << lit lux (${litLux})`);

  const { createRngStreams } = require('../js/simulation/rng.js');
  const { Person } = require('../js/simulation/occupancy.js');
  const rng = createRngStreams(42);
  let females = 0, males = 0;
  for (let i = 0; i < 60; i++) {
    const p = new Person(i, 'A', zones, ['#2563eb', '#7c3aed'], () => rng.occupancy());
    if (p.gender === 'f') females++;
    else if (p.gender === 'm') males++;
  }
  assert.ok(females >= 18 && males >= 18, `Expected realistic mixed gender ratio, got ${males}M / ${females}F`);
});
