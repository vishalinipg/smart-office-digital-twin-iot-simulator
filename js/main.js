(function (global) {
  'use strict';

  function loadDeps() {
    if (typeof module !== 'undefined' && module.exports) {
      return Object.assign(
        {},
        require('./config/scenarios.js'),
        require('./config/sensors.js'),
        require('./simulation/rng.js'),
        require('./simulation/clock.js'),
        require('./simulation/sensor-models.js'),
        require('./simulation/environment.js'),
        require('./simulation/occupancy.js'),
        require('./simulation/security.js'),
        require('./communication/simulated-broker.js'),
        require('./controllers/actuators.js'),
        require('./controllers/rule-engine.js'),
        require('./energy/energy-model.js'),
        require('./visualization/canvas.js'),
        require('./visualization/dashboard.js')
      );
    }
    return global.SmartOffice;
  }

  function createSimulationApp(options = {}) {
    const D = loadDeps();
    const headless = !!options.headless || typeof document === 'undefined';
    const rng = D.createRngStreams(options.seed || D.DEFAULT_SEED);
    const ZONES = D.createInitialZones();
    const actuators = D.createActuators();
    const sensorStates = D.createSensorStates(D.SENSOR_REGISTRY);
    const security = D.createSecurityState();
    const people = [];

    const S = {
      temp: 23.2, hum: 58, co2: 412, noise: 42, lux: 420, energy: 18.4, upsLoadKw: 0,
      energyKwh: 0, savedKwh: 0,
      vacantCutoffApplied: false,
      loadShedActive: false,
      occupancy: 35, tick: 0, pm25: 14, pm10: 28, tvoc: 120, eco2: 408,
      press: 1013, tempE: 22.8, co: 8, ups: 24.1, pf: 0.94,
      hvacPwr: 4.2, lightPwr: 2.1, wsPwr: 8.4, srvPwr: 3.1, otherPwr: 0.6,
      zonePwr: { A: 8.4, B: 3.2, C: 1.8, D: 1.9, E: 3.1 },
      irIn: 49, irOut: 14, mrIrIn: 8, mrIrOut: 3, prevTotalOcc: 35, prevZoneBOcc: 5, secAuth: security.authCount, secDenied: security.deniedCount,
      security,
      brokerInbox: {},
      securityReceipts: 0,
      alertReceipts: 0,
      simIntervalMs: 2000, simTimer: null,
      elapsedSimSec: 0,
      simHour: 10.5, clockMode: 'live', dayCycle: false,
      followSchedule: true, scheduleKey: null, scheduleSig: null, isoZoom: 1.0,
      mqttTopic: 'all', sensorQuery: '', sensorZone: 'all',
      faults: { smoke: false, hvacFail: false, commLoss: false, sensorStale: false },
      thresholds: { srvTemp: 27.0, noiseB: 65, co2B: 550 },
      rules: D.createDefaultRules(),
      telemetryLog: [],
      viewMode: 'iso', scenario: 'normal', themeMode: 'auto', theme: 'light',
      selectedRoom: 'mr1', selectedZone: 'B',
      viz: { heat: false, co2: false, lights: true, wifi: false, motion: true, labels: true, packets: true },
      auto: { autoDim: true, occAC: true, loadShed: true, nightMode: false, mrAutoOff: true },
      history: { occ: [], energy: [], temp: [], co2: [] }
    };

    let canvasCtrl = null;
    let headerClockTimer = null;
    let keydownHandler = null;
    const broker = D.createBroker({
      networkRng: () => rng.network(),
      onVisualPacket: (zone, acked, dup) => {
        if (canvasCtrl && canvasCtrl.spawnBrokerPacket) canvasCtrl.spawnBrokerPacket(zone, acked, dup);
      }
    });

    // Idempotent consumers (skip already-processed packetIds on QoS 1 retries)
    broker.subscribe('telemetry-store', 'office/#', (msg) => {
      S.brokerInbox[msg.topic] = { payload: msg.payload, packetId: msg.packetId, dup: msg.dup, tick: S.tick };
    }, { idempotent: true });

    broker.subscribe('energy-meter', 'energy/#', (msg) => {
      S.brokerInbox[msg.topic] = { payload: msg.payload, packetId: msg.packetId, dup: msg.dup, tick: S.tick };
    }, { idempotent: true });

    broker.subscribe('security-audit', 'security/#', (msg) => {
      S.brokerInbox[msg.topic] = { payload: msg.payload, packetId: msg.packetId, dup: msg.dup, tick: S.tick };
      S.securityReceipts++;
    }, { idempotent: true });

    broker.subscribe('alert-watcher', 'alerts/#', () => {
      S.alertReceipts++;
    }, { idempotent: true });

    function ts() {
      if (S.clockMode === 'live') return new Date().toLocaleTimeString('en-IN', { hour12: false });
      return D.formatSimTimestamp(S.simHour, S.elapsedSimSec);
    }

    function logCommand(topic, msg) {
      if (headless) return;
      const html = `<span class="ts">${ts()}</span> <span class="ev">${topic}</span> → <span class="info">${msg}</span>`;
      D.addLog('log-ov', html, S);
      D.addLog('log-3d', html, S);
      D.addLog('log-mqtt-full', html, S);
    }

    function saveState() {
      if (headless) return;
      try {
        if (typeof localStorage === 'undefined') return;
        const angles = canvasCtrl ? canvasCtrl.getAngles() : { isoAngle: 0.25, topAngle: 0 };
        localStorage.setItem('smartOfficeTwin_v2', JSON.stringify({
          scenario: S.scenario, viewMode: S.viewMode, themeMode: S.themeMode, theme: S.theme, viz: S.viz, auto: S.auto,
          thresholds: S.thresholds, simHour: S.simHour, clockMode: S.clockMode,
          isoAngle: angles.isoAngle, topAngle: angles.topAngle, isoZoom: S.isoZoom,
          rules: S.rules.map(r => ({ id: r.id, on: r.on, triggers: r.triggers }))
        }));
      } catch (e) {}
    }

    function loadState() {
      if (headless) return null;
      try {
        if (typeof localStorage === 'undefined') return null;
        localStorage.removeItem('smartOfficeTwin_v1');
        const raw = localStorage.getItem('smartOfficeTwin_v2');
        return raw ? JSON.parse(raw) : null;
      } catch (e) { return null; }
    }

    function resolveAutoTheme(hour) {
      if (typeof D.getTimeOfDayLighting === 'function') {
        const tod = D.getTimeOfDayLighting(hour);
        return { theme: tod.shellTheme, phase: tod.phase };
      }
      const h = ((Number.isFinite(hour) ? hour : 12) % 24 + 24) % 24;
      const isDay = h >= 6.75 && h < 18.25;
      return { theme: isDay ? 'light' : 'dark', phase: isDay ? 'Day' : 'Night' };
    }

    function applyTheme(modeOrTheme, skipSave = false) {
      if (modeOrTheme === 'auto' || !modeOrTheme) {
        S.themeMode = 'auto';
        const autoInfo = resolveAutoTheme(S.simHour);
        S.theme = autoInfo.theme;
        D.setText('btn-theme', `Theme: Auto · ${autoInfo.phase}`);
      } else {
        S.themeMode = modeOrTheme === 'light' ? 'light' : 'dark';
        S.theme = S.themeMode;
        D.setText('btn-theme', S.theme === 'light' ? 'Theme: Light' : 'Theme: Dark');
      }
      if (!headless && typeof document !== 'undefined' && document.documentElement) {
        if (S.theme === 'light') document.documentElement.setAttribute('data-theme', 'light');
        else if (document.documentElement.removeAttribute) document.documentElement.removeAttribute('data-theme');
      }
      const th = canvasCtrl && canvasCtrl.getCanvasTheme ? canvasCtrl.getCanvasTheme() : null;
      if (th && typeof document !== 'undefined') {
        const setBg = (id, c) => { const e = document.getElementById(id); if (e) e.style.background = c; };
        setBg('lg-nom', th.pinNominal); setBg('lg-act', th.pinActive); setBg('lg-wrn', th.pinWarn); setBg('lg-alr', th.pinAlert);
      }
      if (!skipSave) saveState();
    }

    function toggleTheme() {
      const order = { auto: 'light', light: 'dark', dark: 'auto' };
      const next = order[S.themeMode || 'auto'] || 'auto';
      applyTheme(next);
      const labels = { auto: 'Auto Real-Time (follows clock)', light: 'Light Blueprint', dark: 'Dark Graphite' };
      D.showToast(`Theme: ${labels[next]}`);
    }

    function updateClockButtons() {
      if (headless) return;
      const lb = document.getElementById('btn-live-clock');
      const db = document.getElementById('btn-day-cycle');
      if (lb) lb.classList.toggle('active', S.clockMode === 'live');
      if (db) db.classList.toggle('active', S.clockMode === 'cycle');
    }

    function updateHeaderClock() {
      if (headless) return;
      const nowStr = new Date().toLocaleTimeString('en-IN');
      const simTs = D.formatSimTimestamp(S.simHour, S.elapsedSimSec);
      D.setText('hdr-time', S.clockMode === 'live' ? `LIVE ${nowStr}` : `SIM ${simTs}`);
    }

    function syncIrCounters(nextTotalOcc, nextBOcc) {
      if (Number.isFinite(S.prevTotalOcc)) {
        const diff = nextTotalOcc - S.prevTotalOcc;
        if (diff > 0) S.irIn += diff;
        else if (diff < 0) S.irOut += -diff;
      }
      S.prevTotalOcc = nextTotalOcc;
      if (Number.isFinite(S.prevZoneBOcc)) {
        const bDiff = nextBOcc - S.prevZoneBOcc;
        if (bDiff > 0) S.mrIrIn += bDiff;
        else if (bDiff < 0) S.mrIrOut += -bDiff;
      }
      S.prevZoneBOcc = nextBOcc;
    }

    function applyScheduleOccupancy(simHour, { force = false, instant = false, triggerDoor = false } = {}) {
      // Never spawn new workers into an active fire alarm or override fixed scenarios (weekend, outage, night crew)
      if (S.faults && S.faults.smoke) return false;
      const curSc = D.SCENARIOS[S.scenario];
      if (!force && curSc && curSc.fixedSchedule) return false;
      if (!S.followSchedule && !force) return false;
      const sched = D.getScheduleProfile(simHour);
      const distSig = `${sched.key}:${sched.dist.A},${sched.dist.B},${sched.dist.C},${sched.dist.D},${sched.dist.E}`;
      if (!force && distSig === S.scheduleSig) return false;
      const prevKey = S.scheduleKey;
      S.scheduleKey = sched.key;
      S.scheduleSig = distSig;
      const snap = headless || force || instant;
      S.occupancy = D.applyScheduleTransit(sched.dist, people, ZONES, D.OCCUPANT_COLORS, () => rng.occupancy(), snap);
      syncIrCounters(S.occupancy, ZONES.B.occ);
      // Instant occupancy-triggered light/AC restore so rooms never show dark with seated people
      if (ZONES.B.occ > 0 && S.vacantCutoffApplied && !(S.manualAcOff && S.manualAcOff.B)) {
        S.vacantCutoffApplied = false;
        ZONES.B.lightsOn = true;
        ZONES.B.acOn = true;
      }
      if (ZONES.B.occ > 0 && !ZONES.B.lightsOn && !(S.manualAcOff && S.manualAcOff.B)) {
        ZONES.B.lightsOn = true;
      }
      if (security && security.doors && security.doors.main) {
        if (snap) {
          // Time-jumping directly to a new hour snaps doors to that hour's natural resting state
          security.doors.main.contact = 'CLOSED';
          security.doors.main.lockState = sched.isNight ? 'LOCKED' : 'UNLOCKED';
          security.doors.main.openTicksRemaining = 0;
          security.doors.mr1.contact = 'CLOSED';
          security.doors.mr1.openTicksRemaining = 0;
          security.doors.mr2.contact = 'CLOSED';
          security.doors.mr2.openTicksRemaining = 0;
          security.doors.server.contact = 'CLOSED';
          security.doors.server.lockState = 'LOCKED';
          security.doors.server.openTicksRemaining = 0;
        } else if (triggerDoor && sched.transit && prevKey !== sched.key) {
          security.doors.main.contact = 'OPEN';
          security.doors.main.lockState = 'UNLOCKED';
          security.doors.main.openTicksRemaining = 1;
        }
      }
      if (!headless) {
        logCommand('sim/schedule', `${sched.label.toUpperCase()} (${S.occupancy} ppl · A:${sched.dist.A} B:${sched.dist.B} C:${sched.dist.C} D:${sched.dist.D} E:${sched.dist.E})`);
      }
      return true;
    }

    function setSimHour(val, fromInternal = false) {
      const prevHour = S.simHour;
      if (!fromInternal) {
        S.clockMode = 'sim';
        S.dayCycle = false;
        S.followSchedule = true;
        applyTheme(S.themeMode || 'auto', true);
        updateClockButtons();
      }
      S.simHour = ((parseFloat(val) % 24) + 24) % 24;
      if (S.themeMode === 'auto') applyTheme('auto', true);
      const rawDiff = Math.abs(S.simHour - prevHour);
      const deltaH = Math.min(rawDiff, 24 - rawDiff);
      // Manual clock scrub or large jump snaps instantaneously; natural Auto Cycle / Live ticks walk smoothly
      const instantJump = !fromInternal || deltaH > 0.5;
      const { hh, text } = D.formatSimHour(S.simHour);
      const sched = D.getScheduleProfile(S.simHour);
      D.setText('sim-hour-lbl', `${text} · ${sched.label}`);
      if (!fromInternal || S.clockMode === 'cycle' || S.clockMode === 'live') {
        const changed = applyScheduleOccupancy(S.simHour, { instant: instantJump, triggerDoor: !instantJump && S.clockMode === 'cycle' });
        if (changed && S.followSchedule) {
          const nextScen = sched.isNight ? 'night' : 'normal';
          if (S.scenario !== nextScen && (S.scenario === 'normal' || S.scenario === 'night')) {
            S.scenario = nextScen;
            if (!headless) {
              document.querySelectorAll('.scenario-bar .view-btn[id^="sc-"]').forEach(b => b.classList.remove('active'));
              const scBtn = document.getElementById('sc-' + nextScen);
              if (scBtn) scBtn.classList.add('active');
            }
          }
        }
        if (instantJump && S.clockMode !== 'live' && !headless) {
          // Reseed comfort-zone temps/RH to match the new time of day when scrubbing the clock
          ['A', 'B', 'C', 'D'].forEach(k => { delete ZONES[k].trueTemp; delete ZONES[k].trueHum; });
          delete S.trueHum;
        }
      }
      if (!headless) {
        const sl = document.getElementById('sim-hour');
        if (sl && String(sl.value) !== String(Math.round(S.simHour * 4) / 4)) {
          sl.value = Math.round(S.simHour * 4) / 4;
        }
        const isNightHour = hh >= 19 || hh < 7;
        if (isNightHour !== S.auto.nightMode) {
          S.auto.nightMode = isNightHour;
          const nt = document.getElementById('tog-nightMode');
          if (nt) {
            nt.classList.toggle('on', isNightHour);
            const lbl = nt.nextElementSibling && nt.nextElementSibling.nextElementSibling;
            if (lbl) lbl.textContent = isNightHour ? 'Active' : 'Off';
          }
        }
        updateHeaderClock();
      }
      if (!fromInternal) {
        saveState();
        runSimulationTick(false, false);
      }
    }

    function updateFaultUI() {
      if (headless) return;
      const toggleCls = (id, flag) => { const e = document.getElementById(id); if (e) e.classList.toggle('active', flag); };
      toggleCls('flt-smoke', S.faults.smoke);
      toggleCls('flt-hvac', S.faults.hvacFail);
      toggleCls('flt-comm', S.faults.commLoss);
      toggleCls('flt-stale', S.faults.sensorStale);
      const active = [];
      if (S.faults.smoke) active.push('MQ-2 Smoke Alert (Zone D)');
      if (S.faults.hvacFail) active.push('Server HVAC Stalled (Zone E)');
      if (S.faults.commLoss) active.push(`Node Comm Loss (${broker.pendingAcks.length} unacked)`);
      if (S.faults.sensorStale) active.push('Stale Sensor Read (Zone C / SGP30)');
      D.setText('fault-status', active.length ? 'Active faults: ' + active.join(' · ') : 'No active injected faults');
    }

    function syncUI() {
      D.syncDashboard({
        S, ZONES, SCENARIOS: D.SCENARIOS, SENSOR_REGISTRY: D.SENSOR_REGISTRY,
        broker, people, actuators, canvasCtrl
      });
    }

    function emitSecurityLog(res) {
      if (!res || headless) return;
      if (res.type === 'auth') {
        D.addLog('log-sec', `<span class="ts">${ts()}</span> <span class="val">RFID ${res.tagId} → ${res.doorId.toUpperCase()} GRANTED (${res.doorState || 'OPEN'})</span>`, S);
      } else if (res.type === 'deny') {
        D.addLog('log-sec', `<span class="ts">${ts()}</span> <span class="warn">RFID ${res.tagId} → ${String(res.doorId).toUpperCase()} DENIED (${res.reason})</span>`, S);
      } else {
        D.addLog('log-sec', `<span class="ts">${ts()}</span> <span class="info">Reed ${String(res.doorId).toUpperCase()} → ${res.reason}</span>`, S);
      }
    }

    function runSimulationTick(advanceTick = true, deterministic = false, tickOpts = {}) {
      if (advanceTick) {
        S.tick++;
        if (S.clockMode === 'cycle') {
          setSimHour((S.simHour + 0.25) % 24, true);
        }
      }

      // Single consistent timestep shared by CO2, thermal lag, actuators, sensor staleness, and energy
      const dtSeconds = advanceTick
        ? (S.clockMode === 'cycle' ? 900 : Math.max(0.5, (S.simIntervalMs > 0 ? S.simIntervalMs : 2000) / 1000))
        : 0;
      const dtHours = dtSeconds / 3600;
      if (advanceTick) S.elapsedSimSec += dtSeconds;

      // During active smoke evacuation, sync zone counts & PIRs as occupants actually finish exiting
      if (S.faults && S.faults.smoke) {
        for (let i = people.length - 1; i >= 0; i--) {
          if (people[i].exited) people.splice(i, 1);
        }
        const counts = { A: 0, B: 0, C: 0, D: 0, E: 0 };
        for (let i = 0; i < people.length; i++) {
          const z = people[i].zone;
          if (z in counts) counts[z]++;
        }
        Object.keys(counts).forEach(k => { ZONES[k].occ = counts[k]; });
        S.occupancy = people.length;
        syncIrCounters(S.occupancy, ZONES.B.occ);
      }

      S.pantryActive = S.scenario !== 'outage' && people.some(p => p.kind === 'pantry' && !p.seated && !p.walking && p.y >= 485);
      // 1. Environment physics step (initialize only on explicit scenario setup, preserve state when paused)
      D.stepEnvironment({
        S, ZONES, SCENARIOS: D.SCENARIOS, actuators,
        sensorRng: () => rng.sensor(), dtSeconds, deterministic, advanceTick,
        initialize: !!tickOpts.initialize
      });

      // 2. Hysteresis rule engine + real loadShed evaluation + timestepped actuator progression
      D.evaluateRules({ S, ZONES, actuators });
      if (advanceTick) D.stepActuators(actuators, S.faults, ZONES, dtSeconds);
      D.applyZoneAutomation({ S, ZONES, actuators });

      // Update Energy policy toggle label when shedding dynamically flips Active vs Standby
      if (!headless) {
        const lsTog = document.getElementById('tog-loadShed');
        if (lsTog) {
          const lbl = lsTog.nextElementSibling && lsTog.nextElementSibling.nextElementSibling;
          if (lbl) lbl.textContent = !S.auto.loadShed ? 'Off' : (S.loadShedActive ? 'Shedding ON' : 'Standby');
        }
      }

      // 3. Equipment power model + cumulative session energy integration (Σ P·Δt)
      const load = D.computeEquipmentLoads({
        S, ZONES, actuators, sensorRng: () => rng.sensor(), deterministic
      });
      D.integrateEnergyTick({ S, load, dtHours });

      // 4. Independent per-endpoint sensor sampling (distinct STALE vs OFFLINE + sim elapsed duration)
      const frames = D.sampleSensors({
        registry: D.SENSOR_REGISTRY, sensorStates, S, ZONES,
        sensorRng: () => rng.sensor(), deterministic, advanceTick, dtSeconds
      });

      // 5. Door lifecycle & security simulation (always advances open/close timers on advanceTick)
      const secEvent = D.stepSecuritySimulation({
        security, ZONES, faults: S.faults, simHour: S.simHour,
        sensorRng: (advanceTick && S.tick % 4 === 0) ? (() => rng.sensor()) : null,
        advanceTick
      });
      S.secAuth = security.authCount;
      S.secDenied = security.deniedCount;
      if (secEvent) emitSecurityLog(secEvent);

      // 6. Sparklines & telemetry export buffer
      [['occ', people.length], ['energy', S.energy], ['temp', S.temp], ['co2', S.co2]].forEach(([k, v]) => {
        S.history[k].push(v);
        if (S.history[k].length > 20) S.history[k].shift();
      });
      S.telemetryLog.push({
        timestamp: new Date().toISOString(),
        simTimestamp: D.formatSimTimestamp(S.simHour, S.elapsedSimSec),
        elapsedSimSec: Number(S.elapsedSimSec.toFixed(2)),
        scenario: S.scenario, simHour: S.simHour, dtSeconds,
        occupancy: people.length, tempA: Number(S.temp.toFixed(2)), humA: Math.round(S.hum),
        co2A: Math.round(S.co2), luxA: Math.round(S.lux), energyKW: S.energy, energyKwh: Number(S.energyKwh.toFixed(4)),
        loadShedActive: S.loadShedActive,
        tempServerE: Number(ZONES.E.temp.toFixed(2)), noiseB: Math.round(ZONES.B.noise), co2B: Math.round(ZONES.B.co2),
        smokeFault: S.faults.smoke, commLoss: S.faults.commLoss, sensorStale: S.faults.sensorStale
      });
      if (S.telemetryLog.length > 200) S.telemetryLog.shift();

      // 7. In-browser Pub/Sub broker publishes all 36 registered endpoints + idempotent retries
      broker.lastTickMsgs = 0;
      if (advanceTick) {
        broker.processRetries(S.faults.commLoss);
        for (let i = 0; i < frames.length; i++) {
          const f = frames[i];
          const msg = broker.publish(f.spec.topic, f.formatted, {
            zone: f.spec.zoneKey, qos: 1, dropAck: S.faults.commLoss
          });
          if (i % 12 === 0 && !headless) {
            const tag = msg.acked ? `QoS1 #${msg.packetId} PUBACK` : `QoS1 #${msg.packetId} PENDING`;
            const line = `<span class="ts">${ts()}</span> <span class="ev">${msg.topic}</span> → <span class="${msg.acked ? 'val' : 'warn'}">${msg.payload} [${tag}]</span>`;
            D.addLog('log-ov', line, S);
            D.addLog('log-3d', line, S);
            D.addLog('log-mqtt-full', line, S);
          }
        }
        if (S.faults.smoke || S.faults.hvacFail || S.faults.commLoss) {
          broker.publish('alerts/active', S.faults.commLoss ? 'COMM_LOSS' : (S.faults.smoke ? 'SMOKE' : 'HVAC_FAULT'), { zone: 'E', qos: 0 });
        }

        if (!headless) {
          const layers = ['lyr-sensor', 'lyr-edge', 'lyr-comm', 'lyr-cloud', 'lyr-dash'];
          layers.forEach(l => { const e = document.getElementById(l); if (e) e.classList.remove('active'); });
          const al = document.getElementById(layers[S.tick % 5]); if (al) al.classList.add('active');
        }
      }

      syncUI();
      if (S.faults.commLoss) updateFaultUI();

      if (!headless) {
        const stats = broker.getStats();
        const mr = advanceTick ? stats.lastTickMsgs : 0;
        D.setText('msg-rate', mr);
        const mb = document.getElementById('msg-bar'); if (mb) mb.style.width = Math.min(100, Math.round(mr / 40 * 100)) + '%';
        D.setText('q-depth', `${stats.pendingCount} (${stats.droppedCount} dropped)`);
        const qb = document.getElementById('q-bar'); if (qb) qb.style.width = Math.min(100, Math.round(stats.pendingCount / 150 * 100)) + '%';
        D.setText('broker-cpu', `${stats.retried} / ${stats.duplicateDeliveries}`);
        const cb = document.getElementById('cpu-bar'); if (cb) cb.style.width = Math.min(100, stats.retried) + '%';
        D.setText('sub-deliveries', `${stats.firstDeliveries} uniq (${stats.subscriberCount} subs)`);
        const sb = document.getElementById('sub-bar'); if (sb) sb.style.width = stats.subscriberCount > 0 ? '100%' : '0%';
        D.setText('lyr-comm-badge', `${mr} msg/tick · ${stats.subscriberCount} subs`);
      }
    }

    function setScenario(name, skipSave = false, deterministic = false) {
      const sc = D.SCENARIOS[name];
      if (!sc) return;
      if (deterministic) rng.reset(D.DEFAULT_SEED);
      S.scenario = name;
      S.followSchedule = false;
      S.scheduleKey = null;
      S.scheduleSig = null;
      S.vacantCutoffApplied = false;
      S.manualAcOff = {};
      Object.assign(actuators, D.createActuators());
      Object.values(ZONES).forEach(z => { z.lightsOn = true; z.acOn = (z === ZONES.E) ? !(S.faults.hvacFail || sc.gridOutage) : true; z.damper = 15; });
      if (!headless) {
        document.querySelectorAll('.scenario-bar .view-btn[id^="sc-"]').forEach(b => b.classList.remove('active'));
        const btn = document.getElementById('sc-' + name);
        if (btn) btn.classList.add('active');
      }
      S.occupancy = D.spawnPeople(sc.dist, people, ZONES, D.OCCUPANT_COLORS, () => rng.occupancy());
      S.prevTotalOcc = S.occupancy;
      S.prevZoneBOcc = ZONES.B.occ;
      S.irIn = S.irOut + S.occupancy;
      S.mrIrIn = S.mrIrOut + ZONES.B.occ;
      const isNightHour = S.simHour >= 19 || S.simHour < 7;
      const wantsNight = name === 'night' || name === 'maintenance';
      const hourMismatch = (wantsNight && !isNightHour) || (!wantsNight && isNightHour);
      if (S.clockMode !== 'live' || (!skipSave && hourMismatch)) {
        if (S.clockMode === 'live' && hourMismatch) {
          S.clockMode = 'sim';
          S.dayCycle = false;
          updateClockButtons();
        }
        if (wantsNight && !isNightHour) setSimHour(name === 'maintenance' ? 22.0 : 21.5, true);
        else if (name === 'weekend' && isNightHour) setSimHour(13.0, true);
        else if (!wantsNight && isNightHour) setSimHour(name === 'heatwave' ? 14.5 : 10.5, true);
      } else if (!headless) {
        const nightTog = document.getElementById('tog-nightMode');
        if (nightTog) {
          S.auto.nightMode = name === 'night';
          nightTog.classList.toggle('on', S.auto.nightMode);
          const lbl = nightTog.nextElementSibling && nightTog.nextElementSibling.nextElementSibling;
          if (lbl) lbl.textContent = S.auto.nightMode ? 'Active' : 'Off';
        }
      }
      if (!skipSave) saveState();
      logCommand('sim/scenario', sc.label.toUpperCase());
      runSimulationTick(false, deterministic, { initialize: true });
    }

    function toggleFault(key) {
      S.faults[key] = !S.faults[key];
      if (key === 'hvacFail') ZONES.E.acOn = !S.faults.hvacFail;
      if (key === 'smoke') {
        if (S.faults.smoke) {
          if (typeof D.evacuatePeople === 'function') D.evacuatePeople(people, () => rng.occupancy());
          // Immediately fail-safe unlock egress doors (keeping server room fail-secure from outside) and sync pins
          ['main', 'mr1', 'mr2'].forEach(k => { if (security.doors[k]) security.doors[k].lockState = 'UNLOCKED'; });
          security.doors.server.lockState = 'LOCKED';
          security.doors.main.contact = 'OPEN';
          if (typeof D.sampleSensors === 'function') {
            D.sampleSensors({
              registry: D.SENSOR_REGISTRY, sensorStates, S, ZONES,
              sensorRng: () => rng.sensor(), deterministic: true, dtSeconds: 0, advanceTick: false
            });
          }
        } else {
          S.scheduleSig = null;
          applyScheduleOccupancy(S.simHour, { force: true, instant: headless });
        }
      }
      if (key === 'commLoss' && !S.faults.commLoss) broker.processRetries(false);
      updateFaultUI();
      logCommand(`fault/${key}`, S.faults[key] ? 'INJECTED' : 'CLEARED');
      runSimulationTick(false, false);
    }

    function clearFaults() {
      const wasSmoke = S.faults.smoke;
      S.faults.smoke = false;
      S.faults.hvacFail = false;
      S.faults.commLoss = false;
      S.faults.sensorStale = false;
      const curSc = D.SCENARIOS[S.scenario];
      ZONES.E.acOn = !(curSc && curSc.gridOutage);
      if (wasSmoke) {
        S.scheduleSig = null;
        applyScheduleOccupancy(S.simHour, { force: true, instant: headless });
      }
      broker.processRetries(false);
      updateFaultUI();
      logCommand('fault/all', 'CLEARED');
      runSimulationTick(false, false);
      D.showToast('Cleared active faults', 'ok');
    }

    function injectRfidIntrusion() {
      const res = D.processBadgeScan({ security, tagId: 'BAD9', doorId: 'server', faults: S.faults });
      S.secAuth = security.authCount;
      S.secDenied = security.deniedCount;
      broker.publish('security/rfid/server', `DENIED:${res.tagId}:${res.reason}`, { zone: 'E', qos: 1, dropAck: S.faults.commLoss });
      emitSecurityLog(res);
      syncUI();
      D.showToast(`Injected RFID denial (${res.reason}) on Zone E`, 'warn');
    }

    function resetDefaults() {
      try { if (!headless && typeof localStorage !== 'undefined') localStorage.removeItem('smartOfficeTwin_v2'); } catch (e) {}
      const live = D.getLiveTimeDefaults();
      rng.reset(D.DEFAULT_SEED);
      broker.reset();
      if (canvasCtrl) canvasCtrl.setAngles(0.25, 0);
      S.isoZoom = 1.0;
      if (canvasCtrl) canvasCtrl.setHoverSensorTopic(null);
      S.clockMode = 'live';
      S.dayCycle = false;
      applyTheme(S.themeMode || 'auto', true);
      updateClockButtons();
      S.faults = { smoke: false, hvacFail: false, commLoss: false, sensorStale: false };
      S.tick = 0;
      S.elapsedSimSec = 0;
      S.energyKwh = 0;
      S.savedKwh = 0;
      if (D.resetSensorStates) D.resetSensorStates(sensorStates);
      S.vacantCutoffApplied = false;
      S.loadShedActive = false;
      S.securityReceipts = 0;
      S.alertReceipts = 0;
      Object.assign(security, D.createSecurityState());
      S.secAuth = security.authCount;
      S.secDenied = security.deniedCount;
      S.irOut = 14;
      S.irIn = 14;
      S.mrIrOut = 3;
      S.mrIrIn = 3;
      S.prevTotalOcc = 0;
      S.prevZoneBOcc = 0;
      S.upsLoadKw = 0;
      S.history = { occ: [], energy: [], temp: [], co2: [] };
      S.telemetryLog = [];
      S.brokerInbox = {};
      D.clearAllLogs();

      S.manualAcOff = {};
      delete S.trueHum;
      Object.values(ZONES).forEach(z => {
        z.lightsOn = true; z.acOn = true; z.damper = 15;
        delete z.trueTemp; delete z.trueCo2;
      });
      Object.assign(actuators, D.createActuators());
      S.viz = { heat: false, co2: false, lights: true, wifi: false, motion: true, labels: true, packets: true };
      S.auto = { autoDim: true, occAC: true, loadShed: true, nightMode: live.isNight, mrAutoOff: true };
      S.thresholds = { srvTemp: 27.0, noiseB: 65, co2B: 550 };
      const defaults = { dimOnLux: 14, boostOnCo2: 3, coolOnSrv: 5, vacantOff: 8 };
      S.rules.forEach(r => { r.on = true; r.triggers = defaults[r.id] || 0; r.lastFired = false; });

      if (!headless) {
        S.mqttTopic = 'all';
        const mqttInput = document.getElementById('mqtt-search'); if (mqttInput) mqttInput.value = '';
        const allMqttBtn = document.querySelector('#tab-mqtt .filter-bar .view-btn');
        setMqttTopic('all', allMqttBtn);
        S.sensorQuery = ''; S.sensorZone = 'all';
        const sensorInput = document.getElementById('sensor-search'); if (sensorInput) sensorInput.value = '';
        const allSensorBtn = document.querySelector('#tab-sensors .filter-bar .view-btn');
        setSensorZone('all', allSensorBtn);
        S.selectedRoom = 'mr1'; S.selectedZone = 'B';
        document.querySelectorAll('.room-card').forEach(c => c.classList.toggle('selected', (c.dataset.room || '') === 'mr1'));
        Object.entries(S.viz).forEach(([k, v]) => { const vb = document.getElementById('vb-' + k); if (vb) vb.classList.toggle('active', v); });
        Object.entries(S.auto).forEach(([k, v]) => {
          const tg = document.getElementById('tog-' + k);
          if (tg) {
            tg.classList.toggle('on', v);
            const lbl = tg.nextElementSibling && tg.nextElementSibling.nextElementSibling;
            if (lbl) lbl.textContent = v ? (tg.dataset.onLabel || 'Active') : 'Off';
          }
        });
        const thSrv = document.getElementById('th-srv-temp'); if (thSrv) thSrv.value = 27;
        const thNs = document.getElementById('th-noise-b'); if (thNs) thNs.value = 65;
        const thCo = document.getElementById('th-co2-b'); if (thCo) thCo.value = 550;
        D.setText('th-srv-val', '27.0°C'); D.setText('th-noise-val', '65 dB'); D.setText('th-co2-val', '550 ppm');
      }

      S.clockMode = 'live';
      S.dayCycle = false;
      S.followSchedule = true;
      S.scheduleKey = null;
      S.scheduleSig = null;
      updateClockButtons();
      applyTheme('auto', true);
      setView('iso', true);
      resetCamera();
      setSimSpeed(2000);
      S.simHour = live.hour;
      setScenario(live.scenario, true, true);
      setSimHour(live.hour, true);
      S.followSchedule = true;
      S.scheduleKey = D.getScheduleProfile(live.hour).key;
      updateFaultUI();
      if (canvasCtrl) canvasCtrl.closeTooltip();
      logCommand('system/reset', `SEEDED DEFAULTS (${D.formatSimHour(live.hour).text} · ${D.SCENARIOS[live.scenario].label.toUpperCase()})`);
      D.showToast(`Reset to seeded defaults (${D.formatSimHour(live.hour).text} · ${D.SCENARIOS[live.scenario].label})`, 'ok');
    }

    function setSimSpeed(ms) {
      S.simIntervalMs = ms;
      if (!headless) {
        document.querySelectorAll('#spd-pause,#spd-1x,#spd-2x').forEach(b => b.classList.remove('active'));
        const id = ms === 0 ? 'spd-pause' : (ms < 1500 ? 'spd-2x' : 'spd-1x');
        const btn = document.getElementById(id);
        if (btn) btn.classList.add('active');
        if (S.simTimer) { clearInterval(S.simTimer); S.simTimer = null; }
        if (ms > 0) S.simTimer = setInterval(() => runSimulationTick(true, false), ms);
      }
    }

    function switchTab(name, el) {
      if (headless) return;
      document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
      document.querySelectorAll('.nav-item').forEach(n => { n.classList.remove('active'); if (n.removeAttribute) n.removeAttribute('aria-current'); });
      const panel = document.getElementById('tab-' + name);
      if (panel) panel.classList.add('active');
      const navEl = el || document.querySelector(`.nav-item[onclick*="'${name}'"]`);
      if (navEl) { navEl.classList.add('active'); if (navEl.setAttribute) navEl.setAttribute('aria-current', 'page'); }
    }

    function setView(v, skipSave = false) {
      S.viewMode = v;
      if (!headless) {
        document.querySelectorAll('.view-btn[id^=vb-iso],#vb-top,#vb-side').forEach(b => b.classList.remove('active'));
        const btn = document.getElementById('vb-' + v);
        if (btn) btn.classList.add('active');
      }
      if (!skipSave) saveState();
    }

    function resetCamera() {
      if (canvasCtrl) canvasCtrl.setAngles(0.25, 0);
      S.isoZoom = 1.0;
      saveState();
    }

    function zoomCamera(delta) {
      S.isoZoom = Math.max(0.65, Math.min(1.85, parseFloat((S.isoZoom + delta).toFixed(2))));
      saveState();
    }

    function toggleFullscreen() {
      if (headless) return;
      const el = document.getElementById('office-3d-wrap');
      if (!el) return;
      if (document.fullscreenElement) document.exitFullscreen && document.exitFullscreen();
      else if (el.requestFullscreen) el.requestFullscreen();
    }

    function toggleLiveClock() {
      S.clockMode = S.clockMode === 'live' ? 'sim' : 'live';
      S.dayCycle = false;
      if (S.clockMode === 'live') S.followSchedule = true;
      applyTheme(S.themeMode || 'auto', true);
      updateClockButtons();
      if (S.clockMode === 'live') {
        const now = new Date();
        setSimHour(now.getHours() + now.getMinutes() / 60, true);
        logCommand('sim/clock', 'SYNCED TO LIVE TIME');
      } else {
        logCommand('sim/clock', `MANUAL (${D.formatSimHour(S.simHour).text})`);
      }
      saveState();
      runSimulationTick(false, false);
    }

    function toggleDayCycle() {
      S.clockMode = S.clockMode === 'cycle' ? 'sim' : 'cycle';
      S.dayCycle = S.clockMode === 'cycle';
      if (S.dayCycle) S.followSchedule = true;
      applyTheme(S.themeMode || 'auto', true);
      updateClockButtons();
      logCommand('sim/clock', S.dayCycle ? 'AUTO DAY CYCLE ON' : 'AUTO DAY CYCLE OFF');
      saveState();
      updateHeaderClock();
    }

    function toggleViz(k) {
      S.viz[k] = !S.viz[k];
      if (!headless) {
        const btn = document.getElementById('vb-' + k);
        if (btn) btn.classList.toggle('active', S.viz[k]);
      }
      saveState();
    }

    function toggleRule(id) {
      const r = S.rules.find(x => x.id === id); if (!r) return;
      r.on = !r.on;
      saveState();
      D.renderRulesUI(S);
      syncUI();
      logCommand(`rules/${id}`, r.on ? 'ARMED' : 'DISABLED');
    }

    function setThreshold(key, val) {
      S.thresholds[key] = parseFloat(val);
      D.setText('th-srv-val', S.thresholds.srvTemp.toFixed(1) + '°C');
      D.setText('th-noise-val', Math.round(S.thresholds.noiseB) + ' dB');
      D.setText('th-co2-val', Math.round(S.thresholds.co2B) + ' ppm');
      saveState();
      syncUI();
    }

    function toggleSwitch(el, key) {
      if (el) el.classList.toggle('on');
      const on = el ? el.classList.contains('on') : !S.auto[key];
      if (key && key in S.auto) S.auto[key] = on;
      if (el) {
        const label = el.nextElementSibling && el.nextElementSibling.nextElementSibling;
        const onLabel = el.dataset.onLabel || 'Active';
        if (label) label.textContent = on ? onLabel : 'Off';
      }
      saveState();
      if (key === 'nightMode' && on && S.scenario !== 'night') setScenario('night');
      else if (key === 'nightMode' && !on && S.scenario === 'night') setScenario('normal');
      else {
        runSimulationTick(false, false);
        logCommand(`rules/config/${key || 'rule'}`, on ? 'ENABLED' : 'DISABLED');
      }
    }

    function selectRoom(el) {
      if (!headless) document.querySelectorAll('.room-card').forEach(c => c.classList.remove('selected'));
      if (el) el.classList.add('selected');
      S.selectedRoom = (el && el.dataset.room) || 'A';
      S.selectedZone = (el && el.dataset.zone) || 'A';
      D.updateRoomInspector(S, ZONES);
    }

    function toggleSelectedZoneDevice(prop) {
      const z = ZONES[S.selectedZone]; if (!z) return;
      if (S.faults && S.faults.commLoss && (S.selectedZone === 'C' || S.selectedZone === 'D')) {
        logCommand(`control/zone-${S.selectedZone.toLowerCase()}/${prop}`, 'FAILED (NODE_OFFLINE)');
        D.showToast(`Zone ${S.selectedZone} unreachable — hub OFFLINE (commLoss)`, 'warn');
        return;
      }
      if (S.selectedZone === 'B') S.vacantCutoffApplied = false;
      if (prop === 'lights') z.lightsOn = !z.lightsOn;
      if (prop === 'ac') {
        z.acOn = !z.acOn;
        S.manualAcOff = S.manualAcOff || {};
        S.manualAcOff[S.selectedZone] = !z.acOn;
      }
      D.applyZoneAutomation({ S, ZONES, actuators });
      logCommand(`control/zone-${S.selectedZone.toLowerCase()}/${prop}`, z[prop === 'lights' ? 'lightsOn' : 'acOn'] ? 'ON' : 'OFF');
      syncUI();
    }

    function focusSelectedZoneIn3D() {
      switchTab('office3d', null);
      if (canvasCtrl) canvasCtrl.showZoneTooltip(S.selectedZone);
    }

    function applyMqttFilter() {
      if (headless) return;
      const el = document.getElementById('log-mqtt-full'); if (!el) return;
      Array.from(el.children).forEach(line => D.applyMqttLineFilter(line, S));
    }

    function setMqttTopic(topic, btn) {
      S.mqttTopic = topic;
      if (!headless) {
        document.querySelectorAll('#tab-mqtt .filter-bar .view-btn').forEach(b => b.classList.remove('active'));
        if (btn) btn.classList.add('active');
        applyMqttFilter();
      }
    }

    function clearMqttLogs() {
      if (headless) return;
      const el = document.getElementById('log-mqtt-full');
      if (el) el.innerHTML = '';
      D.showToast('MQTT stream cleared');
    }

    function filterSensors(query) {
      S.sensorQuery = (query || '').trim().toLowerCase();
      if (headless) return;
      const zf = S.sensorZone || 'all';
      document.querySelectorAll('#tab-sensors .sensor-row').forEach(row => {
        const txt = (row.textContent || '').toLowerCase();
        const matchText = !S.sensorQuery || txt.includes(S.sensorQuery);
        const matchZone = zf === 'all' || txt.includes(zf);
        row.style.display = (matchText && matchZone) ? '' : 'none';
      });
    }

    function setSensorZone(zoneKey, btn) {
      S.sensorZone = zoneKey || 'all';
      if (!headless) {
        document.querySelectorAll('#tab-sensors .filter-bar .view-btn').forEach(b => b.classList.remove('active'));
        if (btn) btn.classList.add('active');
      }
      filterSensors(S.sensorQuery);
    }

    function exportTelemetry(fmt) {
      const rows = S.telemetryLog.length ? S.telemetryLog : [{
        timestamp: new Date().toISOString(), scenario: S.scenario, simHour: S.simHour,
        occupancy: people.length, tempA: Number(S.temp.toFixed(2)), humA: Math.round(S.hum),
        co2A: Math.round(S.co2), luxA: Math.round(S.lux), energyKW: S.energy, energyKwh: Number(S.energyKwh.toFixed(4)),
        loadShedActive: S.loadShedActive,
        tempServerE: Number(ZONES.E.temp.toFixed(2)), noiseB: Math.round(ZONES.B.noise), co2B: Math.round(ZONES.B.co2)
      }];
      let content, mime, ext;
      if (fmt === 'json') {
        content = JSON.stringify(rows, null, 2); mime = 'application/json'; ext = 'json';
      } else {
        const keys = Object.keys(rows[0]);
        content = [keys.join(','), ...rows.map(r => keys.map(k => JSON.stringify(r[k] ?? '')).join(','))].join('\n');
        mime = 'text/csv'; ext = 'csv';
      }
      if (!headless && typeof Blob !== 'undefined' && typeof URL !== 'undefined' && URL.createObjectURL) {
        const blob = new Blob([content], { type: mime });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `smart-office-telemetry.${ext}`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      }
      logCommand('system/export', `${ext.toUpperCase()} (${rows.length} rows)`);
      D.showToast(`Exported ${rows.length} telemetry rows (${ext.toUpperCase()})`, 'ok');
    }

    if (!headless) {
      D.buildSensorGrid();
      canvasCtrl = D.initCanvasController({
        S, ZONES, SENSOR_REGISTRY: D.SENSOR_REGISTRY, sensorStates, people,
        SENSOR_ICONS: D.SENSOR_ICONS, SCENARIOS: D.SCENARIOS, formatSimHour: D.formatSimHour,
        occupancyRng: () => rng.occupancy(), networkRng: () => rng.network(),
        applyZoneAutomation: () => D.applyZoneAutomation({ S, ZONES, actuators }),
        logCommand, syncUI, saveState, showToast: D.showToast, zoomCamera
      });

      const saved = loadState();
      const live = D.getLiveTimeDefaults();
      if (saved) {
        if (saved.viz) Object.assign(S.viz, saved.viz);
        if (saved.auto) Object.assign(S.auto, saved.auto);
        if (saved.thresholds) Object.assign(S.thresholds, saved.thresholds);
        if (typeof saved.isoAngle === 'number' || typeof saved.topAngle === 'number') {
          canvasCtrl.setAngles(saved.isoAngle, saved.topAngle);
        }
        if (typeof saved.isoZoom === 'number') S.isoZoom = saved.isoZoom;
        if (typeof saved.simHour === 'number') S.simHour = saved.simHour;
        if (['sim', 'live', 'cycle'].includes(saved.clockMode)) {
          S.clockMode = saved.clockMode;
          S.dayCycle = S.clockMode === 'cycle';
        }
        if (Array.isArray(saved.rules)) {
          saved.rules.forEach(sr => {
            const r = S.rules.find(x => x.id === sr.id);
            if (r) { r.on = !!sr.on; if (typeof sr.triggers === 'number') r.triggers = sr.triggers; }
          });
        }
        if (saved.viewMode && ['iso', 'top', 'side'].includes(saved.viewMode)) setView(saved.viewMode, true);
        if (saved.themeMode === 'auto' || saved.themeMode === 'light' || saved.themeMode === 'dark') applyTheme(saved.themeMode, true);
        else applyTheme('auto', true);
        Object.entries(S.viz).forEach(([k, v]) => { const vb = document.getElementById('vb-' + k); if (vb) vb.classList.toggle('active', v); });
        Object.entries(S.auto).forEach(([k, v]) => {
          const tg = document.getElementById('tog-' + k);
          if (tg) {
            tg.classList.toggle('on', v);
            const lbl = tg.nextElementSibling && tg.nextElementSibling.nextElementSibling;
            if (lbl) lbl.textContent = v ? (tg.dataset.onLabel || 'Active') : 'Off';
          }
        });
        const thSrv = document.getElementById('th-srv-temp'); if (thSrv) thSrv.value = S.thresholds.srvTemp;
        const thNs = document.getElementById('th-noise-b'); if (thNs) thNs.value = S.thresholds.noiseB;
        const thCo = document.getElementById('th-co2-b'); if (thCo) thCo.value = S.thresholds.co2B;
        D.setText('th-srv-val', S.thresholds.srvTemp.toFixed(1) + '°C');
        D.setText('th-noise-val', Math.round(S.thresholds.noiseB) + ' dB');
        D.setText('th-co2-val', Math.round(S.thresholds.co2B) + ' ppm');
        setScenario(saved.scenario && D.SCENARIOS[saved.scenario] ? saved.scenario : live.scenario, true, true);
      } else {
        rng.reset(D.DEFAULT_SEED);
        S.clockMode = 'live';
        S.dayCycle = false;
        S.simHour = live.hour;
        setScenario(live.scenario, true, true);
      }

      if (S.clockMode === 'live') S.simHour = live.hour;
      applyTheme(S.themeMode || 'auto', true);
      updateClockButtons();
      setSimHour(S.simHour, true);
      updateFaultUI();
      runSimulationTick(false, true);
      setSimSpeed(2000);

      headerClockTimer = setInterval(() => {
        if (S.clockMode === 'live') {
          const now = new Date();
          const h = now.getHours() + now.getMinutes() / 60;
          if (Math.abs(h - S.simHour) >= 0.01) setSimHour(h, true);
        }
        updateHeaderClock();
      }, 1000);

      if (typeof document !== 'undefined' && document.addEventListener) {
        keydownHandler = e => {
          const tag = ((e.target && e.target.tagName) || '').toUpperCase();
          if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
          if (e.key === 'Escape') { if (canvasCtrl) canvasCtrl.closeTooltip(); return; }
          if (e.key === ' ') {
            e.preventDefault();
            setSimSpeed(S.simIntervalMs === 0 ? 2000 : 0);
            D.showToast(S.simIntervalMs === 0 ? 'Simulation paused' : 'Simulation resumed');
            return;
          }
          if (e.key === '1') { setView('iso'); return; }
          if (e.key === '2') { setView('top'); return; }
          if (e.key === '3') { setView('side'); return; }
          if (e.key === '+' || e.key === '=') { zoomCamera(0.15); return; }
          if (e.key === '-' || e.key === '_') { zoomCamera(-0.15); return; }
          if (e.key === '0') { resetCamera(); D.showToast('Camera reset'); }
        };
        document.addEventListener('keydown', keydownHandler);
      }
    } else {
      setScenario('normal', true, true);
    }

    function destroy() {
      if (S.simTimer) { clearInterval(S.simTimer); S.simTimer = null; }
      if (headerClockTimer) { clearInterval(headerClockTimer); headerClockTimer = null; }
      if (keydownHandler && typeof document !== 'undefined' && document.removeEventListener) {
        document.removeEventListener('keydown', keydownHandler);
        keydownHandler = null;
      }
      if (canvasCtrl && canvasCtrl.destroy) canvasCtrl.destroy();
    }

    const actions = {
      destroy,
      toggleTheme, resetDefaults, switchTab, setScenario, setSimSpeed, setSimHour,
      toggleLiveClock, toggleDayCycle, setView, resetCamera, zoomCamera, toggleFullscreen,
      toggleViz, toggleRule, toggleFault, injectRfidIntrusion, clearFaults, setThreshold,
      toggleSwitch, selectRoom, toggleSelectedZoneDevice, focusSelectedZoneIn3D,
      setMqttTopic, applyMqttFilter, clearMqttLogs, setSensorZone, filterSensors, exportTelemetry,
      showZoneTooltip: (z) => canvasCtrl && canvasCtrl.showZoneTooltip(z),
      closeTooltip: () => canvasCtrl && canvasCtrl.closeTooltip(),
      toggleZoneProp: (z, p) => canvasCtrl && canvasCtrl.toggleZoneProp(z, p)
    };

    return { S, ZONES, broker, actuators, sensorStates, security, people, rng, runSimulationTick, ...actions };
  }

  if (typeof document !== 'undefined') {
    const start = () => {
      if (global.SmartOfficeApp && typeof global.SmartOfficeApp.destroy === 'function') {
        global.SmartOfficeApp.destroy();
      }
      const app = createSimulationApp({ headless: false });
      global.SmartOfficeApp = app;
      Object.entries(app).forEach(([k, v]) => {
        if (typeof v === 'function') global[k] = v;
      });
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
    else start();
  }

  const api = { createSimulationApp };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.SmartOffice = global.SmartOffice || {};
  Object.assign(global.SmartOffice, api);
})(typeof globalThis !== 'undefined' ? globalThis : window);
