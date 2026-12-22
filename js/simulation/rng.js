(function (global) {
  'use strict';

  const DEFAULT_SEED = 20260418;

  function normalizeSeed(seed, fallback) {
    return typeof seed === 'number' && Number.isFinite(seed) ? (seed >>> 0) : (fallback >>> 0);
  }

  /**
   * 32-bit Linear Congruential Generator returning floats in [0, 1).
   * Preserves seed 0 cleanly (c = 1013904223 ensures non-zero next state).
   * Separate instances prevent UI rendering frames from disturbing telemetry RNG.
   */
  function createRNG(seed) {
    let state = normalizeSeed(seed, 1);
    return function next() {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0;
      return state / 4294967296;
    };
  }

  function createRngStreams(baseSeed = DEFAULT_SEED) {
    let seed = normalizeSeed(baseSeed, DEFAULT_SEED);
    const streams = {
      baseSeed: seed,
      sensor: createRNG((seed ^ 0x13572468) >>> 0),
      occupancy: createRNG((seed ^ 0x24681357) >>> 0),
      network: createRNG((seed ^ 0x9e3779b9) >>> 0)
    };
    return {
      get baseSeed() { return streams.baseSeed; },
      sensor() { return streams.sensor(); },
      occupancy() { return streams.occupancy(); },
      network() { return streams.network(); },
      reset(newSeed = seed) {
        seed = normalizeSeed(newSeed, DEFAULT_SEED);
        streams.baseSeed = seed;
        streams.sensor = createRNG((seed ^ 0x13572468) >>> 0);
        streams.occupancy = createRNG((seed ^ 0x24681357) >>> 0);
        streams.network = createRNG((seed ^ 0x9e3779b9) >>> 0);
      }
    };
  }

  const SimRNG = createRngStreams(DEFAULT_SEED);

  const api = { DEFAULT_SEED, createRNG, createRngStreams, SimRNG };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.SmartOffice = global.SmartOffice || {};
  Object.assign(global.SmartOffice, api);
})(typeof globalThis !== 'undefined' ? globalThis : window);
