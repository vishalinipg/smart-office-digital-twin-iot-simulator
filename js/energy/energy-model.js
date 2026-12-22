(function (global) {
  'use strict';

  /**
   * Illustrative equipment power profile assumptions (all power in kW, NOT utility-metered values).
   */
  const EQUIPMENT_PROFILES = {
    workstationKw: { A: 0.22, B: 0.14, C: 0.18, D: 0.08 },
    basePlugKw:    { A: 0.80, B_occ: 0.25, B_idle: 0.05, C: 0.20, D_norm: 0.65, D_shed: 0.35 },
    lightingMaxKw: { A: 1.35, B: 0.48, C: 0.36, D: 0.42, E: 0.18 },
    hvacNomKw:     { A: 1.85, B: 1.05, C: 0.55, D: 0.72, E_base: 0.65, E_coolSpan: 0.95 },
    serverBaseKw:  2.75,
    serverHeatSlopeKwPerC: 0.22,
    auxNormKw:     0.60,
    auxShedKw:     0.25
  };

  function finiteOr(v, fallback) {
    return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  }

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  /**
   * Computes deterministic equipment-profile loads (kW) from true zone/actuator states.
   * Ensures sum(zonePwr.A..E) + otherPwr === totalKw consistently (no mismatched jitter across sums).
   *
   * Energy identity: E_kWh = Σ P_kW * Δt_hours
   */
  function computeEquipmentLoads({ S, ZONES, actuators }) {
    const P = EQUIPMENT_PROFILES;
    const rawLightPctA = actuators && actuators.zoneALightPct ? finiteOr(actuators.zoneALightPct.current, 40) : 40;
    const lightPctA = clamp(rawLightPctA / 100, 0, 1);
    const nightScale = (S.auto.nightMode || S.scenario === 'night') ? 0.35 : 1.0;
    const shed = !!S.loadShedActive;
    const occOf = (z) => Math.max(0, finiteOr(z && z.occ, 0));

    // 0. Grid outage: utility mains drop to 0 kW; critical Zone E + emergency egress stay online on 24V UPS battery
    const isOutage = S.scenario === 'outage';
    const isNightClosed = (S.auto.nightMode || S.scenario === 'night' || S.scenario === 'weekend') && occOf(ZONES.A) === 0 && occOf(ZONES.B) === 0 && occOf(ZONES.C) === 0 && occOf(ZONES.D) === 0;
    const wsA = isOutage ? 0 : occOf(ZONES.A) * P.workstationKw.A + (isNightClosed ? 0.12 : (occOf(ZONES.A) === 0 ? 0.35 : P.basePlugKw.A));
    const wsB = isOutage ? 0 : occOf(ZONES.B) * P.workstationKw.B + (occOf(ZONES.B) > 0 ? P.basePlugKw.B_occ : P.basePlugKw.B_idle);
    const wsC = isOutage ? 0 : occOf(ZONES.C) * P.workstationKw.C + (isNightClosed ? 0.04 : P.basePlugKw.C);
    const wsD = isOutage ? 0 : occOf(ZONES.D) * P.workstationKw.D + (isNightClosed ? 0.22 : (shed ? P.basePlugKw.D_shed : P.basePlugKw.D_norm)); // Fridge keeps running overnight
    const wsRaw = wsA + wsB + wsC + wsD;

    // 2. Lighting (kW) — zero active lighting when lightsOff, outage (emergency only), or empty overnight/weekend
    const lA = (isOutage || !ZONES.A.lightsOn || isNightClosed || (nightScale < 1 && occOf(ZONES.A) === 0)) ? 0.02 : P.lightingMaxKw.A * lightPctA * nightScale;
    const lB = (isOutage || !ZONES.B.lightsOn || isNightClosed || (occOf(ZONES.B) === 0 && S.auto.mrAutoOff)) ? 0.02 : P.lightingMaxKw.B;
    const lC = (isOutage || !ZONES.C.lightsOn || isNightClosed || (nightScale < 1 && occOf(ZONES.C) === 0)) ? 0.02 : P.lightingMaxKw.C * (nightScale < 1 ? 0.35 : (shed ? 0.40 : 0.60));
    const lD = (isOutage || !ZONES.D.lightsOn || isNightClosed || (nightScale < 1 && occOf(ZONES.D) === 0)) ? 0.02 : P.lightingMaxKw.D * (nightScale < 1 ? 0.35 : (shed ? 0.30 : 0.50));
    const lE = (ZONES.E.lightsOn && occOf(ZONES.E) > 0) ? P.lightingMaxKw.E : 0.01;
    const lightRaw = lA + lB + lC + lD + lE;

    // 3. HVAC (kW) — honors hvacFail, smokeStop interlock, manual shutoff, night-empty comfort zones & grid outage (no CRAC on 24V UPS)
    const hvacFail = !!(S.faults && S.faults.hvacFail);
    const smokeStop = !!(S.faults && S.faults.smoke);
    const srvAcOff = isOutage || hvacFail || ZONES.E.acOn === false;
    const coolEff = srvAcOff ? 0 : clamp(actuators && actuators.serverCooling ? finiteOr(actuators.serverCooling.current, 0.45) : 0.45, 0, 1);
    const damperBoost = clamp((finiteOr(ZONES.B.damper, 15) - 15) / 40, 0, 2.2);
    const hvA = (isOutage || smokeStop || !ZONES.A.acOn) ? (isOutage ? 0 : 0.05) : (S.auto.occAC && occOf(ZONES.A) === 0 ? (nightScale < 1 || S.scenario === 'weekend' ? 0.05 : 0.55) : P.hvacNomKw.A * (S.scenario === 'heatwave' ? 1.25 : 1));
    const hvB = (isOutage || smokeStop || !ZONES.B.acOn) ? (isOutage ? 0 : 0.04) : (S.auto.mrAutoOff && occOf(ZONES.B) === 0 ? 0.04 : (shed ? 0.85 : P.hvacNomKw.B * (S.scenario === 'heatwave' ? 1.25 : 1)) + damperBoost * 0.28);
    const hvC = (isOutage || smokeStop || !ZONES.C.acOn) ? (isOutage ? 0 : 0.03) : (S.auto.occAC && occOf(ZONES.C) === 0 ? (nightScale < 1 || S.scenario === 'weekend' ? 0.03 : 0.25) : (shed ? 0.36 : P.hvacNomKw.C * (S.scenario === 'heatwave' ? 1.2 : 1)));
    const hvD = (isOutage || smokeStop || !ZONES.D.acOn) ? (isOutage ? 0 : 0.03) : (S.auto.occAC && occOf(ZONES.D) === 0 ? (nightScale < 1 || S.scenario === 'weekend' ? 0.03 : 0.30) : (shed ? 0.42 : P.hvacNomKw.D * (S.scenario === 'heatwave' ? 1.2 : 1)));
    const hvE = isOutage ? 0.06 : (srvAcOff ? 0.06 : P.hvacNomKw.E_base + coolEff * P.hvacNomKw.E_coolSpan);
    const hvacRaw = hvA + hvB + hvC + hvD + hvE;

    // 4. Server rack (uses trueTemp relative to 22°C cold-aisle baseline) & shared floor auxiliary (kW)
    const tempE = Number.isFinite(ZONES.E.trueTemp) ? ZONES.E.trueTemp : finiteOr(ZONES.E.temp, 22.8);
    const srvRaw = P.serverBaseKw + Math.max(0, tempE - 22) * P.serverHeatSlopeKwPerC;
    const otherRaw = isOutage ? 0.15 : (isNightClosed ? 0.25 : (shed ? P.auxShedKw : P.auxNormKw));

    const round2 = (v) => parseFloat(Math.max(0, finiteOr(v, 0)).toFixed(2));
    const wsPwr = round2(wsRaw);
    const lightPwr = round2(lightRaw);
    const hvacPwr = round2(hvacRaw);
    const srvPwr = round2(srvRaw);
    const otherPwr = round2(otherRaw);

    const zA = round2(wsA + lA + hvA);
    const zB = round2(wsB + lB + hvB);
    const zC = round2(wsC + lC + hvC);
    const zD = round2(wsD + lD + hvD);
    const zE = round2(srvRaw + lE + hvE);
    const zonePwr = { A: zA, B: zB, C: zC, D: zD, E: zE };

    // On grid outage, total utility mains draw reports 0.0 kW; off-grid battery load is exposed separately as upsLoadKw
    const totalKw = isOutage ? 0 : round2(wsPwr + lightPwr + hvacPwr + srvPwr + otherPwr);
    const upsLoadKw = isOutage ? round2(zA + zB + zC + zD + zE + otherPwr) : 0;

    // Counterfactual unautomated baseline (full lighting, no occupancy setback, no load shedding)
    const unautoWs = wsA + wsB + wsC + (occOf(ZONES.D) * P.workstationKw.D + P.basePlugKw.D_norm);
    const unautoLight = P.lightingMaxKw.A + P.lightingMaxKw.B + P.lightingMaxKw.C + P.lightingMaxKw.D + P.lightingMaxKw.E;
    const unautoHvac = P.hvacNomKw.A + P.hvacNomKw.B + P.hvacNomKw.C + P.hvacNomKw.D + (srvAcOff ? 0.06 : P.hvacNomKw.E_base + 0.50);
    const unautomatedKw = round2(unautoWs + unautoLight + unautoHvac + srvRaw + P.auxNormKw);

    return { wsPwr, lightPwr, hvacPwr, srvPwr, otherPwr, totalKw, upsLoadKw, unautomatedKw, zonePwr, isOutage };
  }

  /**
   * Integrates cumulative session energy (kWh) = Σ P_kW * Δt_hours safely.
   * Zero, negative, or non-finite dtHours leave cumulative counters untouched.
   */
  function integrateEnergyTick({ S, load, dtHours }) {
    if (!load) return;
    const totalKw = Math.max(0, finiteOr(load.totalKw, 0));
    const unautoKw = Math.max(0, finiteOr(load.unautomatedKw, totalKw));
    S.wsPwr = Math.max(0, finiteOr(load.wsPwr, 0));
    S.lightPwr = Math.max(0, finiteOr(load.lightPwr, 0));
    S.hvacPwr = Math.max(0, finiteOr(load.hvacPwr, 0));
    S.srvPwr = Math.max(0, finiteOr(load.srvPwr, 0));
    S.otherPwr = Math.max(0, finiteOr(load.otherPwr, 0));
    S.energy = totalKw;
    S.upsLoadKw = Math.max(0, finiteOr(load.upsLoadKw, 0));
    S.zonePwr = load.zonePwr || S.zonePwr;

    const safeDt = finiteOr(dtHours, 0);
    if (safeDt > 0) {
      const prevE = Math.max(0, finiteOr(S.energyKwh, 0));
      const prevS = Math.max(0, finiteOr(S.savedKwh, 0));
      S.energyKwh = prevE + totalKw * safeDt;
      // Never credit a utility blackout as counterfactual "energy savings"
      if (!load.isOutage && S.scenario !== 'outage') {
        S.savedKwh = prevS + Math.max(0, unautoKw - totalKw) * safeDt;
      }
    }
  }

  const api = { EQUIPMENT_PROFILES, computeEquipmentLoads, integrateEnergyTick };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.SmartOffice = global.SmartOffice || {};
  Object.assign(global.SmartOffice, api);
})(typeof globalThis !== 'undefined' ? globalThis : window);
