const test = require('node:test');
const assert = require('node:assert/strict');
const { DEFAULT_SEED, createRNG, createRngStreams } = require('../js/simulation/rng.js');
const { formatSimHour, formatElapsedSimTime, formatSimTimestamp, getLiveTimeDefaults, getScheduleProfile } = require('../js/simulation/clock.js');
const { createSimulationApp } = require('../js/main.js');

test('createRNG and createRngStreams preserve seed 0 distinctly from DEFAULT_SEED and 1', () => {
  const s0 = createRngStreams(0);
  const s1 = createRngStreams(1);
  const sDef = createRngStreams(DEFAULT_SEED);

  assert.equal(s0.baseSeed, 0);
  assert.notEqual(s0.sensor(), sDef.sensor());
  assert.notEqual(createRNG(0)(), createRNG(1)());

  const r0a = createRNG(0);
  const r0b = createRNG(0);
  for (let i = 0; i < 20; i++) {
    const a = r0a();
    const b = r0b();
    assert.equal(a, b);
    assert.ok(a >= 0 && a < 1);
  }

  s0.reset(0);
  assert.equal(s0.baseSeed, 0);
});

test('Clock helpers handle normal, wrap-around, multi-day elapsed, and invalid inputs', () => {
  assert.deepEqual(formatSimHour(0), { hh: 0, mm: 0, phase: 'Midnight', text: '00:00' });
  assert.deepEqual(formatSimHour(10.5), { hh: 10, mm: 30, phase: 'Morning', text: '10:30' });
  assert.deepEqual(formatSimHour(14.25), { hh: 14, mm: 15, phase: 'Day', text: '14:15' });
  assert.deepEqual(formatSimHour(18), { hh: 18, mm: 0, phase: 'Evening', text: '18:00' });
  assert.deepEqual(formatSimHour(-1), { hh: 23, mm: 0, phase: 'Night', text: '23:00' });
  assert.equal(formatSimHour(NaN).text, '10:30');

  assert.equal(formatElapsedSimTime(0), '00:00:00');
  assert.equal(formatElapsedSimTime(59), '00:00:59');
  assert.equal(formatElapsedSimTime(3661), '01:01:01');
  assert.equal(formatElapsedSimTime(90061), '1d 01:01:01');
  assert.equal(formatElapsedSimTime(-10), '00:00:00');
  assert.equal(formatElapsedSimTime(NaN), '00:00:00');

  assert.equal(formatSimTimestamp(10.5, 45), '10:30:45');
  assert.equal(formatSimTimestamp(10.5, 905), '10:30:05');

  const day = getLiveTimeDefaults(new Date(2026, 0, 1, 10, 30));
  const night = getLiveTimeDefaults(new Date(2026, 0, 1, 22, 0));
  assert.equal(day.scenario, 'normal');
  assert.equal(night.scenario, 'night');
  assert.equal(getLiveTimeDefaults('invalid').now instanceof Date, true);
});

test('Lifecycle tracks elapsedSimSec accurately across 2x speed and Auto Cycle, and reset clears it', () => {
  const app = createSimulationApp({ headless: true });
  app.resetDefaults();
  app.setSimSpeed(900); // 0.9s per tick (2x)
  app.toggleLiveClock(); // switch to sim mode
  app.runSimulationTick(true, true);
  assert.ok(Math.abs(app.S.elapsedSimSec - 0.9) < 1e-6);

  app.toggleDayCycle(); // 900s per tick
  app.runSimulationTick(true, true);
  assert.ok(Math.abs(app.S.elapsedSimSec - 900.9) < 1e-6);
  assert.equal(app.S.telemetryLog[app.S.telemetryLog.length - 1].dtSeconds, 900);

  app.resetDefaults();
  assert.equal(app.S.elapsedSimSec, 0);
  assert.equal(app.S.tick, 0);
  assert.equal(app.S.energyKwh, 0);
  assert.equal(app.S.savedKwh, 0);
  assert.doesNotThrow(() => app.destroy());
});

test('24-hour office schedule updates occupancy across arrival, breaks, lunch, departure, and closed overnight hours', () => {
  assert.equal(getScheduleProfile(3).key, 'closed');
  assert.equal(getScheduleProfile(9).key, 'arrival');
  assert.equal(getScheduleProfile(10.75).key, 'morning-break');
  assert.equal(getScheduleProfile(13).key, 'lunch');
  assert.equal(getScheduleProfile(14.5).key, 'afternoon');
  assert.equal(getScheduleProfile(16.25).key, 'evening-break');
  assert.equal(getScheduleProfile(17.5).key, 'leaving');
  assert.equal(getScheduleProfile(22).key, 'closed');

  const app = createSimulationApp({ headless: true });
  app.setSimHour(9.0); // Manual jump to Arrival snaps to 09:00 resting state (no conga line exit/entry)
  const arrivalOcc = app.people.length;
  assert.equal(app.S.scheduleKey, 'arrival');
  assert.equal(app.security.doors.main.contact, 'CLOSED');
  assert.equal(app.security.doors.main.lockState, 'UNLOCKED');

  app.setSimHour(13.0); // Lunch: desks drop, lounge/pantry rise, server room tech also takes lunch (E: 0)
  assert.equal(app.S.scheduleKey, 'lunch');
  assert.ok(app.ZONES.D.occ >= 6);
  assert.ok(app.ZONES.A.occ < 12);
  assert.equal(app.ZONES.E.occ, 0);

  app.setSimHour(14.5); // Afternoon inspection: IT tech visits Zone E (E: 1)
  assert.equal(app.ZONES.E.occ, 1);

  app.setSimHour(17.5); // Leaving office: total occupancy drops sharply, Zone E empty
  assert.equal(app.S.scheduleKey, 'leaving');
  assert.ok(app.people.length < arrivalOcc);
  assert.equal(app.ZONES.E.occ, 0);

  app.setSimHour(3.0); // Office closed overnight: completely EMPTY (0 people), locked doors
  assert.equal(app.S.scheduleKey, 'closed');
  assert.equal(app.people.length, 0);
  assert.equal(app.ZONES.A.occ, 0);
  assert.equal(app.ZONES.E.occ, 0);
  assert.equal(app.security.doors.main.contact, 'CLOSED');
  assert.equal(app.security.doors.main.lockState, 'LOCKED');

  app.setSimHour(22.0); // Closed by 21:30
  assert.equal(app.S.scheduleKey, 'closed');
  assert.equal(app.people.length, 0);
  app.destroy();
});

test('Schedule ramps smoothly across arrival and checkout, and transfers coworkers to Lounge/Pantry at lunch', () => {
  const { applyScheduleTransit } = require('../js/simulation/occupancy.js');
  const { createInitialZones, OCCUPANT_COLORS } = require('../js/config/scenarios.js');

  // Smooth minute-level arrival ramp
  const a830 = getScheduleProfile(8.5).dist;
  const a900 = getScheduleProfile(9.0).dist;
  const a930 = getScheduleProfile(9.5).dist;
  const sum = d => d.A + d.B + d.C + d.D + d.E;
  assert.ok(sum(a830) < sum(a900) && sum(a900) < sum(a930), `expected smooth arrival ramp: ${sum(a830)} < ${sum(a900)} < ${sum(a930)}`);

  // Smooth minute-level evening departure ramp
  const e1700 = getScheduleProfile(17.0).dist;
  const e1730 = getScheduleProfile(17.5).dist;
  const e1800 = getScheduleProfile(18.0).dist;
  assert.ok(sum(e1700) > sum(e1730) && sum(e1730) > sum(e1800), `expected smooth exit ramp: ${sum(e1700)} > ${sum(e1730)} > ${sum(e1800)}`);

  // Live lunch transition transfers internal coworkers to Zone D instead of vanishing & respawning
  const zones = createInitialZones();
  const ppl = [];
  const r = createRNG(42);
  applyScheduleTransit(getScheduleProfile(12.0).dist, ppl, zones, OCCUPANT_COLORS, r, true);
  applyScheduleTransit(getScheduleProfile(13.0).dist, ppl, zones, OCCUPANT_COLORS, r, false);
  const transferred = ppl.filter(p => p.state === 'transferring' && p.zone === 'D');
  const leaving = ppl.filter(p => p.state === 'leaving');
  assert.ok(transferred.length >= 4, `expected internal coworkers transferring to D, got ${transferred.length}`);
  assert.ok(leaving.length > 0, 'expected some people walking out for lunch outside');
  // Every transferring person routes through the central corridor (y=384)
  assert.ok(transferred.every(p => p.waypoints.some(w => w.y === 384)));
});

test('getTimeOfDayLighting transitions smoothly from midnight through peak afternoon to evening and midnight', () => {
  const { getTimeOfDayLighting } = require('../js/visualization/canvas.js');
  const midnight = getTimeOfDayLighting(2.0);
  const dawn = getTimeOfDayLighting(6.0);
  const morning = getTimeOfDayLighting(9.0);
  const peak = getTimeOfDayLighting(13.5);
  const evening = getTimeOfDayLighting(17.75);
  const night = getTimeOfDayLighting(20.75);
  const late = getTimeOfDayLighting(23.5);

  assert.ok(midnight.daylight < dawn.daylight);
  assert.ok(dawn.daylight < morning.daylight);
  assert.ok(morning.daylight < peak.daylight);
  assert.equal(peak.daylight, 1.0);
  assert.ok(evening.daylight < peak.daylight);
  assert.ok(evening.warmth > 0.6, `Expected warm golden evening tint, got ${evening.warmth}`);
  assert.ok(night.daylight < evening.daylight);
  assert.ok(late.daylight <= night.daylight);
  assert.equal(peak.shellTheme, 'light');
  assert.equal(midnight.shellTheme, 'dark');
  assert.equal(late.shellTheme, 'dark');
});

test('Reality consistency: unified phases, manual Zone E energy drop, night standby, no phantom denials, MR1/MR2 noise, all-zone RH, and pantry stools', () => {
  const { getTimeOfDayLighting } = require('../js/visualization/canvas.js');
  for (const h of [2.0, 5.5, 9.0, 13.5, 17.75, 20.75, 23.5]) {
    assert.equal(formatSimHour(h).phase, getTimeOfDayLighting(h).phase, `Phase mismatch at hour ${h}`);
  }

  const { createSimulationApp } = require('../js/main.js');
  const { computeEquipmentLoads } = require('../js/energy/energy-model.js');
  const { stepSecuritySimulation, createSecurityState } = require('../js/simulation/security.js');
  const { ZONE_SEATS } = require('../js/simulation/occupancy.js');

  // 1) Manual Zone E AC OFF drops Zone E HVAC kW immediately
  const app = createSimulationApp({ headless: true });
  app.setScenario('normal', true, true);
  const loadOn = computeEquipmentLoads({ S: app.S, ZONES: app.ZONES, actuators: app.actuators });
  app.ZONES.E.acOn = false;
  const loadOff = computeEquipmentLoads({ S: app.S, ZONES: app.ZONES, actuators: app.actuators });
  assert.ok(loadOff.zonePwr.E < loadOn.zonePwr.E - 0.8, `Expected Zone E kW drop (${loadOff.zonePwr.E}) < ${loadOn.zonePwr.E}`);

  // 2) Overnight empty office drops below 5.5 kW and marks comfort AC as NIGHT OFF
  app.setScenario('night', true, true);
  app.runSimulationTick(true, true);
  assert.ok(app.S.energy < 5.5, `Expected realistic empty-office night standby (<5.5kW), got ${app.S.energy}`);
  assert.equal(app.ZONES.A.ac, 'NIGHT OFF');
  assert.equal(app.ZONES.C.ac, 'NIGHT OFF');
  assert.equal(app.ZONES.D.ac, 'NIGHT OFF');
  assert.ok(app.ZONES.E.temp >= 18 && app.ZONES.E.temp <= 27, `Expected ASHRAE nominal Zone E temp, got ${app.ZONES.E.temp}`);

  // 3) No phantom A3F7 server-door denials during normal daytime background ticks
  const sec = createSecurityState();
  for (let i = 0; i < 10; i++) {
    stepSecuritySimulation({ security: sec, ZONES: app.ZONES, simHour: 11.0, sensorRng: () => 0.60 });
  }
  assert.equal(sec.deniedCount, 2, 'Normal background ticks must not inject phantom server-door denials');

  // 4) MR1 vs MR2 noise separation + dynamic humidity across Zones B..E
  app.setScenario('normal', true, true);
  app.ZONES.B.occ = 4; // MR1 occupied, MR2 empty
  app.runSimulationTick(true, true);
  assert.ok(app.ZONES.B.mr1Noise > app.ZONES.B.mr2Noise + 15, `Expected MR1 (${app.ZONES.B.mr1Noise}dB) louder than empty MR2 (${app.ZONES.B.mr2Noise}dB)`);
  for (const k of ['A', 'B', 'C', 'D', 'E']) {
    assert.ok(Number.isFinite(app.ZONES[k].hum), `Expected finite RH on Zone ${k}`);
  }

  // 5) Pantry includes café bistro stool seats
  assert.ok(ZONE_SEATS.D.some(s => s.kind === 'pantry' && s.stool === true));
});

test('Safety & isolation: hvacFail isolates to Zone E, smoke unlocks doors + evacuates + stops comfort HVAC, PF/UPS/noise/pin states stay consistent', () => {
  const { createSimulationApp } = require('../js/main.js');
  const { computeEquipmentLoads } = require('../js/energy/energy-model.js');
  const { SENSOR_REGISTRY } = require('../js/config/sensors.js');

  const app = createSimulationApp({ headless: true });
  app.setScenario('normal', true, true);
  app.toggleDayCycle(); // 900s ticks
  const preATemp = app.ZONES.A.trueTemp;
  const preETemp = app.ZONES.E.trueTemp;

  // 1) hvacFail isolates strictly to Zone E (comfort zones keep cooling & no fake 0.09 kW savings)
  app.toggleFault('hvacFail');
  for (let i = 0; i < 3; i++) app.runSimulationTick(true, true);
  assert.ok(app.ZONES.E.trueTemp > preETemp + 1.5, 'Zone E should climb on hvacFail');
  assert.ok(Math.abs(app.ZONES.A.trueTemp - preATemp) < 1.2, `Zone A (${app.ZONES.A.trueTemp}) must stay cooled during Zone E CRAC fault`);
  assert.ok(app.ZONES.E.noise <= 40, `Expected quieter Zone E fan noise when CRAC off, got ${app.ZONES.E.noise}`);
  app.ZONES.A.acOn = true; app.ZONES.B.acOn = true; app.ZONES.C.acOn = true; app.ZONES.D.acOn = true;
  const okLoad = computeEquipmentLoads({ S: { ...app.S, faults: { ...app.S.faults, hvacFail: false } }, ZONES: { ...app.ZONES, E: { ...app.ZONES.E, acOn: true } }, actuators: { ...app.actuators, serverCooling: { current: 0.45 } } });
  const faultLoad = computeEquipmentLoads({ S: app.S, ZONES: app.ZONES, actuators: app.actuators });
  assert.ok(faultLoad.hvacPwr < okLoad.hvacPwr - 0.8, `Expected Zone E CRAC fault to drop hvacPwr (${faultLoad.hvacPwr}) < ${okLoad.hvacPwr}`);
  app.toggleFault('hvacFail');

  // 2) Smoke alarm fail-safe unlocks egress doors (server stays fail-secure LOCKED), stops comfort HVAC + power, keeps mains-backed UPS at float voltage, and triggers evacuation
  app.setSimHour(11.0, false);
  const preSmokeLoad = computeEquipmentLoads({ S: app.S, ZONES: app.ZONES, actuators: app.actuators });
  app.toggleFault('smoke');
  app.runSimulationTick(true, true);
  assert.equal(app.security.doors.main.lockState, 'UNLOCKED');
  assert.equal(app.security.doors.main.contact, 'OPEN');
  assert.equal(app.security.doors.server.lockState, 'LOCKED', 'Restricted server door must remain fail-secure LOCKED from outside during fire alarm');
  assert.equal(app.ZONES.A.ac, 'SMOKE STOP');
  const smokeLoad = computeEquipmentLoads({ S: app.S, ZONES: app.ZONES, actuators: app.actuators });
  assert.ok(smokeLoad.hvacPwr < preSmokeLoad.hvacPwr - 2.0, `Expected SMOKE STOP to drop comfort HVAC kW (${smokeLoad.hvacPwr} < ${preSmokeLoad.hvacPwr})`);
  assert.ok(app.S.ups >= 23.9, `Mains-backed online UPS should stay at float voltage during smoke alarm, got ${app.S.ups}`);
  assert.ok(app.people.length > 0 && app.people.every(p => p.state === 'leaving'), 'All occupants must evacuate on smoke fault');
  const eastEvac = app.people.filter(p => p.zone === 'B' || p.zone === 'D' || p.zone === 'E');
  const westEvac = app.people.filter(p => p.zone === 'A' || p.zone === 'C');
  assert.ok(eastEvac.length > 0 && eastEvac.every(p => p.waypoints[p.waypoints.length - 1].x >= 870), 'East-side zones (B/D/E) must evacuate via east FIRE EXIT stairwell');
  assert.ok(westEvac.length > 0 && westEvac.every(p => p.waypoints[p.waypoints.length - 1].y >= 580), 'West/center zones (A/C) must evacuate via lobby ENTRY/EXIT door');

  // Once evacuated people exit, zone counts & PIR must drop to 0/IDLE and irOut must advance
  const preIrOut = app.S.irOut;
  app.people.forEach(p => { p.exited = true; });
  app.runSimulationTick(true, true);
  assert.equal(app.people.length, 0);
  assert.equal(app.ZONES.A.occ, 0);
  assert.equal(app.ZONES.D.pir, 'IDLE');
  assert.ok(app.S.irOut > preIrOut, `Expected irOut (${app.S.irOut}) to increment past ${preIrOut} after evacuation`);

  // 3) Clear smoke -> returns to nominal schedule
  app.clearFaults();
  assert.equal(app.S.faults.smoke, false);

  // 4) Dynamic Zone D noise + PF + midnight RAD/RF pin states
  const appNight = createSimulationApp({ headless: true });
  appNight.setScenario('night', true, true);
  appNight.runSimulationTick(true, true);
  assert.ok(appNight.ZONES.D.noise <= 26, `Expected quiet empty Lounge/Pantry at night, got ${appNight.ZONES.D.noise}`);
  assert.ok(appNight.S.pf >= 0.95, `Expected higher PF on mostly SMPS night load, got ${appNight.S.pf}`);
  const rad = SENSOR_REGISTRY.find(s => s.id === 'a-radar');
  const rf = SENSOR_REGISTRY.find(s => s.id === 'g-rfid');
  assert.equal(rad.stateOf(0, appNight.S, appNight.ZONES), 'nominal');
  assert.equal(rf.stateOf('LOCKED', appNight.S, appNight.ZONES), 'nominal');
  assert.equal(rad.stateOf(10, appNight.S, appNight.ZONES), 'active');
  assert.equal(rf.stateOf('UNLOCKED', appNight.S, appNight.ZONES), 'active');
});

test('New real-world scenarios (outage, weekend, heatwave, monsoon, maintenance) and smoke entry lockout behave accurately', () => {
  const { createSimulationApp } = require('../js/main.js');
  const app = createSimulationApp({ headless: true });

  // 1) Grid Outage -> 0 kW mains, separate upsLoadKw, NO fake savedKwh, Zone E CRAC off, UPS drains proportionally
  app.setScenario('outage', true, true);
  const savedBeforeOutage = app.S.savedKwh;
  app.runSimulationTick(true, true);
  const ups1 = app.S.trueUps;
  assert.equal(app.S.energy, 0, 'Utility mains draw must be 0 kW during grid outage');
  assert.ok(app.S.upsLoadKw > 2.0, `Expected non-zero off-grid upsLoadKw during outage, got ${app.S.upsLoadKw}`);
  assert.equal(app.S.savedKwh, savedBeforeOutage, 'Grid outage must NOT credit blackout as energy savings');
  assert.equal(app.ZONES.A.ac, 'UPS OFF');
  assert.equal(app.ZONES.E.ac, 'UPS OFF');
  assert.equal(app.ZONES.A.lights, 'EMERG ONLY');
  app.toggleDayCycle();
  for (let i = 0; i < 4; i++) app.runSimulationTick(true, true);
  assert.ok(app.S.trueUps < ups1, `Expected UPS voltage drain during outage (${app.S.trueUps} < ${ups1})`);
  app.toggleDayCycle();

  // 2) Weekend -> 0 occupants, daytime lux > 150, low standby kW
  app.setScenario('weekend', true, true);
  app.setSimHour(13.0, false);
  app.runSimulationTick(true, true);
  assert.equal(app.people.length, 0);
  assert.ok(app.ZONES.A.lux > 150, `Expected bright daytime sunlight on empty weekend (${app.ZONES.A.lux})`);
  assert.ok(app.S.energy < 5.5, `Expected low weekend standby (${app.S.energy} kW)`);

  // 3) Heatwave -> loadShed activates & outdoor temp elevated
  app.setScenario('heatwave', true, true);
  app.setSimHour(14.5, false);
  app.runSimulationTick(true, true);
  assert.equal(app.S.loadShedActive, true);
  assert.ok(app.S.outdoorTemp > 35, `Expected hot heatwave outdoor temp (>35°C), got ${app.S.outdoorTemp}`);

  // 4) Monsoon -> high outdoor RH, low barometric pressure, & lower daylight than Heatwave
  const hwLux = app.ZONES.A.lux;
  app.setScenario('monsoon', true, true);
  app.setSimHour(13.5, false);
  app.runSimulationTick(true, true);
  assert.ok(app.S.outdoorHum >= 75, `Expected high monsoon RH (>=75%), got ${app.S.outdoorHum}`);
  assert.ok(app.S.press <= 1005, `Expected low monsoon barometric pressure (<=1005 hPa), got ${app.S.press}`);
  assert.ok(app.ZONES.A.lux < hwLux, `Expected dimmer monsoon lux (${app.ZONES.A.lux}) < heatwave (${hwLux})`);

  // 5) Night Crew (maintenance) -> 2 workers, fixed schedule
  app.setScenario('maintenance', true, true);
  app.runSimulationTick(true, true);
  assert.equal(app.people.length, 2);

  // 6) Active smoke alarm blocks schedule from spawning incoming workers
  app.setScenario('normal', true, true);
  app.setSimHour(11.0, false);
  app.toggleFault('smoke');
  const beforeEvacCount = app.people.length;
  app.setSimHour(14.0, false); // should NOT respawn incoming workers while smoke is active
  assert.equal(app.people.length, beforeEvacCount);
  assert.ok(app.people.every(p => p.state === 'leaving'));
});

test('Sensor alert states, g-tvoc topology consistency, and Zone B manualAcOff guard', () => {
  const { SENSOR_REGISTRY } = require('../js/config/sensors.js');
  const { evaluateRules } = require('../js/controllers/rule-engine.js');
  const { createActuators } = require('../js/controllers/actuators.js');
  const { createInitialZones } = require('../js/config/scenarios.js');

  const gUps = SENSOR_REGISTRY.find(s => s.id === 'g-ups');
  const dCo = SENSOR_REGISTRY.find(s => s.id === 'd-co');
  const eRfid = SENSOR_REGISTRY.find(s => s.id === 'e-rfid');
  const gTvoc = SENSOR_REGISTRY.find(s => s.id === 'g-tvoc');

  assert.equal(gUps.stateOf(24.1), 'nominal');
  assert.equal(gUps.stateOf(22.8), 'warn');
  assert.equal(gUps.stateOf(21.5), 'alert');

  const gPf = SENSOR_REGISTRY.find(s => s.id === 'g-pf');
  assert.equal(gPf.stateOf(0.95), 'nominal');
  assert.equal(gPf.stateOf(0.86), 'warn');
  assert.equal(gPf.stateOf(0), 'alert');

  assert.equal(dCo.stateOf(8, { faults: { smoke: false } }), 'nominal');
  assert.equal(dCo.stateOf(24, { faults: { smoke: false } }), 'warn');
  assert.equal(dCo.stateOf(40, { faults: { smoke: false } }), 'alert');

  assert.equal(eRfid.stateOf('LOCKED', { security: { lastBadgeEvent: 'IDLE' } }), 'nominal');
  assert.equal(eRfid.stateOf('UNLOCKED', { security: { lastBadgeEvent: 'E901 GRANTED' } }), 'active');
  assert.equal(eRfid.stateOf('LOCKED', { security: { lastBadgeEvent: 'BAD9 DENIED (server:REVOKED_TAG)' } }), 'alert');

  assert.equal(gTvoc.zoneKey, 'B');
  assert.equal(gTvoc.node, 'ESP32-B');
  assert.equal(gTvoc.topic, 'office/zone-b/tvoc');

  const ZONES = createInitialZones();
  const actuators = createActuators();
  const S = {
    scenario: 'normal', energy: 12, vacantCutoffApplied: true, manualAcOff: { B: true },
    auto: { autoDim: true, mrAutoOff: true, occAC: true, loadShed: true, nightMode: false },
    faults: { smoke: false, hvacFail: false }, thresholds: { co2B: 550, srvTemp: 27 },
    rules: [{ id: 'vacantOff', on: true, triggers: 0, lastFired: true }]
  };
  ZONES.B.occ = 4; ZONES.B.acOn = false; ZONES.B.lightsOn = false;
  evaluateRules({ S, ZONES, actuators });
  assert.equal(ZONES.B.acOn, false, 'Manual Zone B AC OFF must be preserved on re-occupancy');
  assert.equal(ZONES.B.lightsOn, true, 'Lights should still restore on re-occupancy');
});

test('Outage interlocks, Live-mode scenario time sync, and commLoss remote command blocking', () => {
  const { createSimulationApp } = require('../js/main.js');
  const app = createSimulationApp({ headless: true });

  // 1) Grid Outage: PF = 0, clearFaults() keeps Zone E CRAC off, pantry cooktop stays inactive
  app.setScenario('outage', true, true);
  const cook = app.people.find(p => p.kind === 'pantry');
  if (cook) { cook.seated = false; cook.walking = false; cook.y = 500; }
  app.runSimulationTick(true, true);
  assert.equal(app.S.pf, 0, 'Utility mains PF must be 0.00 when disconnected during grid outage');
  assert.equal(app.S.pantryActive, false, 'Electric pantry cooktop must stay inactive during grid outage');
  app.toggleFault('smoke');
  app.clearFaults();
  assert.equal(app.ZONES.E.acOn, false, 'clearFaults() must NOT restart Zone E CRAC during grid outage');

  // 2) Live-mode user scenario switch aligns mismatched hour (night -> daytime heatwave)
  app.S.clockMode = 'live';
  app.S.simHour = 22.0;
  app.setScenario('heatwave', false, true);
  assert.equal(app.S.clockMode, 'sim');
  assert.ok(app.S.simHour >= 10 && app.S.simHour <= 16, `Expected daytime hour for Heatwave, got ${app.S.simHour}`);

  // 3) commLoss blocks remote Zone C/D toggles while local/online Zone A still works
  app.setScenario('normal', true, true);
  app.toggleFault('commLoss');
  app.selectRoom({ dataset: { room: 'C', zone: 'C' }, classList: { add() {} } });
  const cLightsBefore = app.ZONES.C.lightsOn;
  app.toggleSelectedZoneDevice('lights');
  assert.equal(app.ZONES.C.lightsOn, cLightsBefore, 'Offline Zone C must not accept remote toggle during commLoss');
  app.selectRoom({ dataset: { room: 'A', zone: 'A' }, classList: { add() {} } });
  const aLightsBefore = app.ZONES.A.lightsOn;
  app.toggleSelectedZoneDevice('lights');
  assert.equal(app.ZONES.A.lightsOn, !aLightsBefore, 'Online Zone A must still accept toggles during commLoss');
});
