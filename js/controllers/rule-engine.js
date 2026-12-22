(function (global) {
  'use strict';

  const LOAD_SHED_THRESHOLD_KW = 18.0;
  const LOAD_SHED_RELEASE_KW = 16.5;

  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  function createDefaultRules() {
    return [
      { id: 'dimOnLux',   name: 'Daylight Harvesting', cond: 'Zone A Lux > 350',   action: 'Adjust Zone A lights proportionally', on: true, triggers: 14, lastFired: false },
      { id: 'boostOnCo2', name: 'Ventilation Boost',   cond: 'Zone B CO₂ > limit', action: 'Open Zone B damper to 55%',           on: true, triggers: 3,  lastFired: false },
      { id: 'coolOnSrv',  name: 'Thermal Guard',       cond: 'Zone E Temp > limit',action: 'Ramp Server MAX COOL actuator',       on: true, triggers: 5,  lastFired: false },
      { id: 'vacantOff',  name: 'Vacancy Cutoff',      cond: 'Zone B occ == 0',    action: 'Shutdown Meeting AC/Lux',             on: true, triggers: 8,  lastFired: false }
    ];
  }

  const RULE_ACTIONS = {
    dimOnLux({ ZONES, actuators }) {
      ZONES.A.lightsOn = true;
      const lux = Number.isFinite(ZONES.A.lux) ? ZONES.A.lux : 0;
      const targetPct = clamp(Math.round((560 - lux) / 3.2), 25, 90);
      actuators.zoneALightPct.target = targetPct;
    },
    boostOnCo2({ ZONES, actuators }) {
      actuators.zoneBDamperPct.target = 55;
      ZONES.B.damper = actuators.zoneBDamperPct.current;
    },
    coolOnSrv({ S, ZONES, actuators }) {
      if (S.scenario === 'outage' || (S.faults && S.faults.hvacFail) || (S.manualAcOff && S.manualAcOff.E)) {
        ZONES.E.acOn = false;
        actuators.serverCooling.target = 0;
        return;
      }
      ZONES.E.acOn = true;
      actuators.serverCooling.target = 1.0;
    },
    vacantOff({ S, ZONES }) {
      S.vacantCutoffApplied = true;
      ZONES.B.acOn = false;
      ZONES.B.lightsOn = false;
    }
  };

  function isRuleEnabled(rules, id) {
    const r = rules.find(x => x.id === id);
    return !!(r && r.on);
  }

  /**
   * Evaluates automation rules with hysteresis deadbands plus hysteresis-guarded peak load shedding.
   * Reads true environmental states when present (`trueCo2`, `trueTemp`) to prevent noise chatter.
   */
  function evaluateRules({ S, ZONES, actuators }) {
    const prev = Object.fromEntries(S.rules.map(r => [r.id, !!r.lastFired]));
    const luxA = Number.isFinite(ZONES.A.lux) ? ZONES.A.lux : 0;
    const co2B = Number.isFinite(ZONES.B.trueCo2) ? ZONES.B.trueCo2 : (Number.isFinite(ZONES.B.co2) ? ZONES.B.co2 : 0);
    const tempE = Number.isFinite(ZONES.E.trueTemp) ? ZONES.E.trueTemp : (Number.isFinite(ZONES.E.temp) ? ZONES.E.temp : 0);
    const co2Lim = Number.isFinite(S.thresholds.co2B) ? S.thresholds.co2B : 550;
    const srvLim = Number.isFinite(S.thresholds.srvTemp) ? S.thresholds.srvTemp : 27.0;

    const checks = {
      dimOnLux: !!(S.auto.autoDim && (prev.dimOnLux ? luxA > 310 : luxA > 350)),
      boostOnCo2: prev.boostOnCo2 ? co2B > (co2Lim - 40) : co2B > co2Lim,
      coolOnSrv: prev.coolOnSrv ? tempE > (srvLim - 1.2) : tempE > srvLim,
      vacantOff: !!(S.auto.mrAutoOff && ZONES.B.occ === 0)
    };

    S.rules.forEach(r => {
      const hit = r.on && !!checks[r.id];
      if (hit && !r.lastFired) r.triggers++;
      r.lastFired = hit;
      if (hit && typeof RULE_ACTIONS[r.id] === 'function') {
        RULE_ACTIONS[r.id]({ S, ZONES, actuators });
      }
    });

    if (!checks.dimOnLux || !isRuleEnabled(S.rules, 'dimOnLux')) {
      actuators.zoneALightPct.target = (S.auto.nightMode || S.scenario === 'night') ? 20 : (S.auto.autoDim ? 45 : 100);
    }
    if (!checks.boostOnCo2 || !isRuleEnabled(S.rules, 'boostOnCo2')) {
      actuators.zoneBDamperPct.target = 15;
    }
    if (!checks.coolOnSrv || !isRuleEnabled(S.rules, 'coolOnSrv')) {
      actuators.serverCooling.target = (S.scenario === 'outage' || (S.faults && S.faults.hvacFail) || (S.manualAcOff && S.manualAcOff.E)) ? 0 : 0.45;
    }
    if (!checks.vacantOff && S.vacantCutoffApplied && ZONES.B.occ > 0) {
      S.vacantCutoffApplied = false;
      if (!(S.manualAcOff && S.manualAcOff.B)) ZONES.B.acOn = true;
      ZONES.B.lightsOn = true;
    }

    // Hysteresis-guarded peak load shedding prevents chattering around LOAD_SHED_THRESHOLD_KW
    const curKw = Number.isFinite(S.energy) ? S.energy : 0;
    const isPeakScenario = S.scenario === 'rush' || S.scenario === 'overheat' || S.scenario === 'heatwave';
    const peakDemand = isPeakScenario || (S.loadShedActive ? curKw >= LOAD_SHED_RELEASE_KW : curKw >= LOAD_SHED_THRESHOLD_KW);
    S.loadShedActive = !!(S.auto.loadShed && peakDemand && S.scenario !== 'night' && S.scenario !== 'weekend' && S.scenario !== 'outage');
  }

  function applyZoneAutomation({ S, ZONES, actuators }) {
    const night = S.auto.nightMode || S.scenario === 'night' || S.scenario === 'maintenance';
    const outage = S.scenario === 'outage';
    const weekend = S.scenario === 'weekend';
    const shed = !!S.loadShedActive;
    const pctA = actuators ? actuators.zoneALightPct.current : 40;
    const tempE = Number.isFinite(ZONES.E.trueTemp) ? ZONES.E.trueTemp : ZONES.E.temp;

    ZONES.A.lights = outage ? 'EMERG ONLY' : ((!ZONES.A.lightsOn || ((night || weekend) && ZONES.A.occ === 0)) ? 'OFF' : (night ? 'ON 20%' : `ON ${pctA}%`));
    ZONES.B.lights = outage ? 'OFF' : ((S.vacantCutoffApplied && S.auto.mrAutoOff && ZONES.B.occ === 0)
      ? 'AUTO OFF'
      : (!ZONES.B.lightsOn ? 'OFF' : (S.auto.mrAutoOff && ZONES.B.occ === 0 ? 'AUTO OFF' : 'ON 100%')));
    ZONES.C.lights = outage ? 'OFF' : ((!ZONES.C.lightsOn || ((night || weekend) && ZONES.C.occ === 0)) ? 'OFF' : (night ? 'ON 20%' : (shed ? 'ON 40% [SHED]' : 'ON 60%')));
    ZONES.D.lights = outage ? 'OFF' : ((!ZONES.D.lightsOn || ((night || weekend) && ZONES.D.occ === 0)) ? 'OFF' : (night ? 'ON 20%' : (shed ? 'ON 30% [SHED]' : 'ON 50%')));
    ZONES.E.lights = (!ZONES.E.lightsOn || ZONES.E.occ === 0) ? 'OFF' : 'ON 100%';

    const smokeStop = !!(S.faults && S.faults.smoke);
    const fmtSp = (base) => `${(base + (shed ? 0.5 : 0)).toFixed(shed ? 1 : 0)}°C`;
    ZONES.A.ac = smokeStop ? 'SMOKE STOP' : (outage ? 'UPS OFF' : (!ZONES.A.acOn ? 'OFF' : (S.auto.occAC && ZONES.A.occ === 0 ? (night || weekend ? 'NIGHT OFF' : 'ECO STANDBY') : `ON ${fmtSp(23)}`)));
    ZONES.B.ac = smokeStop ? 'SMOKE STOP' : (outage ? 'UPS OFF' : ((S.vacantCutoffApplied && S.auto.mrAutoOff && ZONES.B.occ === 0)
      ? 'AUTO OFF'
      : (!ZONES.B.acOn ? 'OFF' : (S.auto.mrAutoOff && ZONES.B.occ === 0 ? 'AUTO OFF' : (shed ? 'SHED 23°C' : `ON ${fmtSp(22)}`)))));
    ZONES.C.ac = smokeStop ? 'SMOKE STOP' : (outage ? 'UPS OFF' : (!ZONES.C.acOn ? 'OFF' : (S.auto.occAC && ZONES.C.occ === 0 ? (night || weekend ? 'NIGHT OFF' : 'ECO STANDBY') : (shed ? 'SHED 23°C' : `ON ${fmtSp(22)}`))));
    ZONES.D.ac = smokeStop ? 'SMOKE STOP' : (outage ? 'UPS OFF' : (!ZONES.D.acOn ? 'OFF' : (S.auto.occAC && ZONES.D.occ === 0 ? (night || weekend ? 'NIGHT OFF' : 'ECO STANDBY') : (shed ? 'SHED 25°C' : `ON ${fmtSp(24)}`))));
    ZONES.E.ac = (S.faults && S.faults.hvacFail)
      ? 'HVAC FAULT'
      : (outage ? 'UPS OFF' : (!ZONES.E.acOn ? 'OFF' : (tempE > S.thresholds.srvTemp ? 'MAX COOL [CRIT]' : 'MAX COOL')));
  }

  const api = { LOAD_SHED_THRESHOLD_KW, LOAD_SHED_RELEASE_KW, createDefaultRules, RULE_ACTIONS, evaluateRules, applyZoneAutomation };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.SmartOffice = global.SmartOffice || {};
  Object.assign(global.SmartOffice, api);
})(typeof globalThis !== 'undefined' ? globalThis : window);
