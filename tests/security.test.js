const test = require('node:test');
const assert = require('node:assert/strict');
const { createSecurityState, processBadgeScan, stepSecuritySimulation } = require('../js/simulation/security.js');
const { createInitialZones } = require('../js/config/scenarios.js');

test('RFID badge validation enforces zone clearance levels, revocation, and rejects invalid door IDs', () => {
  const sec = createSecurityState();

  const invalidDoor = processBadgeScan({ security: sec, tagId: 'A3F7', doorId: 'roof-hatch' });
  assert.equal(invalidDoor.granted, false);
  assert.equal(invalidDoor.reason, 'INVALID_DOOR_ID');
  assert.equal(sec.doors.main.contact, 'CLOSED'); // did not fall back to main door

  const deniedServer = processBadgeScan({ security: sec, tagId: 'A3F7', doorId: 'server' });
  assert.equal(deniedServer.granted, false);
  assert.equal(deniedServer.reason, 'INSUFFICIENT_CLEARANCE');
  assert.equal(sec.doors.server.lockState, 'LOCKED');

  const revoked = processBadgeScan({ security: sec, tagId: 'BAD9', doorId: 'main' });
  assert.equal(revoked.granted, false);
  assert.equal(revoked.reason, 'REVOKED_TAG');
  assert.equal(sec.posture, 'ELEVATED');
});

test('Door transit lifecycle transitions LOCKED/UNLOCKED -> OPEN -> CLOSED -> LOCKED across ticks', () => {
  const sec = createSecurityState();
  const ZONES = createInitialZones();

  // 1. Main door badge scan opens door for 2 ticks, then closes automatically
  const mainScan = processBadgeScan({ security: sec, tagId: 'A3F7', doorId: 'main', openHoldTicks: 2 });
  assert.equal(mainScan.granted, true);
  assert.equal(sec.doors.main.contact, 'OPEN');

  stepSecuritySimulation({ security: sec, ZONES, faults: {}, simHour: 11, advanceTick: true });
  assert.equal(sec.doors.main.contact, 'OPEN'); // hold tick 1 -> 1 remaining
  stepSecuritySimulation({ security: sec, ZONES, faults: {}, simHour: 11, advanceTick: true });
  assert.equal(sec.doors.main.contact, 'CLOSED'); // closed after transit

  // 2. Server door badge scan (E901 L3) unlocks & opens for 1 tick, then closes & auto-relocks
  const srvScan = processBadgeScan({ security: sec, tagId: 'E901', doorId: 'server', openHoldTicks: 1 });
  assert.equal(srvScan.granted, true);
  assert.equal(sec.doors.server.lockState, 'UNLOCKED');
  assert.equal(sec.doors.server.contact, 'OPEN');

  stepSecuritySimulation({ security: sec, ZONES, faults: {}, simHour: 11, advanceTick: true });
  assert.equal(sec.doors.server.contact, 'CLOSED');
  assert.equal(sec.doors.server.lockState, 'LOCKED');
});

test('stepSecuritySimulation degrades affected cameras under commLoss and recovers when cleared', () => {
  const sec = createSecurityState();
  const ZONES = createInitialZones();

  stepSecuritySimulation({ security: sec, ZONES, faults: { commLoss: true }, simHour: 11 });
  assert.ok(sec.onlineCameras < 8);
  assert.equal(sec.posture, 'ELEVATED');

  stepSecuritySimulation({ security: sec, ZONES, faults: { commLoss: false }, simHour: 11 });
  assert.equal(sec.onlineCameras, 8);
});

test('mr1 door respects openTicksRemaining and invalid openHoldTicks clamps safely', () => {
  const sec = createSecurityState();
  const ZONES = createInitialZones();
  ZONES.B.occ = 5;

  const scan = processBadgeScan({ security: sec, tagId: 'A3F7', doorId: 'mr1', openHoldTicks: NaN });
  assert.equal(scan.granted, true);
  assert.equal(sec.doors.mr1.contact, 'OPEN');

  stepSecuritySimulation({ security: sec, ZONES, faults: {}, simHour: 11, advanceTick: true });
  assert.equal(sec.doors.mr1.contact, 'OPEN'); // 1 hold tick remaining
  stepSecuritySimulation({ security: sec, ZONES, faults: {}, simHour: 11, advanceTick: true });
  assert.equal(sec.doors.mr1.contact, 'CLOSED'); // closed after transit
});

test('vacant meeting room doors stay CLOSED and never open randomly without occupants', () => {
  const sec = createSecurityState();
  const ZONES = createInitialZones();
  ZONES.B.occ = 0;

  assert.equal(sec.doors.mr1.contact, 'CLOSED');
  assert.equal(sec.doors.mr2.contact, 'CLOSED');

  // Force the reed-switch branch (r >= 0.85) with empty MR2
  stepSecuritySimulation({ security: sec, ZONES, faults: {}, simHour: 11, sensorRng: () => 0.95 });
  assert.equal(sec.doors.mr1.contact, 'CLOSED');
  assert.equal(sec.doors.mr2.contact, 'CLOSED');
  assert.equal(ZONES.B.door1, 'CLOSED');
  assert.equal(ZONES.B.door2, 'CLOSED');
});

test('main entrance and server doors never ghost-open at midnight, when empty, or without lobby transit', () => {
  const sec = createSecurityState();
  const ZONES = createInitialZones();
  Object.values(ZONES).forEach(z => { z.occ = 0; });

  // 100 midnight ticks across all sensorRng values: zero doors ever open or unlock
  for (let i = 0; i < 100; i++) {
    const r = (i % 100) / 100;
    stepSecuritySimulation({ security: sec, ZONES, faults: {}, simHour: 2.0, advanceTick: true, sensorRng: () => r });
    assert.equal(sec.doors.main.contact, 'CLOSED');
    assert.equal(sec.doors.main.lockState, 'LOCKED');
    assert.equal(sec.doors.server.contact, 'CLOSED');
    assert.equal(sec.doors.server.lockState, 'LOCKED');
  }

  // Daytime occupied office with empty Zone E: random sensorRng never swings main or server open
  ZONES.A.occ = 12;
  ZONES.E.occ = 0;
  for (let i = 0; i < 100; i++) {
    const r = (i % 100) / 100;
    stepSecuritySimulation({ security: sec, ZONES, faults: {}, simHour: 11.0, advanceTick: true, sensorRng: () => r });
    assert.equal(sec.doors.main.contact, 'CLOSED');
    assert.equal(sec.doors.server.contact, 'CLOSED');
  }
});
