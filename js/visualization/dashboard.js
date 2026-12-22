(function (global) {
  'use strict';

  function setText(id, v) {
    if (typeof document === 'undefined') return;
    const e = document.getElementById(id);
    if (e) e.textContent = v;
  }

  function setDot(id, level) {
    if (typeof document === 'undefined') return;
    const el = document.getElementById(id);
    if (el) el.className = 'dot dot-' + level;
  }

  let toastTimer = null;
  function showToast(msg, kind = '') {
    if (typeof document === 'undefined') return;
    const el = document.getElementById('sim-toast');
    if (!el) return;
    el.textContent = msg;
    el.className = 'sim-toast show' + (kind ? ' ' + kind : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.classList.remove('show'); }, 2400);
  }

  function applyMqttLineFilter(line, S) {
    if (!line || typeof document === 'undefined') return;
    const topic = S.mqttTopic || 'all';
    const q = (document.getElementById('mqtt-search') || {}).value || '';
    const raw = line.dataset.raw || (line.textContent || '').toLowerCase();
    const matchTopic = topic === 'all' || raw.includes(topic.toLowerCase());
    const matchSearch = !q.trim() || raw.includes(q.trim().toLowerCase());
    line.style.display = (matchTopic && matchSearch) ? '' : 'none';
  }

  function addLog(id, html, S) {
    if (typeof document === 'undefined') return;
    const el = document.getElementById(id);
    if (!el) return;
    const l = document.createElement('div');
    l.className = 'log-line';
    l.innerHTML = html;
    l.dataset.raw = (l.textContent || '').toLowerCase();
    el.appendChild(l);
    while (el.children.length > 80) el.removeChild(el.firstChild);
    if (id === 'log-mqtt-full') applyMqttLineFilter(l, S);
    el.scrollTop = el.scrollHeight;
  }

  function clearAllLogs() {
    if (typeof document === 'undefined') return;
    ['log-ov', 'log-3d', 'log-mqtt-full', 'log-sec'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.innerHTML = '';
    });
  }

  function renderSparkline(id, arr, color, unit = '', dec = 0) {
    if (typeof document === 'undefined') return;
    const svg = document.getElementById(id);
    if (!svg || !arr.length) return;
    const src = arr.length === 1 ? [arr[0], arr[0]] : arr;
    const min = Math.min(...src), max = Math.max(...src);
    const flat = (max - min) < 1e-6;
    const pts = src.map((v, i) => {
      const x = (i / (src.length - 1)) * 180;
      const y = flat ? 20 : 35 - ((v - min) / (max - min)) * 28;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    });
    const area = `0,40 ${pts.join(' ')} 180,40`;
    svg.innerHTML = `<polygon points="${area}" fill="${color}" fill-opacity="0.12"/><polyline points="${pts.join(' ')}" fill="none" stroke="${color}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>`;
    const fmt = v => dec > 0 ? v.toFixed(dec) : String(Math.round(v));
    setText(id + '-rng', `min ${fmt(min)}${unit} · max ${fmt(max)}${unit}`);
  }

  function buildSensorGrid() {
    if (typeof document === 'undefined') return;
    const el = document.getElementById('sensor-grid');
    if (!el) return;
    const sensors = [
      { chip: 'DHT22',    label: 'Temp Zone A',  id: 'sg-ta' },
      { chip: 'DHT22',    label: 'Humidity A',   id: 'sg-ha' },
      { chip: 'SCD41',    label: 'CO₂ Zone A',   id: 'sg-co2' },
      { chip: 'SDS011',   label: 'PM2.5',        id: 'sg-pm' },
      { chip: 'MAX4466',  label: 'Acoustic dB',  id: 'sg-noise' },
      { chip: 'VEML7700', label: 'Ambient Lux',  id: 'sg-lux' },
      { chip: 'HC-SR501', label: 'PIR Zone A',   id: 'sg-pir' },
      { chip: 'ACS712',   label: 'Total Load',   id: 'sg-ene' },
      { chip: 'BMP280',   label: 'Server Temp',  id: 'sg-srv' },
      { chip: 'MFRC522',  label: 'RFID Door',    id: 'sg-rfid' },
      { chip: 'MQ-2',     label: 'Smoke / Gas',  id: 'sg-smk' },
      { chip: 'SGP30',    label: 'TVOC',         id: 'sg-tvoc' }
    ];
    el.innerHTML = sensors.map(s => `<div class="sensor-mini"><div class="sensor-mini-head"><span class="sensor-mini-label">${s.label}</span><span class="sensor-mini-chip">${s.chip}</span></div><div class="sensor-mini-val" id="${s.id}">—</div><div class="sensor-mini-status"><div class="dot dot-green" id="${s.id}-d"></div><div class="sensor-mini-trend" id="${s.id}-t">—</div></div></div>`).join('');
  }

  function updateSensorGrid(S, ZONES) {
    const d = {
      'sg-ta': S.temp.toFixed(1) + '°C', 'sg-ha': Math.round(S.hum) + '%', 'sg-co2': Math.round(S.co2) + 'ppm',
      'sg-pm': S.pm25 + 'µg', 'sg-noise': Math.round(S.noise) + 'dB', 'sg-lux': Math.round(S.lux) + 'lx',
      'sg-pir': ZONES.A.pir, 'sg-ene': S.energy.toFixed(1) + 'kW', 'sg-srv': S.tempE.toFixed(1) + '°C',
      'sg-rfid': S.security ? S.security.doors.server.lockState : 'LOCKED',
      'sg-smk': S.faults.smoke ? 'ALERT' : 'Clear', 'sg-tvoc': Math.round(S.tvoc) + 'ppb'
    };
    Object.entries(d).forEach(([k, v]) => setText(k, v));
    const trends = {
      'sg-ta-t': S.temp > 25 ? 'Warm' : 'Nominal',
      'sg-ha-t': S.hum > 65 ? 'Humid' : 'Comfort',
      'sg-co2-t': S.co2 > 500 ? 'Elevated' : 'Fresh',
      'sg-pm-t': S.pm25 > 25 ? 'Hazy' : 'Good',
      'sg-noise-t': S.noise > 55 ? 'Busy' : 'Normal',
      'sg-lux-t': S.lux < 100 ? 'Low light' : 'Daylight',
      'sg-pir-t': ZONES.A.occ + ' active',
      'sg-ene-t': S.scenario === 'outage' ? 'Mains off (UPS)' : (S.energy > 20 ? 'High load' : 'Optimized'),
      'sg-srv-t': S.tempE > S.thresholds.srvTemp ? 'Critical' : (S.tempE > S.thresholds.srvTemp - 1.5 ? 'Elevated' : 'Cooled'),
      'sg-rfid-t': (S.security ? S.security.authCount : S.secAuth) + ' auth',
      'sg-smk-t': S.faults.smoke ? 'Smoke fault' : 'Clear',
      'sg-tvoc-t': S.faults.sensorStale ? 'Stale' : (S.tvoc > 200 ? 'Elevated' : 'Low')
    };
    Object.entries(trends).forEach(([k, v]) => setText(k, v));

    setDot('sg-ta-d', S.temp > 25.5 ? 'warn' : 'green');
    setDot('sg-co2-d', S.co2 > 550 ? 'warn' : 'green');
    setDot('sg-noise-d', S.noise > 60 ? 'warn' : 'green');
    setDot('sg-pir-d', ZONES.A.pir === 'ACTIVE' ? 'green' : 'muted');
    setDot('sg-ene-d', S.scenario === 'outage' ? 'danger' : (S.energy > 20 ? 'warn' : 'green'));
    setDot('sg-srv-d', S.tempE > S.thresholds.srvTemp ? 'danger' : (S.tempE > S.thresholds.srvTemp - 1.5 ? 'warn' : 'green'));
    setDot('sg-smk-d', S.faults.smoke ? 'danger' : 'green');
    setDot('sg-tvoc-d', S.faults.sensorStale ? 'warn' : (S.tvoc > 200 ? 'warn' : 'green'));
  }

  function renderRulesUI(S) {
    if (typeof document === 'undefined') return;
    const el = document.getElementById('rules-list');
    if (!el) return;
    el.innerHTML = S.rules.map(r => `
      <div class="rule-row">
        <div style="flex:1">
          <div class="rule-expr"><strong>${r.name}:</strong> IF <span style="color:var(--accent)">${r.cond}</span> THEN <span style="color:var(--accent2)">${r.action}</span></div>
          <div class="rule-meta">Status: ${!r.on ? 'OFF' : (r.lastFired ? 'TRIGGERED' : 'ARMED')} · Triggers: ${r.triggers}</div>
        </div>
        <div class="toggle-switch ${r.on ? 'on' : ''}" onclick="toggleRule('${r.id}')"><div class="toggle-knob"></div></div>
      </div>
    `).join('');
    const armed = S.rules.filter(r => r.on).length;
    setText('ai-rules-armed', `${armed}/${S.rules.length}`);
    const rb = document.getElementById('ai-rules-bar');
    if (rb) rb.style.width = Math.round((armed / S.rules.length) * 100) + '%';
  }

  function updateRoomInspector(S, ZONES) {
    const z = ZONES[S.selectedZone];
    if (!z) return;
    const roomNames = { mr1: 'Meeting Room 1 (Zone B)', mr2: 'Meeting Room 2 (Zone B)', A: z.label, C: z.label, D: z.label, E: z.label };
    setText('ri-title', roomNames[S.selectedRoom] || z.label);
    setText('ri-meta', `Temp: ${z.temp.toFixed(1)}°C · CO₂: ${Math.round(z.co2)} ppm · Damper: ${z.damper || 15}% · Lights: ${z.lights} · AC: ${z.ac}`);
  }

  function updateRoomsTab(S, ZONES) {
    if (typeof document === 'undefined') return;
    const zA = ZONES.A, zB = ZONES.B, zC = ZONES.C, zD = ZONES.D, zE = ZONES.E;
    const mr1Occ = Math.min(6, zB.occ);
    const mr2Occ = Math.max(0, zB.occ - 6);

    setText('rm-mr1-occ', `${mr1Occ} / 6 seats · PIR: ${mr1Occ > 0 ? 'ACTIVE' : 'IDLE'}`);
    setText('rm-mr1-badge', mr1Occ > 0 ? 'In Use' : 'Vacant');
    const d1 = document.getElementById('rm-mr1-dev');
    const mr1Db = Math.round(Number.isFinite(zB.mr1Noise) ? zB.mr1Noise : zB.noise);
    if (d1) d1.innerHTML = `<span class="device-pill ${zB.lightsOn && mr1Occ > 0 ? 'on' : ''}">Lights ${mr1Occ > 0 ? zB.lights : 'OFF'}</span><span class="device-pill ${zB.acOn && mr1Occ > 0 ? 'on' : ''}">AC ${mr1Occ > 0 ? zB.ac : 'AUTO OFF'}</span><span class="device-pill on">Damper ${zB.damper || 15}%</span><span class="device-pill on">${mr1Db} dB</span>`;

    setText('rm-mr2-occ', `${mr2Occ} / 6 seats · Door: ${zB.door2}`);
    setText('rm-mr2-badge', mr2Occ > 0 ? 'In Use' : (zB.door2 === 'OPEN' ? 'Empty (Door Open)' : 'Vacant'));
    const d2 = document.getElementById('rm-mr2-dev');
    const mr2Active = mr2Occ > 0 || !S.auto.mrAutoOff;
    const mr2Db = Math.round(Number.isFinite(zB.mr2Noise) ? zB.mr2Noise : 23);
    const mr2Co2 = Math.round(Number.isFinite(zB.mr2Co2) ? zB.mr2Co2 : zB.co2);
    if (d2) d2.innerHTML = `<span class="device-pill ${zB.lightsOn && mr2Active ? 'on' : ''}">Lights ${zB.lightsOn && mr2Active ? 'ON' : 'OFF'}</span><span class="device-pill ${zB.acOn && mr2Active ? 'on' : ''}">AC ${zB.acOn && mr2Active ? zB.ac : 'AUTO OFF'}</span><span class="device-pill on">${mr2Db} dB</span><span class="device-pill">${mr2Co2} ppm</span>`;

    setText('rm-a-occ', `${zA.occ} / ${zA.cap} seats · Radar: ${zA.occ} · PIR: ${zA.pir}`);
    const dA = document.getElementById('rm-a-dev');
    if (dA) dA.innerHTML = `<span class="device-pill ${zA.lightsOn ? 'on' : ''}">Lights ${zA.lights}</span><span class="device-pill ${zA.acOn ? 'on' : ''}">AC ${zA.ac}</span><span class="device-pill on">Vent ON</span><span class="device-pill on">WiFi ${zA.rssi} dBm</span>`;

    setText('rm-c-occ', `${zC.occ} / ${zC.cap} seats · PIR: ${zC.pir} · ${Math.round(zC.noise)} dB`);
    const dC = document.getElementById('rm-c-dev');
    if (dC) dC.innerHTML = `<span class="device-pill ${zC.lightsOn ? 'on' : ''}">Lights ${zC.lights}</span><span class="device-pill ${zC.acOn ? 'on' : ''}">AC ${zC.ac}</span><span class="device-pill">Quiet Mode</span>`;

    setText('rm-d-occ', `${zD.occ} / ${zD.cap} seats · CO: ${Math.round(S.co)} ppm`);
    const dD = document.getElementById('rm-d-dev');
    const mqAlert = S.faults.smoke || S.co > 25;
    if (dD) dD.innerHTML = `<span class="device-pill ${zD.lightsOn ? 'on' : ''}">Lights ${zD.lights}</span><span class="device-pill ${zD.acOn ? 'on' : ''}">AC ${zD.ac}</span><span class="device-pill ${mqAlert ? '' : 'on'}"${mqAlert ? ' style="color:var(--danger-ink);border-color:var(--danger)"' : ''}>${mqAlert ? 'MQ-9 ALERT' : 'MQ-9 Clear'}</span>`;

    setText('rm-e-occ', `${zE.occ} authorized · BMP280: ${zE.temp.toFixed(1)}°C`);
    setText('rm-e-badge', S.faults.hvacFail ? 'HVAC Fault' : (zE.temp > S.thresholds.srvTemp ? 'Critical Temp' : (zE.temp > S.thresholds.srvTemp - 1.5 ? 'Elevated' : 'Nominal')));
    const dE = document.getElementById('rm-e-dev');
    const srvLock = S.security ? S.security.doors.server.lockState : 'LOCKED';
    const camCnt = S.security ? S.security.onlineCameras : 8;
    if (dE) dE.innerHTML = `<span class="device-pill ${zE.lightsOn ? 'on' : ''}">Lights ${zE.lights}</span><span class="device-pill ${zE.acOn ? 'on' : ''}">AC ${zE.ac}</span><span class="device-pill on">RFID ${srvLock}</span><span class="device-pill ${camCnt === 8 ? 'on' : ''}">CAM ${camCnt}/8</span>`;
    updateRoomInspector(S, ZONES);
  }

  function updateAlertsUI(S, ZONES, broker) {
    if (typeof document === 'undefined') return;
    const stats = broker.getStats();
    const active = [];
    if (S.scenario === 'outage') {
      const upsLoadStr = Number.isFinite(S.upsLoadKw) && S.upsLoadKw > 0 ? ` · ${S.upsLoadKw.toFixed(1)} kW on battery` : '';
      active.push({ cls: 'alert-danger-bg', tag: 'GRID', titleCol: 'var(--danger-ink)', badgeCls: 'badge-danger', badge: 'OUTAGE', title: 'Utility Grid Outage — UPS Failover Active', desc: `Utility mains draw 0.0 kW. Zone E server racks & emergency EXIT lighting running on 24V UPS battery (${S.ups.toFixed(1)} V · ${S.upsPct || 85}%${upsLoadStr}).`, time: 'Live' });
    }
    if (S.faults.smoke) {
      active.push({ cls: 'alert-danger-bg', tag: 'SMOKE', titleCol: 'var(--danger-ink)', badgeCls: 'badge-danger', badge: 'CRITICAL', title: 'MQ-2 Smoke & Gas Alert — Zone D Pantry', desc: `Simulated MQ-2 sensor triggered (CO: ${Math.round(S.co)} ppm). Exhaust purge active.`, time: 'Live' });
    }
    if (S.faults.commLoss) {
      const dropNote = stats.droppedCount > 0 ? `, ${stats.droppedCount} dropped` : '';
      const errNote = stats.subscriberErrors > 0 ? `, ${stats.subscriberErrors} subscriber error(s)` : '';
      active.push({ cls: 'alert-danger-bg', tag: 'COMMS', titleCol: 'var(--danger-ink)', badgeCls: 'badge-danger', badge: 'FAULT', title: 'Node Communication Loss — QoS 1 Timeouts', desc: `${stats.pendingCount} unacknowledged QoS 1 packet(s) queued (${stats.retried} retry cycles${dropNote}${errNote}).`, time: 'Live' });
    }
    if (S.faults.sensorStale) {
      active.push({ cls: 'alert-warn-bg', tag: 'SENSOR', titleCol: 'var(--warn-ink)', badgeCls: 'badge-warn', badge: 'STALE', title: 'Stale Endpoint Telemetry — Zone C & SGP30', desc: 'Simulated sensor read freeze active; affected pins hold previous values.', time: 'Live' });
    }
    if (ZONES.E.temp > S.thresholds.srvTemp) {
      active.push({ cls: 'alert-danger-bg', tag: 'THERM', titleCol: 'var(--danger-ink)', badgeCls: 'badge-danger', badge: 'CRITICAL', title: 'Server Room Overheat Threshold Breached', desc: `Zone E BMP280 reading ${ZONES.E.temp.toFixed(1)}°C — exceeded ${S.thresholds.srvTemp.toFixed(1)}°C limit. ${S.faults.hvacFail ? 'HVAC FAULT ACTIVE!' : 'Cooling actuator ramping.'}`, time: 'Live' });
    } else if (ZONES.E.temp > S.thresholds.srvTemp - 1.5) {
      active.push({ cls: 'alert-warn-bg', tag: 'THERM', titleCol: 'var(--warn-ink)', badgeCls: 'badge-warn', badge: 'WARN', title: 'Server Room Temperature Rising', desc: `Zone E BMP280 reading ${ZONES.E.temp.toFixed(1)}°C — approaching ${S.thresholds.srvTemp.toFixed(1)}°C threshold.`, time: 'Live' });
    }
    if (ZONES.B.noise > S.thresholds.noiseB) {
      active.push({ cls: 'alert-warn-bg', tag: 'ACOUSTIC', titleCol: 'var(--warn-ink)', badgeCls: 'badge-warn', badge: 'WARN', title: 'Zone B Noise Level Elevated', desc: `Meeting Room 1: ${Math.round(ZONES.B.noise)} dB detected — above ${S.thresholds.noiseB} dB threshold.`, time: 'Live' });
    }
    if (ZONES.B.co2 > S.thresholds.co2B) {
      active.push({ cls: 'alert-warn-bg', tag: 'IAQ', titleCol: 'var(--warn-ink)', badgeCls: 'badge-warn', badge: 'WARN', title: 'Zone B CO₂ Elevated', desc: `Meeting Room CO₂ reached ${Math.round(ZONES.B.co2)} ppm (limit ${S.thresholds.co2B} ppm). Damper at ${ZONES.B.damper || 15}%.`, time: 'Live' });
    }

    const secAuth = S.security ? S.security.authCount : S.secAuth;
    const secDenied = S.security ? S.security.deniedCount : S.secDenied;
    const history = [
      ZONES.A.co2 > 550
        ? { cls: 'alert-warn-bg', tag: 'IAQ', titleCol: 'var(--warn-ink)', badgeCls: 'badge-warn', badge: 'ELEVATED', title: 'Zone A CO₂ Elevated', desc: `CO₂ currently ${Math.round(ZONES.A.co2)} ppm — above 550 ppm comfort target.`, time: 'Live' }
        : { cls: 'alert-ok-bg', tag: 'IAQ', titleCol: 'var(--ok-ink)', badgeCls: 'badge-green', badge: 'OK', title: 'Zone A CO₂ Nominal', desc: `CO₂ at ${Math.round(ZONES.A.co2)} ppm — within optimal band.`, time: 'Live' },
      { cls: 'alert-info-bg', tag: 'ACCESS', titleCol: 'var(--accent-ink)', badgeCls: 'badge-blue', badge: 'INFO', title: 'RFID State Machine Log', desc: `${secAuth} authorized · ${secDenied} denied Server Room/unknown attempts.`, time: 'Live' },
      { cls: 'alert-ok-bg', tag: 'LIGHT', titleCol: 'var(--ok-ink)', badgeCls: 'badge-green', badge: 'INFO', title: 'Zone A Lighting Policy', desc: `Ambient ${Math.round(ZONES.A.lux)} lux detected. Zone A lights set to ${ZONES.A.lights}.`, time: 'Live' }
    ];

    const list = document.getElementById('alerts-list');
    if (list) {
      list.innerHTML = [...active, ...history].map(a => `<div class="alert-item ${a.cls}"><span class="chip-tag">${a.tag}</span><div><div class="alert-title" style="color:${a.titleCol}">${a.title}</div><div class="alert-desc">${a.desc}</div><div class="alert-time">${a.time}</div></div><span class="badge ${a.badgeCls}" style="margin-left:auto">${a.badge}</span></div>`).join('');
    }
    const alertN = active.length;
    const alertEl = document.getElementById('hdr-alerts');
    const nb = document.getElementById('nb-alerts');
    const hasCrit = S.scenario === 'outage' || S.faults.smoke || S.faults.commLoss || ZONES.E.temp > S.thresholds.srvTemp;
    if (alertEl) {
      alertEl.textContent = alertN > 0 ? `${alertN} Alert${alertN > 1 ? 's' : ''}` : '0 Alerts';
      alertEl.className = 'alert-count' + (alertN === 0 ? ' ok' : (hasCrit ? ' crit' : ''));
    }
    if (nb) {
      nb.textContent = alertN;
      nb.className = 'nav-badge' + (alertN === 0 ? ' ok' : '');
    }
    const liveLbl = document.getElementById('live-label');
    if (liveLbl) liveLbl.textContent = S.faults.smoke ? 'CRITICAL — Smoke Alert Zone D' : (S.scenario === 'outage' ? 'OUTAGE — UPS Failover Active' : (S.faults.commLoss ? 'FAULT — QoS 1 Comm Loss' : (ZONES.E.temp > S.thresholds.srvTemp ? 'ALERT — Server Room Temp High' : (alertN > 0 ? `${alertN} Active Advisory` : 'Nominal'))));
    const hdrDot = document.getElementById('hdr-dot');
    if (hdrDot) hdrDot.style.background = hasCrit ? 'var(--danger)' : (alertN > 0 ? 'var(--warn)' : 'var(--green)');
  }

  function refreshAutomationPanels(S, ZONES, SCENARIOS, people, actuators) {
    if (typeof document === 'undefined') return;
    const actions = [
      { lvl: 'ok', text: `Zone A lighting: ${ZONES.A.lights} (${Math.round(ZONES.A.lux)} lux)` },
      { lvl: 'ok', text: ZONES.B.occ === 0 && S.auto.mrAutoOff ? 'Meeting Room HVAC off (0 occupants)' : `Zone B damper ${ZONES.B.damper || 15}% (CO₂ ${Math.round(ZONES.B.co2)} ppm)` },
      { lvl: ZONES.E.temp > S.thresholds.srvTemp || S.faults.hvacFail ? 'crit' : 'ok', text: S.faults.hvacFail ? `Server HVAC FAULT (${ZONES.E.temp.toFixed(1)}°C)` : `Server cooling ${(actuators.serverCooling.current * 100).toFixed(0)}% (${ZONES.E.temp.toFixed(1)}°C)` },
      { lvl: 'ok', text: S.auto.nightMode ? 'Night setback active — non-essential circuits dimmed' : `Total simulated load: ${S.energy.toFixed(1)} kW` },
      { lvl: 'ok', text: `Focus Pods (${ZONES.C.occ} active) — ${ZONES.C.pir === 'ACTIVE' ? 'active' : 'standby'}` },
      { lvl: 'ok', text: `Lounge (${ZONES.D.occ} active) — CO ${Math.round(S.co)} ppm` },
      { lvl: S.scenario === 'outage' ? 'warn' : (S.pf >= 0.90 ? 'ok' : 'warn'), text: S.scenario === 'outage' ? 'Mains disconnected (0.00 PF — running on UPS)' : `Power factor ${S.pf.toFixed(2)} — ${S.pf >= 0.90 ? 'within compliance band' : 'below 0.90 target'}` }
    ];
    const el3d = document.getElementById('ai-actions-3d');
    if (el3d) el3d.innerHTML = actions.map(a => `<div style="display:flex;align-items:center;gap:8px;padding:4px 0;border-bottom:1px solid var(--border);color:${a.lvl === 'crit' ? 'var(--danger-ink)' : 'var(--text)'}"><span class="dot dot-${a.lvl === 'crit' ? 'danger' : 'green'}"></span><span>${a.text}</span></div>`).join('');

    const elOv = document.getElementById('ai-ov-list');
    if (elOv) elOv.innerHTML = actions.slice(0, 6).map(a => `<div style="display:flex;align-items:center;gap:8px;font-size:11.5px;padding:5px 0;border-bottom:1px solid var(--border);color:${a.lvl === 'crit' ? 'var(--danger-ink)' : 'var(--text)'}"><span class="dot dot-${a.lvl === 'crit' ? 'danger' : 'green'}"></span><span>${a.text}</span></div>`).join('');

    const decisions = [
      { tag: 'LIGHT', text: `Zone A continuous dimming (${ZONES.A.lights}): ambient ${Math.round(ZONES.A.lux)} lux`, conf: `Target: ${actuators.zoneALightPct.target}% · Actual: ${actuators.zoneALightPct.current}% · Draw: ${S.lightPwr.toFixed(2)} kW` },
      { tag: 'HVAC',  text: ZONES.B.occ === 0 ? 'Meeting Room HVAC off: 0 occupants (PIR + IR)' : `Meeting Room active for ${ZONES.B.occ} occupants`, conf: `Vacancy off: ${S.auto.mrAutoOff ? 'ON' : 'OFF'} · Zone B: ${ZONES.B.temp.toFixed(1)}°C` },
      { tag: 'IAQ',   text: `Zone B CO₂: ${Math.round(ZONES.B.co2)} ppm (${ZONES.B.occ} occupants)`, conf: `Damper target ${actuators.zoneBDamperPct.target}% · actual ${actuators.zoneBDamperPct.current}%` },
      { tag: 'THERM', text: `Server room BMP280: ${ZONES.E.temp.toFixed(1)}°C → ${ZONES.E.ac}`, conf: `Cooling actuator ${(actuators.serverCooling.current * 100).toFixed(0)}% (hysteresis band)` },
      { tag: 'SIM',   text: `Scenario "${SCENARIOS[S.scenario].label}": ${people.length} active occupants`, conf: `Load: ${S.energy.toFixed(1)} kW · Session Σ: ${S.energyKwh.toFixed(3)} kWh` },
      { tag: 'POWER', text: `Load policies (${Object.values(S.auto).filter(Boolean).length}/5 enabled) · Shed: ${S.loadShedActive ? 'ACTIVE (C/D eco)' : (S.auto.loadShed ? 'Standby' : 'OFF')}`, conf: `HVAC ${S.hvacPwr.toFixed(1)} kW · Workstations ${S.wsPwr.toFixed(1)} kW · Light ${S.lightPwr.toFixed(2)} kW` }
    ];
    const elDec = document.getElementById('ai-decisions-list');
    if (elDec) elDec.innerHTML = decisions.map(d => `<div class="ai-item"><span class="chip-tag">${d.tag}</span><div><div class="ai-text">${d.text}</div><div class="ai-confidence">${d.conf}</div></div></div>`).join('');
  }

  function syncDashboard({ S, ZONES, SCENARIOS, SENSOR_REGISTRY, broker, people, actuators, canvasCtrl }) {
    if (typeof document === 'undefined') return;

    setText('ov-occ', people.length);
    setText('ov-energy', S.energy.toFixed(1));
    setText('ov-co2', Math.round(S.co2));
    const meanTemp = (ZONES.A.temp + ZONES.B.temp + ZONES.C.temp + ZONES.D.temp) / 4;
    setText('ov-temp', meanTemp.toFixed(1));
    setText('ov-pm', S.pm25);
    setText('ov-occ-delta', `Active floor capacity: ${Math.round(people.length / 80 * 100)}% (${SCENARIOS[S.scenario].label})`);

    const enDiff = Math.round((1 - S.energy / 21.0) * 100);
    const outageLoadTxt = `Mains off-grid · UPS ${(S.upsLoadKw || 0).toFixed(1)} kW`;
    setText('ov-energy-delta', S.scenario === 'outage' ? outageLoadTxt : (enDiff >= 0 ? `↓ ${enDiff}% below 21.0 kW baseline` : `↑ ${Math.abs(enDiff)}% above 21.0 kW baseline`));
    setText('ov-temp-delta', meanTemp > 25 ? '↑ Warm comfort mean (>25°C)' : (meanTemp < 22 ? '↓ Cool (night setback)' : '→ Optimal Zones A–D (21–25°C)'));

    const aqi = S.co2 < 450 && S.pm25 < 25 ? 'Good' : (S.co2 < 700 ? 'Moderate' : 'Poor');
    setText('ov-aqi', aqi); setText('st-aqi', aqi);
    setText('st-occ', people.length); setText('st-temp', S.temp.toFixed(1) + '°C');
    setText('st-hum', Math.round(S.hum) + '%'); setText('st-co2', Math.round(S.co2) + 'ppm');
    setText('st-energy', S.energy.toFixed(1) + 'kW');

    renderSparkline('sp-occ', S.history.occ, '#3b82f6', '');
    renderSparkline('sp-energy', S.history.energy, '#d97706', ' kW', 1);
    renderSparkline('sp-temp', S.history.temp, '#8892a0', '°C', 1);
    renderSparkline('sp-co2', S.history.co2, '#10b981', ' ppm');

    setText('zone-a-occ', `${ZONES.A.occ}/${ZONES.A.cap}`);
    setText('zone-b-occ', `${ZONES.B.occ}/${ZONES.B.cap}`);
    setText('zone-c-occ', `${ZONES.C.occ}/${ZONES.C.cap}`);
    setText('zone-d-occ', `${ZONES.D.occ}/${ZONES.D.cap}`);
    setText('zone-e-occ', `${ZONES.E.occ}/${ZONES.E.cap}`);
    setDot('zd-a', ZONES.A.occ > 0 ? 'green' : 'muted');
    setDot('zd-b', ZONES.B.noise > S.thresholds.noiseB || ZONES.B.co2 > S.thresholds.co2B ? 'warn' : (ZONES.B.occ > 0 ? 'green' : 'muted'));
    setDot('zd-c', S.faults.sensorStale ? 'warn' : (ZONES.C.occ > 0 ? 'green' : 'muted'));
    setDot('zd-d', S.faults.smoke ? 'danger' : (ZONES.D.occ > 0 ? 'green' : 'muted'));
    setDot('zd-e', ZONES.E.temp > S.thresholds.srvTemp ? 'danger' : (ZONES.E.temp > S.thresholds.srvTemp - 1.5 ? 'warn' : 'green'));

    setText('s-temp-a', ZONES.A.temp.toFixed(1) + '°C'); setText('s-hum-a', Math.round(ZONES.A.hum) + '%');
    setText('s-co2-a', Math.round(ZONES.A.co2) + ' ppm'); setText('s-co2-b', Math.round(Number.isFinite(ZONES.B.mr2Co2) ? ZONES.B.mr2Co2 : ZONES.B.co2) + ' ppm');
    setText('s-temp-b', ZONES.B.temp.toFixed(1) + '°C'); setText('s-temp-c', ZONES.C.temp.toFixed(1) + '°C');
    setText('s-temp-d', ZONES.D.temp.toFixed(1) + '°C'); setText('s-temp-e', ZONES.E.temp.toFixed(1) + '°C');
    setText('s-pm25', S.pm25 + ' µg/m³'); setText('s-pm10', S.pm10 + ' µg/m³');
    setText('s-lux-a', Math.round(ZONES.A.lux) + ' lux'); setText('s-lux-b', Math.round(ZONES.B.lux) + ' lux');
    setText('s-ldr-c', Math.round(ZONES.C.lux) + ' lux');
    setText('s-noise-a', Math.round(ZONES.A.noise) + ' dB'); setText('s-noise-b', Math.round(ZONES.B.noise) + ' dB');
    setText('s-noise-c', Math.round(ZONES.C.noise) + ' dB');
    setText('s-tvoc', Math.round(S.tvoc) + ' ppb'); setText('s-eco2', S.eco2 + ' ppm');
    setText('s-press', S.press + ' hPa'); setText('s-co', Math.round(S.co) + ' ppm');
    setText('s-door-a', ZONES.B.door1); setText('s-door-b', ZONES.B.door2);
    setText('s-smoke', S.faults.smoke ? 'ALERT!' : 'Clear');
    setDot('sd-smoke', S.faults.smoke ? 'danger' : 'green');
    setText('sec-smoke', S.faults.smoke ? 'SMOKE DETECTED' : 'Clear');
    setDot('sd-sec-smoke', S.faults.smoke ? 'danger' : 'green');
    const acAmps = (S.energy * 1000) / (Math.sqrt(3) * 400 * Math.max(0.5, S.pf));
    setText('s-curr', acAmps.toFixed(1) + ' A'); setText('s-hvac-pwr', S.hvacPwr.toFixed(1) + ' kW');
    setText('s-light-pwr', S.lightPwr.toFixed(2) + ' kW');
    setText('s-ups', S.ups.toFixed(1) + ' V'); setText('s-pf', S.scenario === 'outage' ? '0.00 PF (no mains)' : (S.pf.toFixed(2) + ' PF'));
    setText('s-radar-a', ZONES.A.occ + ' people');
    setText('s-ir', `IN:${S.irIn} OUT:${S.irOut}`);
    setText('s-ir-b', `IN:${Number.isFinite(S.mrIrIn) ? S.mrIrIn : ZONES.B.occ} OUT:${Number.isFinite(S.mrIrOut) ? S.mrIrOut : 0}`);
    setText('s-pir-a', ZONES.A.pir); setText('s-pir-b', ZONES.B.pir); setText('s-pir-c', ZONES.C.pir);

    setDot('sd-temp-e', ZONES.E.temp > S.thresholds.srvTemp ? 'danger' : (ZONES.E.temp > S.thresholds.srvTemp - 1.5 ? 'warn' : 'green'));
    const mr2Co2Val = Number.isFinite(ZONES.B.mr2Co2) ? ZONES.B.mr2Co2 : ZONES.B.co2;
    setDot('sd-co2-b', mr2Co2Val > S.thresholds.co2B ? 'warn' : 'green');
    setDot('sd-noise-b', ZONES.B.noise > S.thresholds.noiseB ? 'warn' : 'green');
    setDot('sd-pir-a', ZONES.A.pir === 'ACTIVE' ? 'green' : 'muted');
    setDot('sd-pir-b', ZONES.B.pir === 'ACTIVE' ? 'green' : 'muted');
    setDot('sd-pir-c', ZONES.C.pir === 'ACTIVE' ? 'green' : 'muted');
    if (canvasCtrl && canvasCtrl.getActiveTooltip && canvasCtrl.getActiveTooltip()) canvasCtrl.renderTooltip();

    // Energy tab (cumulative simulated Σ P·Δt)
    setText('en-curr', S.energy.toFixed(1));
    setText('en-curr-delta', S.scenario === 'outage' ? outageLoadTxt : (enDiff >= 0 ? `↓ ${enDiff}% vs baseline` : `↑ ${Math.abs(enDiff)}% vs baseline`));
    const dispKwh = S.energyKwh < 10 ? S.energyKwh.toFixed(3) : S.energyKwh.toFixed(1);
    const dispSaved = S.savedKwh < 10 ? S.savedKwh.toFixed(3) : S.savedKwh.toFixed(1);
    setText('en-daily', dispKwh);
    setText('en-saved', dispSaved);
    setText('en-cost', '₹' + (S.savedKwh * 8).toFixed(2));
    setText('reg-nodes-cnt', SENSOR_REGISTRY.length);
    setText('lyr-sensor-badge', `${SENSOR_REGISTRY.length} Endpoints`);
    setText('en-hvac', S.hvacPwr.toFixed(1) + ' kW'); setText('en-light', S.lightPwr.toFixed(2) + ' kW');
    setText('en-ws', S.wsPwr.toFixed(1) + ' kW'); setText('en-srv', S.srvPwr.toFixed(1) + ' kW');
    setText('en-other', S.otherPwr.toFixed(1) + ' kW');

    const totPwr = Math.max(0.1, S.wsPwr + S.hvacPwr + S.srvPwr + S.lightPwr + S.otherPwr);
    const pct = v => Math.round((v / totPwr) * 100);
    const pWs = pct(S.wsPwr), pHv = pct(S.hvacPwr), pSr = pct(S.srvPwr), pLi = pct(S.lightPwr), pOt = Math.max(0, 100 - pWs - pHv - pSr - pLi);
    const setW = (id, w) => { const e = document.getElementById(id); if (e) e.style.width = w + '%'; };
    setW('es-ws', pWs); setW('es-hvac', pHv); setW('es-srv', pSr); setW('es-light', pLi); setW('es-other', pOt);
    const lg = document.getElementById('energy-stack-legend');
    if (lg) lg.innerHTML = `<span><i class="energy-swatch" style="background:var(--accent)"></i>Workstations ${pWs}%</span><span><i class="energy-swatch" style="background:var(--purple)"></i>HVAC ${pHv}%</span><span><i class="energy-swatch" style="background:var(--danger)"></i>Server ${pSr}%</span><span><i class="energy-swatch" style="background:var(--warn)"></i>Lighting ${pLi}%</span><span><i class="energy-swatch" style="background:var(--accent2)"></i>Aux ${pOt}%</span>`;

    ['A', 'B', 'C', 'D', 'E'].forEach(zid => {
      const p = S.zonePwr[zid] || 0;
      setText('ez-' + zid.toLowerCase(), p.toFixed(1) + ' kW');
      const bar = document.getElementById('ezb-' + zid.toLowerCase());
      if (bar) bar.style.width = Math.min(100, Math.round(p / 12 * 100)) + '%';
    });

    // Security state machine sync
    const sec = S.security;
    if (sec) {
      setText('sec-events', sec.authCount + sec.deniedCount);
      setText('sec-breakdown', `Authorized: ${sec.authCount} · Denied: ${sec.deniedCount}`);
      setText('sec-denies', `${sec.deniedCount} denied attempts logged`);
      setText('sec-status', sec.posture);
      setText('sec-cam-val', `${sec.onlineCameras}/8`);
      setText('sec-cam-sub', `${sec.onlineCameras === 8 ? 'All simulated streams healthy' : (8 - sec.onlineCameras) + ' stream(s) offline (comm loss)'}`);
      setText('s-cam', `${sec.onlineCameras}/8 Online`);
      setText('s-sec-rfid-a', `${sec.doors.main.lockState} (${S.simHour >= 19 || S.simHour < 7 ? 'after hrs' : 'office hrs'})`);
      setText('s-rfid-a', sec.doors.main.lockState);
      setText('s-rfid-b', sec.doors.server.lockState);
      setText('s-sec-mr1', `${sec.doors.mr1.contact}`);
      setText('s-sec-mr2', `${sec.doors.mr2.contact}`);
      setText('s-sec-srv', `${sec.doors.server.lockState} (L3 clearance)`);
    }

    const tempPenalty = Math.max(0, Math.abs(meanTemp - 23.0) - 1.5) * 4;
    const comfort = Math.max(30, Math.min(99, Math.round(100 - tempPenalty - Math.max(0, S.co2 - 450) * 0.05 - Math.max(0, ZONES.B.noise - 60) * 0.6 - (S.faults.smoke ? 30 : 0) - (S.scenario === 'outage' ? 20 : 0))));
    setText('ai-comfort', comfort + '%');
    const cb = document.getElementById('ai-comfort-bar');
    if (cb) cb.style.width = comfort + '%';

    updateSensorGrid(S, ZONES);
    updateRoomsTab(S, ZONES);
    updateAlertsUI(S, ZONES, broker);
    renderRulesUI(S);
    refreshAutomationPanels(S, ZONES, SCENARIOS, people, actuators);
  }

  const api = {
    setText, setDot, showToast, applyMqttLineFilter, addLog, clearAllLogs,
    renderSparkline, buildSensorGrid, updateSensorGrid, renderRulesUI,
    updateRoomInspector, updateRoomsTab, updateAlertsUI, refreshAutomationPanels, syncDashboard
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.SmartOffice = global.SmartOffice || {};
  Object.assign(global.SmartOffice, api);
})(typeof globalThis !== 'undefined' ? globalThis : window);
