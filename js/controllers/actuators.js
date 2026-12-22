(function (global) {
  'use strict';

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  function finiteOr(v, fallback) {
    return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  }

  /**
   * Lagged actuator state model separating target setpoints from physical ramp progress.
   * Internal positions stay floating-point (`_raw`) so small timesteps never stall from rounding.
   */
  function createActuators() {
    return {
      zoneALightPct:  { target: 40,   current: 40,   _raw: 40,   ratePerSec: 12.5, min: 0, max: 100 },
      zoneBDamperPct: { target: 15,   current: 15,   _raw: 15,   ratePerSec: 10,   min: 0, max: 100 },
      serverCooling:  { target: 0.45, current: 0.45, _raw: 0.45, ratePerSec: 0.14, min: 0, max: 1 }
    };
  }

  function moveToward(cur, target, maxStep) {
    const safeCur = finiteOr(cur, 0);
    const safeTarget = finiteOr(target, safeCur);
    const safeStep = Math.max(0, finiteOr(maxStep, 0));
    if (safeStep <= 0) return safeCur;
    if (Math.abs(safeTarget - safeCur) <= safeStep) return safeTarget;
    return safeCur + Math.sign(safeTarget - safeCur) * safeStep;
  }

  function advanceChannel(ch, dt, roundDigits) {
    if (!ch) return;
    const min = finiteOr(ch.min, 0);
    const max = finiteOr(ch.max, 100);
    const raw = finiteOr(ch._raw, finiteOr(ch.current, min));
    const target = clamp(finiteOr(ch.target, raw), min, max);
    const rate = Math.max(0, finiteOr(ch.ratePerSec, 0));
    const nextRaw = clamp(moveToward(raw, target, rate * dt), min, max);
    ch.target = target;
    ch._raw = nextRaw;
    if (roundDigits === 0) ch.current = Math.round(nextRaw);
    else ch.current = parseFloat(nextRaw.toFixed(roundDigits));
  }

  function stepActuators(actuators, faults = {}, ZONES = null, dtSeconds = 2) {
    if (!actuators) return;
    const dt = Math.max(0, finiteOr(dtSeconds, 0));
    if (dt === 0 && !(faults && faults.hvacFail)) {
      if (ZONES && ZONES.B && actuators.zoneBDamperPct) {
        ZONES.B.damper = actuators.zoneBDamperPct.current;
      }
      return;
    }

    advanceChannel(actuators.zoneALightPct, dt, 0);
    advanceChannel(actuators.zoneBDamperPct, dt, 0);

    if (faults && faults.hvacFail) {
      if (actuators.serverCooling) {
        actuators.serverCooling.target = 0;
        actuators.serverCooling._raw = 0;
        actuators.serverCooling.current = 0;
      }
    } else {
      advanceChannel(actuators.serverCooling, dt, 2);
    }

    if (ZONES && ZONES.B && actuators.zoneBDamperPct) {
      ZONES.B.damper = actuators.zoneBDamperPct.current;
    }
  }

  const api = { createActuators, stepActuators, moveToward };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.SmartOffice = global.SmartOffice || {};
  Object.assign(global.SmartOffice, api);
})(typeof globalThis !== 'undefined' ? globalThis : window);
