(function (global) {
  'use strict';

  /** Scenario presets defining baseline environmental & occupancy targets per zone. */
  const SCENARIOS = {
    normal:      { label: 'Normal Day',      temp: 23.2, hum: 58, co2: 412, noise: 42, lux: 420, tempE: 22.8, baseEnergy: 18.4, dist: { A: 22, B: 5, C: 4, D: 3, E: 1 }, noiseB: 68, co2B: 450, co2D: 480 },
    rush:        { label: 'Meeting Rush',    temp: 24.3, hum: 62, co2: 520, noise: 54, lux: 390, tempE: 24.2, baseEnergy: 22.1, dist: { A: 26, B: 14, C: 6, D: 5, E: 1 }, noiseB: 76, co2B: 610, co2D: 540 },
    overheat:    { label: 'Server Overheat', temp: 23.6, hum: 55, co2: 430, noise: 44, lux: 410, tempE: 29.4, baseEnergy: 21.0, dist: { A: 20, B: 4, C: 4, D: 2, E: 2 }, noiseB: 64, co2B: 465, co2D: 490 },
    night:       { label: 'After Hours',     temp: 21.5, hum: 52, co2: 375, noise: 24, lux: 45,  tempE: 20.8, baseEnergy: 4.8,  dist: { A: 0, B: 0, C: 0, D: 0, E: 0 },  noiseB: 26, co2B: 380, co2D: 385 },
    outage:      { label: 'Grid Outage',     temp: 24.0, hum: 58, co2: 425, noise: 30, lux: 65,  tempE: 25.4, baseEnergy: 3.4,  dist: { A: 12, B: 2, C: 2, D: 2, E: 1 }, noiseB: 38, co2B: 430, co2D: 420, gridOutage: true, fixedSchedule: true },
    weekend:     { label: 'Weekend',         temp: 22.8, hum: 56, co2: 385, noise: 22, lux: 430, tempE: 21.4, baseEnergy: 4.6,  dist: { A: 0, B: 0, C: 0, D: 0, E: 0 },  noiseB: 22, co2B: 385, co2D: 385, fixedSchedule: true },
    heatwave:    { label: 'Heatwave',        temp: 25.0, hum: 48, co2: 440, noise: 45, lux: 520, tempE: 25.8, baseEnergy: 22.5, dist: { A: 20, B: 6, C: 4, D: 2, E: 1 }, noiseB: 68, co2B: 490, co2D: 470, outdoorTempBoost: 9.5, daylightMult: 1.15 },
    monsoon:     { label: 'Monsoon',         temp: 22.6, hum: 76, co2: 430, noise: 46, lux: 180, tempE: 22.5, baseEnergy: 17.6, dist: { A: 18, B: 5, C: 4, D: 3, E: 1 }, noiseB: 64, co2B: 470, co2D: 485, outdoorHumBoost: 24, daylightMult: 0.35, pressOffset: -12 },
    maintenance: { label: 'Night Crew',      temp: 21.8, hum: 55, co2: 392, noise: 32, lux: 85,  tempE: 21.2, baseEnergy: 6.4,  dist: { A: 1, B: 0, C: 0, D: 1, E: 0 },  noiseB: 24, co2B: 385, co2D: 405, fixedSchedule: true }
  };

  /** Spatial zone geometry, air volumes (m³), thermal capacities, and initial defaults. */
  function createInitialZones() {
    return {
      A: { label: 'Zone A — Open Workspace', x: 55,  y: 155, w: 365, h: 215, volumeM3: 480, col: '#64748b', wallCol: '#19212e', wallH: 50, fillA: 0.06, temp: 23.2, co2: 412, hum: 58, pm: 14, noise: 42, lux: 420, pir: 'ACTIVE', ac: 'ON 23°C',   acOn: true, lights: 'ON 40%',  lightsOn: true, damper: 15, rssi: -62, occ: 22, cap: 40 },
      B: { label: 'Zone B — Meeting Rooms',  x: 448, y: 100, w: 296, h: 255, volumeM3: 240, col: '#6366f1', wallCol: '#1e2033', wallH: 50, fillA: 0.06, temp: 24.1, co2: 450, hum: 55, pm: 15, noise: 68, mr1Noise: 68, mr2Noise: 24, lux: 280, pir: 'ACTIVE', ac: 'ON 22°C',   acOn: true, lights: 'ON 100%', lightsOn: true, door1: 'CLOSED', door2: 'CLOSED', damper: 15, rssi: -55, occ: 5, cap: 18 },
      C: { label: 'Zone C — Focus Pods',     x: 55,  y: 400, w: 265, h: 183, volumeM3: 150, col: '#14b8a6', wallCol: '#152626', wallH: 50, fillA: 0.06, temp: 22.8, co2: 390, hum: 60, pm: 12, noise: 28, lux: 180, pir: 'IDLE',   ac: 'ON 22°C',   acOn: true, lights: 'ON 60%',  lightsOn: true, damper: 15, rssi: -70, occ: 4, cap: 12 },
      D: { label: 'Zone D — Lounge + Pantry',x: 448, y: 400, w: 422, h: 183, volumeM3: 260, col: '#d97706', wallCol: '#262018', wallH: 50, fillA: 0.06, temp: 24.5, co2: 480, hum: 62, pm: 16, noise: 35, lux: 300, pir: 'ACTIVE', ac: 'ON 24°C',   acOn: true, lights: 'ON 50%',  lightsOn: true, damper: 15, rssi: -65, occ: 3, cap: 10 },
      E: { label: 'Zone E — Server Room',    x: 744, y: 100, w: 126, h: 255, volumeM3: 90,  col: '#ef4444', wallCol: '#2b181b', wallH: 45, fillA: 0.08, temp: 22.8, co2: 420, hum: 42, pm: 10, noise: 55, lux: 150, pir: 'ACTIVE', ac: 'MAX COOL',  acOn: true, lights: 'ON 100%', lightsOn: true, damper: 25, rssi: -48, occ: 1, cap: 2 }
    };
  }

  const OCCUPANT_COLORS = ['#f97316', '#ec4899', '#10b981', '#3b82f6', '#8b5cf6', '#eab308', '#ef4444', '#14b8a6', '#6366f1', '#94a3b8'];

  const SENSOR_ICONS = {
    temp: 'T', co2: 'CO₂', co: 'CO', pir: 'PIR', ldr: 'LUX', ac: 'AC', noise: 'dB',
    energy: 'kW', door: 'DR', smoke: 'SMK', cam: 'CAM', rfid: 'RF', pm: 'PM',
    tvoc: 'VOC', radar: 'RAD', hum: 'RH', press: 'hPa', ir: 'IR', ups: 'UPS', pf: 'PF'
  };

  const api = { SCENARIOS, createInitialZones, OCCUPANT_COLORS, SENSOR_ICONS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.SmartOffice = global.SmartOffice || {};
  Object.assign(global.SmartOffice, api);
})(typeof globalThis !== 'undefined' ? globalThis : window);
