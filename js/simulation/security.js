(function (global) {
  'use strict';

  const AUTH_DIRECTORY = {
    A3F7: { holder: 'Eng-Staff-01', clearance: 1, active: true },
    B2C1: { holder: 'Ops-Lead-04',  clearance: 2, active: true },
    E901: { holder: 'Infra-Admin',  clearance: 3, active: true },
    BAD9: { holder: 'Revoked-Temp', clearance: 1, active: false }
  };

  function createSecurityState() {
    const camZones = ['A', 'A', 'A', 'B', 'B', 'C', 'D', 'E'];
    const cameras = camZones.map((zone, i) => ({ id: `CAM-${i + 1}`, zone, online: true }));
    return {
      authCount: 45,
      deniedCount: 2,
      posture: 'SECURE',
      lastBadgeEvent: 'IDLE',
      doors: {
        main:   { requiredClearance: 1, lockState: 'UNLOCKED', contact: 'CLOSED', autoRelock: false, openTicksRemaining: 0 },
        mr1:    { requiredClearance: 1, lockState: 'UNLOCKED', contact: 'CLOSED', autoRelock: false, openTicksRemaining: 0 },
        mr2:    { requiredClearance: 1, lockState: 'UNLOCKED', contact: 'CLOSED', autoRelock: false, openTicksRemaining: 0 },
        server: { requiredClearance: 3, lockState: 'LOCKED',   contact: 'CLOSED', autoRelock: true,  openTicksRemaining: 0 }
      },
      cameras,
      onlineCameras: 8
    };
  }

  /**
   * Full door lifecycle step 1-3:
   * Reject invalid doorIds strictly, validate badge clearance & status,
   * transition LOCKED -> UNLOCKED -> OPEN (timed transit) -> stepSecuritySimulation closes & relocks.
   */
  function processBadgeScan({ security, tagId, doorId = 'main', faults = {}, openHoldTicks = 2 }) {
    const safeDoorId = typeof doorId === 'string' ? doorId : String(doorId);
    if (!Object.prototype.hasOwnProperty.call(security.doors, safeDoorId)) {
      security.deniedCount++;
      security.lastBadgeEvent = `${tagId} DENIED (INVALID_DOOR:${safeDoorId})`;
      updatePosture(security, faults);
      return { type: 'deny', granted: false, tagId, doorId: safeDoorId, reason: 'INVALID_DOOR_ID' };
    }

    const door = security.doors[safeDoorId];
    const badge = AUTH_DIRECTORY[tagId];
    const authorized = !!(badge && badge.active && badge.clearance >= door.requiredClearance);
    const holdTicks = typeof openHoldTicks === 'number' && Number.isFinite(openHoldTicks)
      ? Math.max(1, Math.floor(openHoldTicks))
      : 2;

    if (authorized) {
      security.authCount++;
      door.lockState = 'UNLOCKED';
      door.contact = 'OPEN';
      door.openTicksRemaining = holdTicks;
      security.lastBadgeEvent = `${tagId} GRANTED (${safeDoorId} → OPEN)`;
      updatePosture(security, faults);
      return { type: 'auth', granted: true, tagId, doorId: safeDoorId, reason: 'AUTHORIZED', doorState: 'OPEN' };
    }

    security.deniedCount++;
    const reason = !badge ? 'UNKNOWN_TAG' : (!badge.active ? 'REVOKED_TAG' : 'INSUFFICIENT_CLEARANCE');
    if (door.autoRelock) door.lockState = 'LOCKED';
    security.lastBadgeEvent = `${tagId} DENIED (${safeDoorId}:${reason})`;
    updatePosture(security, faults);
    return { type: 'deny', granted: false, tagId, doorId: safeDoorId, reason };
  }

  function updatePosture(security, faults = {}) {
    if (faults.smoke) security.posture = 'SMOKE ALERT';
    else if (security.deniedCount > 2 || security.onlineCameras < 8) security.posture = 'ELEVATED';
    else security.posture = 'SECURE';
  }

  /**
   * Completes door transit lifecycle (OPEN -> CLOSED -> LOCKED for auto-relock or after-hours doors),
   * updates reed states and per-camera link health, and emits periodic badge/reed checks.
   */
  function stepSecuritySimulation({ security, ZONES, faults = {}, simHour = 10.5, sensorRng, advanceTick = true }) {
    const afterHours = simHour >= 19 || simHour < 7;

    if (advanceTick) {
      for (const key of Object.keys(security.doors)) {
        const d = security.doors[key];
        if (d.openTicksRemaining > 0) {
          d.openTicksRemaining--;
          if (d.openTicksRemaining === 0) {
            d.contact = 'CLOSED';
            if (d.autoRelock || (key === 'main' && afterHours)) {
              d.lockState = 'LOCKED';
            }
          }
        }
      }
    }

    const totalOcc = Object.values(ZONES).reduce((sum, z) => sum + Math.max(0, (z && z.occ) || 0), 0);
    const officeClosed = afterHours || totalOcc === 0;

    if (faults.smoke) {
      // Fire-safety fail-safe interlock: unlock egress doors immediately; keep restricted server room fail-secure from outside
      ['main', 'mr1', 'mr2'].forEach(k => { if (security.doors[k]) security.doors[k].lockState = 'UNLOCKED'; });
      security.doors.server.lockState = 'LOCKED';
      security.doors.main.contact = 'OPEN';
      security.lastBadgeEvent = 'FIRE ALARM — EGRESS UNLOCKED (SERVER SECURE)';
    } else if (security.doors.main.contact === 'CLOSED') {
      security.doors.main.lockState = officeClosed ? 'LOCKED' : 'UNLOCKED';
    }
    if (security.doors.mr1.openTicksRemaining === 0) {
      security.doors.mr1.contact = 'CLOSED';
    }
    if (security.doors.mr2.openTicksRemaining === 0) {
      security.doors.mr2.contact = 'CLOSED';
    }
    ZONES.B.door1 = security.doors.mr1.contact;
    ZONES.B.door2 = security.doors.mr2.contact;

    let online = 0;
    for (let i = 0; i < security.cameras.length; i++) {
      const cam = security.cameras[i];
      cam.online = !(faults.commLoss && (cam.zone === 'C' || cam.zone === 'D'));
      if (cam.online) online++;
    }
    security.onlineCameras = online;

    let emitted = null;
    if (sensorRng) {
      if (officeClosed) {
        // Never emit ghost authorized door openings when office is closed or empty
        emitted = { type: 'info', granted: true, doorId: 'main', reason: 'DOOR_SECURED' };
      } else {
        const r = sensorRng();
        if (r < 0.68) {
          // Normal daytime badge audit at main entrance (never creates phantom server-door intrusions)
          const tagId = r < 0.38 ? 'A3F7' : 'B2C1';
          security.authCount++;
          emitted = { type: 'auth', granted: true, tagId, doorId: 'main', doorState: security.doors.main.contact };
        } else if (r < 0.86 && ZONES.E && ZONES.E.occ > 0) {
          emitted = processBadgeScan({ security, tagId: 'E901', doorId: 'server', faults, openHoldTicks: 1 });
        } else if (ZONES.B.occ > 6) {
          const nextContact = security.doors.mr2.contact === 'OPEN' ? 'CLOSED' : 'OPEN';
          security.doors.mr2.contact = nextContact;
          security.doors.mr2.openTicksRemaining = nextContact === 'OPEN' ? 1 : 0;
          ZONES.B.door2 = nextContact;
          emitted = { type: 'info', granted: true, doorId: 'mr2', reason: `REED_${nextContact}` };
        } else {
          emitted = { type: 'info', granted: true, doorId: 'mr2', reason: 'REED_CLOSED' };
        }
      }
    }
    updatePosture(security, faults);
    return emitted;
  }

  const api = { AUTH_DIRECTORY, createSecurityState, processBadgeScan, stepSecuritySimulation, updatePosture };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.SmartOffice = global.SmartOffice || {};
  Object.assign(global.SmartOffice, api);
})(typeof globalThis !== 'undefined' ? globalThis : window);
