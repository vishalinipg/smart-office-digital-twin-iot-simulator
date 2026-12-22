(function (global) {
  'use strict';

  /**
   * Simplified indoor CO2 model parameters (illustrative first-order box model,
   * NOT physically validated building/ASHRAE performance).
   */
  const OUTDOOR_CO2_PPM = 390;
  const CO2_MODEL = {
    OUTDOOR_PPM: OUTDOOR_CO2_PPM,
    // Sedentary exhalation rate (~0.005 L/s = 18 L/h per occupant).
    // In a 100 m³ (100,000 L) room: 1 occupant contributes 0.005 / 100,000 * 1e6 = 0.05 ppm/s (3 ppm/min, 180 ppm/h).
    // In a 240 m³ (240,000 L) room: 16 occupants contribute (16 * 0.005) / 240,000 * 1e6 = 0.3333 ppm/s (20 ppm/min).
    EXHALATION_L_PER_SEC: 0.005,
    DEFAULT_VOLUME_M3: 240,
    MIN_VOLUME_M3: 10,
    MIN_DAMPER_PCT: 0,
    MAX_DAMPER_PCT: 100,
    DEFAULT_DAMPER_PCT: 15,
    // Intentional minimum infiltration / background ventilation rate (ACH = air changes per hour) at 0% damper.
    MIN_INFILTRATION_ACH: 0.5,
    // Additional ACH per 1% damper opening (15% -> 1.25 ACH, 55% -> 3.25 ACH, 100% -> 5.5 ACH).
    DAMPER_ACH_PER_PCT: 0.05,
    MIN_PPM: 350,
    MAX_PPM: 5000,
    SENSOR_NOISE_PPM: 2.5
  };

  /**
   * Simplified Zone E (Server Room) lumped-capacitance thermal parameters.
   * Coefficients use illustrative °C/min rates for a single-rack room; NOT CFD-validated.
   */
  const THERMAL_MODEL = {
    MIN_TEMP_C: 15.0,                  // °C — lower numerical clamp
    MAX_TEMP_C: 45.0,                  // °C — upper numerical clamp
    DEFAULT_TEMP_C: 22.8,              // °C — ASHRAE cold-aisle nominal server inlet
    BASE_HEAT_RATE_C_PER_MIN: 0.28,    // °C/min — nominal rack heat gain
    OVERHEAT_HEAT_RATE_C_PER_MIN: 0.55,// °C/min — elevated rack heat gain
    HEAT_PER_OCCUPANT_C_PER_MIN: 0.04, // °C/min per occupant inside Zone E
    MAX_COOL_RATE_C_PER_MIN: 0.72,     // °C/min — cooling rate at coolingEffort = 1.0
    AMBIENT_COUPLING_PER_MIN: 0.06,    // 1/min — first-order relaxation rate toward room equilibrium
    DEFAULT_COOLING_EFFORT: 0.45,      // dimensionless [0..1] when actuator is omitted
    HVAC_FAIL_EQUILIBRIUM_C: 36.0,     // °C — uncooled room equilibrium target
    COOLING_EQ_DROP_C: 2.5,            // °C — equilibrium shift per unit coolingEffort [0..1]
    LOAD_SHED_OFFSET_C: 0.5,           // °C — comfort-zone drift allowed during load shedding
    SENSOR_NOISE_C: 0.08               // °C — BMP280 measurement noise half-range
  };

  /**
   * Simplified comfort-zone lumped-capacitance thermal & humidity parameters (Zones A..D).
   * Illustrative rates for demonstrating HVAC ON/OFF, diurnal solar gain, and occupancy coupling.
   */
  const COMFORT_MODEL = {
    MIN_TEMP_C: 16.0,
    MAX_TEMP_C: 40.0,
    MIN_HUM_PCT: 25.0,
    MAX_HUM_PCT: 92.0,
    // Outdoor diurnal swing around daily mean (coolest ~02:30-04:30, warmest ~14:30 afternoon peak)
    OUTDOOR_OFFSET_C: 3.0,
    OUTDOOR_SWING_C: 4.8,
    OUTDOOR_HUM_SWING_PCT: 10.0,
    // First-order thermal relaxation rates (1/min)
    AC_ON_RATE_PER_MIN: 0.08,         // Active HVAC pulls toward setpoint smoothly
    AC_OFF_RATE_PER_MIN: 0.025,       // Uncooled envelope drifts gradually toward outdoor + internal gains
    HUM_ON_RATE_PER_MIN: 0.06,        // AC dehumidification rate
    HUM_OFF_RATE_PER_MIN: 0.022,      // Natural drift toward outdoor RH + occupant moisture
    OCC_HEAT_C_PER_PERSON: 0.09,      // Internal body + workstation gain when uncooled (°C/person)
    EQUIP_GAIN_C: { A: 1.8, B: 0.8, C: 1.0, D: 1.4 },
    SETPOINT_C: { A: 23.0, B: 22.0, C: 22.0, D: 24.0 },
    ECO_STANDBY_OFFSET_C: 1.2,
    AC_TARGET_RH_PCT: 52.0,
    SENSOR_NOISE_C: 0.14,
    SENSOR_NOISE_RH: 0.8
  };

  function getOutdoorConditions(simHour, baseTempC = 23.2, baseHumPct = 58) {
    const h = ((finiteOr(simHour, 10.5) % 24) + 24) % 24;
    // Smooth 24-hour thermal wave: minimum ~02:30 (-1), rising morning, peaking ~14:30 (+1), cooling toward night
    const diurnalWave = Math.sin(((h - 8.5) / 24) * Math.PI * 2);
    // Solar irradiance wave: 0 overnight (19:00-06:00), peaks at 12:30
    const sunWave = Math.max(0, Math.sin(((h - 6) / 13) * Math.PI));
    const outdoorTempC = finiteOr(baseTempC, 23.2) + COMFORT_MODEL.OUTDOOR_OFFSET_C + diurnalWave * COMFORT_MODEL.OUTDOOR_SWING_C;
    const outdoorHumPct = clamp(
      finiteOr(baseHumPct, 58) - diurnalWave * COMFORT_MODEL.OUTDOOR_HUM_SWING_PCT,
      COMFORT_MODEL.MIN_HUM_PCT,
      COMFORT_MODEL.MAX_HUM_PCT
    );
    return { diurnalWave, sunWave, outdoorTempC, outdoorHumPct };
  }

  /**
   * Closed-form first-order comfort-zone temperature integration (timestep-independent).
   * - When AC is ON: smoothly tracks zone setpoint (+ slight solar/eco/load-shed bias).
   * - When AC is OFF (manual off, vacant cutoff, or hvacFail): gradually drifts toward
   *   outdoor diurnal temperature plus occupant & equipment heat gains.
   */
  function integrateComfortTemp(currentTempC, {
    zoneKey = 'A', occ = 0, acOn = true, ecoStandby = false, loadShed = false,
    outdoorTempC = 26.0, diurnalWave = 0, dtSeconds = 0
  } = {}) {
    const sp = COMFORT_MODEL.SETPOINT_C[zoneKey] || 23.0;
    const startTemp = clamp(finiteOr(currentTempC, sp), COMFORT_MODEL.MIN_TEMP_C, COMFORT_MODEL.MAX_TEMP_C);
    const dt = finiteOr(dtSeconds, 0);
    if (dt <= 0) return startTemp;

    const safeOcc = Math.max(0, finiteOr(occ, 0));
    const eqGain = COMFORT_MODEL.EQUIP_GAIN_C[zoneKey] || 1.0;
    const shedOff = loadShed ? THERMAL_MODEL.LOAD_SHED_OFFSET_C : 0;

    let targetC, ratePerMin;
    if (acOn) {
      // Slight realistic noon/occupancy ripple even under active HVAC (peak noon slightly warmer than cool night)
      targetC = sp + diurnalWave * 0.45 + (ecoStandby ? COMFORT_MODEL.ECO_STANDBY_OFFSET_C : 0) + shedOff + safeOcc * 0.025;
      ratePerMin = COMFORT_MODEL.AC_ON_RATE_PER_MIN;
    } else {
      // Uncooled room gradually climbs toward outdoor temperature + body/computer/pantry heat load
      targetC = outdoorTempC + eqGain + safeOcc * COMFORT_MODEL.OCC_HEAT_C_PER_PERSON;
      ratePerMin = COMFORT_MODEL.AC_OFF_RATE_PER_MIN;
    }

    const nextTemp = targetC + (startTemp - targetC) * Math.exp(-ratePerMin * (dt / 60));
    if (!Number.isFinite(nextTemp)) return startTemp;
    return clamp(nextTemp, COMFORT_MODEL.MIN_TEMP_C, COMFORT_MODEL.MAX_TEMP_C);
  }

  /**
   * Closed-form indoor humidity integration coupled to AC dehumidification, outdoor RH, and occupancy.
   */
  function integrateHumidity(currentHumPct, {
    acOn = true, outdoorHumPct = 58, occ = 0, dtSeconds = 0
  } = {}) {
    const startHum = clamp(finiteOr(currentHumPct, 56), COMFORT_MODEL.MIN_HUM_PCT, COMFORT_MODEL.MAX_HUM_PCT);
    const dt = finiteOr(dtSeconds, 0);
    if (dt <= 0) return startHum;
    const safeOcc = Math.max(0, finiteOr(occ, 0));
    const targetHum = acOn
      ? clamp(COMFORT_MODEL.AC_TARGET_RH_PCT + safeOcc * 0.18 + (outdoorHumPct - 58) * 0.15, COMFORT_MODEL.MIN_HUM_PCT, COMFORT_MODEL.MAX_HUM_PCT)
      : clamp(outdoorHumPct + safeOcc * 0.35, COMFORT_MODEL.MIN_HUM_PCT, COMFORT_MODEL.MAX_HUM_PCT);
    const rate = acOn ? COMFORT_MODEL.HUM_ON_RATE_PER_MIN : COMFORT_MODEL.HUM_OFF_RATE_PER_MIN;
    const nextHum = targetHum + (startHum - targetHum) * Math.exp(-rate * (dt / 60));
    if (!Number.isFinite(nextHum)) return startHum;
    return clamp(nextHum, COMFORT_MODEL.MIN_HUM_PCT, COMFORT_MODEL.MAX_HUM_PCT);
  }

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  function finiteOr(v, fallback) {
    return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  }

  function jitter(rngFn, base, range, deterministic) {
    if (deterministic || typeof rngFn !== 'function') return base;
    return base + (rngFn() * 2 - 1) * range;
  }

  /**
   * Integrates simplified single-zone CO2 concentration over dtSeconds using the exact
   * closed-form solution of dC/dt = G - k*(C - C_out), where:
   *   G = (occ * 0.005 L/s / (volumeM3 * 1000 L)) * 1e6   [ppm/s]
   *   k = (MIN_INFILTRATION_ACH + damperPct * DAMPER_ACH_PER_PCT) / 3600   [1/s]
   *
   * Because the analytical step is exact for constant inputs, equivalent durations split
   * into different timestep sizes produce identical results (modulo floating-point rounding).
   */
  function integrateZoneCo2(currentPpm, occ, volumeM3, damperPct, dtSeconds) {
    const startPpm = clamp(finiteOr(currentPpm, CO2_MODEL.OUTDOOR_PPM), CO2_MODEL.MIN_PPM, CO2_MODEL.MAX_PPM);
    const dt = finiteOr(dtSeconds, 0);
    if (dt <= 0) return startPpm;

    const safeOcc = Math.max(0, finiteOr(occ, 0));
    const safeVolM3 = Math.max(
      CO2_MODEL.MIN_VOLUME_M3,
      typeof volumeM3 === 'number' && Number.isFinite(volumeM3) && volumeM3 > 0
        ? volumeM3
        : CO2_MODEL.DEFAULT_VOLUME_M3
    );
    const safeDamper = clamp(
      finiteOr(damperPct, CO2_MODEL.DEFAULT_DAMPER_PCT),
      CO2_MODEL.MIN_DAMPER_PCT,
      CO2_MODEL.MAX_DAMPER_PCT
    );

    const volLiters = safeVolM3 * 1000;
    const genPpmPerSec = ((safeOcc * CO2_MODEL.EXHALATION_L_PER_SEC) / volLiters) * 1e6;
    const ach = CO2_MODEL.MIN_INFILTRATION_ACH + safeDamper * CO2_MODEL.DAMPER_ACH_PER_PCT;
    const exchangePerSec = ach / 3600;

    let nextPpm;
    if (exchangePerSec <= 0) {
      nextPpm = startPpm + genPpmPerSec * dt;
    } else {
      const eqPpm = CO2_MODEL.OUTDOOR_PPM + genPpmPerSec / exchangePerSec;
      nextPpm = eqPpm + (startPpm - eqPpm) * Math.exp(-exchangePerSec * dt);
    }

    if (!Number.isFinite(nextPpm)) return startPpm;
    return clamp(nextPpm, CO2_MODEL.MIN_PPM, CO2_MODEL.MAX_PPM);
  }

  /**
   * Integrates simplified Zone E server-room temperature over dtSeconds using the exact
   * closed-form solution of dT/dt = (R_heat - R_cool) + a*(T_eq - T).
   */
  function integrateServerTemp(currentTempC, { occ = 0, scenario = 'normal', coolingEffort, hvacFail = false, baseTempC = THERMAL_MODEL.DEFAULT_TEMP_C, dtSeconds = 0 } = {}) {
    const startTemp = clamp(finiteOr(currentTempC, THERMAL_MODEL.DEFAULT_TEMP_C), THERMAL_MODEL.MIN_TEMP_C, THERMAL_MODEL.MAX_TEMP_C);
    const dt = finiteOr(dtSeconds, 0);
    if (dt <= 0) return startTemp;

    const safeOcc = Math.max(0, finiteOr(occ, 0));
    const safeBase = clamp(finiteOr(baseTempC, THERMAL_MODEL.DEFAULT_TEMP_C), THERMAL_MODEL.MIN_TEMP_C, THERMAL_MODEL.MAX_TEMP_C);
    const eff = hvacFail
      ? 0
      : clamp(finiteOr(coolingEffort, THERMAL_MODEL.DEFAULT_COOLING_EFFORT), 0, 1);

    const heatRatePerMin = (scenario === 'overheat' ? THERMAL_MODEL.OVERHEAT_HEAT_RATE_C_PER_MIN : THERMAL_MODEL.BASE_HEAT_RATE_C_PER_MIN)
      + safeOcc * THERMAL_MODEL.HEAT_PER_OCCUPANT_C_PER_MIN;
    const coolRatePerMin = eff * THERMAL_MODEL.MAX_COOL_RATE_C_PER_MIN;
    const ambientEq = hvacFail ? THERMAL_MODEL.HVAC_FAIL_EQUILIBRIUM_C : (safeBase - eff * THERMAL_MODEL.COOLING_EQ_DROP_C);
    const a = THERMAL_MODEL.AMBIENT_COUPLING_PER_MIN;
    const tInf = ambientEq + (heatRatePerMin - coolRatePerMin) / a;

    const dtMin = dt / 60;
    const nextTemp = tInf + (startTemp - tInf) * Math.exp(-a * dtMin);
    if (!Number.isFinite(nextTemp)) return startTemp;
    return clamp(nextTemp, THERMAL_MODEL.MIN_TEMP_C, THERMAL_MODEL.MAX_TEMP_C);
  }

  /**
   * Advances or refreshes environmental state across Zones A..E using only sensorRng.
   *
   * True state vs sensor noise separation:
   * - True continuous state is stored on `zone.trueCo2` (Zones A..D) and `ZONES.E.trueTemp`.
   * - Measurement noise is applied only to the exposed sensor readings (`zone.co2`, `ZONES.E.temp`)
   *   and never fed back into integration.
   *
   * Initialisation vs paused behaviour:
   * - `initialize: true` seeds `trueCo2` and `trueTemp` from scenario baselines.
   * - `advanceTick: false` (paused / UI refresh) preserves existing true state without resetting.
   */
  function stepEnvironment({
    S, ZONES, SCENARIOS, actuators, sensorRng,
    dtSeconds = 2, deterministic = false, advanceTick = true, initialize = false
  }) {
    const sc = (SCENARIOS && SCENARIOS[S.scenario]) || (SCENARIOS && SCENARIOS.normal) || {
      temp: 23.2, hum: 58, co2: 412, noise: 42, lux: 420, tempE: 22.8, noiseB: 68, co2B: 450, co2D: 480
    };
    const baseOutdoor = getOutdoorConditions(S.simHour, sc.temp, sc.hum);
    const diurnalWave = baseOutdoor.diurnalWave;
    const sunWave = clamp(baseOutdoor.sunWave * (Number.isFinite(sc.daylightMult) ? sc.daylightMult : 1), 0, 1.2);
    const outdoorTempC = baseOutdoor.outdoorTempC + (Number.isFinite(sc.outdoorTempBoost) ? sc.outdoorTempBoost : 0);
    const outdoorHumPct = clamp(baseOutdoor.outdoorHumPct + (Number.isFinite(sc.outdoorHumBoost) ? sc.outdoorHumBoost : 0), COMFORT_MODEL.MIN_HUM_PCT, COMFORT_MODEL.MAX_HUM_PCT);
    const isGridOutage = !!sc.gridOutage;
    const hourTempBias = diurnalWave * 0.85;
    const occACOn = !!(S.auto && S.auto.occAC);
    const isNight = !!(S.auto && S.auto.nightMode) || S.scenario === 'night' || S.scenario === 'maintenance' || S.simHour >= 19 || S.simHour < 7;
    const lightPctA = (actuators && actuators.zoneALightPct ? finiteOr(actuators.zoneALightPct.current, 45) : 45) / 100;

    // Natural window daylight + artificial light fixtures (monsoon overcast lowers daylightMult; outage kills non-emergency fixtures)
    const daylightA = S.scenario === 'night' ? 8 : Math.round(12 + sunWave * 390);
    const artificialA = (!isGridOutage && ZONES.A.lightsOn && !(isNight && ZONES.A.occ === 0)) ? Math.round(lightPctA * 210) : 0;
    const targetLuxA = Math.max(8, daylightA + artificialA);

    const updateComfortTemp = (z, zKey, baseOffset, ecoExtra = 0) => {
      const baseSeed = sc.temp + baseOffset + hourTempBias * 0.6 + ecoExtra;
      const fallback = finiteOr(z.temp, baseSeed);
      if (initialize || !Number.isFinite(z.trueTemp)) {
        z.trueTemp = clamp(initialize ? baseSeed : fallback, COMFORT_MODEL.MIN_TEMP_C, COMFORT_MODEL.MAX_TEMP_C);
      } else if (advanceTick && finiteOr(dtSeconds, 0) > 0) {
        // Server Room hvacFail is isolated strictly to Zone E CRAC; smoke interlock & grid outage shut down comfort HVAC
        const acEnabled = !isGridOutage && z.acOn !== false && !(S.faults && S.faults.smoke);
        const ecoStandby = acEnabled && occACOn && z.occ === 0;
        z.trueTemp = integrateComfortTemp(z.trueTemp, {
          zoneKey: zKey,
          occ: z.occ,
          acOn: acEnabled,
          ecoStandby,
          loadShed: !!S.loadShedActive,
          outdoorTempC,
          diurnalWave,
          dtSeconds
        });
      }
      return parseFloat(clamp(jitter(sensorRng, z.trueTemp, COMFORT_MODEL.SENSOR_NOISE_C, deterministic), COMFORT_MODEL.MIN_TEMP_C, COMFORT_MODEL.MAX_TEMP_C).toFixed(1));
    };

    // Coupled indoor humidity per zone (responds to each zone's own AC ON/OFF, outdoor RH, and occupancy)
    const updateZoneHum = (z, seedHum, targetOverride = null, isServerZone = false) => {
      const acOn = !isGridOutage && z.acOn !== false && !(S.faults && (isServerZone ? S.faults.hvacFail : S.faults.smoke));
      if (initialize || !Number.isFinite(z.trueHum)) {
        z.trueHum = clamp(initialize ? finiteOr(seedHum, 56) : finiteOr(z.hum, seedHum), COMFORT_MODEL.MIN_HUM_PCT, COMFORT_MODEL.MAX_HUM_PCT);
      } else if (advanceTick && finiteOr(dtSeconds, 0) > 0) {
        const effOutdoor = targetOverride !== null ? targetOverride : outdoorHumPct;
        z.trueHum = integrateHumidity(z.trueHum, { acOn, outdoorHumPct: effOutdoor, occ: z.occ || 0, dtSeconds });
      }
      return Math.round(clamp(jitter(sensorRng, z.trueHum, COMFORT_MODEL.SENSOR_NOISE_RH, deterministic), COMFORT_MODEL.MIN_HUM_PCT, COMFORT_MODEL.MAX_HUM_PCT));
    };

    const totalOcc = (ZONES.A.occ || 0) + (ZONES.B.occ || 0) + (ZONES.C.occ || 0) + (ZONES.D.occ || 0);
    if (initialize || !Number.isFinite(S.trueHum)) {
      S.trueHum = clamp(initialize ? finiteOr(sc.hum, 58) - diurnalWave * 2.5 : finiteOr(S.hum, 58), COMFORT_MODEL.MIN_HUM_PCT, COMFORT_MODEL.MAX_HUM_PCT);
    } else if (advanceTick && finiteOr(dtSeconds, 0) > 0) {
      const acAOn = !isGridOutage && ZONES.A.acOn !== false && !(S.faults && S.faults.smoke);
      S.trueHum = integrateHumidity(S.trueHum, {
        acOn: acAOn,
        outdoorHumPct,
        occ: totalOcc,
        dtSeconds
      });
    }
    S.outdoorTemp = parseFloat(outdoorTempC.toFixed(1));
    S.outdoorHum = Math.round(outdoorHumPct);

    const ecoOffset = S.loadShedActive ? THERMAL_MODEL.LOAD_SHED_OFFSET_C : 0;
    const occNoiseA = ZONES.A.occ > 0 ? Math.min(54, 28 + ZONES.A.occ * 1.15) : 23;
    const pantryCooking = !!S.pantryActive;
    S.temp = updateComfortTemp(ZONES.A, 'A', 0, 0);
    S.hum = clamp(jitter(sensorRng, S.trueHum, COMFORT_MODEL.SENSOR_NOISE_RH, deterministic), COMFORT_MODEL.MIN_HUM_PCT, COMFORT_MODEL.MAX_HUM_PCT);
    S.noise = jitter(sensorRng, S.scenario === 'night' && ZONES.A.occ === 0 ? 22 : (sc.noise * 0.45 + occNoiseA * 0.55), 2.2, deterministic);
    S.lux = Math.max(5, jitter(sensorRng, targetLuxA, 10, deterministic));
    S.pm25 = Math.round(jitter(sensorRng, S.faults.smoke ? 48 : (11 + (pantryCooking ? 3.5 : 0) + Math.min(5, totalOcc * 0.1)), 1.4, deterministic));
    S.pm10 = Math.round(jitter(sensorRng, S.faults.smoke ? 82 : (23 + (pantryCooking ? 6 : 0) + Math.min(8, totalOcc * 0.18)), 2.4, deterministic));
    S.tvoc = Math.round(jitter(sensorRng, S.faults.smoke ? 390 : (95 + (pantryCooking ? 28 : 0) + Math.min(45, totalOcc * 0.9)), 6, deterministic));
    const pressOffset = Number.isFinite(sc.pressOffset) ? sc.pressOffset : 0;
    S.press = Math.round(jitter(sensorRng, 1013 + pressOffset + diurnalWave * 0.8, 0.8, deterministic));
    S.co = Math.round(jitter(sensorRng, S.faults.smoke ? 45 : (5 + (pantryCooking ? 4 : 0) + Math.min(2, (ZONES.D.occ || 0) * 0.25)), 1.0, deterministic));
    // Power factor reflects load mix (0.00 when utility AC mains are disconnected during grid outage)
    if (isGridOutage) {
      S.pf = 0;
    } else {
      const activeComfortHvac = ['A', 'B', 'C', 'D'].filter(k => ZONES[k].acOn !== false && !(S.faults && S.faults.smoke) && !(isNight && ZONES[k].occ === 0)).length;
      const pfBase = 0.97 - activeComfortHvac * 0.015;
      S.pf = parseFloat(clamp(jitter(sensorRng, pfBase, 0.008, deterministic), 0.85, 0.99).toFixed(2));
    }
    // 24V DC UPS float bus stays nominal ~24.1V on mains (even during non-power alarms like smoke); drains proportionally to load on grid outage
    if (isGridOutage) {
      const upsLoadKw = Math.max(0.5, finiteOr(S.upsLoadKw, 3.0));
      const drainVPerMin = 0.04 + upsLoadKw * 0.018;
      if (initialize || !Number.isFinite(S.trueUps)) S.trueUps = 23.8;
      else if (advanceTick && finiteOr(dtSeconds, 0) > 0) S.trueUps = clamp(S.trueUps - (dtSeconds / 60) * drainVPerMin, 21.0, 24.0);
      S.ups = parseFloat(jitter(sensorRng, S.trueUps, 0.05, deterministic).toFixed(1));
      S.upsPct = Math.round(clamp((S.trueUps - 21.0) / 3.1 * 100, 0, 100));
    } else {
      S.trueUps = 24.1;
      S.upsPct = 100;
      const upsStressed = !!(S.faults && S.faults.commLoss);
      S.ups = parseFloat(jitter(sensorRng, upsStressed ? 23.9 : 24.1, 0.06, deterministic).toFixed(1));
    }

    const updateCo2 = (z, baseCo2) => {
      const fallbackCo2 = finiteOr(z.co2, baseCo2);
      if (initialize || !Number.isFinite(z.trueCo2)) {
        z.trueCo2 = clamp(initialize ? finiteOr(baseCo2, CO2_MODEL.OUTDOOR_PPM) : fallbackCo2, CO2_MODEL.MIN_PPM, CO2_MODEL.MAX_PPM);
      } else if (advanceTick && finiteOr(dtSeconds, 0) > 0) {
        z.trueCo2 = integrateZoneCo2(z.trueCo2, z.occ, z.volumeM3, z.damper, dtSeconds);
      }
      // Measurement noise applied only to exposed sensor reading, never back into z.trueCo2
      const noisyReading = jitter(sensorRng, z.trueCo2, CO2_MODEL.SENSOR_NOISE_PPM, deterministic);
      return Math.round(clamp(noisyReading, CO2_MODEL.MIN_PPM, CO2_MODEL.MAX_PPM));
    };

    // Zone A
    ZONES.A.temp = S.temp;
    ZONES.A.hum = Math.round(S.hum);
    ZONES.A.pm = S.pm25;
    ZONES.A.noise = Math.round(S.noise);
    ZONES.A.lux = Math.round(S.lux);
    ZONES.A.co2 = updateCo2(ZONES.A, sc.co2);
    S.co2 = ZONES.A.co2;
    S.eco2 = Math.max(380, Math.round(ZONES.A.co2 - 4 + (S.tvoc - 120) * 0.08));
    ZONES.A.pir = ZONES.A.occ > 0 ? (deterministic || sensorRng() > 0.08 ? 'ACTIVE' : 'IDLE') : 'IDLE';

    // Zone B (Meeting Rooms MR1 & MR2 with separate noise, lux, and MR2 CO2!)
    const mr1Occ = Math.min(6, ZONES.B.occ || 0);
    const mr2Occ = Math.max(0, (ZONES.B.occ || 0) - 6);
    ZONES.B.temp = updateComfortTemp(ZONES.B, 'B', 0.9, ecoOffset);
    ZONES.B.hum = updateZoneHum(ZONES.B, sc.hum - 2);
    ZONES.B.co2 = updateCo2(ZONES.B, sc.co2B);
    ZONES.B.mr1Noise = Math.round(jitter(sensorRng, mr1Occ > 0 ? Math.min(76, 44 + mr1Occ * 3.8) : 23, 2.2, deterministic));
    ZONES.B.mr2Noise = Math.round(jitter(sensorRng, mr2Occ > 0 ? Math.min(74, 42 + mr2Occ * 3.6) : 23, 2.2, deterministic));
    ZONES.B.noise = Math.max(ZONES.B.mr1Noise, ZONES.B.mr2Noise);
    const luxBTarget = (isGridOutage || !ZONES.B.lightsOn || (isNight && ZONES.B.occ === 0)) ? (isNight ? 12 : Math.round(18 + sunWave * 48)) : (isNight ? 180 : 280);
    ZONES.B.mr1Lux = Math.round(jitter(sensorRng, mr1Occ > 0 ? luxBTarget : (isNight ? 12 : Math.round(18 + sunWave * 48)), 8, deterministic));
    ZONES.B.mr2Lux = Math.round(jitter(sensorRng, mr2Occ > 0 ? luxBTarget : (isNight ? 12 : Math.round(18 + sunWave * 48)), 8, deterministic));
    ZONES.B.lux = mr1Occ > 0 ? ZONES.B.mr1Lux : ZONES.B.mr2Lux;
    // Separate MR2 CO2 readout so an empty MR2 doesn't mirror a packed MR1
    if (initialize || !Number.isFinite(ZONES.B.trueMr2Co2)) {
      ZONES.B.trueMr2Co2 = clamp(initialize ? (mr2Occ > 0 ? sc.co2B : CO2_MODEL.OUTDOOR_PPM + 5) : finiteOr(ZONES.B.mr2Co2, CO2_MODEL.OUTDOOR_PPM), CO2_MODEL.MIN_PPM, CO2_MODEL.MAX_PPM);
    } else if (advanceTick && finiteOr(dtSeconds, 0) > 0) {
      ZONES.B.trueMr2Co2 = integrateZoneCo2(ZONES.B.trueMr2Co2, mr2Occ, 120, ZONES.B.damper, dtSeconds);
    }
    ZONES.B.mr2Co2 = Math.round(clamp(jitter(sensorRng, ZONES.B.trueMr2Co2, CO2_MODEL.SENSOR_NOISE_PPM, deterministic), CO2_MODEL.MIN_PPM, CO2_MODEL.MAX_PPM));
    ZONES.B.pir = ZONES.B.occ > 0 ? 'ACTIVE' : 'IDLE';

    // Zone C (Focus Pods)
    ZONES.C.temp = updateComfortTemp(ZONES.C, 'C', -0.4, ecoOffset * 0.8);
    ZONES.C.hum = updateZoneHum(ZONES.C, sc.hum + 1);
    ZONES.C.co2 = updateCo2(ZONES.C, sc.co2 - 22);
    const luxCTarget = (isGridOutage || !ZONES.C.lightsOn || (isNight && ZONES.C.occ === 0)) ? (isNight ? 10 : Math.round(25 + sunWave * 90)) : (S.loadShedActive ? 130 : (isNight ? 140 : 185));
    ZONES.C.lux = Math.round(jitter(sensorRng, luxCTarget, 6, deterministic));
    ZONES.C.noise = Math.round(jitter(sensorRng, ZONES.C.occ > 0 ? 26 + ZONES.C.occ * 0.9 : 21, 1.8, deterministic));
    ZONES.C.pir = ZONES.C.occ > 0 ? (deterministic || sensorRng() > 0.35 ? 'ACTIVE' : 'IDLE') : 'IDLE';

    // Zone D (Lounge + Pantry — cooking raises local humidity & ambient noise)
    ZONES.D.temp = updateComfortTemp(ZONES.D, 'D', 1.3, ecoOffset);
    ZONES.D.hum = updateZoneHum(ZONES.D, sc.hum + 3, outdoorHumPct + (pantryCooking ? 8 : 0));
    ZONES.D.co2 = updateCo2(ZONES.D, sc.co2D);
    ZONES.D.noise = Math.round(jitter(sensorRng, ZONES.D.occ > 0 ? Math.min(62, 32 + ZONES.D.occ * 3.4 + (pantryCooking ? 4 : 0)) : 22, 2.0, deterministic));
    const luxDTarget = (isGridOutage || !ZONES.D.lightsOn || (isNight && ZONES.D.occ === 0)) ? (isNight ? 12 : Math.round(20 + sunWave * 55)) : (S.loadShedActive ? 180 : (isNight ? 160 : 300));
    ZONES.D.lux = Math.round(jitter(sensorRng, luxDTarget, 8, deterministic));
    ZONES.D.pir = ZONES.D.occ > 0 ? 'ACTIVE' : 'IDLE';

    // Zone E (Server Room): true temperature separated from BMP280 sensor noise;
    // honors fault hvacFail, manual shutoff (ZONES.E.acOn === false), and grid outage (UPS doesn't power CRAC compressor)
    const fallbackTempE = finiteOr(ZONES.E.temp, sc.tempE);
    const zoneEAcOff = isGridOutage || ZONES.E.acOn === false || !!(S.faults && S.faults.hvacFail);
    const coolEff = zoneEAcOff
      ? 0
      : (actuators && actuators.serverCooling ? actuators.serverCooling.current : THERMAL_MODEL.DEFAULT_COOLING_EFFORT);
    if (initialize || !Number.isFinite(ZONES.E.trueTemp)) {
      ZONES.E.trueTemp = clamp(initialize ? finiteOr(sc.tempE, THERMAL_MODEL.DEFAULT_TEMP_C) : fallbackTempE, THERMAL_MODEL.MIN_TEMP_C, THERMAL_MODEL.MAX_TEMP_C);
    } else if (advanceTick && finiteOr(dtSeconds, 0) > 0) {
      ZONES.E.trueTemp = integrateServerTemp(ZONES.E.trueTemp, {
        occ: ZONES.E.occ,
        scenario: S.scenario,
        coolingEffort: coolEff,
        hvacFail: zoneEAcOff,
        baseTempC: sc.tempE,
        dtSeconds
      });
    }
    const noisyTempE = jitter(sensorRng, ZONES.E.trueTemp, THERMAL_MODEL.SENSOR_NOISE_C, deterministic);
    ZONES.E.temp = parseFloat(clamp(noisyTempE, THERMAL_MODEL.MIN_TEMP_C, THERMAL_MODEL.MAX_TEMP_C).toFixed(1));
    ZONES.E.hum = updateZoneHum(ZONES.E, 42, zoneEAcOff ? outdoorHumPct : 42, true);
    ZONES.E.noise = Math.round(jitter(sensorRng, zoneEAcOff ? 36 : (46 + coolEff * 18), 1.5, deterministic));
    ZONES.E.pir = ZONES.E.occ > 0 ? 'ACTIVE' : 'IDLE';
    S.tempE = ZONES.E.temp;
  }

  const api = {
    OUTDOOR_CO2_PPM, CO2_MODEL, THERMAL_MODEL, COMFORT_MODEL,
    getOutdoorConditions, integrateZoneCo2, integrateComfortTemp, integrateHumidity, integrateServerTemp, stepEnvironment
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.SmartOffice = global.SmartOffice || {};
  Object.assign(global.SmartOffice, api);
})(typeof globalThis !== 'undefined' ? globalThis : window);
