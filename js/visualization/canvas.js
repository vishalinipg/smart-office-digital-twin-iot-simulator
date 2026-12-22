(function (global) {
  'use strict';

  /**
   * Pure 24-hour real-time daylight & sky-tint model (0 = deep midnight, 1 = peak afternoon).
   * Ramps smoothly: Midnight -> Dawn -> Morning -> Afternoon Peak -> Golden Evening -> Dusk -> Night -> Midnight.
   */
  const DAYLIGHT_KEYFRAMES = [
    [0.0, 0.00, 0.00, 'Midnight'],
    [4.5, 0.00, 0.00, 'Midnight'],
    [6.0, 0.22, 0.55, 'Dawn'],
    [7.5, 0.52, 0.35, 'Morning'],
    [10.0, 0.84, 0.10, 'Morning'],
    [13.5, 1.00, 0.00, 'Day'],
    [16.0, 0.88, 0.22, 'Day'],
    [17.75, 0.56, 0.82, 'Evening'],
    [19.0, 0.26, 0.58, 'Evening'],
    [20.75, 0.10, 0.08, 'Night'],
    [23.25, 0.02, 0.00, 'Midnight'],
    [24.0, 0.00, 0.00, 'Midnight']
  ];

  function lerpNum(a, b, t) { return a + (b - a) * t; }
  function lerpRgb(c1, c2, t) {
    return `rgb(${Math.round(lerpNum(c1[0], c2[0], t))},${Math.round(lerpNum(c1[1], c2[1], t))},${Math.round(lerpNum(c1[2], c2[2], t))})`;
  }

  function getTimeOfDayLighting(simHour = 12) {
    const h = ((Number.isFinite(simHour) ? simHour : 12) % 24 + 24) % 24;
    let a = DAYLIGHT_KEYFRAMES[0], b = DAYLIGHT_KEYFRAMES[DAYLIGHT_KEYFRAMES.length - 1];
    for (let i = 0; i < DAYLIGHT_KEYFRAMES.length - 1; i++) {
      if (h >= DAYLIGHT_KEYFRAMES[i][0] && h <= DAYLIGHT_KEYFRAMES[i + 1][0]) {
        a = DAYLIGHT_KEYFRAMES[i]; b = DAYLIGHT_KEYFRAMES[i + 1]; break;
      }
    }
    const span = Math.max(1e-6, b[0] - a[0]);
    const rawT = (h - a[0]) / span;
    const t = rawT * rawT * (3 - 2 * rawT); // smoothstep for velvety dawn/dusk transitions
    const daylight = lerpNum(a[1], b[1], t);
    const warmth = lerpNum(a[2], b[2], t);
    const phase = t < 0.5 ? a[3] : b[3];

    // Smoothly blend studio backdrop: deep midnight indigo -> soft twilight -> airy morning -> bright sunlit peak
    const nightIn = [14, 19, 32], duskIn = [110, 118, 140], dayIn = [244, 247, 251];
    const nightOut = [5, 7, 13], duskOut = [72, 80, 102], dayOut = [220, 228, 239];
    const bgInner = daylight < 0.42
      ? lerpRgb(nightIn, duskIn, daylight / 0.42)
      : lerpRgb(duskIn, dayIn, Math.pow((daylight - 0.42) / 0.58, 0.58));
    const bgOuter = daylight < 0.42
      ? lerpRgb(nightOut, duskOut, daylight / 0.42)
      : lerpRgb(duskOut, dayOut, Math.pow((daylight - 0.42) / 0.58, 0.58));

    return {
      hour: h,
      daylight: Math.max(0, Math.min(1, daylight)),
      warmth: Math.max(0, Math.min(1, warmth)),
      phase,
      shellTheme: daylight >= 0.42 ? 'light' : 'dark',
      bgInner,
      bgOuter,
      ambientDarkAlpha: Math.max(0, Math.min(0.46, (1 - daylight) * 0.44))
    };
  }

  /**
   * Custom 2D / Isometric HTML5 Canvas spatial floor renderer and pointer controller.
   * Uses occupancyRng for ambient airflow particles and networkRng for packet pulses,
   * never touching sensorRng.
   */
  function initCanvasController(deps) {
    const {
      S, ZONES, SENSOR_REGISTRY, sensorStates, people,
      SENSOR_ICONS, SCENARIOS, formatSimHour,
      occupancyRng, networkRng,
      applyZoneAutomation, logCommand, syncUI, saveState, showToast
    } = deps;

    const canvas = document.getElementById('office-canvas');
    if (!canvas) {
      return {
        spawnBrokerPacket() { }, closeTooltip() { }, renderTooltip() { },
        showZoneTooltip() { }, showSensorTooltip() { }, toggleZoneProp() { },
        getAngles: () => ({ isoAngle: 0.25, topAngle: 0 }),
        setAngles() { }
      };
    }

    const ctx = canvas.getContext('2d');
    const CW = 1280, CH = 720;
    let dpr = 1, frame = 0, isoAngle = 0.25, topAngle = 0, hoverSensorTopic = null;
    let activeTooltip = null;
    let recWalk = null; // smooth evacuation state for the lobby receptionist on smoke alarm
    const renderedSensors = [];
    const pkts = [];

    const ZONE_PKT_ANCHORS = {
      A: { x: 240, y: 350 }, B: { x: 595, y: 335 }, C: { x: 210, y: 416 },
      D: { x: 640, y: 416 }, E: { x: 808, y: 240 }, HUB: { x: 786, y: 318 }
    };
    // Orthogonal corridor cable-tray routes from each zone ESP32 controller into the Server Room MDF rack
    const ZONE_PKT_ROUTES = {
      A: [{ x: 240, y: 350 }, { x: 240, y: 378 }, { x: 786, y: 378 }, { x: 786, y: 318 }],
      B: [{ x: 595, y: 335 }, { x: 595, y: 378 }, { x: 786, y: 378 }, { x: 786, y: 318 }],
      C: [{ x: 210, y: 416 }, { x: 210, y: 378 }, { x: 786, y: 378 }, { x: 786, y: 318 }],
      D: [{ x: 640, y: 416 }, { x: 640, y: 378 }, { x: 786, y: 378 }, { x: 786, y: 318 }],
      E: [{ x: 808, y: 240 }, { x: 786, y: 240 }, { x: 786, y: 318 }]
    };
    const ZONE_PKT_STAGGER = { A: 0, B: 0.16, C: 0.32, D: 0.48, E: 0.64 };
    const lastPktByZone = {};

    const DESKS_A = [];
    for (let row = 0; row < 4; row++) {
      for (let col = 0; col < 5; col++) DESKS_A.push({ x: 102 + col * 62, y: 198 + row * 46 });
    }
    const DESKS_C = [
      { x: 105, y: 446 }, { x: 175, y: 446 }, { x: 245, y: 446 },
      { x: 105, y: 522 }, { x: 175, y: 522 }, { x: 245, y: 522 }
    ];
    const PLANTS = [[402, 168], [328, 504], [472, 558]];
    // Architectural partitions: MR1/MR2 glass wall, Zone B/E wall, Pantry half-height divider
    const PARTITIONS = [
      [595, 100, 595, 355],
      [744, 100, 744, 355],
      [738, 420, 738, 575]
    ];
    const ZONE_LABELS = [
      ['A', 68, 170, 'ZONE A · OPEN'],
      ['B', 460, 118, 'MR1'],
      ['B', 608, 118, 'MR2'],
      ['C', 68, 416, 'ZONE C · FOCUS PODS'],
      ['D', 460, 416, 'ZONE D · LOUNGE'],
      ['D', 782, 416, 'PANTRY'],
      ['E', 754, 118, 'ZONE E · MDF']
    ];
    const CEILING_LIGHTS = [
      { x: 155, y: 220, z: 'A' }, { x: 255, y: 220, z: 'A' }, { x: 355, y: 220, z: 'A' },
      { x: 155, y: 295, z: 'A' }, { x: 255, y: 295, z: 'A' }, { x: 355, y: 295, z: 'A' },
      { x: 155, y: 358, z: 'A' }, { x: 255, y: 358, z: 'A' },
      { x: 520, y: 175, z: 'B' }, { x: 670, y: 175, z: 'B' },
      { x: 145, y: 445, z: 'C' }, { x: 215, y: 445, z: 'C' },
      { x: 560, y: 440, z: 'D' }, { x: 660, y: 440, z: 'D' }, { x: 750, y: 440, z: 'D' },
      { x: 790, y: 190, z: 'E' },
      { x: 384, y: 492, z: 'A', corridor: true },
      { x: 260, y: 385, z: 'A', corridor: true },
      { x: 520, y: 385, z: 'B', corridor: true },
      { x: 700, y: 385, z: 'D', corridor: true }
    ];
    const TAB_3D_EL = document.getElementById('tab-office3d');

    function setupCanvasDPI() {
      dpr = Math.min((typeof window !== 'undefined' && window.devicePixelRatio) || 1, 2);
      canvas.width = CW * dpr;
      canvas.height = CH * dpr;
    }
    setupCanvasDPI();
    if (typeof window !== 'undefined') window.addEventListener('resize', setupCanvasDPI);

    function hex2rgba(h, a) {
      let c = h.replace('#', '');
      if (c.length === 3) c = c.split('').map(x => x + x).join('');
      return `rgba(${parseInt(c.slice(0, 2), 16)},${parseInt(c.slice(2, 4), 16)},${parseInt(c.slice(4, 6), 16)},${a})`;
    }

    function proj(x, y, mode) {
      const wx = 462.5, wy = 342.5, cx = 640, cy = 352;
      if (mode === 'top') {
        const nx = x - wx, ny = y - wy;
        const cos = Math.cos(topAngle), sin = Math.sin(topAngle);
        return { px: (nx * cos - ny * sin) * 1.15 + cx, py: (nx * sin + ny * cos) * 1.05 + (cy - 7) };
      }
      if (mode === 'side') {
        const yaw = isoAngle - 0.25;
        const nx = x - wx, ny = y - wy;
        const cos = Math.cos(yaw), sin = Math.sin(yaw);
        const rx = nx * cos - ny * sin, ry = nx * sin + ny * cos;
        return { px: rx * 1.08 + ry * 0.22 + cx, py: ry * 0.44 + 372 };
      }
      const nx = (x - wx) * 0.96, ny = (y - wy) * 0.96;
      const cos = Math.cos(isoAngle), sin = Math.sin(isoAngle);
      const rx = nx * cos - ny * sin, ry = nx * sin + ny * cos;
      return { px: rx - ry * 0.5 + cx, py: (rx + ry) * 0.27 + cy };
    }

    /** 3D projection lifting world coordinates vertically along z (top-down flattens z to 0). */
    function proj3(x, y, z, mode) {
      const p = proj(x, y, mode);
      if (mode === 'top' || !z) return p;
      const zScale = mode === 'side' ? 1.3 : 1.0;
      return { px: p.px, py: p.py - z * zScale };
    }

    function drawPoly(pts, fill, stroke, lw = 0.8) {
      ctx.beginPath();
      ctx.moveTo(pts[0].px, pts[0].py);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].px, pts[i].py);
      ctx.closePath();
      if (fill) { ctx.fillStyle = fill; ctx.fill(); }
      if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lw; ctx.stroke(); }
    }

    function drawPolyRect(x, y, w, h, fill, stroke, lw = 0.8, z = 0) {
      const m = S.viewMode;
      drawPoly([proj3(x, y, z, m), proj3(x + w, y, z, m), proj3(x + w, y + h, z, m), proj3(x, y + h, z, m)], fill, stroke, lw);
    }

    // Dynamic world-space directional sun vector (swings east -> west across the day so faces rotate realistically)
    let curSunX = -0.72, curSunY = -0.58;
    const shadeCache = new Map();
    function shadeHex(hex, factor) {
      if (!hex || typeof hex !== 'string' || hex[0] !== '#') return hex;
      const fKey = Math.round(factor * 100);
      const key = hex + ':' + fKey;
      const cached = shadeCache.get(key);
      if (cached) return cached;
      let c = hex.slice(1);
      if (c.length === 3) c = c[0] + c[0] + c[1] + c[1] + c[2] + c[2];
      const r = Math.max(0, Math.min(255, Math.round(parseInt(c.slice(0, 2), 16) * factor)));
      const g = Math.max(0, Math.min(255, Math.round(parseInt(c.slice(2, 4), 16) * factor)));
      const b = Math.max(0, Math.min(255, Math.round(parseInt(c.slice(4, 6), 16) * factor)));
      const out = `rgb(${r},${g},${b})`;
      if (shadeCache.size < 600) shadeCache.set(key, out);
      return out;
    }

    /**
     * Extruded 3D architectural prism with painter-sorted visible vertical faces and
     * world-anchored directional sun shading (faces rotate through light & shadow realistically).
     * Flattens cleanly to a crisp blueprint rectangle in Top-Down view.
     */
    function drawPrism(x, y, w, d, z0, h, topCol, leftCol, rightCol, stroke, lw = 0.7) {
      const m = S.viewMode;
      if (m === 'top' || h <= 0) {
        drawPolyRect(x, y, w, d, topCol, stroke, lw, 0);
        return;
      }
      const z1 = z0 + h;
      const bot = [proj3(x, y, z0, m), proj3(x + w, y, z0, m), proj3(x + w, y + d, z0, m), proj3(x, y + d, z0, m)];
      const top = [proj3(x, y, z1, m), proj3(x + w, y, z1, m), proj3(x + w, y + d, z1, m), proj3(x, y + d, z1, m)];

      // Outward world normals for the 4 vertical faces: north(0,-1), east(1,0), south(0,1), west(-1,0)
      const baseFace = (topCol && topCol[0] === '#' && leftCol && leftCol[0] !== '#') ? leftCol : (topCol || leftCol);
      const isHexTop = typeof topCol === 'string' && topCol[0] === '#';
      const faces = [
        { a: 0, b: 1, nx: 0, ny: -1, col: leftCol },
        { a: 1, b: 2, nx: 1, ny: 0, col: rightCol },
        { a: 2, b: 3, nx: 0, ny: 1, col: rightCol },
        { a: 3, b: 0, nx: -1, ny: 0, col: leftCol }
      ].map(f => ({
        ...f,
        midY: (bot[f.a].py + bot[f.b].py) * 0.5
      })).sort((u, v) => u.midY - v.midY).slice(2);

      for (let i = 0; i < faces.length; i++) {
        const f = faces[i];
        let fCol = f.col;
        if (typeof f.col === 'string' && f.col[0] === '#') {
          const sunDot = f.nx * curSunX + f.ny * curSunY; // -1..+1
          const shade = 0.88 + sunDot * 0.16;         // ~0.72 shadow .. ~1.04 sunlit
          fCol = shadeHex(f.col, shade);
        }
        drawPoly([bot[f.a], bot[f.b], top[f.b], top[f.a]], fCol, stroke, lw);
      }
      const topOut = (isHexTop && m !== 'top') ? shadeHex(topCol, 1.03) : (topCol || baseFace);
      drawPoly(top, topOut, stroke, lw);
      // Crisp top specular edge highlight on larger architectural prisms
      if (stroke && h >= 8 && Math.max(w, d) >= 18) {
        ctx.save();
        ctx.strokeStyle = S.theme === 'light' ? 'rgba(255,255,255,0.48)' : 'rgba(255,255,255,0.12)';
        ctx.lineWidth = 0.65;
        ctx.beginPath(); ctx.moveTo(top[0].px, top[0].py); ctx.lineTo(top[1].px, top[1].py); ctx.lineTo(top[2].px, top[2].py); ctx.stroke();
        ctx.restore();
      }
    }

    /** Draws a thick extruded architectural wall slab with dark cutaway cap & baseboard skirting. */
    function drawThickWall(x, y, w, d, z0, h, sideCol, capCol, stroke, baseboardCol) {
      const m = S.viewMode;
      if (m === 'top') {
        drawPolyRect(x, y, w, d, capCol, stroke, 0.7, 0);
        return;
      }
      drawPrism(x, y, w, d, z0, h, capCol, sideCol, shadeHex(sideCol, 0.86), stroke, 0.6);
      if (baseboardCol && z0 === 0 && h >= 10) {
        drawPrism(x - 0.15, y - 0.15, w + 0.3, d + 0.3, 0, 2.2, baseboardCol, baseboardCol, shadeHex(baseboardCol, 0.85), null, 0);
      }
    }

    /** Draws a lush 3-tier shaded potted plant with terracotta pot, soil disk, and soft sun-offset cast shadow. */
    function drawPlant3D(px0, py0, m, th) {
      const shadow = proj(px0 + 4, py0 + 3, m);
      ctx.fillStyle = th.light ? 'rgba(15,23,42,0.14)' : 'rgba(0,0,0,0.4)';
      ctx.beginPath(); ctx.ellipse(shadow.px, shadow.py, 9.5, m === 'top' ? 9 : 4.5, 0, 0, Math.PI * 2); ctx.fill();
      if (m === 'top') {
        const pf = proj(px0, py0, m);
        ctx.fillStyle = '#92400e'; ctx.beginPath(); ctx.arc(pf.px, pf.py, 6.2, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = '#15803d'; ctx.beginPath(); ctx.arc(pf.px - 1, pf.py + 1, 7.2, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = '#22c55e'; ctx.beginPath(); ctx.arc(pf.px + 2, pf.py - 2, 5.2, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = '#4ade80'; ctx.beginPath(); ctx.arc(pf.px + 0.5, pf.py - 0.5, 2.6, 0, Math.PI * 2); ctx.fill();
        return;
      }
      // Fluted terracotta planter + dark soil top + woody stem + layered foliage clusters
      drawPrism(px0 - 5.5, py0 - 5.5, 11, 11, 0, 8.5, '#78350f', '#c26939', '#9a4e26', th.zoneStroke, 0.45);
      drawPrism(px0 - 6.2, py0 - 6.2, 12.4, 12.4, 7.8, 1.8, '#451a03', '#d97745', '#a8532a', th.zoneStroke, 0.4);
      const st0 = proj3(px0, py0, 9, m), st1 = proj3(px0, py0, 15.5, m);
      ctx.strokeStyle = '#713f12'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(st0.px, st0.py); ctx.lineTo(st1.px, st1.py); ctx.stroke();
      const clusters = [
        { ox: -3.2, oy: 1.5, z: 15, r: 5.5, c: '#14532d' },
        { ox: 3.4, oy: 1.2, z: 16, r: 5.0, c: '#166534' },
        { ox: 0, oy: -2.2, z: 18, r: 5.6, c: '#15803d' },
        { ox: -1.8, oy: -0.4, z: 20.5, r: 4.5, c: '#22c55e' },
        { ox: 1.8, oy: -1.2, z: 22, r: 3.6, c: '#4ade80' }
      ];
      for (let i = 0; i < clusters.length; i++) {
        const cl = clusters[i];
        const cp = proj3(px0 + cl.ox, py0 + cl.oy, cl.z, m);
        ctx.fillStyle = cl.c;
        ctx.beginPath(); ctx.arc(cp.px, cp.py, cl.r, 0, Math.PI * 2); ctx.fill();
      }
    }

    /** Draws an extruded 3D wall/partition plane segment. */
    function drawWallSeg(x1, y1, x2, y2, z0, h, fill, stroke, lw = 0.8) {
      const m = S.viewMode;
      if (m === 'top') {
        const a = proj(x1, y1, m), b = proj(x2, y2, m);
        ctx.strokeStyle = stroke || fill; ctx.lineWidth = Math.max(1.4, lw + 0.6);
        ctx.beginPath(); ctx.moveTo(a.px, a.py); ctx.lineTo(b.px, b.py); ctx.stroke();
        return;
      }
      const b0 = proj3(x1, y1, z0, m), b1 = proj3(x2, y2, z0, m);
      const t0 = proj3(x1, y1, z0 + h, m), t1 = proj3(x2, y2, z0 + h, m);
      drawPoly([b0, b1, t1, t0], fill, stroke, lw);
    }

    function getCanvasTheme() {
      const light = S.theme === 'light';
      return light ? {
        light: true,
        bg: '#edf1f6', gridTop: 'rgba(15,23,42,0.055)', gridIso: 'rgba(15,23,42,0.035)',
        slabFill: '#ffffff', slabStroke: 'rgba(15,23,42,0.22)',
        zoneStroke: 'rgba(15,23,42,0.16)', wallStroke: 'rgba(15,23,42,0.14)', partition: 'rgba(15,23,42,0.24)',
        deskFill: '#e2e8f0', deskOccFill: 'rgba(37,99,235,0.18)', deskStroke: 'rgba(15,23,42,0.16)', deskOccStroke: 'rgba(37,99,235,0.5)',
        monitorBg: '#334155', monitorScreen: 'rgba(37,99,235,0.35)', laptopFill: '#334155', laptopStroke: '#2563eb',
        pinFill: '#ffffff', pinNominal: '#475569', pinActive: '#2563eb', pinWarn: '#b45309', pinAlert: '#dc2626',
        pinText: '#0f172a', lblBg: 'rgba(255,255,255,0.95)', lblBorder: 'rgba(15,23,42,0.18)', lblText: '#0f172a',
        hudBg: 'rgba(255,255,255,0.94)', hudBorder: 'rgba(15,23,42,0.16)', hudText: '#0f172a', hudMuted: '#475569',
        hintText: 'rgba(51,65,85,0.75)', zoneLabel: '#475569', zoneLabelAlert: '#dc2626',
        nightShadeOff: 'rgba(15,23,42,0.24)', nightShadeDim: 'rgba(15,23,42,0.11)',
        wifiRgb: '37,99,235', acRgb: '37,99,235', co2Rgb: '5,150,105', motionRgb: '124,58,237',
        pktColors: ['#2563eb', '#059669', '#b45309', '#7c3aed'],
        rackBg: '#1e293b', rackBorder: 'rgba(15,23,42,0.35)', mrFill: 'rgba(37,99,235,0.14)', mrIdleFill: 'rgba(148,163,184,0.18)',
        mrStroke: '#2563eb', mrIdleStroke: 'rgba(15,23,42,0.2)', tableFill: 'rgba(180,83,9,0.12)', tableStroke: 'rgba(180,83,9,0.38)',
        sofaFill: 'rgba(99,102,241,0.16)', sofaAltFill: 'rgba(100,116,139,0.18)', wallSun: '#e2e8f0', wallShade: '#cbd5e1'
      } : {
        light: false,
        bg: '#0a0c10', gridTop: 'rgba(255,255,255,0.035)', gridIso: 'rgba(255,255,255,0.02)',
        slabFill: '#10141a', slabStroke: 'rgba(255,255,255,0.16)',
        zoneStroke: 'rgba(255,255,255,0.11)', wallStroke: 'rgba(255,255,255,0.10)', partition: 'rgba(255,255,255,0.18)',
        deskFill: '#1b2029', deskOccFill: 'rgba(59,130,246,0.24)', deskStroke: 'rgba(255,255,255,0.11)', deskOccStroke: 'rgba(96,165,250,0.48)',
        monitorBg: '#0c0f14', monitorScreen: 'rgba(59,130,246,0.28)', laptopFill: '#11161f', laptopStroke: '#60a5fa',
        pinFill: '#12161d', pinNominal: '#64748b', pinActive: '#3b82f6', pinWarn: '#d97706', pinAlert: '#ef4444',
        pinText: '#cbd5e1', lblBg: 'rgba(13,15,18,0.92)', lblBorder: 'rgba(255,255,255,0.14)', lblText: '#cbd5e1',
        hudBg: 'rgba(19,22,27,0.92)', hudBorder: 'rgba(255,255,255,0.14)', hudText: '#e6e8ec', hudMuted: '#8892a0',
        hintText: 'rgba(136,146,160,0.75)', zoneLabel: '#8892a0', zoneLabelAlert: '#ef4444',
        nightShadeOff: 'rgba(5,7,11,0.38)', nightShadeDim: 'rgba(5,7,11,0.18)',
        wifiRgb: '59,130,246', acRgb: '59,130,246', co2Rgb: '16,185,129', motionRgb: '139,92,246',
        pktColors: ['#3b82f6', '#10b981', '#d97706', '#8b5cf6'],
        rackBg: '#0d1016', rackBorder: 'rgba(255,255,255,0.18)', mrFill: 'rgba(59,130,246,0.22)', mrIdleFill: 'rgba(255,255,255,0.04)',
        mrStroke: 'rgba(96,165,250,0.55)', mrIdleStroke: 'rgba(255,255,255,0.14)', tableFill: 'rgba(217,119,6,0.12)', tableStroke: 'rgba(217,119,6,0.32)',
        sofaFill: 'rgba(45,26,80,0.46)', sofaAltFill: 'rgba(26,45,80,0.46)', wallSun: '#1e2531', wallShade: '#161b24'
      };
    }

    function drawBox(x, y, w, h, col, wallCol, wallH = 45, fillA = 0.06) {
      const m = S.viewMode;
      const th = getCanvasTheme();
      const corners = [proj(x, y, m), proj(x + w, y, m), proj(x + w, y + h, m), proj(x, y + h, m)];
      if (m === 'top') {
        drawPoly(corners, hex2rgba(col, th.light ? fillA + 0.025 : fillA + 0.02), th.zoneStroke, 1);
        return;
      }
      const wh = Math.max(18, wallH * 0.46);
      const t = 4.2; // true cutaway architectural wall thickness
      const edges = [
        { a: 0, b: 1, nx: 0, ny: -1, horiz: true, side: 'N' },
        { a: 1, b: 2, nx: 1, ny: 0, horiz: false, side: 'E' },
        { a: 2, b: 3, nx: 0, ny: 1, horiz: true, side: 'S' },
        { a: 3, b: 0, nx: -1, ny: 0, horiz: false, side: 'W' }
      ].map(e => ({ ...e, midY: (corners[e.a].py + corners[e.b].py) * 0.5 }))
        .sort((u, v) => u.midY - v.midY).slice(0, 2);

      // Draw back cutaway wall slabs with dark architectural cap & floor baseboard skirting
      const sideBase = th.light ? '#e8edf4' : (wallCol || '#1f2633');
      const capCol = th.light ? '#475569' : '#0f172a';
      const skirtCol = th.light ? '#cbd5e1' : '#0d121a';
      for (let idx = 0; idx < edges.length; idx++) {
        const e = edges[idx];
        const shade = th.light ? (e.horiz ? '#edf1f7' : '#d8e1ec') : shadeHex(sideBase, e.horiz ? 1.05 : 0.88);
        if (e.side === 'N') drawThickWall(x, y - t, w, t, 0, wh, shade, capCol, th.wallStroke, skirtCol);
        else if (e.side === 'S') drawThickWall(x, y + h, w, t, 0, wh, shade, capCol, th.wallStroke, skirtCol);
        else if (e.side === 'W') drawThickWall(x - t, y, t, h, 0, wh, shade, capCol, th.wallStroke, skirtCol);
        else if (e.side === 'E') drawThickWall(x + w, y, t, h, 0, wh, shade, capCol, th.wallStroke, skirtCol);
      }

      // Soft floor tint + wall-base ambient occlusion shadow strips along back edges
      drawPoly(corners, hex2rgba(col, th.light ? fillA * 0.55 : fillA * 0.7), th.zoneStroke, 0.75);
      for (let idx = 0; idx < edges.length; idx++) {
        const e = edges[idx];
        const aoCol = th.light ? 'rgba(15,23,42,0.065)' : 'rgba(0,0,0,0.28)';
        if (e.side === 'N') drawPolyRect(x, y, w, 10, aoCol, null);
        else if (e.side === 'S') drawPolyRect(x, y + h - 10, w, 10, aoCol, null);
        else if (e.side === 'W') drawPolyRect(x, y, 10, h, aoCol, null);
        else if (e.side === 'E') drawPolyRect(x + w - 10, y, 10, h, aoCol, null);
      }
    }

    function drawDesk(x, y, occupied, occupant = null) {
      const m = S.viewMode;
      const th = getCanvasTheme();
      // Natural warm oak woodgrain tabletop & sleek charcoal ergonomic task chair
      const chairSeatTop = occupied ? (th.light ? '#334155' : '#1e3a8a') : (th.light ? '#475569' : '#273244');
      const chairSide = occupied ? (th.light ? '#1e293b' : '#172554') : (th.light ? '#334155' : '#1a2230');
      const chairMesh = occupied ? (th.light ? '#1e40af' : '#2563eb') : (th.light ? '#475569' : '#2a3444');
      const deskTop = th.light ? (occupied ? '#e8c79b' : '#d8c2a3') : (occupied ? '#3a332b' : '#2b2824');
      const deskSide = th.light ? '#b89468' : '#241f1a';
      const legCol = th.light ? '#e2e8f0' : '#334155';
      const stroke = occupied ? (th.light ? 'rgba(37,99,235,0.42)' : th.deskOccStroke) : th.deskStroke;

      if (m === 'top') {
        drawPolyRect(x - 6, y - 18, 12, 7, chairSeatTop, stroke, 0.5);
        drawPolyRect(x - 16, y - 9, 32, 18, deskTop, stroke, 0.8);
        drawPolyRect(x - 7, y - 5, 12, 3.5, th.light ? '#64748b' : '#1e293b', null);
        if (occupied) {
          const c = proj(x, y + 3, m);
          ctx.fillStyle = '#22c55e'; ctx.beginPath(); ctx.arc(c.px, c.py, 2.0, 0, Math.PI * 2); ctx.fill();
        }
        if (occupant) drawPerson(occupant);
        return;
      }

      const deskBehind = proj(x, y, m).py < proj(x, y - 14, m).py;
      const drawChairSeat = () => {
        // Subtle 5-star caster base cross + pneumatic stem
        const base = proj(x, y - 14, m);
        ctx.fillStyle = '#1e293b';
        ctx.beginPath(); ctx.ellipse(base.px, base.py, 6.2, 2.8, 0, 0, Math.PI * 2); ctx.fill();
        drawPrism(x - 1.2, y - 15.2, 2.4, 2.4, 0.5, 4.2, '#64748b', '#475569', '#334155', null, 0);
        // Contoured seat cushion
        drawPrism(x - 6.2, y - 18, 12.4, 8, 4.4, 2.0, chairSeatTop, chairSide, '#0f172a', stroke, 0.4);
      };
      const drawChairBack = () => {
        // Ergonomic curved mesh backrest + slim support spine
        drawPrism(x - 1.3, y - 19, 2.6, 1.5, 4.5, 4.2, '#475569', '#334155', '#1e293b', null, 0);
        drawPrism(x - 5.8, y - 18.6, 11.6, 2.0, 6.4, 7.2, chairMesh, chairSide, '#0f172a', stroke, 0.45);
      };
      const drawTableAndPC = () => {
        // Steel frame legs & under-desk modesty panel
        drawPrism(x - 14.2, y - 7.5, 2.2, 15, 0, 8.2, legCol, legCol, '#94a3b8', stroke, 0.35);
        drawPrism(x + 12.0, y - 7.5, 2.2, 15, 0, 8.2, legCol, legCol, '#94a3b8', stroke, 0.35);
        drawPrism(x - 12.5, y + 4.5, 25, 1.4, 2.6, 5.4, th.light ? '#cbd5e1' : '#1e293b', th.light ? '#94a3b8' : '#111827', th.light ? '#64748b' : '#0b0f17', null, 0);
        // Warm natural oak tabletop slab
        drawPrism(x - 16.5, y - 9, 33, 18, 8.2, 2.4, deskTop, deskSide, '#8f7049', stroke, 0.55);
        // Subtle woodgrain highlight line across desk
        const gA = proj3(x - 14, y - 1, 10.65, m), gB = proj3(x + 14, y - 1, 10.65, m);
        ctx.strokeStyle = th.light ? 'rgba(255,255,255,0.28)' : 'rgba(255,255,255,0.06)';
        ctx.lineWidth = 0.6;
        ctx.beginPath(); ctx.moveTo(gA.px, gA.py); ctx.lineTo(gB.px, gB.py); ctx.stroke();
        // Low-profile keyboard, trackpad/mouse pad & ceramic coffee mug
        drawPolyRect(x - 7.5, y - 5.2, 12.5, 3.8, th.light ? '#475569' : '#0f172a', null, 0, 10.7);
        drawPolyRect(x + 6.8, y - 5.2, 4.4, 4.0, th.light ? '#94a3b8' : '#334155', null, 0, 10.7);
        if (occupied) {
          const mug = proj3(x - 11.5, y + 1.5, 11.4, m);
          ctx.fillStyle = '#f8fafc'; ctx.strokeStyle = '#64748b'; ctx.lineWidth = 0.5;
          ctx.beginPath(); ctx.arc(mug.px, mug.py, 1.5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        }
        // Aluminum monitor stand & ultrawide matte-black display on south (+y) edge
        drawPrism(x - 3, y + 2, 6, 3.2, 10.6, 0.7, '#94a3b8', '#64748b', '#475569', null, 0);
        drawPrism(x - 1.3, y + 2.6, 2.6, 2.2, 11.2, 3.0, '#64748b', '#475569', '#334155', null, 0);
        drawPrism(x - 8.8, y + 3.8, 17.6, 2.0, 13.8, 8.6, '#1e293b', '#1e293b', '#0f172a', occupied ? stroke : stroke, 0.55);
        // Glowing screen panel with mini UI header bar visible on north (-y) face when viewing from behind the worker (powered off during outage)
        const mainsOn = S.scenario !== 'outage';
        if (deskBehind && occupied && mainsOn) {
          drawPoly([
            proj3(x - 7.8, y + 3.7, 14.6, m),
            proj3(x + 7.8, y + 3.7, 14.6, m),
            proj3(x + 7.8, y + 3.7, 21.6, m),
            proj3(x - 7.8, y + 3.7, 21.6, m)
          ], '#dbeafe', '#3b82f6', 0.45);
          drawPoly([
            proj3(x - 7.2, y + 3.65, 19.6, m),
            proj3(x + 7.2, y + 3.65, 19.6, m),
            proj3(x + 7.2, y + 3.65, 21.1, m),
            proj3(x - 7.2, y + 3.65, 21.1, m)
          ], '#3b82f6', null, 0);
        }
        // Subtle power LED dot on desk corner
        const dotP = proj3(x + 12.2, y + 5.6, 10.9, m);
        ctx.fillStyle = (occupied && mainsOn) ? '#22c55e' : '#64748b';
        ctx.beginPath(); ctx.arc(dotP.px, dotP.py, 1.35, 0, Math.PI * 2); ctx.fill();
      };

      // Directional soft cast shadow offset opposite to SUN
      drawPolyRect(x - 13.5, y - 14, 33.5, 25.5, th.light ? 'rgba(15,23,42,0.105)' : 'rgba(0,0,0,0.38)', null);

      // True 3D painter's order: draw whichever is further from the camera FIRST
      if (deskBehind) {
        drawTableAndPC();
        drawChairSeat();
        if (occupant) drawPerson(occupant);
        drawChairBack();
      } else {
        drawChairBack();
        drawChairSeat();
        if (occupant) drawPerson(occupant);
        drawTableAndPC();
      }
    }

    function drawChairDots(pts, occupiedCount, th) {
      const m = S.viewMode;
      for (let i = 0; i < pts.length; i++) {
        const [cx, cy] = pts[i];
        const on = i < occupiedCount;
        if (m === 'top') {
          const p = proj(cx, cy, m);
          ctx.fillStyle = on ? th.deskOccFill : th.deskFill;
          ctx.strokeStyle = on ? th.deskOccStroke : th.deskStroke;
          ctx.lineWidth = 0.7;
          ctx.beginPath(); ctx.arc(p.px, p.py, 4.2, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        } else {
          // Ergonomic conference chair: slim caster base, contoured cushion, and angled backrest
          const base = proj(cx, cy, m);
          ctx.fillStyle = th.light ? 'rgba(15,23,42,0.16)' : 'rgba(0,0,0,0.34)';
          ctx.beginPath(); ctx.ellipse(base.px, base.py, 5.2, 2.4, 0, 0, Math.PI * 2); ctx.fill();
          drawPrism(cx - 1.0, cy - 1.0, 2.0, 2.0, 0.4, 3.6, '#64748b', '#475569', '#334155', null, 0);
          const cTop = on ? (th.light ? '#334155' : '#1e3a8a') : (th.light ? '#cbd5e1' : '#263041');
          const cSide = on ? (th.light ? '#1e293b' : '#172554') : (th.light ? '#94a3b8' : '#1a2230');
          const cBack = on ? (th.light ? '#1e40af' : '#2563eb') : (th.light ? '#64748b' : '#334155');
          drawPrism(cx - 5.2, cy - 4.2, 10.4, 8.4, 4.0, 1.8, cTop, cSide, cSide, on ? th.deskOccStroke : th.deskStroke, 0.45);
          const backY = cy < 210 ? cy - 4.6 : cy + 3.0;
          drawPrism(cx - 4.8, backY, 9.6, 1.8, 5.6, 6.2, cBack, cSide, '#0f172a', on ? th.deskOccStroke : th.deskStroke, 0.4);
        }
      }
    }

    /**
     * Draws an architectural 3D doorway frame + hinged door leaf + swing arc reflecting live door/lock state.
     */
    function drawDoor(hx, y, width, dirY, isOpen, locked, doubleDoor = false) {
      const m = S.viewMode;
      const th = getCanvasTheme();
      const col = locked ? th.pinAlert : (isOpen ? '#16a34a' : th.pinNominal);
      drawPolyRect(hx, y - 3, width, 6, th.slabFill, null);
      const a = proj(hx, y, m);
      const b = proj(hx + width, y, m);
      const dh = m === 'top' ? 0 : 18;
      ctx.save();
      if (doubleDoor) {
        const mid = proj(hx + width / 2, y, m);
        if (isOpen) {
          const l1 = proj(hx, y + dirY * (width * 0.45), m);
          const l2 = proj(hx + width, y + dirY * (width * 0.45), m);
          if (dh > 0) {
            drawPoly([a, l1, proj3(hx, y + dirY * (width * 0.45), dh, m), proj3(hx, y, dh, m)], hex2rgba(col, 0.24), col, 1);
            drawPoly([b, l2, proj3(hx + width, y + dirY * (width * 0.45), dh, m), proj3(hx + width, y, dh, m)], hex2rgba(col, 0.24), col, 1);
          } else {
            ctx.strokeStyle = col; ctx.lineWidth = 2;
            ctx.beginPath(); ctx.moveTo(a.px, a.py); ctx.lineTo(l1.px, l1.py); ctx.stroke();
            ctx.beginPath(); ctx.moveTo(b.px, b.py); ctx.lineTo(l2.px, l2.py); ctx.stroke();
          }
          ctx.setLineDash([2.5, 2.5]); ctx.lineWidth = 0.8;
          ctx.strokeStyle = hex2rgba(col, 0.45);
          ctx.beginPath(); ctx.moveTo(l1.px, l1.py); ctx.lineTo(mid.px, mid.py); ctx.lineTo(l2.px, l2.py); ctx.stroke();
          ctx.setLineDash([]);
        } else {
          if (dh > 0) {
            drawPoly([a, b, proj3(hx + width, y, dh, m), proj3(hx, y, dh, m)], hex2rgba(col, 0.22), col, 1.2);
          } else {
            ctx.strokeStyle = col; ctx.lineWidth = 2.4;
            ctx.beginPath(); ctx.moveTo(a.px, a.py); ctx.lineTo(b.px, b.py); ctx.stroke();
          }
        }
      } else if (isOpen) {
        const endX = hx + 2, endY = y + dirY * (width * 0.85);
        const leafEnd = proj(endX, endY, m);
        if (dh > 0) {
          drawPoly([a, leafEnd, proj3(endX, endY, dh, m), proj3(hx, y, dh, m)], hex2rgba(col, 0.25), col, 1.1);
        } else {
          ctx.strokeStyle = col; ctx.lineWidth = 2;
          ctx.beginPath(); ctx.moveTo(a.px, a.py); ctx.lineTo(leafEnd.px, leafEnd.py); ctx.stroke();
        }
        ctx.setLineDash([2.5, 2.5]); ctx.lineWidth = 0.8;
        ctx.strokeStyle = hex2rgba(col, 0.45);
        ctx.beginPath(); ctx.moveTo(leafEnd.px, leafEnd.py); ctx.quadraticCurveTo(proj(hx + width * 0.72, y + dirY * (width * 0.6), m).px, proj(hx + width * 0.72, y + dirY * (width * 0.6), m).py, b.px, b.py); ctx.stroke();
        ctx.setLineDash([]);
      } else {
        if (dh > 0) {
          drawPoly([a, b, proj3(hx + width, y, dh, m), proj3(hx, y, dh, m)], hex2rgba(col, 0.22), col, 1.2);
        } else {
          ctx.strokeStyle = col; ctx.lineWidth = 2.4;
          ctx.beginPath(); ctx.moveTo(a.px, a.py); ctx.lineTo(b.px, b.py); ctx.stroke();
        }
      }
      ctx.restore();
    }

    function getPersonWorldDir(p) {
      if (p.walking && p.waypoints && p.waypoints.length) {
        const wp = p.waypoints[0];
        const dx = wp.x - p.x, dy = wp.y - p.y;
        const len = Math.hypot(dx, dy);
        if (len > 0.1) return { x: dx / len, y: dy / len };
      }
      if (p.kind === 'desk' || p.kind === 'pod') return { x: 0, y: 1 };          // facing south toward monitor
      if (p.kind === 'meeting') return { x: 0, y: p.y < 210 ? 1 : -1 };         // facing inward toward conference table
      if (p.kind === 'lounge') return p.x > 590 ? { x: -1, y: 0 } : { x: 0, y: p.y < 490 ? 1 : -1 };
      if (p.kind === 'pantry') {
        if (p.seated && p.seat && p.seat.stool) {
          const dx = 781 - p.x, dy = 502 - p.y;
          const len = Math.hypot(dx, dy) || 1;
          return { x: dx / len, y: dy / len };
        }
        return p.y < 485 ? { x: 0, y: -1 } : { x: 1, y: 0 }; // face sink/espresso or cooktop/microwave
      }
      if (p.kind === 'rack') return { x: 0, y: -1 };                            // facing server racks
      return { x: p.facing >= 0 ? 1 : -1, y: 0 };
    }

    function drawPerson(p) {
      const m = S.viewMode;
      const bob = p.walking ? Math.sin(p.bobPhase) * 2 : 0;
      const isSeated = !!p.seated && !p.walking;
      const seatZ = isSeated
        ? (p.kind === 'lounge' ? 7.2 : (p.kind === 'pantry' ? 7.4 : (p.kind === 'meeting' ? 6.6 : 5.6)))
        : 0;
      const { px, py } = proj3(p.x, p.y, seatZ, m);
      const s = p.scale * (m === 'top' ? 0.92 : 0.84);
      const anchorOffset = isSeated ? -8.5 * s : -11 * s;

      // Project world facing direction into un-foreshortened camera space so back/side/front transitions are exact across 360°!
      const wDir = getPersonWorldDir(p);
      const pO = proj(p.x, p.y, m);
      const pD = proj(p.x + wDir.x * 10, p.y + wDir.y * 10, m);
      const sdx = pD.px - pO.px, sdy = pD.py - pO.py;
      const yUnscale = m === 'iso' ? (1 / 0.27) : (m === 'side' ? (1 / 0.44) : 1);
      const depth = sdy * yUnscale;
      const slen = Math.hypot(sdx, depth) || 1;
      const nx = sdx / slen, ny = depth / slen;
      const facingAway = m !== 'top' && ny < -0.35;
      const sideProfile = m !== 'top' && !facingAway && (ny <= 0.35 || Math.abs(nx) >= 0.78);

      const isFemale = p.gender === 'f';
      const skin = p.skinTone || '#e8b89a';
      const skinHi = shadeHex(skin, 1.12);
      const skinLo = shadeHex(skin, 0.84);
      const bottomCol = p.bottomColor || '#253b59';
      const hair = p.hairColor || '#2c1e16';
      const hStyle = p.hairStyle || (isFemale ? 'bob' : 'crop');
      const shoulderW = isFemale ? 5.6 * s : 6.4 * s;
      const sideSign = nx >= 0 ? 1 : -1;

      ctx.save(); ctx.translate(px, py + anchorOffset - bob);
      // Sun-offset contact shadow on floor
      ctx.fillStyle = S.theme === 'light' ? 'rgba(15,23,42,0.17)' : 'rgba(0,0,0,0.40)';
      ctx.beginPath(); ctx.ellipse(1.4 * s, (isSeated ? 9.2 : 14.4) * s, 5.8 * s, 2.1 * s, 0, 0, Math.PI * 2); ctx.fill();

      // Legs / skirt / trousers & neat office shoes
      if (!isSeated) {
        const ls = p.walking ? Math.sin(p.bobPhase * 2) * 4.5 : 0;
        if (p.skirt) {
          ctx.fillStyle = bottomCol;
          ctx.beginPath(); ctx.moveTo(-5.2 * s, 5.5 * s); ctx.lineTo(5.2 * s, 5.5 * s); ctx.lineTo(6.2 * s, 10.6 * s); ctx.lineTo(-6.2 * s, 10.6 * s); ctx.closePath(); ctx.fill();
          ctx.fillStyle = skin;
          ctx.fillRect(-3.3 * s + ls * 0.5, 10.5 * s, 2.2 * s, 4.3 * s);
          ctx.fillRect(1.1 * s - ls * 0.5, 10.5 * s, 2.2 * s, 4.3 * s);
        } else {
          ctx.fillStyle = bottomCol;
          ctx.beginPath(); ctx.roundRect(-3.8 * s + ls, 6.8 * s, 2.9 * s, 8.0 * s, 1.2); ctx.fill();
          ctx.beginPath(); ctx.roundRect(0.9 * s - ls, 6.8 * s, 2.9 * s, 8.0 * s, 1.2); ctx.fill();
        }
        ctx.fillStyle = '#182230';
        ctx.beginPath(); ctx.ellipse(-2.3 * s + (p.skirt ? ls * 0.5 : ls), 15 * s, 2.6 * s, 1.6 * s, 0, 0, Math.PI * 2); ctx.fill();
        ctx.beginPath(); ctx.ellipse(2.3 * s - (p.skirt ? ls * 0.5 : ls), 15 * s, 2.6 * s, 1.6 * s, 0, 0, Math.PI * 2); ctx.fill();
      } else {
        ctx.fillStyle = bottomCol;
        ctx.beginPath(); ctx.roundRect(-4.8 * s, 5.2 * s, 9.6 * s, 4.4 * s, 2); ctx.fill();
      }

      // Draw flowing female back hair behind shoulders when facing front/side so it drapes naturally
      if (m !== 'top' && !facingAway && isFemale && (hStyle === 'long' || hStyle === 'bob')) {
        ctx.fillStyle = shadeHex(hair, 0.86);
        const dropH = hStyle === 'long' ? 12.5 * s : 7.8 * s;
        ctx.beginPath(); ctx.roundRect(-5.8 * s, -12.5 * s, 11.6 * s, dropH, 4.2 * s); ctx.fill();
      }

      // 3D-shaded torso with subtle male/female shoulder proportions, collar & optional ID lanyard
      const shirtGrad = ctx.createLinearGradient(-shoulderW, -2 * s, shoulderW, 8 * s);
      shirtGrad.addColorStop(0, shadeHex(p.shirt, 1.13));
      shirtGrad.addColorStop(0.55, p.shirt);
      shirtGrad.addColorStop(1, shadeHex(p.shirt, 0.72));
      ctx.fillStyle = shirtGrad;
      ctx.beginPath(); ctx.roundRect(-shoulderW, -2 * s, shoulderW * 2, (isSeated ? 8.8 : 10.0) * s, 3.3 * s); ctx.fill();

      // Arms with slight typing / walking swing & subtle hands (stopped when paused or during blackout)
      const typeOsc = isSeated && (p.kind === 'desk' || p.kind === 'pod') && S.simIntervalMs !== 0 && S.scenario !== 'outage' ? Math.sin(frame * 0.14 + p.x) * 0.6 * s : 0;
      const as = p.walking ? Math.sin(p.bobPhase * 2) * 4.2 : typeOsc;
      ctx.fillStyle = shadeHex(p.shirt, 0.88);
      ctx.beginPath(); ctx.roundRect(-shoulderW - 2.3 * s + as, -1.3 * s, 2.7 * s, 6.2 * s, 1.3 * s); ctx.fill();
      ctx.beginPath(); ctx.roundRect(shoulderW - 0.4 * s - as, -1.3 * s, 2.7 * s, 6.2 * s, 1.3 * s); ctx.fill();
      ctx.fillStyle = skin;
      ctx.beginPath(); ctx.arc(-shoulderW - 0.9 * s + as, 5.1 * s, 1.15 * s, 0, Math.PI * 2); ctx.fill();
      ctx.beginPath(); ctx.arc(shoulderW + 0.9 * s - as, 5.1 * s, 1.15 * s, 0, Math.PI * 2); ctx.fill();

      // Neck & clean collar (V-neck / blouse for female, crisp collar for male) + optional ID lanyard
      ctx.fillStyle = skinLo;
      ctx.fillRect(-1.7 * s, -5.2 * s, 3.4 * s, 3.9 * s);
      if (!facingAway && m !== 'top') {
        if (isFemale) {
          ctx.fillStyle = skin;
          ctx.beginPath(); ctx.moveTo(-2.1 * s, -2 * s); ctx.lineTo(0, -0.1 * s); ctx.lineTo(2.1 * s, -2 * s); ctx.closePath(); ctx.fill();
        } else {
          ctx.fillStyle = 'rgba(255,255,255,0.78)';
          ctx.beginPath(); ctx.moveTo(-2.5 * s, -2 * s); ctx.lineTo(0, 0.4 * s); ctx.lineTo(2.5 * s, -2 * s); ctx.closePath(); ctx.fill();
        }
        if (p.lanyard) {
          ctx.strokeStyle = isFemale ? '#f472b6' : '#38bdf8';
          ctx.lineWidth = 0.75;
          ctx.beginPath(); ctx.moveTo(-2.2 * s, -1.8 * s); ctx.lineTo(0, 3.1 * s); ctx.lineTo(2.2 * s, -1.8 * s); ctx.stroke();
          ctx.fillStyle = '#f8fafc'; ctx.fillRect(-1.1 * s, 2.8 * s, 2.2 * s, 2.8 * s);
        }
      }

      if (m === 'top') {
        // Top-down: natural crown of head, gender-appropriate hairstyle (bun / ponytail / part / crop)
        ctx.fillStyle = skin;
        ctx.beginPath(); ctx.arc(nx * 1.4 * s, -10 * s + ny * 1.4 * s, 4.9 * s, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = hair;
        ctx.beginPath(); ctx.arc(-nx * 0.6 * s, -10.3 * s - ny * 0.6 * s, 5.1 * s, 0, Math.PI * 2); ctx.fill();
        if (isFemale && hStyle === 'bun') {
          ctx.beginPath(); ctx.arc(-nx * 4.2 * s, -10.3 * s - ny * 4.2 * s, 2.6 * s, 0, Math.PI * 2); ctx.fill();
        } else if (isFemale && hStyle === 'ponytail') {
          ctx.beginPath(); ctx.ellipse(-nx * 5.2 * s, -10.3 * s - ny * 5.2 * s, 2.2 * s, 3.2 * s, Math.atan2(ny, nx), 0, Math.PI * 2); ctx.fill();
        }
        ctx.fillStyle = 'rgba(255,255,255,0.16)';
        ctx.beginPath(); ctx.arc(-nx * 1.2 * s - 1.1 * s, -11.4 * s, 1.7 * s, 0, Math.PI * 2); ctx.fill();
      } else if (facingAway) {
        // Back of head: realistic 3D-shaded hairstyles (long, bob, ponytail, bun, crop, part, curly, buzz) — NO eyes!
        const hairGrad = ctx.createRadialGradient(-1.7 * s, -12.8 * s, 0.8 * s, 0, -10.5 * s, 6.8 * s);
        hairGrad.addColorStop(0, shadeHex(hair, 1.28));
        hairGrad.addColorStop(1, shadeHex(hair, 0.78));
        ctx.fillStyle = hairGrad;
        if (isFemale && (hStyle === 'long' || hStyle === 'bob')) {
          ctx.beginPath(); ctx.ellipse(0, -10.8 * s, 5.6 * s, 5.9 * s, 0, 0, Math.PI * 2); ctx.fill();
          ctx.beginPath(); ctx.roundRect(-5.6 * s, -10.5 * s, 11.2 * s, hStyle === 'long' ? 12.2 * s : 7.6 * s, 4 * s); ctx.fill();
        } else {
          ctx.beginPath(); ctx.ellipse(0, -10.6 * s, 5.3 * s, 5.8 * s, 0, 0, Math.PI * 2); ctx.fill();
          if (hStyle === 'buzz') {
            ctx.fillStyle = skinLo;
            ctx.beginPath(); ctx.ellipse(0, -6.2 * s, 3.6 * s, 1.8 * s, 0, 0, Math.PI); ctx.fill();
          } else if (isFemale && hStyle === 'bun') {
            ctx.fillStyle = shadeHex(hair, 0.9);
            ctx.beginPath(); ctx.arc(0, -14.8 * s, 2.7 * s, 0, Math.PI * 2); ctx.fill();
            ctx.strokeStyle = '#d4af37'; ctx.lineWidth = 0.8;
            ctx.beginPath(); ctx.ellipse(0, -12.8 * s, 2.1 * s, 0.7 * s, 0, 0, Math.PI * 2); ctx.stroke();
          } else if (isFemale && hStyle === 'ponytail') {
            ctx.fillStyle = '#e11d48';
            ctx.beginPath(); ctx.arc(0, -10.4 * s, 1.3 * s, 0, Math.PI * 2); ctx.fill();
            ctx.fillStyle = shadeHex(hair, 0.92);
            ctx.beginPath(); ctx.moveTo(-1.8 * s, -10.2 * s); ctx.quadraticCurveTo(0, -1.8 * s, 1.9 * s, -1.2 * s); ctx.quadraticCurveTo(2.4 * s, -7 * s, 1.8 * s, -10.2 * s); ctx.closePath(); ctx.fill();
          }
        }
      } else {
        // Front / 3/4 / Side profile face with natural proportions, subtle brows, glasses & hair silhouettes
        const skinGrad = ctx.createRadialGradient(-1.6 * s, -12.0 * s, 0.9 * s, 0, -10.2 * s, 6.0 * s);
        skinGrad.addColorStop(0, skinHi);
        skinGrad.addColorStop(1, skinLo);
        ctx.fillStyle = skinGrad; ctx.strokeStyle = shadeHex(skin, 0.70); ctx.lineWidth = 0.35;
        ctx.beginPath(); ctx.ellipse(0, -10.2 * s, 5.2 * s, 5.8 * s, 0, 0, Math.PI * 2); ctx.fill(); ctx.stroke();

        // Top hair cap + style accents
        ctx.fillStyle = hair;
        ctx.beginPath(); ctx.ellipse(0, -13.6 * s, 5.5 * s, 3.6 * s, 0, Math.PI, 0); ctx.fill();
        if (isFemale && hStyle === 'bun') {
          ctx.beginPath(); ctx.arc(-nx * 1.4 * s, -16.6 * s, 2.5 * s, 0, Math.PI * 2); ctx.fill();
        } else if (isFemale && hStyle === 'ponytail' && sideProfile) {
          ctx.beginPath(); ctx.ellipse(-sideSign * 5.6 * s, -9.2 * s, 2.1 * s, 4.2 * s, sideSign * 0.25, 0, Math.PI * 2); ctx.fill();
        } else if (hStyle === 'part') {
          ctx.fillStyle = shadeHex(hair, 0.85);
          ctx.beginPath(); ctx.ellipse(1.6 * s, -13.2 * s, 3.8 * s, 2.1 * s, -0.2, Math.PI, 0); ctx.fill();
        } else if (hStyle === 'curly') {
          for (const ox of [-3.6, -1.6, 0.5, 2.6, 4.0]) {
            ctx.beginPath(); ctx.arc(ox * s, -14.2 * s + Math.abs(ox) * 0.15 * s, 1.9 * s, 0, Math.PI * 2); ctx.fill();
          }
        }

        const fx = nx * 1.5 * s;
        if (sideProfile) {
          // Side profile: hair sweeps back half, subtle eye & nose edge
          ctx.fillStyle = hair;
          ctx.beginPath(); ctx.ellipse(-sideSign * 2.2 * s, -10.5 * s, 3.3 * s, 5.2 * s, 0, 0, Math.PI * 2); ctx.fill();
          ctx.fillStyle = '#1a120c';
          ctx.beginPath(); ctx.arc(sideSign * 2.5 * s, -10.1 * s, 0.9 * s, 0, Math.PI * 2); ctx.fill();
          if (p.glasses) {
            ctx.strokeStyle = '#1e293b'; ctx.lineWidth = 0.7;
            ctx.beginPath(); ctx.roundRect(sideSign * 1.2 * s, -11.3 * s, sideSign * 2.4 * s, 2.4 * s, 0.6); ctx.stroke();
          }
        } else {
          // Natural eyebrows, clean dark eyes (subtle white scleral dot), soft smile & optional glasses
          ctx.strokeStyle = shadeHex(hair, 0.9); ctx.lineWidth = 0.65;
          ctx.beginPath(); ctx.moveTo(-3.0 * s + fx, -11.8 * s); ctx.lineTo(-1.0 * s + fx, -11.9 * s); ctx.stroke();
          ctx.beginPath(); ctx.moveTo(1.0 * s + fx, -11.9 * s); ctx.lineTo(3.0 * s + fx, -11.8 * s); ctx.stroke();
          ctx.fillStyle = 'rgba(255,255,255,0.88)';
          ctx.beginPath(); ctx.ellipse(-1.9 * s + fx, -10.2 * s, 1.15 * s, 0.95 * s, 0, 0, Math.PI * 2); ctx.fill();
          ctx.beginPath(); ctx.ellipse(1.9 * s + fx, -10.2 * s, 1.15 * s, 0.95 * s, 0, 0, Math.PI * 2); ctx.fill();
          ctx.fillStyle = '#1a120c';
          ctx.beginPath(); ctx.arc(-1.85 * s + fx, -10.15 * s, 0.72 * s, 0, Math.PI * 2); ctx.fill();
          ctx.beginPath(); ctx.arc(1.95 * s + fx, -10.15 * s, 0.72 * s, 0, Math.PI * 2); ctx.fill();
          if (p.glasses) {
            ctx.strokeStyle = '#1e293b'; ctx.lineWidth = 0.65;
            ctx.beginPath(); ctx.roundRect(-3.3 * s + fx, -11.2 * s, 2.7 * s, 2.1 * s, 0.6); ctx.stroke();
            ctx.beginPath(); ctx.roundRect(0.6 * s + fx, -11.2 * s, 2.7 * s, 2.1 * s, 0.6); ctx.stroke();
            ctx.beginPath(); ctx.moveTo(-0.6 * s + fx, -10.3 * s); ctx.lineTo(0.6 * s + fx, -10.3 * s); ctx.stroke();
          }
          // Gentle mouth hint (subtle rosy tint for female, warm neutral for male)
          ctx.strokeStyle = isFemale ? '#c06c6c' : shadeHex(skin, 0.68);
          ctx.lineWidth = 0.7;
          ctx.beginPath(); ctx.arc(fx, -8.6 * s, 1.6 * s, 0.25, Math.PI - 0.25); ctx.stroke();
        }
      }
      if (p.talking && !p.quiet) {
        const th = getCanvasTheme();
        ctx.fillStyle = th.lblBg; ctx.strokeStyle = th.lblBorder; ctx.lineWidth = 0.7;
        ctx.beginPath(); ctx.roundRect(7 * s, -22 * s, 16, 10, 3); ctx.fill(); ctx.stroke();
        ctx.fillStyle = th.lblText; ctx.font = `${6.5 * s}px Inter`; ctx.textAlign = 'left'; ctx.fillText('...', 9 * s, -14 * s);
      }
      if (isSeated && p.laptop && p.kind === 'meeting') {
        const th = getCanvasTheme();
        ctx.fillStyle = th.laptopFill; ctx.strokeStyle = th.laptopStroke; ctx.lineWidth = 0.7;
        ctx.beginPath(); ctx.roundRect(-5 * s, 1 * s, 10 * s, 5 * s, 1); ctx.fill(); ctx.stroke();
      }
      ctx.restore();
    }

    function drawSensor(x, y, type, value, color, meta, status, extra) {
      const m = S.viewMode;
      const base = proj(x, y, m);
      const mountZ = (type === 'smoke' || type === 'pir' || type === 'cam' || type === 'ldr' || type === 'pm' || type === 'radar') ? 22 : (type === 'door' || type === 'rfid' || type === 'energy' || type === 'pf' || type === 'ups' ? 16 : 14);
      const { px, py } = proj3(x, y, mountZ, m);
      const th = getCanvasTheme();
      const isOffline = status === 'OFFLINE';
      const isStale = status === 'STALE';
      // Thin vertical 3D mounting stem down to floor footprint in Isometric/Side views
      if (m !== 'top') {
        ctx.save();
        ctx.strokeStyle = hex2rgba(color, 0.34);
        ctx.lineWidth = 0.85;
        ctx.beginPath(); ctx.moveTo(base.px, base.py); ctx.lineTo(px, py); ctx.stroke();
        ctx.fillStyle = hex2rgba(color, 0.55);
        ctx.beginPath(); ctx.arc(base.px, base.py, 1.8, 0, Math.PI * 2); ctx.fill();
        ctx.restore();
      }
      if (meta) renderedSensors.push({ px, py, type, value: String(value || ''), color, status: status || 'ONLINE', ...extra, ...meta });
      const isHovered = meta && meta.topic === hoverSensorTopic;
      const isSelected = activeTooltip && activeTooltip.kind === 'sensor' && meta && meta.topic === activeTooltip.topic;
      const isAlert = !isOffline && (color === '#ef4444' || color === '#dc2626' || color === '#f87171');
      const isWarn = !isOffline && (color === '#d97706' || color === '#b45309');
      const r = (isHovered || isSelected) ? 9.5 : 7.5;
      ctx.save(); ctx.translate(px, py);
      if (isHovered || isSelected || isAlert) {
        const pulse = isAlert ? (Math.sin(frame * 0.1) * 1.5) : 0;
        ctx.strokeStyle = hex2rgba(color, 0.55); ctx.lineWidth = 1.1;
        ctx.beginPath(); ctx.arc(0, 0, r + 4 + pulse, 0, Math.PI * 2); ctx.stroke();
      }
      ctx.fillStyle = isOffline ? (th.light ? '#fef2f2' : '#1f1215') : th.pinFill;
      ctx.strokeStyle = (isHovered || isSelected || isAlert || isWarn || isOffline) ? color : hex2rgba(color, 0.8);
      ctx.lineWidth = isHovered || isSelected ? 1.6 : 1.2;
      if (isOffline) ctx.setLineDash([2.5, 2]);
      ctx.beginPath(); ctx.arc(0, 0, r, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = (isHovered || isSelected || isAlert || isWarn || isOffline) ? color : th.pinText;
      ctx.font = '600 6.5px JetBrains Mono'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(SENSOR_ICONS[type] || type.slice(0, 3), 0, 0);
      if (value && ((S.viz.labels && ((S.isoZoom || 1) >= 1.25 || (meta && meta.primary))) || isHovered || isSelected || isAlert || isWarn || isOffline || isStale)) {
        ctx.font = '500 7.5px JetBrains Mono';
        const vw = Math.ceil(ctx.measureText(String(value)).width) + 8;
        ctx.fillStyle = isOffline ? (th.light ? 'rgba(254,242,242,0.96)' : 'rgba(31,18,21,0.94)') : th.lblBg;
        ctx.strokeStyle = (isHovered || isSelected || isAlert || isWarn || isOffline) ? hex2rgba(color, 0.72) : th.lblBorder;
        ctx.lineWidth = 0.7;
        ctx.beginPath(); ctx.roundRect(r + 3, -6.5, vw, 13, 3); ctx.fill(); ctx.stroke();
        ctx.fillStyle = (isHovered || isSelected || isAlert || isWarn || isOffline) ? color : th.lblText;
        ctx.textAlign = 'left'; ctx.fillText(value, r + 7, 0);
      }
      ctx.restore();
    }

    function drawLight(x, y, on, intensity = 1, r = 58) {
      if (!S.viz.lights) return;
      const m = S.viewMode;
      const th = getCanvasTheme();
      const floorP = proj(x, y, m);
      const fixP = proj3(x, y, m === 'top' ? 0 : 21, m);
      if (on && intensity > 0) {
        const eff = Math.max(0.22, intensity);
        const outerR = r * (0.78 + eff * 0.35);
        const ry = m === 'top' ? outerR : outerR * 0.56;
        const g = ctx.createRadialGradient(floorP.px, floorP.py, 2, floorP.px, floorP.py, outerR);
        const a0 = (th.light ? 0.28 : 0.32) * eff;
        const a1 = (th.light ? 0.12 : 0.14) * eff;
        g.addColorStop(0, `rgba(251,191,36,${a0.toFixed(3)})`);
        g.addColorStop(0.55, `rgba(245,158,11,${a1.toFixed(3)})`);
        g.addColorStop(1, 'rgba(245,158,11,0)');
        ctx.save();
        ctx.fillStyle = g;
        ctx.beginPath(); ctx.ellipse(floorP.px, floorP.py, outerR, ry, 0, 0, Math.PI * 2); ctx.fill();
        ctx.restore();
      }
      // Subtle vertical light cone indicator on non-top views for unmistakable ON vs OFF fixtures
      ctx.save();
      if (m !== 'top' && on && intensity > 0) {
        ctx.fillStyle = `rgba(253,224,71,${(th.light ? 0.085 : 0.075) * Math.max(0.3, intensity)})`;
        ctx.beginPath();
        ctx.moveTo(fixP.px - 6, fixP.py + 2);
        ctx.lineTo(fixP.px + 6, fixP.py + 2);
        ctx.lineTo(floorP.px + 22, floorP.py);
        ctx.lineTo(floorP.px - 22, floorP.py);
        ctx.closePath(); ctx.fill();
      }
      // Crisp ceiling LED panel fixture housing (warm lit diffuser when ON, muted slate frame when OFF)
      const fw = 12, fh = m === 'top' ? 5.5 : 4.2;
      ctx.fillStyle = on && intensity > 0
        ? (intensity < 0.35 ? '#fde68a' : '#fef08a')
        : (th.light ? '#cbd5e1' : '#273244');
      ctx.strokeStyle = on && intensity > 0
        ? (th.light ? '#d97706' : '#f59e0b')
        : (th.light ? '#94a3b8' : '#334155');
      ctx.lineWidth = on && intensity > 0 ? 1.0 : 0.65;
      ctx.beginPath(); ctx.roundRect(fixP.px - fw / 2, fixP.py - fh / 2, fw, fh, 1.5); ctx.fill(); ctx.stroke();
      ctx.restore();
    }

    function drawWifi(x, y, rssi) {
      if (!S.viz.wifi) return;
      const th = getCanvasTheme();
      const { px, py } = proj(x, y, S.viewMode);
      const strength = Math.max(0, (rssi + 90) / 40);
      const r = 42 + strength * 32;
      const ry = S.viewMode === 'top' ? r : r * 0.52;
      ctx.strokeStyle = `rgba(${th.wifiRgb},${(strength * 0.32).toFixed(2)})`; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.ellipse(px, py, r, ry, 0, 0, Math.PI * 2); ctx.stroke();
      ctx.strokeStyle = `rgba(${th.wifiRgb},${(strength * 0.15).toFixed(2)})`;
      ctx.beginPath(); ctx.ellipse(px, py, r + 16, ry + (S.viewMode === 'top' ? 16 : 8), 0, 0, Math.PI * 2); ctx.stroke();
    }

    function drawMotion(zone, active) {
      if (!S.viz.motion || !active) return;
      const th = getCanvasTheme();
      const z = ZONES[zone];
      const alpha = 0.04 + Math.abs(Math.sin(frame * 0.04)) * 0.04;
      drawPolyRect(z.x, z.y, z.w, z.h, `rgba(${th.motionRgb},${alpha})`, null);
    }

    function drawHeat() {
      if (!S.viz.heat) return;
      Object.values(ZONES).forEach(z => {
        const t = Math.max(0, Math.min(1, (z.temp - 20) / 22));
        const r = Math.round(56 + t * 192);
        const g = Math.round(t < 0.5 ? 189 - t * 40 : 169 - (t - 0.5) * 220);
        const b = Math.round(248 * (1 - t) + 60 * t);
        drawPolyRect(z.x, z.y, z.w, z.h, `rgba(${r},${g},${b},0.22)`, null);
      });
    }

    function drawCO2() {
      if (!S.viz.co2) return;
      const m = S.viewMode;
      const th = getCanvasTheme();
      Object.values(ZONES).forEach(z => {
        const norm = Math.max(0.08, Math.min(1, (z.co2 - 350) / 320));
        drawPolyRect(z.x, z.y, z.w, z.h, `rgba(${th.co2Rgb},${(norm * 0.16).toFixed(3)})`, null);
        const c = proj(z.x + z.w * 0.5, z.y + z.h * 0.5, m);
        ctx.fillStyle = `rgba(${th.co2Rgb},${Math.max(0.55, norm * 0.85).toFixed(2)})`;
        ctx.font = 'bold 9.5px JetBrains Mono'; ctx.textAlign = 'center';
        ctx.fillText(`${Math.round(z.co2)}ppm`, c.px, c.py);
      });
    }

    const acParts = [];
    for (let i = 0; i < 24; i++) {
      acParts.push({
        x: 785 + occupancyRng() * 55, y: 112 + occupancyRng() * 8,
        vx: (occupancyRng() - 0.5) * 0.25, vy: 0.28 + occupancyRng() * 0.45,
        life: 0, max: 70 + occupancyRng() * 110
      });
    }
    function tickAC() {
      if (!ZONES.E.acOn || S.simIntervalMs === 0) return;
      for (let i = 0; i < acParts.length; i++) {
        const p = acParts[i];
        p.life++;
        if (p.life > p.max) {
          p.life = 0; p.x = 785 + occupancyRng() * 55; p.y = 112 + occupancyRng() * 6;
          p.vx = (occupancyRng() - 0.5) * 0.25; p.vy = 0.28 + occupancyRng() * 0.45;
        }
        p.x += p.vx; p.y += p.vy;
      }
    }
    function drawAC() {
      if (!ZONES.E.acOn) return;
      const th = getCanvasTheme();
      for (let i = 0; i < acParts.length; i++) {
        const p = acParts[i];
        const a = Math.min(1, p.life / 20) * (1 - p.life / p.max) * 0.65;
        if (a < 0.01) continue;
        const { px, py } = proj(p.x, p.y, S.viewMode);
        ctx.strokeStyle = `rgba(${th.acRgb},${(a * 0.6).toFixed(2)})`; ctx.lineWidth = 0.7;
        ctx.beginPath(); ctx.arc(px, py, 1.6, 0, Math.PI * 2); ctx.stroke();
      }
    }

    function routePointAt(path, t) {
      let total = 0;
      const lens = [];
      for (let i = 0; i < path.length - 1; i++) {
        const d = Math.hypot(path[i + 1].x - path[i].x, path[i + 1].y - path[i].y);
        lens.push(d); total += d;
      }
      let target = Math.max(0, Math.min(1, t)) * total;
      for (let i = 0; i < lens.length; i++) {
        if (target <= lens[i] || i === lens.length - 1) {
          const f = lens[i] > 0 ? target / lens[i] : 0;
          return {
            x: path[i].x + (path[i + 1].x - path[i].x) * f,
            y: path[i].y + (path[i + 1].y - path[i].y) * f
          };
        }
        target -= lens[i];
      }
      return path[path.length - 1];
    }

    function spawnBrokerPacket(zone = 'A', acked = true, dup = false) {
      if (S.viz.packets === false) return;
      if (TAB_3D_EL && !TAB_3D_EL.classList.contains('active')) return;
      if (S.simIntervalMs === 0) return;
      const zKey = ZONE_PKT_ROUTES[zone] ? zone : 'A';
      const now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
      const existing = lastPktByZone[zKey];
      const isSpecial = !acked || dup;
      if (!isSpecial && existing !== undefined && now - existing < 1400) return;
      if (pkts.some(p => p.zone === zKey && p.acked === acked && p.dup === dup)) return;
      lastPktByZone[zKey] = now;

      const cols = getCanvasTheme().pktColors;
      pkts.push({
        zone: zKey, acked, dup,
        path: ZONE_PKT_ROUTES[zKey], t: -(ZONE_PKT_STAGGER[zKey] || 0), speed: 0.0085,
        color: !acked ? '#ef4444' : (dup ? '#f59e0b' : cols[Math.floor(networkRng() * cols.length)])
      });
      if (pkts.length > 10) pkts.shift();
    }
    function tickPkts() {
      if (S.simIntervalMs === 0 || S.viz.packets === false) return;
      for (let i = pkts.length - 1; i >= 0; i--) {
        pkts[i].t += pkts[i].speed;
        if (pkts[i].t >= 1) pkts.splice(i, 1);
      }
    }
    function drawPkts() {
      const showPackets = S.viz.packets !== false;
      if (!showPackets && !S.viz.wifi) return;
      const th = getCanvasTheme();
      const hub = proj(ZONE_PKT_ANCHORS.HUB.x, ZONE_PKT_ANCHORS.HUB.y, S.viewMode);

      // Orthogonal corridor cable-tray trunking backbone linking ESP32 zone hubs to the MDF rack
      if (showPackets) {
        ctx.save();
        ctx.setLineDash([4, 4]);
        ctx.lineWidth = 0.85;
        ctx.strokeStyle = th.light ? 'rgba(37,99,235,0.22)' : 'rgba(96,165,250,0.25)';
        Object.values(ZONE_PKT_ROUTES).forEach(route => {
          const p0 = proj(route[0].x, route[0].y, S.viewMode);
          ctx.beginPath(); ctx.moveTo(p0.px, p0.py);
          for (let k = 1; k < route.length; k++) {
            const pk = proj(route[k].x, route[k].y, S.viewMode);
            ctx.lineTo(pk.px, pk.py);
          }
          ctx.stroke();
        });
        ctx.setLineDash([]);
        ctx.restore();
      }

      // MDF Broker / Core Switch marker inside Zone E Server Room
      ctx.save();
      ctx.fillStyle = th.light ? 'rgba(255,255,255,0.92)' : 'rgba(13,15,18,0.9)';
      ctx.strokeStyle = pkts.some(p => !p.acked) ? th.pinAlert : (th.light ? 'rgba(37,99,235,0.65)' : 'rgba(96,165,250,0.65)');
      ctx.lineWidth = 1.1;
      ctx.beginPath(); ctx.roundRect(hub.px - 9, hub.py - 5, 18, 10, 2); ctx.fill(); ctx.stroke();
      ctx.fillStyle = th.hudText;
      ctx.font = '600 5.5px JetBrains Mono'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText('MDF', hub.px, hub.py + 0.5);
      ctx.restore();

      if (!showPackets) return;
      for (let i = 0; i < pkts.length; i++) {
        const p = pkts[i];
        if (p.t < 0) continue;
        const pos = routePointAt(p.path, p.t);
        const { px, py } = proj(pos.x, pos.y, S.viewMode);
        ctx.fillStyle = hex2rgba(p.color, 0.22); ctx.beginPath(); ctx.arc(px, py, 4.8, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = p.color; ctx.beginPath(); ctx.arc(px, py, 2.3, 0, Math.PI * 2); ctx.fill();
      }
    }

    function pointInPoly(px, py, poly) {
      let inside = false;
      for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
        const xi = poly[i].px, yi = poly[i].py, xj = poly[j].px, yj = poly[j].py;
        if (((yi > py) !== (yj > py)) && (px < (xj - xi) * (py - yi) / (yj - yi + 1e-9) + xi)) inside = !inside;
      }
      return inside;
    }

    function closeTooltip() {
      activeTooltip = null;
      const tt = document.getElementById('zone-tooltip');
      if (tt) { clearTimeout(tt._t); tt.style.display = 'none'; }
    }

    function renderTooltip() {
      const tt = document.getElementById('zone-tooltip');
      if (!tt || !activeTooltip) return;
      let title = '', rows = [];
      if (activeTooltip.kind === 'zone') {
        const z = ZONES[activeTooltip.id]; if (!z) return;
        const occ = Number.isFinite(z.occ) ? z.occ : people.filter(p => p.zone === activeTooltip.id && !p.exited && p.state !== 'leaving').length;
        title = z.label;
        rows = [
          ['Occupancy', `${occ} / ${z.cap}`], ['Temperature', `${z.temp.toFixed(1)}°C`],
          ['Humidity', `${Math.round(z.hum)}%`], ['CO₂', `${Math.round(z.co2)} ppm`],
          ['Damper', `${z.damper || 15}%`], ['Noise', `${Math.round(z.noise)} dB`],
          ['Light (Lux)', `${Math.round(z.lux)} lux`], ['Motion (PIR)', z.pir],
          ['AC Status', z.ac], ['Lights', z.lights], ['WiFi RSSI', `${z.rssi} dBm`]
        ];
      } else {
        const s = renderedSensors.find(x => x.topic === activeTooltip.topic) || activeTooltip.snap;
        if (!s) return;
        const stLabel = s.status || 'ONLINE';
        const readingText = stLabel === 'OFFLINE'
          ? (s.lastFormatted && s.lastFormatted !== '—' ? `OFFLINE (last: ${s.lastFormatted})` : 'OFFLINE')
          : (stLabel === 'STALE' ? `${s.value} (held)` : s.value);
        title = `${s.chip} — ${s.label}`;
        rows = [
          ['Live Reading', readingText], ['Endpoint Status', stLabel],
          ...(s.staleDurationSec > 0 ? [['Held Duration', `${Math.round(s.staleDurationSec)}s sim`]] : []),
          ['Location', s.zone], ['Protocol', s.proto],
          ['Edge Controller', s.node], ['Topic', s.topic], ['QoS', 'Modeled QoS 1']
        ];
      }
      let actionsHtml = '';
      if (activeTooltip.kind === 'zone') {
        const z = ZONES[activeTooltip.id];
        if (z) actionsHtml = `<div class="ov-actions"><button type="button" class="view-btn ${z.lightsOn ? 'active' : ''}" onclick="toggleZoneProp('${activeTooltip.id}','lights')">Lights: ${z.lightsOn ? 'ON' : 'OFF'}</button><button type="button" class="view-btn ${z.acOn ? 'active' : ''}" onclick="toggleZoneProp('${activeTooltip.id}','ac')">AC: ${z.acOn ? 'ON' : 'OFF'}</button></div>`;
      }
      tt.innerHTML = `<div class="ov-head"><div class="ov-title">${title}</div><button class="ov-close" onclick="closeTooltip()" title="Close">✕</button></div>` +
        rows.map(([k, v]) => `<div class="ov-row"><span>${k}</span><span class="ov-val">${v}</span></div>`).join('') + actionsHtml;
      tt.style.display = 'block';
    }

    function toggleZoneProp(zid, prop) {
      const z = ZONES[zid]; if (!z) return;
      if (S.faults && S.faults.commLoss && (zid === 'C' || zid === 'D')) {
        logCommand(`control/zone-${zid.toLowerCase()}/${prop}`, 'FAILED (NODE_OFFLINE)');
        showToast(`Zone ${zid} unreachable — hub OFFLINE (commLoss)`, 'warn');
        return;
      }
      if (zid === 'B') S.vacantCutoffApplied = false;
      if (prop === 'lights') z.lightsOn = !z.lightsOn;
      if (prop === 'ac') {
        z.acOn = !z.acOn;
        S.manualAcOff = S.manualAcOff || {};
        S.manualAcOff[zid] = !z.acOn;
      }
      applyZoneAutomation();
      logCommand(`control/zone-${zid.toLowerCase()}/${prop}`, z[prop === 'lights' ? 'lightsOn' : 'acOn'] ? 'ON' : 'OFF');
      syncUI();
      const tt = document.getElementById('zone-tooltip');
      if (tt && activeTooltip) { clearTimeout(tt._t); tt._t = setTimeout(closeTooltip, 9000); }
      showToast(`Zone ${zid} ${prop === 'lights' ? 'lights' : 'HVAC'} ${z[prop === 'lights' ? 'lightsOn' : 'acOn'] ? 'enabled' : 'disabled'}`);
    }

    function showZoneTooltip(zid) {
      activeTooltip = { kind: 'zone', id: zid };
      renderTooltip();
      const tt = document.getElementById('zone-tooltip');
      if (tt) { clearTimeout(tt._t); tt._t = setTimeout(closeTooltip, 9000); }
    }

    function showSensorTooltip(s) {
      activeTooltip = { kind: 'sensor', topic: s.topic, snap: s };
      renderTooltip();
      const tt = document.getElementById('zone-tooltip');
      if (tt) { clearTimeout(tt._t); tt._t = setTimeout(closeTooltip, 9000); }
    }

    let drag = false, startX = 0, dragX = 0, dragMoved = false, suppressClick = false;
    function canvasWorldCoords(e) {
      const r = canvas.getBoundingClientRect();
      const rawMx = (e.clientX - r.left) * (CW / r.width);
      const rawMy = (e.clientY - r.top) * (CH / r.height);
      const z = S.isoZoom || 1;
      return { mx: (rawMx - 640) / z + 640, my: (rawMy - 345) / z + 345 };
    }
    let rafId = null;
    let destroyed = false;
    function onPointerDown(e) {
      drag = true; startX = e.clientX; dragX = e.clientX; dragMoved = false;
      canvas.style.cursor = 'grabbing';
      try { if (canvas.setPointerCapture) canvas.setPointerCapture(e.pointerId); } catch (err) { }
    }
    function onPointerMove(e) {
      if (drag) {
        const dx = e.clientX - dragX;
        if (Math.abs(e.clientX - startX) > 4) dragMoved = true;
        if (S.viewMode === 'top') topAngle += dx * 0.005;
        else isoAngle += dx * 0.005;
        dragX = e.clientX;
        return;
      }
      const { mx, my } = canvasWorldCoords(e);
      let hit = null;
      for (let i = renderedSensors.length - 1; i >= 0; i--) {
        const s = renderedSensors[i];
        if (Math.hypot(mx - s.px, my - s.py) <= 14) { hit = s.topic; break; }
      }
      hoverSensorTopic = hit;
      canvas.style.cursor = hit ? 'pointer' : 'grab';
    }
    function endDrag(e) {
      if (drag && dragMoved) { suppressClick = true; saveState(); }
      drag = false;
      canvas.style.cursor = hoverSensorTopic ? 'pointer' : 'grab';
      try { if (e && canvas.releasePointerCapture) canvas.releasePointerCapture(e.pointerId); } catch (err) { }
    }
    function onPointerLeave() {
      if (!drag) { hoverSensorTopic = null; canvas.style.cursor = 'grab'; }
    }
    function onWheel(e) {
      e.preventDefault();
      if (typeof deps.zoomCamera === 'function') deps.zoomCamera(e.deltaY < 0 ? 0.08 : -0.08);
    }
    function onClick(e) {
      if (suppressClick) { suppressClick = false; return; }
      const { mx, my } = canvasWorldCoords(e);
      for (let i = renderedSensors.length - 1; i >= 0; i--) {
        const s = renderedSensors[i];
        if (Math.hypot(mx - s.px, my - s.py) <= 14) {
          showSensorTooltip(s);
          return;
        }
      }
      const m = S.viewMode;
      for (const [zid, zn] of Object.entries(ZONES)) {
        const c = [proj(zn.x, zn.y, m), proj(zn.x + zn.w, zn.y, m), proj(zn.x + zn.w, zn.y + zn.h, m), proj(zn.x, zn.y + zn.h, m)];
        if (pointInPoly(mx, my, c)) {
          showZoneTooltip(zid);
          break;
        }
      }
    }
    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);
    canvas.addEventListener('pointerleave', onPointerLeave);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    canvas.addEventListener('click', onClick);

    function zoneLightIntensity(z) {
      if (!z || !z.lightsOn || z.lights === 'OFF' || z.lights === 'AUTO OFF') return 0;
      if (z.lights === 'EMERG ONLY') return 0.12;
      const m = z.lights.match(/(\d+)%/);
      return m ? parseInt(m[1], 10) / 100 : 1;
    }

    const ZONE_ENTRIES = Object.entries(ZONES);

    function render() {
      if (destroyed) return;
      if (TAB_3D_EL && !TAB_3D_EL.classList.contains('active')) {
        rafId = requestAnimationFrame(render);
        return;
      }
      frame++;
      const W = CW, H = CH;
      const th = getCanvasTheme();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      // Smooth real-time 24-hour studio backdrop (Midnight -> Dawn -> Morning -> Afternoon Peak -> Golden Evening -> Night)
      const isAutoTheme = !S.themeMode || S.themeMode === 'auto';
      const tod = getTimeOfDayLighting(S.simHour);
      const sunArc = Math.max(0, Math.min(1, (S.simHour - 6) / 12));
      curSunX = lerpNum(-0.82, 0.72, sunArc);
      curSunY = -0.56 - Math.sin(sunArc * Math.PI) * 0.18;
      const effDaylight = isAutoTheme ? tod.daylight : (th.light ? 1 : 0);
      const bgGrad = ctx.createRadialGradient(W * 0.5, H * 0.45, W * 0.12, W * 0.5, H * 0.5, W * 0.72);
      if (isAutoTheme) {
        bgGrad.addColorStop(0, tod.bgInner);
        bgGrad.addColorStop(1, tod.bgOuter);
      } else if (th.light) {
        bgGrad.addColorStop(0, '#f4f7fb');
        bgGrad.addColorStop(1, '#dce4ef');
      } else {
        bgGrad.addColorStop(0, '#131924');
        bgGrad.addColorStop(1, '#07090d');
      }
      ctx.fillStyle = bgGrad; ctx.fillRect(0, 0, W, H);
      // Warm dawn / golden-hour horizon sheen or Monsoon overcast / Heatwave atmospheric tint
      if (S.scenario === 'monsoon') {
        ctx.fillStyle = th.light ? 'rgba(71,85,105,0.22)' : 'rgba(15,23,42,0.28)';
        ctx.fillRect(0, 0, W, H);
      } else if (S.scenario === 'heatwave') {
        const hGrad = ctx.createLinearGradient(0, 0, W, H * 0.7);
        hGrad.addColorStop(0, 'rgba(245,158,11,0.16)');
        hGrad.addColorStop(1, 'rgba(239,68,68,0.03)');
        ctx.fillStyle = hGrad; ctx.fillRect(0, 0, W, H);
      } else if (isAutoTheme && tod.warmth > 0.08) {
        const wGrad = ctx.createLinearGradient(0, 0, W, H * 0.7);
        wGrad.addColorStop(0, `rgba(251,146,60,${(tod.warmth * 0.14).toFixed(3)})`);
        wGrad.addColorStop(0.55, `rgba(251,191,36,${(tod.warmth * 0.06).toFixed(3)})`);
        wGrad.addColorStop(1, 'rgba(251,191,36,0)');
        ctx.fillStyle = wGrad; ctx.fillRect(0, 0, W, H);
      }
      // Subtle animated monsoon rain streaks in outer backdrop
      if (S.scenario === 'monsoon') {
        ctx.save();
        ctx.strokeStyle = th.light ? 'rgba(59,130,246,0.18)' : 'rgba(147,197,253,0.16)';
        ctx.lineWidth = 1;
        for (let i = 0; i < 42; i++) {
          const rx = ((i * 97 + frame * 3.5) % (W + 80)) - 40;
          const ry = ((i * 61 + frame * 8.5) % (H + 60)) - 30;
          ctx.beginPath(); ctx.moveTo(rx, ry); ctx.lineTo(rx - 6, ry + 18); ctx.stroke();
        }
        ctx.restore();
      }
      const m = S.viewMode;

      const zoom = S.isoZoom || 1;
      ctx.save();
      if (zoom !== 1) { ctx.translate(640, 345); ctx.scale(zoom, zoom); ctx.translate(-640, -345); }

      ctx.strokeStyle = m === 'top' ? th.gridTop : th.gridIso;
      ctx.lineWidth = 0.5;
      for (let i = 0; i < W; i += 64) { ctx.beginPath(); ctx.moveTo(i, 0); ctx.lineTo(i, H); ctx.stroke(); }
      for (let j = 0; j < H; j += 64) { ctx.beginPath(); ctx.moveTo(0, j); ctx.lineTo(W, j); ctx.stroke(); }

      // Layered studio contact shadow + two-tone concrete architectural foundation slab (z: -16 -> 0)
      if (m !== 'top') {
        drawPolyRect(56, 106, 856, 520, th.light ? 'rgba(15,23,42,0.08)' : 'rgba(0,0,0,0.42)', null, 0, -18);
        drawPolyRect(48, 96, 846, 512, th.light ? 'rgba(15,23,42,0.12)' : 'rgba(0,0,0,0.52)', null, 0, -16);
        // Dark structural sub-floor trim band FIRST so main slab sits cleanly on top
        drawPrism(42, 88, 842, 508, -16, 4.5, th.light ? '#64748b' : '#0b0f17', th.light ? '#475569' : '#0d131d', th.light ? '#334155' : '#090d14', null, 0);
        drawPrism(42, 88, 842, 508, -11.5, 11.5, th.slabFill, th.light ? '#cbd5e1' : '#1e2636', th.light ? '#94a3b8' : '#111722', th.slabStroke, 1.1);
      } else {
        drawPrism(42, 88, 842, 508, -16, 16, th.slabFill, th.light ? '#cbd5e1' : '#1e2636', th.light ? '#94a3b8' : '#111722', th.slabStroke, 1.1);
      }

      // Polished porcelain lobby & corridor tiles
      ctx.save();
      ctx.strokeStyle = th.light ? 'rgba(15,23,42,0.055)' : 'rgba(255,255,255,0.035)';
      ctx.lineWidth = 0.5;
      for (let gx = 90; gx < 884; gx += 48) {
        const a = proj(gx, 88, m), b = proj(gx, 596, m);
        ctx.beginPath(); ctx.moveTo(a.px, a.py); ctx.lineTo(b.px, b.py); ctx.stroke();
      }
      for (let gy = 136; gy < 596; gy += 48) {
        const a = proj(42, gy, m), b = proj(884, gy, m);
        ctx.beginPath(); ctx.moveTo(a.px, a.py); ctx.lineTo(b.px, b.py); ctx.stroke();
      }
      ctx.restore();

      // Zone-specific realistic architectural floor materials BEFORE walls/furniture:
      // Zone A: alternating warm-grey commercial carpet tiles
      for (let tx = 58; tx < 420; tx += 36) {
        for (let ty = 152; ty < 368; ty += 36) {
          const alt = ((Math.floor(tx / 36) + Math.floor(ty / 36)) % 2) === 0;
          const cw = Math.min(36, 420 - tx), ch = Math.min(36, 368 - ty);
          drawPolyRect(tx, ty, cw, ch, th.light ? (alt ? '#e9eef4' : '#e0e7ef') : (alt ? '#1a202c' : '#161b26'), null);
        }
      }
      // Zone B (MR1/MR2): acoustic slate-blue broadloom carpet
      drawPolyRect(448, 100, 147, 255, th.light ? '#e4eaf5' : '#192030', null);
      drawPolyRect(595, 100, 149, 255, th.light ? '#e0e7f3' : '#171d2c', null);
      // Zone C (Focus Pods): soft sage-teal acoustic carpet
      drawPolyRect(58, 402, 248, 178, th.light ? '#e3efee' : '#142224', null);
      // Zone D (Lounge): warm oak hardwood plank flooring!
      drawPolyRect(450, 402, 288, 180, th.light ? '#e8d7be' : '#2a2219', null);
      ctx.save();
      ctx.strokeStyle = th.light ? 'rgba(120,82,42,0.16)' : 'rgba(255,215,170,0.06)';
      ctx.lineWidth = 0.65;
      for (let py = 414; py < 582; py += 12) {
        const a = proj(450, py, m), b = proj(738, py, m);
        ctx.beginPath(); ctx.moveTo(a.px, a.py); ctx.lineTo(b.px, b.py); ctx.stroke();
      }
      ctx.restore();
      // Pantry: crisp porcelain stone checkerboard tiles
      for (let tx = 738; tx < 868; tx += 22) {
        for (let ty = 402; ty < 582; ty += 22) {
          const alt = ((Math.floor(tx / 22) + Math.floor(ty / 22)) % 2) === 0;
          const cw = Math.min(22, 868 - tx), ch = Math.min(22, 582 - ty);
          drawPolyRect(tx, ty, cw, ch, th.light ? (alt ? '#f1f5f9' : '#e2e8f0') : (alt ? '#21262e' : '#1a1f26'), null);
        }
      }
      // Zone E (Server Room): raised perforated steel access floor
      drawPolyRect(744, 100, 126, 255, th.light ? '#dce3ec' : '#151922', null);

      // Continuous east -> west diagonal sunlight shafts (fade in at dawn, peak at noon, dimmed in monsoon, intensified in heatwave)
      const sunMult = S.scenario === 'monsoon' ? 0.25 : (S.scenario === 'heatwave' ? 1.35 : 1.0);
      const sunStrength = tod.daylight > 0.18 && S.scenario !== 'night' && S.scenario !== 'maintenance' ? Math.min(1.2, ((tod.daylight - 0.18) / 0.82) * sunMult) : 0;
      if (sunStrength > 0.02) {
        const sunR = 254;
        const sunG = Math.round(lerpNum(249, 191, tod.warmth));
        const sunB = Math.round(lerpNum(195, 64, tod.warmth));
        const sunA = (th.light ? 0.24 : 0.12) * sunStrength;
        const sunCol = `rgba(${sunR},${sunG},${sunB},${sunA.toFixed(3)})`;
        const dxShaft = lerpNum(66, -34, sunArc);
        for (let wx0 = 86; wx0 <= 330; wx0 += 76) {
          drawPoly([
            proj(wx0, 152, m), proj(wx0 + 44, 152, m),
            proj(wx0 + 44 + dxShaft, 240, m), proj(wx0 + dxShaft, 240, m)
          ], sunCol, null);
        }
        drawPoly([
          proj(62, 412, m), proj(124, 412, m),
          proj(124 + dxShaft * 0.8, 486, m), proj(62 + dxShaft * 0.8, 486, m)
        ], sunCol, null);
      }

      // Central cross-corridor & main entrance vestibule circulation flooring
      const corrFill = th.light ? 'rgba(226,232,240,0.68)' : 'rgba(255,255,255,0.04)';
      drawPolyRect(55, 370, 815, 30, corrFill, th.zoneStroke, 0.45);
      drawPolyRect(320, 370, 128, 213, corrFill, th.zoneStroke, 0.55);
      // Entrance welcome mat
      drawPolyRect(356, 560, 56, 20, th.light ? '#1e3a8a' : '#1e40af', th.zoneStroke, 0.6);
      drawPolyRect(360, 563, 48, 14, th.light ? '#2563eb' : '#3b82f6', null);
      const lbPos = proj(384, 506, m);
      ctx.fillStyle = th.hudMuted; ctx.font = '600 7.5px JetBrains Mono'; ctx.textAlign = 'center';
      ctx.fillText('ENTRY / LOBBY', lbPos.px, lbPos.py);
      const crPos = proj(520, 388, m);
      ctx.font = '600 6.5px JetBrains Mono';
      ctx.fillText('CENTRAL CORRIDOR', crPos.px, crPos.py);

      for (let i = 0; i < ZONE_ENTRIES.length; i++) {
        const [, z] = ZONE_ENTRIES[i];
        drawBox(z.x, z.y, z.w, z.h, z.col, z.wallCol, z.wallH, z.fillA);
      }
      // Architectural daylight glazing strips gated to back-facing cutaway walls (never float on 180° rotation)
      if (m !== 'top') {
        const winFill = tod.daylight > 0.25 ? (th.light ? 'rgba(186,230,253,0.68)' : 'rgba(56,189,248,0.30)') : (th.light ? 'rgba(148,163,184,0.35)' : 'rgba(30,41,59,0.55)');
        const zANorthBack = proj(237.5, 155, m).py < proj(237.5, 262.5, m).py;
        const zCWestBack = proj(55, 491.5, m).py < proj(187.5, 491.5, m).py;
        if (zANorthBack) {
          for (let wx0 = 86; wx0 <= 330; wx0 += 76) {
            drawWallSeg(wx0, 154.5, wx0 + 44, 154.5, 6, 12, winFill, '#64748b', 0.55);
          }
        }
        if (zCWestBack) {
          drawWallSeg(54.5, 418, 54.5, 520, 6, 12, winFill, '#64748b', 0.55);
        }
      }

      // Thick extruded solid & framed-glass interior partitions
      const glassFill = th.light ? 'rgba(186,230,253,0.34)' : 'rgba(125,211,252,0.14)';
      const wallSide = th.light ? '#e2e8f0' : '#252e3d';
      const wallCap = th.light ? '#475569' : '#0f172a';
      const skirtCol = th.light ? '#cbd5e1' : '#0d121a';
      drawWallSeg(595, 100, 595, 355, 0, 21, glassFill, '#475569', 0.9); // MR1/MR2 framed glass wall
      if (m !== 'top') {
        ctx.strokeStyle = th.light ? '#475569' : 'rgba(148,163,184,0.45)';
        ctx.lineWidth = 1.2;
        for (let my = 100; my <= 355; my += 51) {
          const mb = proj3(595, my, 0, m), mt = proj3(595, my, 21, m);
          ctx.beginPath(); ctx.moveTo(mb.px, mb.py); ctx.lineTo(mt.px, mt.py); ctx.stroke();
        }
        // Top aluminum rail cap
        const gr0 = proj3(595, 100, 21, m), gr1 = proj3(595, 355, 21, m);
        ctx.strokeStyle = th.light ? '#334155' : '#94a3b8'; ctx.lineWidth = 1.6;
        ctx.beginPath(); ctx.moveTo(gr0.px, gr0.py); ctx.lineTo(gr1.px, gr1.py); ctx.stroke();
      }
      const zEWestBack = proj(744, 227.5, m).py < proj(807, 227.5, m).py;
      if (!zEWestBack) {
        drawThickWall(742, 100, 4, 255, 0, 21, wallSide, wallCap, th.partition, skirtCol);  // Zone B/E solid wall (when not already drawn by Zone E drawBox)
      }
      drawThickWall(736, 420, 4, 155, 0, 14, wallSide, wallCap, th.partition, skirtCol);  // Pantry half-height divider

      // Lobby interior: Oak-accented Reception desk + monitor, chair + daytime receptionist (smooth evacuation on smoke), visitor bench, sanitizer stand & ENTRY / EXIT signs
      const recChairBack = proj(348, 418, m).py < proj(348, 428, m).py;
      const recShiftHours = S.scenario !== 'night' && S.scenario !== 'weekend' && S.scenario !== 'maintenance' && S.simHour >= 8.5 && S.simHour < 18.0;
      const smokeOn = !!(S.faults && S.faults.smoke);
      if (smokeOn && recShiftHours && !recWalk) {
        recWalk = { x: 348, y: 419, exited: false, countedOut: false };
      } else if (!smokeOn) {
        recWalk = null;
      }
      if (recWalk && !recWalk.exited && S.simIntervalMs !== 0) {
        const targetX = 384, targetY = 588;
        const dx = targetX - recWalk.x, dy = targetY - recWalk.y;
        const dist = Math.hypot(dx, dy);
        if (dist < 2.2) {
          recWalk.exited = true;
          if (!recWalk.countedOut && Number.isFinite(S.irOut)) {
            S.irOut++;
            recWalk.countedOut = true;
          }
        } else {
          recWalk.x += (dx / dist) * 1.45;
          recWalk.y += (dy / dist) * 1.45;
        }
      }
      const recPresent = recShiftHours && (!smokeOn || (recWalk && !recWalk.exited));
      const drawRecChair = () => {
        drawPrism(343, 414, 10, 9, 4.0, 2.0, th.light ? '#334155' : '#1e3a8a', th.light ? '#1e293b' : '#172554', '#0f172a', th.zoneStroke, 0.45);
        drawPrism(343, 412, 10, 2.0, 5.8, 6.8, th.light ? '#1e40af' : '#2563eb', th.light ? '#1e293b' : '#172554', '#0f172a', th.zoneStroke, 0.4);
      };
      const recIsWalking = !!(recWalk && !recWalk.exited);
      const recPerson = {
        x: recIsWalking ? recWalk.x : 348, y: recIsWalking ? recWalk.y : 419,
        facing: 1, seated: !recIsWalking, walking: recIsWalking, quiet: true,
        kind: recIsWalking ? 'standing' : 'lounge', bobPhase: frame * 0.14, scale: 0.9, gender: 'f',
        shirt: '#0f766e', bottomColor: '#1e293b', skinTone: '#d9a47e', hairColor: '#2c1e16',
        hairStyle: 'bun', glasses: false, lanyard: true, skirt: false, laptop: false, talking: false
      };
      const drawRecDesk = () => {
        drawPolyRect(334, 430, 34, 18, th.light ? 'rgba(15,23,42,0.09)' : 'rgba(0,0,0,0.34)', null);
        drawPrism(332, 428, 32, 16, 0, 12.5, th.light ? '#e8c79b' : '#3a332b', th.light ? '#f8fafc' : '#334155', th.light ? '#cbd5e1' : '#1e293b', th.zoneStroke, 0.65);
        drawPrism(332, 428, 32, 2.5, 12.5, 2.5, th.light ? '#cbd5e1' : '#475569', th.light ? '#94a3b8' : '#334155', th.light ? '#64748b' : '#1e293b', null, 0);
        drawPrism(341, 432, 10, 2.5, 12.5, 6.2, '#1e293b', '#1e293b', '#0f172a', null, 0); // Reception monitor
      };
      if (recChairBack) {
        drawRecChair();
        if (recPresent && !recIsWalking) drawPerson(recPerson);
        drawRecDesk();
      } else {
        drawRecDesk();
        if (recPresent && !recIsWalking) drawPerson(recPerson);
        drawRecChair();
      }
      if (recPresent && recIsWalking) drawPerson(recPerson);
      drawPrism(422, 442, 16, 40, 0, 6.8, th.light ? '#64748b' : '#334155', th.light ? '#475569' : '#1e293b', th.light ? '#334155' : '#0f172a', th.zoneStroke, 0.55); // Visitor bench
      drawPrism(426, 550, 7, 7, 0, 11, th.light ? '#e0f2fe' : '#1e3a5f', th.light ? '#bae6fd' : '#0c4a6e', th.light ? '#7dd3fc' : '#082f49', th.zoneStroke, 0.45); // Sanitizer stand
      // Secondary East Corridor FIRE EXIT stairwell landing + treads
      drawPrism(870, 368, 22, 34, -4, 4, th.light ? '#cbd5e1' : '#1f2937', th.light ? '#94a3b8' : '#111827', th.light ? '#64748b' : '#0b0f17', th.slabStroke, 0.65);
      for (let st = 0; st < 3; st++) {
        drawPolyRect(876 + st * 5, 372, 3, 26, th.light ? '#94a3b8' : '#334155', null, 0, 0.2);
      }
      // Corridor fire extinguisher (red cylinder, clear of doorway path)
      drawPrism(450, 369, 5, 5, 0, 10, '#ef4444', '#dc2626', '#991b1b', null, 0);

      drawHeat(); drawCO2();
      // Continuous twilight -> night -> midnight / grid outage shading + visible OFF-zone contrast during daytime
      const duskAmt = S.scenario === 'outage' ? 0.65 : (effDaylight < 0.72 ? Math.max(0, Math.min(1, (0.72 - effDaylight) / 0.72)) : 0);
      for (let i = 0; i < ZONE_ENTRIES.length; i++) {
        const [zk, z] = ZONE_ENTRIES[i];
        const li = S.scenario === 'outage' && zk !== 'E' ? 0 : zoneLightIntensity(z);
        if (li === 0) {
          const baseA = duskAmt > 0 ? 0.16 + duskAmt * 0.34 : 0.08;
          drawPolyRect(z.x, z.y, z.w, z.h, `rgba(6,10,22,${baseA.toFixed(3)})`, null);
        } else if (li < 0.45 && duskAmt > 0) {
          drawPolyRect(z.x, z.y, z.w, z.h, `rgba(6,10,22,${(0.06 + duskAmt * 0.18).toFixed(3)})`, null);
        }
      }
      // Emergency egress paths: west/center -> lobby door (green), east corridor -> FIRE EXIT stairwell (red)
      if (S.faults.smoke || S.scenario === 'outage') {
        const ePulse = 0.42 + Math.abs(Math.sin(frame * 0.12)) * 0.45;
        ctx.save();
        ctx.strokeStyle = `rgba(34,197,94,${ePulse.toFixed(2)})`;
        ctx.lineWidth = 3.2; ctx.setLineDash([8, 6]); ctx.lineDashOffset = -frame * 0.8;
        const epMain = [proj(210, 385, m), proj(384, 385, m), proj(384, 578, m)];
        ctx.beginPath(); ctx.moveTo(epMain[0].px, epMain[0].py); ctx.lineTo(epMain[1].px, epMain[1].py); ctx.lineTo(epMain[2].px, epMain[2].py); ctx.stroke();
        ctx.strokeStyle = `rgba(220,38,38,${ePulse.toFixed(2)})`;
        const epEast = [proj(520, 385, m), proj(872, 385, m)];
        ctx.beginPath(); ctx.moveTo(epEast[0].px, epEast[0].py); ctx.lineTo(epEast[1].px, epEast[1].py); ctx.stroke();
        ctx.setLineDash([]);
        ctx.restore();
      }
      // Subtle night emergency beacon next to Zone E security door (visible 24/7 even when lights are OFF)
      const beaconP = proj3(778, 354, m === 'top' ? 0 : 19, m);
      ctx.fillStyle = ZONES.E.temp > S.thresholds.srvTemp ? '#ef4444' : '#22c55e';
      ctx.beginPath(); ctx.arc(beaconP.px, beaconP.py, 1.8, 0, Math.PI * 2); ctx.fill();
      for (let i = 0; i < ZONE_ENTRIES.length; i++) drawMotion(ZONE_ENTRIES[i][0], ZONE_ENTRIES[i][1].pir === 'ACTIVE');

      // Advance people & clean exited walkers BEFORE depth-sorted rendering
      const walkSpeedMult = S.clockMode === 'cycle' ? 2.4 : (S.simIntervalMs > 0 && S.simIntervalMs < 1500 ? 1.8 : 1.0);
      for (let i = people.length - 1; i >= 0; i--) {
        if (S.simIntervalMs !== 0) people[i].update(ZONES, walkSpeedMult);
        if (people[i].exited) people.splice(i, 1);
      }
      const renderedPeople = new Set();

      // Zone A — 3D fresh-air intake duct + 20 depth-sorted 3D workstations (people properly behind PCs!)
      drawPrism(110, 155, 42, 8, 12, 8, th.light ? '#bae6fd' : '#1e3a5f', th.light ? '#7dd3fc' : '#172d4a', th.light ? '#38bdf8' : '#0f1f33', th.zoneStroke, 0.6);
      const seatOccA = new Map();
      const seatOccC = new Map();
      for (let i = 0; i < people.length; i++) {
        const p = people[i];
        if (p.zone === 'A' && p.seatIdx >= 0 && p.seated && !p.walking) seatOccA.set(p.seatIdx, p);
        if (p.zone === 'C' && p.seatIdx >= 0 && p.seated && !p.walking) seatOccC.set(p.seatIdx, p);
      }
      const sortedDesksA = DESKS_A.map((d, idx) => ({ d, idx, py: proj(d.x, d.y, m).py })).sort((u, v) => u.py - v.py);
      for (let i = 0; i < sortedDesksA.length; i++) {
        const { d, idx } = sortedDesksA[i];
        const occ = seatOccA.get(idx) || null;
        drawDesk(d.x, d.y, !!occ, occ);
        if (occ) renderedPeople.add(occ);
      }
      // Zone A minute interior details: shared printer/copier, paper tray, water dispenser, standing whiteboard & bin
      drawPrism(390, 314, 22, 18, 0, 12, th.light ? '#e2e8f0' : '#334155', th.light ? '#cbd5e1' : '#1e293b', th.light ? '#94a3b8' : '#0f172a', th.zoneStroke, 0.6);
      drawPolyRect(394, 318, 14, 8, '#f8fafc', th.zoneStroke, 0.4, m === 'top' ? 0 : 12.2); // Paper stack
      drawPrism(406, 338, 8, 8, 0, 13, th.light ? '#e0f2fe' : '#1e3a5f', th.light ? '#7dd3fc' : '#0c4a6e', th.light ? '#38bdf8' : '#082f49', th.zoneStroke, 0.45); // Water cooler
      drawPrism(414, 212, 3, 44, 5, 16, '#f8fafc', '#cbd5e1', '#94a3b8', th.zoneStroke, 0.5); // East whiteboard
      drawPrism(380, 318, 6, 6, 0, 6.5, '#16a34a', '#15803d', '#14532d', null, 0); // Recycling bin

      // Zone B — 3D MR1 & MR2 walnut conference tables, chrome legs, live wall TVs, laptops & acoustic wood slats
      const mr1Occ = Math.min(6, ZONES.B.occ);
      const mr2Occ = Math.max(0, ZONES.B.occ - 6);
      // Warm acoustic wood-slat accent strips behind MR1 & MR2 TVs
      if (m !== 'top') {
        ctx.strokeStyle = th.light ? 'rgba(146,64,14,0.28)' : 'rgba(217,119,6,0.22)';
        ctx.lineWidth = 1.2;
        for (let sx = 468; sx <= 576; sx += 10) {
          const s0 = proj3(sx, 100.5, 4, m), s1 = proj3(sx, 100.5, 22, m);
          ctx.beginPath(); ctx.moveTo(s0.px, s0.py); ctx.lineTo(s1.px, s1.py); ctx.stroke();
        }
        for (let sx = 616; sx <= 724; sx += 10) {
          const s0 = proj3(sx, 100.5, 4, m), s1 = proj3(sx, 100.5, 22, m);
          ctx.beginPath(); ctx.moveTo(s0.px, s0.py); ctx.lineTo(s1.px, s1.py); ctx.stroke();
        }
      }
      drawPrism(486, 103, 70, 4, 9, 15, '#1e293b', '#1e293b', '#0f172a', th.zoneStroke, 0.6);
      drawPrism(634, 103, 70, 4, 9, 15, '#1e293b', '#1e293b', '#0f172a', th.zoneStroke, 0.6);
      if (m !== 'top') {
        const tvFrontVisible = proj(521, 107.2, m).py >= proj(521, 103, m).py;
        const drawWallTvScreen = (tx, active) => {
          if (!tvFrontVisible) return;
          drawPoly([proj3(tx + 2, 107.2, 10.2, m), proj3(tx + 68, 107.2, 10.2, m), proj3(tx + 68, 107.2, 22.8, m), proj3(tx + 2, 107.2, 22.8, m)], active ? '#0f2942' : '#0f172a', active ? '#38bdf8' : '#334155', 0.45);
          if (active) {
            // Subtle presentation chart bars on occupied conference display
            const heights = [4, 7, 5.5, 9.5, 6.5, 8];
            heights.forEach((h, idx) => {
              const bx = tx + 10 + idx * 8.5;
              drawPoly([proj3(bx, 107.3, 11.4, m), proj3(bx + 5.5, 107.3, 11.4, m), proj3(bx + 5.5, 107.3, 11.4 + h, m), proj3(bx, 107.3, 11.4 + h, m)], idx % 2 === 0 ? '#38bdf8' : '#34d399', null, 0);
            });
          }
        };
        const tvMainsOn = S.scenario !== 'outage';
        drawWallTvScreen(486, mr1Occ > 0 && tvMainsOn);
        drawWallTvScreen(634, mr2Occ > 0 && tvMainsOn);
      }
      drawPolyRect(492, 109, 58, 3, '#94a3b8', null, 0, m === 'top' ? 0 : 8.8); // MR1 marker tray
      drawPolyRect(640, 109, 58, 3, '#94a3b8', null, 0, m === 'top' ? 0 : 8.8); // MR2 marker tray
      drawPolyRect(480, 190, 92, 50, th.light ? 'rgba(15,23,42,0.11)' : 'rgba(0,0,0,0.40)', null);
      drawPolyRect(628, 190, 92, 50, th.light ? 'rgba(15,23,42,0.11)' : 'rgba(0,0,0,0.40)', null);
      // Depth-sort meeting chairs + seated attendees around walnut conference tables
      const mrNorth = people.filter(p => p.kind === 'meeting' && p.seated && !p.walking && p.y < 210);
      const mrSouth = people.filter(p => p.kind === 'meeting' && p.seated && !p.walking && p.y >= 210);
      const mrNorthBehind = proj(521, 173, m).py < proj(521, 210, m).py;
      const drawMrTable = () => {
        const tblTop = th.light ? '#d6a979' : '#4a3525';
        const tblSide = th.light ? '#a67c52' : '#332419';
        const tblStroke = th.light ? 'rgba(120,76,34,0.42)' : 'rgba(217,119,6,0.28)';
        // Chrome pedestal legs
        for (const ox of [496, 540, 644, 688]) {
          drawPrism(ox, 204, 6, 12, 0, 7.2, '#94a3b8', '#cbd5e1', '#64748b', null, 0);
        }
        // Walnut tabletop slabs
        drawPrism(476, 186, 90, 48, 7.2, 2.4, tblTop, tblSide, '#7c5838', tblStroke, 0.75);
        drawPrism(624, 186, 90, 48, 7.2, 2.4, tblTop, tblSide, '#7c5838', tblStroke, 0.75);
        const spk1 = proj3(521, 210, m === 'top' ? 0 : 10.1, m);
        const spk2 = proj3(669, 210, m === 'top' ? 0 : 10.1, m);
        ctx.fillStyle = '#0f172a';
        ctx.beginPath(); ctx.arc(spk1.px, spk1.py, 2.9, 0, Math.PI * 2); ctx.fill();
        ctx.beginPath(); ctx.arc(spk2.px, spk2.py, 2.9, 0, Math.PI * 2); ctx.fill();
        // Water carafe on MR1 table
        const car1 = proj3(536, 208, m === 'top' ? 0 : 10.6, m);
        ctx.fillStyle = 'rgba(186,230,253,0.85)'; ctx.strokeStyle = '#38bdf8'; ctx.lineWidth = 0.5;
        ctx.beginPath(); ctx.arc(car1.px, car1.py, 1.9, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        const mrSeats1 = [[492, 194], [521, 194], [550, 194], [492, 224], [521, 224], [550, 224]];
        const mrSeats2 = [[640, 194], [669, 194], [698, 194], [640, 224], [669, 224], [698, 224]];
        for (let i = 0; i < Math.min(mr1Occ, 6); i++) drawPolyRect(mrSeats1[i][0] - 5, mrSeats1[i][1] - 3, 10, 6, '#334155', '#60a5fa', 0.4, m === 'top' ? 0 : 9.8);
        for (let i = 0; i < Math.min(mr2Occ, 6); i++) drawPolyRect(mrSeats2[i][0] - 5, mrSeats2[i][1] - 3, 10, 6, '#334155', '#60a5fa', 0.4, m === 'top' ? 0 : 9.8);
      };
      drawChairDots([[492, 173], [521, 173], [550, 173], [492, 247], [521, 247], [550, 247]], mr1Occ, th);
      drawChairDots([[640, 173], [669, 173], [698, 173], [640, 247], [669, 247], [698, 247]], mr2Occ, th);
      if (mrNorthBehind) {
        mrNorth.forEach(p => { drawPerson(p); renderedPeople.add(p); });
        drawMrTable();
        mrSouth.forEach(p => { drawPerson(p); renderedPeople.add(p); });
      } else {
        mrSouth.forEach(p => { drawPerson(p); renderedPeople.add(p); });
        drawMrTable();
        mrNorth.forEach(p => { drawPerson(p); renderedPeople.add(p); });
      }
      // Door-side room booking status tablets (green FREE / red BUSY)
      const tab1 = proj3(545, 354, m === 'top' ? 0 : 12, m);
      const tab2 = proj3(695, 354, m === 'top' ? 0 : 12, m);
      ctx.fillStyle = mr1Occ > 0 ? '#ef4444' : '#22c55e'; ctx.fillRect(tab1.px - 2.5, tab1.py - 2, 5, 4);
      ctx.fillStyle = mr2Occ > 0 ? '#ef4444' : '#22c55e'; ctx.fillRect(tab2.px - 2.5, tab2.py - 2, 5, 4);

      // Zone C — 6 3D acoustic focus booths with camera-aware painter's order walls + seated workers behind PCs
      const boothFill = th.light ? 'rgba(204,251,241,0.55)' : 'rgba(19,78,74,0.45)';
      const sortedDesksC = DESKS_C.map((dc, idx) => ({ dc, idx, py: proj(dc.x, dc.y, m).py })).sort((u, v) => u.py - v.py);
      for (let i = 0; i < sortedDesksC.length; i++) {
        const { dc, idx } = sortedDesksC[i];
        const occ = seatOccC.get(idx) || null;
        const northBehindC = proj(dc.x, dc.y - 20, m).py < proj(dc.x, dc.y, m).py;
        const westBehindC = proj(dc.x - 28, dc.y, m).py < proj(dc.x, dc.y, m).py;
        const drawPodNorth = () => {
          drawWallSeg(dc.x - 28, dc.y - 20, dc.x + 28, dc.y - 20, 0, 18, boothFill, th.zoneStroke, 0.6);
          if (m !== 'top') {
            ctx.strokeStyle = th.light ? 'rgba(13,148,136,0.22)' : 'rgba(45,212,191,0.18)';
            ctx.lineWidth = 0.6;
            for (let sx = -18; sx <= 18; sx += 12) {
              const s0 = proj3(dc.x + sx, dc.y - 20, 2, m), s1 = proj3(dc.x + sx, dc.y - 20, 16, m);
              ctx.beginPath(); ctx.moveTo(s0.px, s0.py); ctx.lineTo(s1.px, s1.py); ctx.stroke();
            }
          }
        };
        const drawPodWest = () => drawWallSeg(dc.x - 28, dc.y - 20, dc.x - 28, dc.y + 24, 0, 16, boothFill, th.zoneStroke, 0.6);
        drawPolyRect(dc.x - 28, dc.y - 20, 56, 46, th.light ? 'rgba(20,184,166,0.06)' : 'rgba(20,184,166,0.08)', th.zoneStroke, 0.65);
        if (northBehindC) drawPodNorth();
        if (westBehindC) drawPodWest();
        drawDesk(dc.x, dc.y, !!occ, occ);
        if (!northBehindC) drawPodNorth();
        if (!westBehindC) drawPodWest();
        if (occ) renderedPeople.add(occ);
        if (occ && S.viz.lights && zoneLightIntensity(ZONES.C) > 0) {
          const lp = proj3(dc.x + 12, dc.y - 6, m === 'top' ? 0 : 14, m);
          ctx.fillStyle = 'rgba(251,191,36,0.85)';
          ctx.beginPath(); ctx.arc(lp.px, lp.py, 2.2, 0, Math.PI * 2); ctx.fill();
        }
      }

      // Zone D — Woven bordered area rug + tufted 3D sofas with armrests + glass coffee table + glowing floor lamp + filled bookcase
      drawPolyRect(468, 434, 240, 118, th.light ? '#dfd3c3' : '#2d261f', th.light ? 'rgba(120,82,42,0.28)' : 'rgba(217,119,6,0.2)', 0.8);
      drawPolyRect(475, 441, 226, 104, th.light ? '#ebe2d5' : '#352d25', th.light ? 'rgba(120,82,42,0.18)' : 'rgba(255,255,255,0.06)', 0.5);
      const sBase = th.light ? '#64748b' : '#3b4252';
      const sSide = th.light ? '#475569' : '#2e3440';
      const sBack = th.light ? '#475569' : '#434c5e';
      // North sofa + armrests + wood feet + throw pillows
      drawPolyRect(495, 447, 80, 28, th.light ? 'rgba(15,23,42,0.11)' : 'rgba(0,0,0,0.36)', null);
      drawPrism(492, 444, 78, 26, 1.5, 6, sBase, sSide, sBack, th.zoneStroke, 0.55);
      drawPrism(492, 444, 78, 7.5, 7.5, 8.2, sBack, sSide, '#334155', th.zoneStroke, 0.5);
      drawPrism(492, 444, 6.5, 26, 7.5, 4.2, sSide, sSide, '#334155', th.zoneStroke, 0.45);
      drawPrism(563.5, 444, 6.5, 26, 7.5, 4.2, sSide, sSide, '#334155', th.zoneStroke, 0.45);
      drawPrism(501, 452, 8.5, 7, 7.5, 4.5, '#d97706', '#b45309', '#92400e', null, 0);
      drawPrism(552, 452, 8.5, 7, 7.5, 4.5, '#0d9488', '#0f766e', '#115e59', null, 0);
      // South sofa + armrests + throw pillow
      drawPolyRect(495, 517, 80, 28, th.light ? 'rgba(15,23,42,0.11)' : 'rgba(0,0,0,0.36)', null);
      drawPrism(492, 514, 78, 26, 1.5, 6, sBase, sSide, sBack, th.zoneStroke, 0.55);
      drawPrism(492, 532.5, 78, 7.5, 7.5, 8.2, sBack, sSide, '#334155', th.zoneStroke, 0.5);
      drawPrism(492, 514, 6.5, 26, 7.5, 4.2, sSide, sSide, '#334155', th.zoneStroke, 0.45);
      drawPrism(563.5, 514, 6.5, 26, 7.5, 4.2, sSide, sSide, '#334155', th.zoneStroke, 0.45);
      drawPrism(501, 522, 8.5, 7, 7.5, 4.5, '#ea580c', '#c2410c', '#9a3412', null, 0);
      // East lounge sofa
      drawPolyRect(615, 459, 28, 68, th.light ? 'rgba(15,23,42,0.11)' : 'rgba(0,0,0,0.36)', null);
      drawPrism(612, 456, 26, 66, 1.5, 6, th.light ? '#5b7290' : '#334155', th.light ? '#475569' : '#1e293b', th.light ? '#334155' : '#0f172a', th.zoneStroke, 0.55);
      drawPrism(631, 456, 7.5, 66, 7.5, 8.2, th.light ? '#475569' : '#475569', th.light ? '#334155' : '#1e293b', th.light ? '#334155' : '#0f172a', th.zoneStroke, 0.5);
      // Warm standing floor lamp with radial glow pool on the rug (follows Zone D lights state!)
      const zoneDLightOn = S.viz.lights && zoneLightIntensity(ZONES.D) > 0;
      const flFloor = proj(657.5, 439.5, m);
      if (zoneDLightOn) {
        const lg = ctx.createRadialGradient(flFloor.px, flFloor.py, 2, flFloor.px, flFloor.py, 36);
        lg.addColorStop(0, 'rgba(251,191,36,0.28)'); lg.addColorStop(1, 'rgba(251,191,36,0)');
        ctx.fillStyle = lg; ctx.beginPath(); ctx.ellipse(flFloor.px, flFloor.py, 36, m === 'top' ? 36 : 18, 0, 0, Math.PI * 2); ctx.fill();
      }
      drawPrism(656, 438, 3, 3, 0, 22, '#64748b', '#475569', '#334155', null, 0);
      const flp = proj3(657.5, 439.5, m === 'top' ? 0 : 23, m);
      ctx.fillStyle = zoneDLightOn ? '#fde68a' : (th.light ? '#cbd5e1' : '#334155');
      ctx.strokeStyle = zoneDLightOn ? '#d97706' : '#475569'; ctx.lineWidth = 0.7;
      ctx.beginPath(); ctx.arc(flp.px, flp.py, 4.8, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      // Multi-shelf oak bookcase with colored book clusters
      drawPrism(648, 558, 48, 12, 0, 20, th.light ? '#a67c52' : '#44403c', th.light ? '#8c6239' : '#292524', th.light ? '#6b4728' : '#1c1917', th.zoneStroke, 0.55);
      if (m !== 'top') {
        const bookCols = ['#2563eb', '#dc2626', '#16a34a', '#d97706', '#7c3aed'];
        for (let b = 0; b < 5; b++) {
          drawPrism(652 + b * 8, 560, 5.5, 8, 11, 5.5, bookCols[b], bookCols[b], shadeHex(bookCols[b], 0.75), null, 0);
        }
      }
      // Glass-top oak coffee table with legs, grounded shadow, magazine tray & coffee mug
      const ctBase = proj(540, 492, m);
      ctx.fillStyle = th.light ? 'rgba(15,23,42,0.12)' : 'rgba(0,0,0,0.34)';
      ctx.beginPath(); ctx.ellipse(ctBase.px + 2, ctBase.py + 3, 25, m === 'top' ? 11.5 : 8.5, 0, 0, Math.PI * 2); ctx.fill();
      if (m !== 'top') {
        for (const [lx, ly] of [[526, 488], [554, 488], [526, 496], [554, 496]]) {
          drawPrism(lx, ly, 2, 2, 0, 6.8, '#78350f', '#78350f', '#451a03', null, 0);
        }
      }
      const ct = proj3(540, 492, m === 'top' ? 0 : 7.2, m);
      ctx.fillStyle = th.light ? 'rgba(219,234,254,0.72)' : 'rgba(148,163,184,0.28)'; ctx.strokeStyle = th.light ? '#92400e' : '#b45309'; ctx.lineWidth = 1.0;
      ctx.beginPath(); ctx.ellipse(ct.px, ct.py, 24, m === 'top' ? 11 : 8, 0, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      drawPolyRect(532, 489, 10, 6, '#f8fafc', '#94a3b8', 0.4, m === 'top' ? 0 : 7.8); // Magazine/tray
      ctx.fillStyle = '#fef3c7'; ctx.strokeStyle = '#92400e'; ctx.lineWidth = 0.45;
      ctx.beginPath(); ctx.arc(ct.px + 10, ct.py - 1, 1.8, 0, Math.PI * 2); ctx.fill(); ctx.stroke();

      // 3D Modern Office Pantry / Café — L-counter, recessed cabinets, espresso bar, French fridge, induction cooktop, water bar, recycling trio & café bistro
      const drawPantry3D = () => {
        const isLight = th.light;
        const mainsOn = S.scenario !== 'outage';
        const cntTop = isLight ? '#f8fafc' : '#475569';
        const cntEdge = isLight ? '#e2e8f0' : '#334155';
        const cabFront = isLight ? '#6b7d75' : '#2f3d38';   // Modern matte sage-slate cabinetry
        const cabSide = isLight ? '#55665f' : '#222d29';
        const toeKick = isLight ? '#334155' : '#0f172a';
        const oakCol = isLight ? '#d4a373' : '#6c4d35';
        const oakSide = isLight ? '#b08256' : '#4f3724';
        const metalCol = isLight ? '#cbd5e1' : '#64748b';
        const metalDark = isLight ? '#94a3b8' : '#334155';
        const northBehind = proj(792, 412, m).py < proj(792, 444, m).py;
        const eastBehind = proj(858, 500, m).py < proj(826, 500, m).py;

        // Grounded soft contact shadows under cabinetry, fridge, bistro & bins
        drawPolyRect(746, 434, 88, 6, isLight ? 'rgba(15,23,42,0.10)' : 'rgba(0,0,0,0.34)', null);
        drawPolyRect(830, 440, 8, 128, isLight ? 'rgba(15,23,42,0.10)' : 'rgba(0,0,0,0.34)', null);
        // Anti-fatigue dark charcoal runner mats in front of sink/espresso & cooktop
        drawPolyRect(758, 438, 66, 11, isLight ? 'rgba(51,65,85,0.22)' : 'rgba(15,23,42,0.55)', isLight ? 'rgba(51,65,85,0.32)' : 'rgba(148,163,184,0.16)', 0.5);
        drawPolyRect(822, 456, 11, 70, isLight ? 'rgba(51,65,85,0.22)' : 'rgba(15,23,42,0.55)', isLight ? 'rgba(51,65,85,0.32)' : 'rgba(148,163,184,0.16)', 0.5);

        // 1) North Counter Run (746..834, 408..434) — recessed toe-kick, sage cabinets, brass pulls, quartz slab
        drawPrism(747, 409, 86, 22, 0, 2.2, toeKick, toeKick, toeKick, null, 0);
        drawPrism(746, 408, 88, 25, 2.2, 11.2, cabFront, cabFront, cabSide, th.zoneStroke, 0.55);
        drawPrism(745, 407, 90, 27, 13.4, 2.0, cntTop, cntEdge, metalDark, th.zoneStroke, 0.6);
        if (m !== 'top') {
          // Cabinet door seams + brushed brass bar handles along south face
          ctx.strokeStyle = isLight ? 'rgba(15,23,42,0.30)' : 'rgba(0,0,0,0.55)'; ctx.lineWidth = 0.65;
          for (let cx0 = 768; cx0 <= 812; cx0 += 22) {
            const s0 = proj3(cx0, 433.2, 2.6, m), s1 = proj3(cx0, 433.2, 12.8, m);
            ctx.beginPath(); ctx.moveTo(s0.px, s0.py); ctx.lineTo(s1.px, s1.py); ctx.stroke();
          }
          ctx.strokeStyle = '#d4af37'; ctx.lineWidth = 1.05;
          for (const hx of [764, 772, 786, 794, 808, 816]) {
            const h0 = proj3(hx, 433.3, 10.6, m), h1 = proj3(hx, 433.3, 12.0, m);
            ctx.beginPath(); ctx.moveTo(h0.px, h0.py); ctx.lineTo(h1.px, h1.py); ctx.stroke();
          }
        }
        // Subtle dish-drying rack + green soap bottle beside sink
        drawPrism(748, 412, 11, 15, 15.4, 1.4, '#e2e8f0', '#cbd5e1', '#94a3b8', th.zoneStroke, 0.35);
        drawPrism(750, 414, 3, 11, 16.8, 3.2, '#f8fafc', '#cbd5e1', '#94a3b8', null, 0);
        // Undermount double-bowl stainless sink + curved chrome gooseneck faucet
        drawPolyRect(763, 412, 22, 16, isLight ? '#bae6fd' : '#0c4a6e', '#64748b', 0.65, m === 'top' ? 0 : 15.5);
        drawPolyRect(773.6, 412.5, 1.2, 15, '#64748b', null, 0, m === 'top' ? 0 : 15.55); // Center divider
        if (m !== 'top') {
          const fBase = proj3(774, 411.5, 15.5, m), fTop = proj3(774, 411.5, 22.5, m), fTip = proj3(774, 416.8, 20.6, m);
          ctx.strokeStyle = '#cbd5e1'; ctx.lineWidth = 1.6;
          ctx.beginPath(); ctx.moveTo(fBase.px, fBase.py); ctx.lineTo(fTop.px, fTop.py); ctx.quadraticCurveTo(proj3(774, 414.5, 24.4, m).px, proj3(774, 414.5, 24.4, m).py, fTip.px, fTip.py); ctx.stroke();
          const soap = proj3(787, 412.5, 17.6, m);
          ctx.fillStyle = '#10b981'; ctx.beginPath(); ctx.arc(soap.px, soap.py, 1.6, 0, Math.PI * 2); ctx.fill();
        }
        // Pro Barista Espresso Machine + cup-warmer mugs + burr grinder + takeaway cups
        drawPrism(794, 411, 18, 13, 15.4, 9.2, '#334155', '#1e293b', '#0f172a', th.zoneStroke, 0.5);
        drawPrism(794, 421.5, 18, 4, 15.4, 1.8, '#94a3b8', '#64748b', '#475569', null, 0); // Drip tray
        if (m !== 'top') {
          // Espresso power LED (off during grid outage) + tiny white porcelain mugs on top warmer
          if (mainsOn) {
            const eLed = proj3(809.5, 424.2, 22.2, m);
            ctx.fillStyle = '#22c55e'; ctx.beginPath(); ctx.arc(eLed.px, eLed.py, 1.1, 0, Math.PI * 2); ctx.fill();
          }
          for (const mx of [798, 803, 808]) {
            const mc = proj3(mx, 416, 25.5, m);
            ctx.fillStyle = '#f8fafc'; ctx.strokeStyle = '#64748b'; ctx.lineWidth = 0.4;
            ctx.beginPath(); ctx.arc(mc.px, mc.py, 1.35, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
          }
        }
        drawPrism(816, 412, 7.5, 7.5, 15.4, 7.8, '#475569', '#334155', '#1e293b', th.zoneStroke, 0.4); // Burr grinder
        drawPrism(825, 414, 5.5, 5.5, 15.4, 5.5, '#f8fafc', '#e2e8f0', '#cbd5e1', '#94a3b8', 0.35); // Cup stack

        // 2) Dedicated Flush French-Door Refrigerator Alcove (838..864, 408..434) — ZERO counter overlap!
        drawPolyRect(838, 434, 26, 6, isLight ? 'rgba(15,23,42,0.12)' : 'rgba(0,0,0,0.4)', null);
        drawPrism(838, 408, 26, 26, 0, 33, isLight ? '#d6dce5' : '#64748b', isLight ? '#e8edf3' : '#475569', isLight ? '#9aa6b8' : '#334155', th.zoneStroke, 0.65);
        if (m !== 'top') {
          // Freezer horizontal seam, French-door split, vertical chrome handles, water/ice dispenser + magnets
          const fz0 = proj3(838, 434.2, 11.5, m), fz1 = proj3(864, 434.2, 11.5, m);
          ctx.strokeStyle = '#475569'; ctx.lineWidth = 0.85;
          ctx.beginPath(); ctx.moveTo(fz0.px, fz0.py); ctx.lineTo(fz1.px, fz1.py); ctx.stroke();
          const sp0 = proj3(851, 434.2, 11.5, m), sp1 = proj3(851, 434.2, 32.5, m);
          ctx.beginPath(); ctx.moveTo(sp0.px, sp0.py); ctx.lineTo(sp1.px, sp1.py); ctx.stroke();
          ctx.strokeStyle = '#f8fafc'; ctx.lineWidth = 1.1;
          for (const hx of [848.8, 853.2]) {
            const dh0 = proj3(hx, 434.3, 15, m), dh1 = proj3(hx, 434.3, 27, m);
            ctx.beginPath(); ctx.moveTo(dh0.px, dh0.py); ctx.lineTo(dh1.px, dh1.py); ctx.stroke();
          }
          // Water/ice dispenser recess + cool LED (off during grid outage)
          drawPoly([proj3(841, 434.2, 16, m), proj3(846, 434.2, 16, m), proj3(846, 434.2, 23, m), proj3(841, 434.2, 23, m)], '#0f172a', '#64748b', 0.4);
          if (mainsOn) {
            const iceLed = proj3(843.5, 434.3, 22, m);
            ctx.fillStyle = '#38bdf8'; ctx.beginPath(); ctx.arc(iceLed.px, iceLed.py, 0.9, 0, Math.PI * 2); ctx.fill();
          }
          // Tiny sticky notes on right fridge door
          drawPoly([proj3(855, 434.3, 24, m), proj3(858, 434.3, 24, m), proj3(858, 434.3, 27, m), proj3(855, 434.3, 27, m)], '#fde047', null, 0);
          drawPoly([proj3(859, 434.3, 22, m), proj3(861.5, 434.3, 22, m), proj3(861.5, 434.3, 24.5, m), proj3(859, 434.3, 24.5, m)], '#67e8f9', null, 0);
        }

        // 3) East Counter Run (836..864, 438..568) + depth-sorted pantry people standing at counter/appliance spots
        const pantryPeople = people.filter(p => p.kind === 'pantry' && !p.walking && !(p.state === 'entering' && p.delayFrames > 0));
        const northP = pantryPeople.filter(p => !p.seated && p.y < 485);
        const eastP = pantryPeople.filter(p => !p.seated && p.y >= 485);
        const stoolP = pantryPeople.filter(p => p.seated);
        const eastBehindCounter = proj(850, 502, m).py < proj(818, 500, m).py;

        const drawNorthPantryPeople = () => { northP.forEach(p => { drawPerson(p); renderedPeople.add(p); }); };
        const drawEastPantryPeople = () => { eastP.forEach(p => { drawPerson(p); renderedPeople.add(p); }); };
        // If North counter is closer to camera than person at (786,462), draw person BEFORE East/North occlusion check
        if (!northBehind) drawNorthPantryPeople();
        // If East counter is further than person at (818,510), draw counter first then person; otherwise person first then counter!
        if (!eastBehindCounter) drawEastPantryPeople();

        drawPrism(839, 439, 24, 128, 0, 2.2, toeKick, toeKick, toeKick, null, 0);
        drawPrism(837, 438, 27, 130, 2.2, 11.2, cabFront, cabFront, cabSide, th.zoneStroke, 0.55);
        drawPrism(836, 437, 29, 132, 13.4, 2.0, cntTop, cntEdge, metalDark, th.zoneStroke, 0.6);
        if (m !== 'top') {
          ctx.strokeStyle = isLight ? 'rgba(15,23,42,0.28)' : 'rgba(0,0,0,0.5)'; ctx.lineWidth = 0.6;
          for (let cy0 = 460; cy0 <= 548; cy0 += 22) {
            const s0 = proj3(836.8, cy0, 2.6, m), s1 = proj3(836.8, cy0, 12.8, m);
            ctx.beginPath(); ctx.moveTo(s0.px, s0.py); ctx.lineTo(s1.px, s1.py); ctx.stroke();
          }
          ctx.strokeStyle = '#d4af37'; ctx.lineWidth = 1.0;
          for (let hy = 452; hy <= 558; hy += 22) {
            const h0 = proj3(836.6, hy, 10.6, m), h1 = proj3(836.6, hy, 12.0, m);
            ctx.beginPath(); ctx.moveTo(h0.px, h0.py); ctx.lineTo(h1.px, h1.py); ctx.stroke();
          }
        }
        // Dual-zone black glass induction cooktop + dark glass rings (cool blue active indicator; red only on smoke alarm)
        drawPolyRect(840, 452, 20, 28, '#0f172a', '#475569', 0.6, m === 'top' ? 0 : 15.5);
        const burnerAlert = !!(S.faults && S.faults.smoke);
        const burnerActive = mainsOn && eastP.length > 0;
        for (const [bx, by] of [[847, 460], [853, 472]]) {
          const bp = proj3(bx, by, m === 'top' ? 0 : 15.6, m);
          ctx.strokeStyle = burnerAlert ? '#ef4444' : (burnerActive ? 'rgba(56,189,248,0.65)' : 'rgba(100,116,139,0.28)'); ctx.lineWidth = 1.1;
          ctx.beginPath(); ctx.ellipse(bp.px, bp.py, 4.2, m === 'top' ? 4.2 : 2.3, 0, 0, Math.PI * 2); ctx.stroke();
        }
        // Soft rising smoke plume over Zone D pantry during active MQ-2 smoke alert
        if (burnerAlert) {
          ctx.save();
          for (let i = 0; i < 6; i++) {
            const life = ((frame * 0.015 + i / 6) % 1);
            const sp = proj3(846 + Math.sin(life * 5 + i) * 10 - life * 16, 466 - life * 8, m === 'top' ? 0 : 16 + life * 34, m);
            const sr = 5 + life * 14;
            const sa = (1 - life) * 0.36;
            ctx.fillStyle = `rgba(148,163,184,${sa.toFixed(3)})`;
            ctx.beginPath(); ctx.arc(sp.px, sp.py, sr, 0, Math.PI * 2); ctx.fill();
          }
          ctx.restore();
        }
        // Stainless toaster & matte electric kettle
        drawPrism(843, 486, 11, 9, 15.4, 5.8, '#e2e8f0', '#cbd5e1', '#94a3b8', th.zoneStroke, 0.35);
        drawPrism(845, 498, 7, 7, 15.4, 7.2, '#f1f5f9', '#cbd5e1', '#64748b', th.zoneStroke, 0.35);
        // Countertop stainless microwave with glass window & green LED timer (off during outage)
        drawPrism(840, 509, 20, 22, 15.4, 9.5, metalCol, metalDark, '#475569', th.zoneStroke, 0.45);
        if (m !== 'top') {
          drawPoly([proj3(839.8, 512, 17, m), proj3(839.8, 524, 17, m), proj3(839.8, 524, 23, m), proj3(839.8, 512, 23, m)], '#0f172a', '#64748b', 0.4);
          if (mainsOn) {
            const mwClk = proj3(839.8, 527.5, 22, m);
            ctx.fillStyle = '#4ade80'; ctx.beginPath(); ctx.arc(mwClk.px, mwClk.py, 0.9, 0, Math.PI * 2); ctx.fill();
          }
        }
        // Filtered chilled/sparkling water dispenser + fruit bowl with apples/oranges
        drawPrism(842, 536, 16, 13, 15.4, 10.5, '#f8fafc', '#e2e8f0', '#cbd5e1', th.zoneStroke, 0.4);
        if (m !== 'top' && mainsOn) {
          const wLed = proj3(841.8, 542.5, 22.8, m);
          ctx.fillStyle = '#38bdf8'; ctx.beginPath(); ctx.arc(wLed.px, wLed.py, 1.0, 0, Math.PI * 2); ctx.fill();
        }
        const fb = proj3(848, 559, m === 'top' ? 0 : 16.5, m);
        ctx.fillStyle = isLight ? '#d6d3d1' : '#57534e'; ctx.strokeStyle = th.zoneStroke; ctx.lineWidth = 0.45;
        ctx.beginPath(); ctx.ellipse(fb.px, fb.py, 6.2, m === 'top' ? 6.2 : 3.6, 0, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        const fruits = [['#ef4444', -2.2, -0.8], ['#f97316', 1.8, -0.6], ['#84cc16', -0.2, 1.0], ['#facc15', 2.4, 1.0]];
        for (const [fc, fx, fy] of fruits) {
          ctx.fillStyle = fc; ctx.beginPath(); ctx.arc(fb.px + fx, fb.py + fy - (m === 'top' ? 0 : 1.0), 1.6, 0, Math.PI * 2); ctx.fill();
        }

        // 4) Recessed backsplash + grounded wall-mounted warm-oak upper cabinets with under-cabinet LED glow (only on back-facing walls!)
        if (m !== 'top' && northBehind) {
          drawWallSeg(746, 407.5, 834, 407.5, 15.4, 7.6, isLight ? '#e8efe9' : '#26332d', '#94a3b8', 0.45);
        }
        if (m !== 'top' && eastBehind) {
          // Backing tile panel rising cleanly to top of upper cabinets so cabinets are physically mounted, never floating
          drawWallSeg(864.5, 438, 864.5, 568, 15.4, 16.6, isLight ? '#e8efe9' : '#26332d', '#94a3b8', 0.5);
          // Warm-oak upper cabinets mounted flush to east tile wall (z = 21.5..31)
          drawPrism(851, 456, 13.5, 98, 21.5, 9.5, oakCol, oakCol, oakSide, th.zoneStroke, 0.45);
          if (zoneDLightOn) {
            const uA = proj3(851, 460, 21.3, m), uB = proj3(851, 550, 21.3, m);
            ctx.strokeStyle = 'rgba(253,224,71,0.75)'; ctx.lineWidth = 1.6;
            ctx.beginPath(); ctx.moveTo(uA.px, uA.py); ctx.lineTo(uB.px, uB.py); ctx.stroke();
          }
        }
        // Finish depth-sorted pantry people who stand closer to the camera than the counter
        if (northBehind) drawNorthPantryPeople();
        if (eastBehindCounter) drawEastPantryPeople();

        // 5) 3-Bin Built-in Recycling / Compost / Landfill Sorting Station inside oak surround
        drawPrism(746, 552, 34, 15, 0, 10.5, oakCol, oakCol, oakSide, th.zoneStroke, 0.45);
        drawPrism(748.5, 554.5, 8.5, 10, 10.5, 0.8, '#2563eb', '#1d4ed8', '#1e40af', null, 0); // Recycle (blue)
        drawPrism(758.8, 554.5, 8.5, 10, 10.5, 0.8, '#16a34a', '#15803d', '#166534', null, 0); // Compost (green)
        drawPrism(769.1, 554.5, 8.5, 10, 10.5, 0.8, '#334155', '#1e293b', '#0f172a', null, 0); // Landfill (slate)

        // 6) Café Bistro Round Oak Table + Pedestal + 3 Modern Bar Stools (leaves 786,462 & 818,510 clear!)
        const tx = 781, ty = 502;
        const tblShadow = proj(tx + 3, ty + 3, m);
        ctx.fillStyle = isLight ? 'rgba(15,23,42,0.12)' : 'rgba(0,0,0,0.36)';
        ctx.beginPath(); ctx.ellipse(tblShadow.px, tblShadow.py, 17.5, m === 'top' ? 17.5 : 10, 0, 0, Math.PI * 2); ctx.fill();
        if (m !== 'top') {
          const footP = proj(tx, ty, m);
          ctx.fillStyle = '#1e293b'; ctx.beginPath(); ctx.ellipse(footP.px, footP.py, 8.5, 4.2, 0, 0, Math.PI * 2); ctx.fill();
          drawPrism(tx - 1.5, ty - 1.5, 3, 3, 0, 12.2, '#475569', '#334155', '#1e293b', null, 0);
        }
        // Stools placed neatly north, south, west (east side kept open for standing occupant at 818,510)
        for (const [sx, sy] of [[781, 479], [781, 524], [757, 502]]) {
          const stP = proj(sx, sy, m);
          ctx.fillStyle = isLight ? 'rgba(15,23,42,0.10)' : 'rgba(0,0,0,0.30)';
          ctx.beginPath(); ctx.ellipse(stP.px + 1, stP.py + 1.5, 5.2, m === 'top' ? 5.2 : 2.8, 0, 0, Math.PI * 2); ctx.fill();
          if (m !== 'top') drawPrism(sx - 1, sy - 1, 2, 2, 0, 7.6, '#64748b', '#475569', '#334155', null, 0);
          const seatTop = proj3(sx, sy, m === 'top' ? 0 : 8.2, m);
          ctx.fillStyle = isLight ? '#334155' : '#475569'; ctx.strokeStyle = oakSide; ctx.lineWidth = 0.8;
          ctx.beginPath(); ctx.ellipse(seatTop.px, seatTop.py, 5.2, m === 'top' ? 5.2 : 3.0, 0, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        }
        // Depth-sort seated café bistro stool guests around the round oak table
        const drawStoolP = (arr) => arr.forEach(p => { drawPerson(p); renderedPeople.add(p); });
        const stoolBack = stoolP.filter(p => proj(p.x, p.y, m).py < proj(tx, ty, m).py);
        const stoolFront = stoolP.filter(p => proj(p.x, p.y, m).py >= proj(tx, ty, m).py);
        drawStoolP(stoolBack);
        // Beveled round oak tabletop + vase sprig + 2 latte mugs + napkin holder
        const tblBase = proj3(tx, ty, m === 'top' ? 0 : 11.4, m);
        const tblTop = proj3(tx, ty, m === 'top' ? 0 : 13.4, m);
        const rxT = 16.5, ryT = m === 'top' ? 16.5 : 9.4;
        if (m !== 'top') {
          ctx.fillStyle = oakSide; ctx.beginPath(); ctx.ellipse(tblBase.px, tblBase.py, rxT, ryT, 0, 0, Math.PI * 2); ctx.fill();
        }
        ctx.fillStyle = oakCol; ctx.strokeStyle = isLight ? 'rgba(120,76,34,0.45)' : 'rgba(217,119,6,0.28)'; ctx.lineWidth = 0.85;
        ctx.beginPath(); ctx.ellipse(tblTop.px, tblTop.py, rxT, ryT, 0, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        // Table center mini vase + green leaf sprig + 2 coffee cups
        ctx.fillStyle = '#f8fafc'; ctx.strokeStyle = '#94a3b8'; ctx.lineWidth = 0.4;
        ctx.beginPath(); ctx.arc(tblTop.px, tblTop.py - (m === 'top' ? 0 : 1.5), 2.1, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        ctx.fillStyle = '#22c55e'; ctx.beginPath(); ctx.arc(tblTop.px - 1, tblTop.py - (m === 'top' ? 1.5 : 3.8), 1.6, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = '#fef3c7'; ctx.strokeStyle = '#92400e'; ctx.lineWidth = 0.4;
        ctx.beginPath(); ctx.arc(tblTop.px - 7, tblTop.py + 1.5, 1.5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        ctx.beginPath(); ctx.arc(tblTop.px + 7.5, tblTop.py - 1.5, 1.5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        drawStoolP(stoolFront);

        // Warm café pendant glow pool over bistro table ONLY when Zone D lights are actually ON
        if (m !== 'top' && zoneDLightOn) {
          const pGlow = ctx.createRadialGradient(tblTop.px, tblTop.py, 2, tblTop.px, tblTop.py, 32);
          pGlow.addColorStop(0, 'rgba(253,224,71,0.16)'); pGlow.addColorStop(1, 'rgba(253,224,71,0)');
          ctx.fillStyle = pGlow; ctx.beginPath(); ctx.ellipse(tblTop.px, tblTop.py, 32, 18, 0, 0, Math.PI * 2); ctx.fill();
        }
      };
      drawPantry3D();

      // Zone E — Raised perforated steel access floor grid + cold-aisle grill strips + beveled HVAC split + MDP + UPS + Dual 42U Racks
      ctx.save();
      ctx.strokeStyle = th.light ? 'rgba(71,85,105,0.18)' : 'rgba(148,163,184,0.12)';
      ctx.lineWidth = 0.55;
      for (let fx = 762; fx < 870; fx += 18) {
        const a = proj(fx, 100, m), b = proj(fx, 355, m);
        ctx.beginPath(); ctx.moveTo(a.px, a.py); ctx.lineTo(b.px, b.py); ctx.stroke();
      }
      for (let fy = 118; fy < 355; fy += 18) {
        const a = proj(744, fy, m), b = proj(870, fy, m);
        ctx.beginPath(); ctx.moveTo(a.px, a.py); ctx.lineTo(b.px, b.py); ctx.stroke();
      }
      ctx.restore();
      // Cold-aisle perforated vent strips in front of server racks
      drawPolyRect(792, 214, 62, 10, th.light ? 'rgba(14,165,233,0.22)' : 'rgba(56,189,248,0.18)', '#38bdf8', 0.45);
      drawPrism(784, 104, 58, 10, 20, 9.5, th.light ? '#f8fafc' : '#cbd5e1', th.light ? '#bae6fd' : '#64748b', th.light ? '#7dd3fc' : '#475569', th.mrStroke, 0.7);
      drawPrism(747, 194, 15, 98, 4, 26, th.light ? '#cbd5e1' : '#334155', th.light ? '#94a3b8' : '#1e293b', th.light ? '#64748b' : '#0f172a', th.zoneStroke, 0.75);
      // MDP breaker warning accent bar
      if (m !== 'top') {
        const mA = proj3(762.5, 210, 18, m), mB = proj3(762.5, 276, 18, m);
        ctx.strokeStyle = '#f59e0b'; ctx.lineWidth = 1.8;
        ctx.beginPath(); ctx.moveTo(mA.px, mA.py); ctx.lineTo(mB.px, mB.py); ctx.stroke();
      }
      drawPrism(816, 266, 28, 28, 0, 22, th.light ? '#334155' : '#1e293b', '#1e293b', '#0f172a', th.rackBorder, 0.75);
      if (m !== 'top') {
        const uA = proj3(818, 294.2, 16, m), uB = proj3(840, 294.2, 16, m);
        ctx.strokeStyle = '#22c55e'; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.moveTo(uA.px, uA.py); ctx.lineTo(uB.px, uB.py); ctx.stroke();
      }
      // Server room CO2 fire extinguisher right beside security door
      drawPrism(756, 336, 5.5, 5.5, 0, 11, '#ef4444', '#dc2626', '#991b1b', null, 0);
      // Overhead cable ladder bridging dual racks
      if (m !== 'top') {
        const clA = proj3(805, 196, 35.5, m), clB = proj3(838, 196, 35.5, m);
        ctx.strokeStyle = '#64748b'; ctx.lineWidth = 2.2;
        ctx.beginPath(); ctx.moveTo(clA.px, clA.py); ctx.lineTo(clB.px, clB.py); ctx.stroke();
      }

      const srvCrit = ZONES.E.temp > S.thresholds.srvTemp;
      const overheatBlink = srvCrit && Math.floor(frame / 15) % 2 === 0;
      const drawRack3D = (rx, ry) => {
        if (m === 'top') {
          drawPrism(rx - 11, ry - 12, 22, 24, 0, 0, th.rackBg, th.rackBg, th.rackBg, th.rackBorder, 0.8);
          return;
        }
        drawPolyRect(rx - 10, ry - 10, 24, 26, th.light ? 'rgba(15,23,42,0.14)' : 'rgba(0,0,0,0.42)', null);
        drawPrism(rx - 11, ry - 12, 22, 24, 0, 34, th.light ? '#334155' : '#1e293b', '#1e293b', '#0b0f17', th.rackBorder, 0.75);
        // LED blade rows rendered on the rack's 3D front face
        for (let i = 0; i < 5; i++) {
          const zLed = 6 + i * 5.2;
          const lA = proj3(rx - 8, ry + 12.2, zLed, m);
          const lB = proj3(rx + 8, ry + 12.2, zLed, m);
          ctx.strokeStyle = srvCrit ? (overheatBlink ? '#ef4444' : '#f59e0b') : (i < 4 ? '#22c55e' : '#3b82f6');
          ctx.lineWidth = 2.6;
          ctx.beginPath(); ctx.moveTo(lA.px, lA.py); ctx.lineTo(lB.px, lB.py); ctx.stroke();
        }
      };
      drawRack3D(805, 196);
      drawRack3D(838, 196);
      const srvWarn = !srvCrit && ZONES.E.temp > S.thresholds.srvTemp - 2.0;
      const swp = proj3(822, 166, m === 'top' ? 0 : 40, m);
      ctx.fillStyle = srvCrit ? 'rgba(239,68,68,0.28)' : (srvWarn ? 'rgba(217,119,6,0.18)' : 'rgba(34,197,94,0.16)');
      ctx.strokeStyle = srvCrit ? 'rgba(239,68,68,0.85)' : (srvWarn ? 'rgba(217,119,6,0.6)' : 'rgba(22,163,74,0.6)'); ctx.lineWidth = 0.8;
      const tr = 10 + Math.sin(frame * 0.08) * 1.5;
      ctx.beginPath(); ctx.arc(swp.px, swp.py, tr, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      ctx.fillStyle = srvCrit ? th.pinAlert : (srvWarn ? th.pinWarn : (th.light ? '#15803d' : '#4ade80'));
      ctx.font = '600 6.5px Inter'; ctx.textAlign = 'center';
      ctx.fillText(srvCrit ? 'CRIT' : (srvWarn ? 'WARM' : 'OK'), swp.px, swp.py + 2);

      // Live architectural doors (open automatically when a person physically crosses that doorway)
      const secDoors = S.security ? S.security.doors : null;
      const nearDoor = (dx, dy, rx = 24, ry = 22) => people.some(p =>
        (p.state === 'entering' || p.state === 'leaving' || p.state === 'transferring') &&
        p.delayFrames <= 0 && Math.abs(p.x - dx) < rx && Math.abs(p.y - dy) < ry
      );
      const lobbyActive = people.some(p => (p.state === 'entering' || p.state === 'leaving') && p.delayFrames <= 0 && p.x > 330 && p.x < 440 && p.y > 495);
      const mainOpen = (secDoors && secDoors.main.contact === 'OPEN') || lobbyActive;
      const mainLock = !lobbyActive && secDoors ? secDoors.main.lockState === 'LOCKED' : false;
      const cOpen = nearDoor(265, 400);
      const mr1Open = ZONES.B.door1 === 'OPEN' || nearDoor(520, 355);
      const mr2Open = ZONES.B.door2 === 'OPEN' || nearDoor(670, 355);
      const srvCrossing = nearDoor(803, 355);
      const srvOpen = (secDoors && secDoors.server.contact === 'OPEN') || srvCrossing;
      const srvLock = !srvCrossing && secDoors ? secDoors.server.lockState === 'LOCKED' : false;
      // Open-plan corridor thresholds (no floating green door leaf sticking out when nobody is walking through)
      drawPolyRect(346, 367, 44, 6, th.slabFill, null);
      drawPolyRect(496, 397, 48, 6, th.slabFill, null);
      // Floor 3 building core: Elevator shaft (west), Lift Lobby apron (center), Restrooms / WC (east)
      const coreFill = th.light ? '#cbd5e1' : '#1f2937';
      const coreSide = th.light ? '#94a3b8' : '#111827';
      const coreEdge = th.light ? '#64748b' : '#0b0f17';
      drawPrism(270, 594, 74, 24, -6, 14, th.light ? '#e2e8f0' : '#263041', coreSide, coreEdge, th.slabStroke, 0.65);
      drawPolyRect(280, 594, 22, 4, '#64748b', '#334155', 0.5, m === 'top' ? 0 : 1.0);
      drawPolyRect(310, 594, 22, 4, '#64748b', '#334155', 0.5, m === 'top' ? 0 : 1.0);
      const elTag = proj3(307, 607, m === 'top' ? 0 : 8.4, m);
      ctx.fillStyle = th.light ? '#334155' : '#cbd5e1'; ctx.font = '700 4.6px JetBrains Mono'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText('ELEV', elTag.px, elTag.py);
      drawPrism(344, 594, 80, 24, -6, 6, coreFill, coreSide, coreEdge, th.slabStroke, 0.7);
      const elevLbl = proj3(384, 608, m === 'top' ? 0 : 0.4, m);
      ctx.fillStyle = th.light ? '#334155' : '#94a3b8'; ctx.font = '700 4.5px JetBrains Mono'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText('LIFT LOBBY · FL 3', elevLbl.px, elevLbl.py);
      drawPrism(424, 594, 72, 24, -6, 14, th.light ? '#e0f2fe' : '#1e2f3d', coreSide, coreEdge, th.slabStroke, 0.65);
      const wcTag = proj3(460, 607, m === 'top' ? 0 : 8.4, m);
      ctx.fillStyle = th.light ? '#0f172a' : '#cbd5e1'; ctx.font = '700 4.6px JetBrains Mono'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText('WC', wcTag.px, wcTag.py);
      drawDoor(356, 583, 56, 1, mainOpen, mainLock, true); // Front ENTRY double glass doors (fire-code outward swing)
      drawDoor(246, 400, 38, 1, cOpen, false);              // Zone C Focus door
      drawDoor(502, 355, 36, -1, mr1Open, false);           // MR1 door
      drawDoor(652, 355, 36, -1, mr2Open, false);           // MR2 door
      drawDoor(784, 355, 38, -1, srvOpen, srvLock);         // Server Room security door
      // Secondary East Corridor FIRE EXIT stairwell door (opens automatically on smoke evacuation)
      const feExitDoor = proj3(870, 385, m === 'top' ? 0 : 9, m);
      ctx.fillStyle = S.faults.smoke ? '#dc2626' : '#b91c1c';
      ctx.fillRect(feExitDoor.px - 2.5, feExitDoor.py - 8, 5, 16);
      // Dual-sided lobby doorway board (green ENTRY front, red EXIT back; split in top-down) + red FIRE EXIT sign — always above door geometry
      const exP = proj3(384, 583, m === 'top' ? 0 : 21, m);
      if (m === 'top') {
        ctx.fillStyle = '#15803d'; ctx.beginPath(); ctx.roundRect(exP.px - 22, exP.py - 4.4, 22, 8.6, [1.8, 0, 0, 1.8]); ctx.fill();
        ctx.fillStyle = '#dc2626'; ctx.beginPath(); ctx.roundRect(exP.px, exP.py - 4.4, 22, 8.6, [0, 1.8, 1.8, 0]); ctx.fill();
        ctx.fillStyle = '#ffffff'; ctx.font = '700 4.6px JetBrains Mono'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText('ENTRY', exP.px - 11, exP.py);
        ctx.fillText('EXIT', exP.px + 11, exP.py);
      } else {
        const lobbyOutsideFront = proj(384, 594, m).py >= proj(384, 572, m).py;
        const boardCol = lobbyOutsideFront ? '#15803d' : '#dc2626';
        const boardTxt = lobbyOutsideFront ? 'ENTRY' : 'EXIT';
        ctx.fillStyle = boardCol; ctx.beginPath(); ctx.roundRect(exP.px - 13, exP.py - 4.4, 26, 8.6, 1.8); ctx.fill();
        ctx.fillStyle = '#ffffff'; ctx.font = '700 4.8px JetBrains Mono'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(boardTxt, exP.px, exP.py);
      }
      const feP = proj3(872, 385, m === 'top' ? 0 : 21, m);
      ctx.fillStyle = '#dc2626'; ctx.beginPath(); ctx.roundRect(feP.px - 17, feP.py - 4.4, 34, 8.6, 1.8); ctx.fill();
      ctx.fillStyle = '#ffffff'; ctx.font = '700 4.8px JetBrains Mono'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText('FIRE EXIT', feP.px, feP.py);

      for (let i = 0; i < PLANTS.length; i++) {
        drawPlant3D(PLANTS[i][0], PLANTS[i][1], m, th);
      }

      for (let i = 0; i < CEILING_LIGHTS.length; i++) {
        const l = CEILING_LIGHTS[i];
        const z = ZONES[l.z];
        const intensity = l.corridor ? (S.scenario === 'outage' ? 0.14 : (S.scenario === 'night' && ZONES.A.occ === 0 && ZONES.B.occ === 0 ? 0.18 : 0.75)) : zoneLightIntensity(z);
        drawLight(l.x, l.y, intensity > 0, intensity, l.corridor ? 46 : 58);
      }

      drawWifi(250, 180, ZONES.A.rssi);
      drawWifi(620, 180, ZONES.B.rssi);
      drawWifi(170, 450, ZONES.C.rssi);
      drawWifi(640, 450, ZONES.D.rssi);
      drawWifi(800, 180, ZONES.E.rssi);

      ctx.font = '600 8.5px JetBrains Mono'; ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
      for (let i = 0; i < ZONE_LABELS.length; i++) {
        const [zid, x, y, lbl] = ZONE_LABELS[i];
        const p = proj(x, y, m);
        const tw = Math.ceil(ctx.measureText(lbl).width) + 8;
        ctx.fillStyle = th.light ? 'rgba(255,255,255,0.78)' : 'rgba(13,15,18,0.72)';
        ctx.beginPath(); ctx.roundRect(p.px - 4, p.py - 9, tw, 13, 3); ctx.fill();
        ctx.fillStyle = zid === 'E' && (ZONES.E.temp > S.thresholds.srvTemp || S.faults.hvacFail) ? th.zoneLabelAlert : th.zoneLabel;
        ctx.fillText(lbl, p.px, p.py);
      }

      tickAC(); drawAC();
      tickPkts(); drawPkts();

      // Remaining occupants (lounge, pantry, server room tech, walkers) drawn depth-sorted BEFORE sensor overlay pins
      const remainingPeople = people
        .filter(p => !renderedPeople.has(p) && !(p.state === 'entering' && p.delayFrames > 0))
        .sort((a, b) => proj(a.x, a.y, m).py - proj(b.x, b.y, m).py);
      for (let i = 0; i < remainingPeople.length; i++) drawPerson(remainingPeople[i]);

      // Sensor overlay pins drawn cleanly on top so pins & readings remain clickable and unoccluded
      renderedSensors.length = 0;
      const pinColor = { nominal: th.pinNominal, active: th.pinActive, warn: th.pinWarn, alert: th.pinAlert };
      for (let i = 0; i < SENSOR_REGISTRY.length; i++) {
        const srSpec = SENSOR_REGISTRY[i];
        const st = sensorStates[srSpec.id];
        const status = st ? st.status : 'ONLINE';
        const stateKey = st && st.pinState ? st.pinState : srSpec.stateOf(srSpec.readTarget(S, ZONES), S, ZONES);
        const lastFormatted = st && st.rawValue !== null ? st.formatted : '—';
        let valText;
        if (status === 'OFFLINE') {
          valText = 'OFFLINE';
        } else if (status === 'STALE' && st && st.rawValue !== null) {
          valText = st.formatted + '!';
        } else if (st && st.formatted && st.rawValue !== null) {
          valText = st.formatted;
        } else {
          valText = srSpec.formatVal(srSpec.readTarget(S, ZONES));
        }
        const col = pinColor[stateKey] || th.pinNominal;
        drawSensor(srSpec.x, srSpec.y, srSpec.icon, valText, col, srSpec, status, { lastFormatted, staleDurationSec: st ? st.staleDurationSec : 0 });
      }

      ctx.restore();

      // Subtle global atmospheric warmth/darkness tint across the 3D scene in Auto real-time mode
      if (isAutoTheme && tod.ambientDarkAlpha > 0.02) {
        ctx.fillStyle = `rgba(6,10,22,${(tod.ambientDarkAlpha * 0.28).toFixed(3)})`;
        ctx.fillRect(0, 0, W, H);
      } else if (isAutoTheme && tod.warmth > 0.18) {
        ctx.fillStyle = `rgba(251,146,60,${(tod.warmth * 0.055).toFixed(3)})`;
        ctx.fillRect(0, 0, W, H);
      }

      const { phase, text: simClk } = formatSimHour(S.simHour);
      const nowStr = new Date().toLocaleTimeString('en-IN');
      ctx.fillStyle = th.hudBg; ctx.strokeStyle = th.hudBorder; ctx.lineWidth = 0.8;
      ctx.beginPath(); ctx.roundRect(12, 12, 218, 38, 6); ctx.fill(); ctx.stroke();
      ctx.fillStyle = S.faults.smoke || S.faults.commLoss || ZONES.E.temp > S.thresholds.srvTemp ? th.pinAlert : '#22c55e';
      ctx.beginPath(); ctx.arc(23, 24, 3, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = th.hudText; ctx.font = '600 10.5px Inter'; ctx.textAlign = 'left';
      const recHudNote = recPresent ? ' + 1 rec.' : '';
      ctx.fillText(`${people.length} active${recHudNote} · ${SCENARIOS[S.scenario].label}`, 31, 27);
      ctx.fillStyle = S.simIntervalMs === 0 ? th.pinWarn : (S.clockMode === 'live' ? (th.light ? '#059669' : '#86efac') : th.hudMuted);
      ctx.font = '9.5px JetBrains Mono';
      const clkLine = S.clockMode === 'live'
        ? `${S.simIntervalMs === 0 ? 'PAUSED · ' : ''}LIVE ${nowStr}`
        : `${S.simIntervalMs === 0 ? 'PAUSED · ' : ''}${S.clockMode === 'cycle' ? 'CYCLE' : 'SIM'} ${simClk} · ${phase}`;
      ctx.fillText(clkLine, 20, 41);

      if (typeof document !== 'undefined' && document.fullscreenElement) {
        ctx.fillStyle = th.hudBg; ctx.strokeStyle = th.hudBorder; ctx.lineWidth = 0.8;
        ctx.beginPath(); ctx.roundRect(12, H - 38, 520, 26, 5); ctx.fill(); ctx.stroke();
        ctx.fillStyle = th.hudText; ctx.font = '10px JetBrains Mono'; ctx.textAlign = 'left';
        ctx.fillText(`TEMP ${S.temp.toFixed(1)}°C  |  CO₂ ${Math.round(S.co2)}ppm  |  LOAD ${S.energy.toFixed(1)}kW  |  NOISE ${Math.round(S.noise)}dB  |  PM2.5 ${S.pm25}µg`, 22, H - 21);
      }

      const vmLabels = { iso: 'ISOMETRIC', top: 'TOP-DOWN', side: 'SIDE' };
      ctx.fillStyle = th.hintText; ctx.font = '9.5px JetBrains Mono'; ctx.textAlign = 'right';
      ctx.fillText(`${vmLabels[S.viewMode]} · ${(S.isoZoom || 1).toFixed(2)}× · Space:Pause · 1-3:View · 0:Reset · Esc:Close`, W - 14, H - 12);

      if (!destroyed) rafId = requestAnimationFrame(render);
    }

    if (typeof requestAnimationFrame === 'function') rafId = requestAnimationFrame(render);

    function destroy() {
      destroyed = true;
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      closeTooltip();
      if (typeof window !== 'undefined' && window.removeEventListener) {
        window.removeEventListener('resize', setupCanvasDPI);
      }
      if (canvas.removeEventListener) {
        canvas.removeEventListener('pointerdown', onPointerDown);
        canvas.removeEventListener('pointermove', onPointerMove);
        canvas.removeEventListener('pointerup', endDrag);
        canvas.removeEventListener('pointercancel', endDrag);
        canvas.removeEventListener('pointerleave', onPointerLeave);
        canvas.removeEventListener('wheel', onWheel);
        canvas.removeEventListener('click', onClick);
      }
    }

    return {
      spawnBrokerPacket,
      closeTooltip,
      renderTooltip,
      showZoneTooltip,
      showSensorTooltip,
      toggleZoneProp,
      destroy,
      getActiveTooltip: () => activeTooltip,
      getHoverSensorTopic: () => hoverSensorTopic,
      setHoverSensorTopic: (t) => { hoverSensorTopic = t; },
      getCanvasTheme,
      getAngles: () => ({ isoAngle, topAngle }),
      setAngles: (iso, top) => {
        if (typeof iso === 'number') isoAngle = iso;
        if (typeof top === 'number') topAngle = top;
      }
    };
  }

  const api = { initCanvasController, getTimeOfDayLighting };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.SmartOffice = global.SmartOffice || {};
  Object.assign(global.SmartOffice, api);
})(typeof globalThis !== 'undefined' ? globalThis : window);
