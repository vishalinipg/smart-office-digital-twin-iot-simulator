(function (global) {
  'use strict';

  const STALE_WARN_SECONDS = 4;

  const UNIT_CLAMPS = {
    '%': [0, 100],
    'PF': [0, 1],
    'ppm': [0, 5000],
    'µg': [0, 1000],
    'lx': [0, 100000],
    'dB': [0, 140],
    'kW': [0, 1000],
    'ppb': [0, 60000],
    'hPa': [300, 1200],
    'V': [0, 100],
    '°C': [-40, 85],
    'ppl': [0, 500]
  };

  function clampReading(val, unit) {
    if (typeof val !== 'number' || !Number.isFinite(val)) return val;
    const bounds = UNIT_CLAMPS[unit];
    if (!bounds) return val;
    return Math.max(bounds[0], Math.min(bounds[1], val));
  }

  /**
   * Independent endpoint sensor models.
   * Each registered endpoint tracks its own sampled reading, status ('ONLINE' | 'STALE' | 'OFFLINE'),
   * stale duration in simulation seconds, and last update simulation timestamp.
   */
  function createSensorStates(registry) {
    const map = {};
    for (let i = 0; i < registry.length; i++) {
      const s = registry[i];
      map[s.id] = {
        id: s.id,
        status: 'ONLINE',
        rawValue: null,
        formatted: '—',
        pinState: 'nominal',
        staleTicks: 0,
        staleDurationSec: 0,
        lastTick: 0,
        lastSimTimeSec: 0
      };
    }
    return map;
  }

  function resetSensorStates(sensorStates) {
    if (!sensorStates) return;
    for (const key of Object.keys(sensorStates)) {
      const st = sensorStates[key];
      st.status = 'ONLINE';
      st.rawValue = null;
      st.formatted = '—';
      st.pinState = 'nominal';
      st.staleTicks = 0;
      st.staleDurationSec = 0;
      st.lastTick = 0;
      st.lastSimTimeSec = 0;
    }
  }

  function sampleSensorNoise(rngFn, base, range) {
    if (typeof rngFn !== 'function') return base;
    return base + (rngFn() * 2 - 1) * range;
  }

  function sampleSensors({
    registry, sensorStates, S, ZONES, sensorRng,
    deterministic = false, advanceTick = true, dtSeconds = 2
  }) {
    const frames = [];
    const safeDt = typeof dtSeconds === 'number' && Number.isFinite(dtSeconds) && dtSeconds > 0 ? dtSeconds : 0;
    const staleFault = !!(S.faults && S.faults.sensorStale);
    const commLoss = !!(S.faults && S.faults.commLoss);
    const simTimeSec = typeof S.elapsedSimSec === 'number' && Number.isFinite(S.elapsedSimSec) ? S.elapsedSimSec : 0;

    for (let i = 0; i < registry.length; i++) {
      const spec = registry[i];
      const st = sensorStates[spec.id] || (sensorStates[spec.id] = {
        id: spec.id, status: 'ONLINE', rawValue: null, formatted: '—',
        pinState: 'nominal', staleTicks: 0, staleDurationSec: 0, lastTick: 0, lastSimTimeSec: 0
      });

      // Communication failure on remote Zone C/D hubs marks endpoints OFFLINE (distinct from STALE sensor freeze)
      const isOfflineNode = commLoss && (spec.zoneKey === 'C' || spec.zoneKey === 'D');
      if (isOfflineNode) {
        st.status = 'OFFLINE';
        if (advanceTick && safeDt > 0) {
          st.staleTicks++;
          st.staleDurationSec += safeDt;
        }
        st.pinState = 'alert';
        const disp = st.rawValue !== null ? `${st.formatted} [OFFLINE]` : 'OFFLINE';
        frames.push({ spec, value: st.rawValue, formatted: disp, status: 'OFFLINE', pinState: 'alert' });
        continue;
      }

      // Sensor freeze fault on Zone C + SGP30 corridor marks endpoints STALE
      const freezeNode = staleFault && (spec.zoneKey === 'C' || spec.id === 'g-tvoc');
      if (freezeNode && st.rawValue !== null) {
        st.status = 'STALE';
        if (advanceTick && safeDt > 0) {
          st.staleTicks++;
          st.staleDurationSec += safeDt;
        }
        st.pinState = 'warn';
        frames.push({ spec, value: st.rawValue, formatted: `${st.formatted} [STALE]`, status: 'STALE', pinState: 'warn' });
        continue;
      }

      st.status = 'ONLINE';
      st.staleTicks = 0;
      st.staleDurationSec = 0;

      const target = spec.readTarget(S, ZONES);
      let sampled = target;
      if (typeof target === 'number' && Number.isFinite(target)) {
        if (spec.baseNoise > 0 && !deterministic) {
          sampled = sampleSensorNoise(sensorRng, target, spec.baseNoise);
        }
        sampled = clampReading(sampled, spec.unit);
      }

      st.rawValue = sampled;
      st.formatted = (typeof sampled === 'number' && !Number.isFinite(sampled)) ? 'ERR' : spec.formatVal(sampled);
      st.pinState = (typeof sampled === 'number' && !Number.isFinite(sampled)) ? 'alert' : spec.stateOf(sampled, S, ZONES);
      if (advanceTick) {
        st.lastTick = S.tick;
        st.lastSimTimeSec = simTimeSec;
      }

      frames.push({
        spec,
        value: sampled,
        formatted: st.formatted,
        status: st.status,
        pinState: st.pinState
      });
    }
    return frames;
  }

  const api = { STALE_WARN_SECONDS, UNIT_CLAMPS, clampReading, createSensorStates, resetSensorStates, sampleSensors, sampleSensorNoise };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.SmartOffice = global.SmartOffice || {};
  Object.assign(global.SmartOffice, api);
})(typeof globalThis !== 'undefined' ? globalThis : window);
