(function (global) {
  'use strict';

  function formatSimHour(h) {
    const safeH = typeof h === 'number' && Number.isFinite(h) ? h : 10.5;
    const totalMins = Math.round((((safeH % 24) + 24) % 24) * 60) % 1440;
    const hh = Math.floor(totalMins / 60);
    const mm = totalMins % 60;
    const f = hh + mm / 60;
    // Unified phase names shared identically with theme button & canvas HUD
    const phase = (f < 4.5 || f >= 23.25) ? 'Midnight'
      : (f < 6.5 ? 'Dawn'
      : (f < 12.0 ? 'Morning'
      : (f < 16.5 ? 'Day'
      : (f < 19.5 ? 'Evening' : 'Night'))));
    return { hh, mm, phase, text: `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}` };
  }

  /** Formats elapsed simulation seconds as HH:MM:SS (or Dd HH:MM:SS when >= 24h). */
  function formatElapsedSimTime(elapsedSec) {
    const s = Math.max(0, Math.floor(typeof elapsedSec === 'number' && Number.isFinite(elapsedSec) ? elapsedSec : 0));
    const days = Math.floor(s / 86400);
    const rem = s % 86400;
    const hh = String(Math.floor(rem / 3600)).padStart(2, '0');
    const mm = String(Math.floor((rem % 3600) / 60)).padStart(2, '0');
    const ss = String(rem % 60).padStart(2, '0');
    return days > 0 ? `${days}d ${hh}:${mm}:${ss}` : `${hh}:${mm}:${ss}`;
  }

  /** Formats a simulation timestamp combining simHour (HH:MM) and elapsedSec's seconds component. */
  function formatSimTimestamp(simHour, elapsedSec) {
    const { text } = formatSimHour(simHour);
    const s = Math.max(0, Math.floor(typeof elapsedSec === 'number' && Number.isFinite(elapsedSec) ? elapsedSec : 0));
    const sec = String(s % 60).padStart(2, '0');
    return `${text}:${sec}`;
  }

  /**
   * Realistic 24-hour office occupancy & shift schedule (pure deterministic lookup).
   * Models morning arrival (08:30-09:30), morning break, core work, lunch break,
   * afternoon peak, evening break, 5pm+ departure, evening wrap, and late shift.
   */
  const OFFICE_SCHEDULE = [
    { key: 'closed',        start: 0,     end: 7,     label: 'Closed',      isNight: true,  transit: false, dist: { A: 0,  B: 0, C: 0, D: 0, E: 0 } },
    { key: 'early',         start: 7,     end: 8.5,   label: 'Early Shift', isNight: false, transit: true,  dist: { A: 3,  B: 0, C: 1, D: 1, E: 0 } },
    { key: 'arrival',       start: 8.5,   end: 9.5,   label: 'Arrival',     isNight: false, transit: true,  dist: { A: 14, B: 2, C: 2, D: 2, E: 0 } },
    { key: 'standup',       start: 9.5,   end: 10.5,  label: 'Standup',     isNight: false, transit: false, dist: { A: 19, B: 6, C: 3, D: 2, E: 1 } },
    { key: 'morning-break', start: 10.5,  end: 11.25, label: 'Tea Break',   isNight: false, transit: false, dist: { A: 15, B: 3, C: 2, D: 6, E: 0 } },
    { key: 'core-work',     start: 11.25, end: 12.5,  label: 'Core Work',   isNight: false, transit: false, dist: { A: 20, B: 8, C: 5, D: 2, E: 0 } },
    { key: 'lunch',         start: 12.5,  end: 14,    label: 'Lunch',       isNight: false, transit: true,  dist: { A: 8,  B: 1, C: 1, D: 7, E: 0 } },
    { key: 'afternoon',     start: 14,    end: 16,    label: 'Afternoon',   isNight: false, transit: false, dist: { A: 20, B: 9, C: 5, D: 2, E: 1 } },
    { key: 'evening-break', start: 16,    end: 16.75, label: 'Break',       isNight: false, transit: false, dist: { A: 14, B: 2, C: 2, D: 6, E: 0 } },
    { key: 'wrap-up',       start: 16.75, end: 17.25, label: 'Wrap-Up',     isNight: false, transit: false, dist: { A: 16, B: 3, C: 3, D: 2, E: 1 } },
    { key: 'leaving',       start: 17.25, end: 18.5,  label: 'Leaving',     isNight: false, transit: true,  dist: { A: 8,  B: 1, C: 1, D: 1, E: 0 } },
    { key: 'evening-wrap',  start: 18.5,  end: 21.5,  label: 'Evening',     isNight: true,  transit: true,  dist: { A: 3,  B: 0, C: 1, D: 0, E: 0 } },
    { key: 'closed',        start: 21.5,  end: 24,    label: 'Closed',      isNight: true,  transit: false, dist: { A: 0,  B: 0, C: 0, D: 0, E: 0 } }
  ];

  /**
   * Minute-by-minute interpolated real-office schedule keyframes.
   * Office is completely EMPTY overnight (21:30-06:59).
   * Server Room (Zone E) is unmanned most of the day and visited only during scheduled IT checks
   * (09:30-10:30, 14:00-15:30, 16:45-17:15); the tech also takes breaks, lunch, and goes home.
   */
  const SCHEDULE_KEYFRAMES = [
    { h: 0.0,   dist: { A: 0,  B: 0, C: 0, D: 0, E: 0 } },
    { h: 6.75,  dist: { A: 0,  B: 0, C: 0, D: 0, E: 0 } },
    { h: 7.5,   dist: { A: 3,  B: 0, C: 1, D: 1, E: 0 } },
    { h: 8.5,   dist: { A: 8,  B: 1, C: 1, D: 1, E: 0 } },
    { h: 9.0,   dist: { A: 14, B: 2, C: 2, D: 2, E: 0 } },
    { h: 9.5,   dist: { A: 19, B: 5, C: 3, D: 2, E: 1 } },
    { h: 10.25, dist: { A: 20, B: 7, C: 4, D: 2, E: 1 } },
    { h: 10.5,  dist: { A: 15, B: 3, C: 2, D: 6, E: 0 } },
    { h: 11.0,  dist: { A: 15, B: 3, C: 2, D: 6, E: 0 } },
    { h: 11.5,  dist: { A: 20, B: 8, C: 5, D: 2, E: 0 } },
    { h: 12.25, dist: { A: 20, B: 8, C: 5, D: 2, E: 0 } },
    { h: 12.75, dist: { A: 8,  B: 1, C: 1, D: 7, E: 0 } },
    { h: 13.5,  dist: { A: 8,  B: 1, C: 1, D: 6, E: 0 } },
    { h: 14.0,  dist: { A: 19, B: 8, C: 5, D: 2, E: 1 } },
    { h: 15.25, dist: { A: 20, B: 9, C: 5, D: 2, E: 1 } },
    { h: 15.5,  dist: { A: 20, B: 8, C: 4, D: 2, E: 0 } },
    { h: 16.0,  dist: { A: 14, B: 2, C: 2, D: 6, E: 0 } },
    { h: 16.5,  dist: { A: 14, B: 2, C: 2, D: 6, E: 0 } },
    { h: 16.75, dist: { A: 16, B: 3, C: 3, D: 2, E: 1 } },
    { h: 17.25, dist: { A: 14, B: 2, C: 2, D: 1, E: 0 } },
    { h: 17.75, dist: { A: 7,  B: 0, C: 1, D: 1, E: 0 } },
    { h: 18.5,  dist: { A: 4,  B: 0, C: 1, D: 0, E: 0 } },
    { h: 20.0,  dist: { A: 1,  B: 0, C: 0, D: 0, E: 0 } },
    { h: 21.5,  dist: { A: 0,  B: 0, C: 0, D: 0, E: 0 } },
    { h: 24.0,  dist: { A: 0,  B: 0, C: 0, D: 0, E: 0 } }
  ];

  function interpolateDist(normH) {
    let a = SCHEDULE_KEYFRAMES[0];
    let b = SCHEDULE_KEYFRAMES[SCHEDULE_KEYFRAMES.length - 1];
    for (let i = 0; i < SCHEDULE_KEYFRAMES.length - 1; i++) {
      if (normH >= SCHEDULE_KEYFRAMES[i].h && normH <= SCHEDULE_KEYFRAMES[i + 1].h) {
        a = SCHEDULE_KEYFRAMES[i];
        b = SCHEDULE_KEYFRAMES[i + 1];
        break;
      }
    }
    const span = b.h - a.h;
    const t = span > 0 ? Math.max(0, Math.min(1, (normH - a.h) / span)) : 0;
    const lerp = (u, v) => Math.round(u + (v - u) * t);
    return {
      A: lerp(a.dist.A, b.dist.A),
      B: lerp(a.dist.B, b.dist.B),
      C: lerp(a.dist.C, b.dist.C),
      D: lerp(a.dist.D, b.dist.D),
      E: lerp(a.dist.E, b.dist.E)
    };
  }

  function getScheduleProfile(h) {
    const safeH = typeof h === 'number' && Number.isFinite(h) ? h : 10.5;
    const norm = ((safeH % 24) + 24) % 24;
    const dist = interpolateDist(norm);
    for (let i = 0; i < OFFICE_SCHEDULE.length; i++) {
      const slot = OFFICE_SCHEDULE[i];
      if (norm >= slot.start && norm < slot.end) {
        return { key: slot.key, label: slot.label, isNight: slot.isNight, transit: slot.transit, dist };
      }
    }
    const last = OFFICE_SCHEDULE[OFFICE_SCHEDULE.length - 1];
    return { key: last.key, label: last.label, isNight: last.isNight, transit: last.transit, dist };
  }

  function getLiveTimeDefaults(now = new Date()) {
    const valid = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
    const hour = valid.getHours() + valid.getMinutes() / 60;
    const hh = valid.getHours();
    const isNight = hh >= 19 || hh < 7;
    return { now: valid, hour, hh, isNight, scenario: isNight ? 'night' : 'normal' };
  }

  const api = { formatSimHour, formatElapsedSimTime, formatSimTimestamp, getLiveTimeDefaults, getScheduleProfile, OFFICE_SCHEDULE };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.SmartOffice = global.SmartOffice || {};
  Object.assign(global.SmartOffice, api);
})(typeof globalThis !== 'undefined' ? globalThis : window);
