(function (global) {
  'use strict';

  const HAIR_COLORS = ['#1e1815', '#2c1e16', '#4a3222', '#6b4226', '#8b5e3c', '#3d3530'];
  const SKIN_TONES = ['#f2cbb0', '#e8b896', '#d9a47e', '#c68a63', '#a66d4a'];
  const MALE_HAIRSTYLES = ['crop', 'part', 'buzz', 'curly'];
  const FEMALE_HAIRSTYLES = ['bob', 'ponytail', 'bun', 'long'];
  const MALE_TOPS = ['#2563eb', '#334155', '#0f766e', '#1e40af', '#475569', '#0369a1', '#3f6212', '#4b5563', '#1d4ed8', '#64748b'];
  const FEMALE_TOPS = ['#7c3aed', '#be185d', '#0d9488', '#e11d48', '#2563eb', '#d97706', '#059669', '#9333ea', '#0284c7', '#db2777'];
  const BOTTOMS = ['#1e293b', '#273449', '#334155', '#3b3733', '#2d3748'];

  /**
   * Canonical real-office seating & standing stations matching canvas.js furniture exactly.
   * Each entry: { x, y, kind: 'desk'|'meeting'|'pod'|'lounge'|'pantry'|'rack', quiet, facing, walkTo }
   */
  function buildZoneASeats() {
    const seats = [];
    for (let row = 0; row < 4; row++) {
      for (let col = 0; col < 5; col++) {
        const dx = 102 + col * 62;
        const dy = 198 + row * 46;
        seats.push({
          x: dx, y: dy - 14, deskIdx: row * 5 + col, kind: 'desk',
          quiet: false, facing: col < 2 ? 1 : -1, walkTo: { x: 382, y: 342 }
        });
      }
    }
    return seats;
  }

  const ZONE_SEATS = {
    A: buildZoneASeats(),
    B: [
      // MR1 chairs (6 around table)
      { x: 492, y: 173, kind: 'meeting', room: 'mr1', quiet: false, facing: 1 },
      { x: 521, y: 173, kind: 'meeting', room: 'mr1', quiet: false, facing: 1 },
      { x: 550, y: 173, kind: 'meeting', room: 'mr1', quiet: false, facing: -1 },
      { x: 492, y: 247, kind: 'meeting', room: 'mr1', quiet: false, facing: 1 },
      { x: 521, y: 247, kind: 'meeting', room: 'mr1', quiet: false, facing: 1 },
      { x: 550, y: 247, kind: 'meeting', room: 'mr1', quiet: false, facing: -1 },
      // MR2 chairs (6 around table)
      { x: 640, y: 173, kind: 'meeting', room: 'mr2', quiet: false, facing: 1 },
      { x: 669, y: 173, kind: 'meeting', room: 'mr2', quiet: false, facing: 1 },
      { x: 698, y: 173, kind: 'meeting', room: 'mr2', quiet: false, facing: -1 },
      { x: 640, y: 247, kind: 'meeting', room: 'mr2', quiet: false, facing: 1 },
      { x: 669, y: 247, kind: 'meeting', room: 'mr2', quiet: false, facing: 1 },
      { x: 698, y: 247, kind: 'meeting', room: 'mr2', quiet: false, facing: -1 }
    ],
    C: [
      // 6 acoustic focus booths (quiet zone — centered on north-side chair seat y = deskY - 14)
      { x: 105, y: 432, deskIdx: 0, kind: 'pod', quiet: true, facing: 1 },
      { x: 175, y: 432, deskIdx: 1, kind: 'pod', quiet: true, facing: 1 },
      { x: 245, y: 432, deskIdx: 2, kind: 'pod', quiet: true, facing: -1 },
      { x: 105, y: 508, deskIdx: 3, kind: 'pod', quiet: true, facing: 1 },
      { x: 175, y: 508, deskIdx: 4, kind: 'pod', quiet: true, facing: 1 },
      { x: 245, y: 508, deskIdx: 5, kind: 'pod', quiet: true, facing: -1 }
    ],
    D: [
      // Lounge sofas (centered on extruded cushion surfaces, clear of backrests) + pantry counter spots
      { x: 512, y: 461, kind: 'lounge', quiet: false, facing: 1 },
      { x: 550, y: 461, kind: 'lounge', quiet: false, facing: -1 },
      { x: 512, y: 522, kind: 'lounge', quiet: false, facing: 1 },
      { x: 550, y: 522, kind: 'lounge', quiet: false, facing: -1 },
      { x: 621, y: 488, kind: 'lounge', quiet: false, facing: -1 },
      { x: 786, y: 452, kind: 'pantry', quiet: false, facing: -1 },
      { x: 818, y: 500, kind: 'pantry', quiet: false, facing: 1 },
      { x: 781, y: 479, kind: 'pantry', stool: true, quiet: false, facing: 1 },
      { x: 757, y: 502, kind: 'pantry', stool: true, quiet: false, facing: 1 }
    ],
    E: [
      // Authorized technician inspection spots facing racks / MDP electrical panel
      { x: 805, y: 222, kind: 'rack', quiet: true, facing: 1 },
      { x: 780, y: 252, kind: 'rack', quiet: true, facing: -1 }
    ]
  };

  /**
   * Occupant agent moved by the render loop.
   * Assigns people to actual desks, meeting chairs, focus pods, sofas, pantry counter, or server racks.
   * Most workers remain seated and working; only an occasional desk occupant takes a short aisle walk
   * and returns straight back to their assigned seat. Strictly consumes occupancyRng only.
   */
  class Person {
    constructor(id, zone, ZONES, colors, occupancyRng, seat = null, overflowIdx = 0) {
      this.id = id;
      this.zone = zone;
      this._rng = occupancyRng;
      this.color = colors[id % colors.length];
      this.shirt = colors[(id + 4) % colors.length];
      const z = ZONES[zone];

      this.seat = seat;
      this.seatIdx = seat && typeof seat.deskIdx === 'number' ? seat.deskIdx : -1;
      this.kind = seat ? seat.kind : 'standing';
      this.quiet = seat ? !!seat.quiet : (zone === 'C' || zone === 'E');

      if (seat) {
        this.homeX = seat.x;
        this.homeY = seat.y;
        this.x = seat.x;
        this.y = seat.y;
        this.facing = seat.facing || 1;
        this.seated = (this.kind === 'desk' || this.kind === 'meeting' || this.kind === 'pod' || this.kind === 'lounge' || (this.kind === 'pantry' && !!seat.stool));
        this.atDesk = this.seated;
      } else {
        // Overflow occupants stand neatly spaced inside the room's open side/aisle instead of overlapping seats
        const col = overflowIdx % 4;
        const row = Math.floor(overflowIdx / 4);
        const padX = Math.max(24, z.w - 60);
        this.homeX = z.x + 28 + ((col * 46 + (occupancyRng() - 0.5) * 6) % padX);
        this.homeY = z.y + z.h - 26 - row * 24;
        this.x = this.homeX;
        this.y = this.homeY;
        this.facing = occupancyRng() > 0.5 ? 1 : -1;
        this.seated = false;
        this.atDesk = false;
      }

      this.tx = this.homeX;
      this.ty = this.homeY;
      this.waypoints = null;
      this.delayFrames = 0;
      this.exited = false;
      this.state = this.seated ? 'working' : 'standing'; // 'working' | 'standing' | 'entering' | 'leaving' | 'toAisle' | 'paused' | 'returning'
      this.speed = 0.42 + occupancyRng() * 0.25;
      this.waitTimer = 180 + occupancyRng() * 600;
      this.walking = false;
      this.bobPhase = occupancyRng() * Math.PI * 2;
      this.gender = occupancyRng() < 0.5 ? 'f' : 'm'; // Realistic ~50/50 office gender ratio
      const topPool = this.gender === 'f' ? FEMALE_TOPS : MALE_TOPS;
      const hairPool = this.gender === 'f' ? FEMALE_HAIRSTYLES : MALE_HAIRSTYLES;
      this.shirt = topPool[Math.floor(occupancyRng() * topPool.length)];
      this.bottomColor = BOTTOMS[Math.floor(occupancyRng() * BOTTOMS.length)];
      this.skinTone = SKIN_TONES[Math.floor(occupancyRng() * SKIN_TONES.length)];
      this.hairColor = HAIR_COLORS[Math.floor(occupancyRng() * HAIR_COLORS.length)];
      this.hairStyle = hairPool[Math.floor(occupancyRng() * hairPool.length)];
      this.glasses = occupancyRng() < 0.28;
      this.lanyard = occupancyRng() < 0.55;
      this.skirt = this.gender === 'f' && occupancyRng() < 0.35;
      this.hat = false;
      this.scale = (this.gender === 'f' ? 0.85 : 0.90) + occupancyRng() * 0.11;
      this.talking = false;
      this.talkTimer = 40 + occupancyRng() * 160;
      this.laptop = this.kind === 'desk' || this.kind === 'pod' || (this.kind === 'meeting' && occupancyRng() > 0.35);
    }

    update(ZONES, speedMult = 1) {
      const r = this._rng;
      const mult = typeof speedMult === 'number' && Number.isFinite(speedMult) ? Math.max(0.5, Math.min(3.5, speedMult)) : 1;
      this.bobPhase += 0.09 * mult;

      // Active corridor/lobby/doorway transit (entering, leaving, or transferring between zones)
      if (this.state === 'entering' || this.state === 'leaving' || this.state === 'transferring') {
        if (this.delayFrames > 0) {
          this.delayFrames = Math.max(0, this.delayFrames - mult);
          this.walking = false;
          return;
        }
        const wp = this.waypoints && this.waypoints[0];
        if (!wp) {
          if (this.state === 'leaving') {
            this.exited = true;
            this.walking = false;
            return;
          }
          this.state = (this.kind === 'desk' || this.kind === 'meeting' || this.kind === 'pod' || this.kind === 'lounge' || (this.kind === 'pantry' && this.seat && this.seat.stool)) ? 'working' : 'standing';
          this.seated = this.state === 'working';
          this.atDesk = this.seated;
          this.facing = (this.seat && this.seat.facing) || 1;
          this.walking = false;
          return;
        }
        const dx = wp.x - this.x;
        const dy = wp.y - this.y;
        const d = Math.hypot(dx, dy);
        const walkSpd = (this.walkSpeed || 0.9) * mult;
        if (d <= walkSpd) {
          this.x = wp.x;
          this.y = wp.y;
          this.waypoints.shift();
        } else {
          this.walking = true;
          this.facing = dx >= 0 ? 1 : -1;
          this.x += (dx / d) * walkSpd;
          this.y += (dy / d) * walkSpd;
        }
        return;
      }

      // Quiet zones (Focus Pods & Server Room) and solo desk workers don't spam talking bubbles
      if (--this.talkTimer <= 0) {
        if (this.quiet) {
          this.talking = false;
        } else if (this.kind === 'meeting') {
          this.talking = r() > 0.72;
        } else if (this.kind === 'lounge' || this.kind === 'pantry') {
          this.talking = r() > 0.78;
        } else {
          this.talking = false;
        }
        this.talkTimer = 60 + r() * 180;
      }

      // Meeting attendees, focus pod workers, and standing overflow stay at their station
      if (this.kind === 'meeting' || this.kind === 'pod' || this.kind === 'pantry' || this.kind === 'standing') {
        this.walking = false;
        return;
      }

      // Server-room IT technician patrols between the server racks and MDP electrical panel during inspection
      if (this.kind === 'rack') {
        const patrolPts = [{ x: 805, y: 222 }, { x: 780, y: 252 }, { x: 822, y: 244 }];
        if (this.state === 'patrolPause' || this.state === 'standing' || this.state === 'working') {
          this.walking = false;
          if (--this.waitTimer <= 0) {
            const nextPt = patrolPts[Math.floor(r() * patrolPts.length)];
            this.tx = nextPt.x;
            this.ty = nextPt.y;
            this.state = 'patrolling';
          }
          return;
        }
        const rdx = this.tx - this.x;
        const rdy = this.ty - this.y;
        const rd = Math.hypot(rdx, rdy);
        if (rd < 1.5) {
          this.x = this.tx;
          this.y = this.ty;
          this.walking = false;
          this.state = 'patrolPause';
          this.waitTimer = 140 + r() * 200;
        } else {
          this.walking = true;
          this.facing = rdx >= 0 ? 1 : -1;
          this.x += (rdx / rd) * 0.42 * mult;
          this.y += (rdy / rd) * 0.42 * mult;
        }
        return;
      }

      if (this.state === 'working') {
        this.walking = false;
        this.seated = true;
        this.atDesk = true;
        // Very rare short break walk (~once every ~75s at 60fps per worker) so almost everyone works calmly
        if (this.kind === 'desk' && this.seat && this.seat.walkTo && r() < 0.00022) {
          this.state = 'toAisle';
          this.seated = false;
          this.atDesk = false;
          this.tx = this.seat.walkTo.x + (r() - 0.5) * 28;
          this.ty = this.seat.walkTo.y + (r() - 0.5) * 14;
        }
        return;
      }

      if (this.state === 'paused') {
        this.walking = false;
        if (--this.waitTimer <= 0) {
          this.state = 'returning';
          this.tx = this.homeX;
          this.ty = this.homeY;
        }
        return;
      }

      const dx = this.tx - this.x;
      const dy = this.ty - this.y;
      const d = Math.hypot(dx, dy);
      if (d < 1.8) {
        this.x = this.tx;
        this.y = this.ty;
        this.walking = false;
        if (this.state === 'toAisle') {
          this.state = 'paused';
          this.waitTimer = 140 + r() * 180;
        } else {
          this.state = 'working';
          this.seated = true;
          this.atDesk = true;
          this.facing = (this.seat && this.seat.facing) || 1;
        }
      } else {
        this.walking = true;
        this.facing = dx >= 0 ? 1 : -1;
        this.x += (dx / d) * this.speed;
        this.y += (dy / d) * this.speed;
      }
    }
  }

  function spawnPeople(dist, people, ZONES, colors, occupancyRng) {
    people.length = 0;
    let pid = 0;
    for (const [z, n] of Object.entries(dist)) {
      if (ZONES[z]) ZONES[z].occ = n;
      const seats = ZONE_SEATS[z] || [];
      let overflowIdx = 0;
      for (let i = 0; i < n; i++) {
        const seat = i < seats.length ? seats[i] : null;
        people.push(new Person(pid++, z, ZONES, colors, occupancyRng, seat, seat ? 0 : overflowIdx++));
      }
    }
    return people.length;
  }

  const ENTRY_DOOR = { x: 384, y: 580 };
  const LOBBY_MID  = { x: 384, y: 518 };
  const CORR_Y     = 384;
  const CORR_ENTRY = { x: 384, y: CORR_Y };

  // Actual architectural doorway x-coordinates matching canvas.js drawDoor()
  function zoneDoorX(zone, seat) {
    if (zone === 'A') return 368;
    if (zone === 'B') return (seat && seat.room === 'mr2') ? 670 : 520;
    if (zone === 'C') return 265;
    if (zone === 'D') return 520;
    if (zone === 'E') return 803;
    return 384;
  }

  function routeExitToCorridor(p, jitter) {
    const dx = zoneDoorX(p.zone, p.seat) + jitter;
    return [{ x: dx, y: p.y > CORR_Y ? Math.min(p.y, 412) : Math.max(p.y, 344) }, { x: dx, y: CORR_Y }];
  }

  function routeCorridorToSeat(zone, seat, homeX, homeY, jitter) {
    const dx = zoneDoorX(zone, seat) + jitter;
    return [{ x: dx, y: CORR_Y }, { x: dx, y: homeY > CORR_Y ? 412 : 344 }, { x: homeX, y: homeY }];
  }

  /**
   * Realistic office occupancy transition:
   * 1) Moves excess people from shrinking zones directly into growing zones (e.g. desks -> Lounge/Pantry
   *    during Tea Break & Lunch, then back again!) instead of vanishing & respawning strangers.
   * 2) Routes every walker through actual room doorways & the central corridor — never through walls.
   * 3) Varies walking speed, lateral offset, and departure delay naturally (no rigid conga lines).
   */
  function applyScheduleTransit(dist, people, ZONES, colors, occupancyRng, instant = false) {
    if (instant) {
      return spawnPeople(dist, people, ZONES, colors, occupancyRng);
    }

    let nextId = people.reduce((m, p) => Math.max(m, p.id + 1), 0);
    for (let i = people.length - 1; i >= 0; i--) {
      if (people[i].exited) people.splice(i, 1);
    }

    const activeByZone = {};
    const deficits = [];
    const surpluses = [];
    let targetTotal = 0;

    for (const [z, targetRaw] of Object.entries(dist)) {
      if (!ZONES[z]) continue;
      const target = Math.max(0, targetRaw | 0);
      targetTotal += target;
      ZONES[z].occ = target;
      const active = people.filter(p => p.zone === z && p.state !== 'leaving' && !p.exited);
      activeByZone[z] = active;
      if (active.length < target) deficits.push({ z, need: target - active.length });
      else if (active.length > target) {
        const drop = active.length - target;
        for (let k = active.length - 1; k >= active.length - drop; k--) surpluses.push(active[k]);
      }
    }

    const pickFreeSeat = (z) => {
      const seats = ZONE_SEATS[z] || [];
      const used = new Set(activeByZone[z].map(p => (p.seat ? seats.indexOf(p.seat) : -1)).filter(i => i >= 0));
      for (let s = 0; s < seats.length; s++) {
        if (!used.has(s)) return seats[s];
      }
      return null;
    };

    let stagger = 0;
    const assignDelay = () => {
      const d = stagger;
      stagger += 10 + Math.round(occupancyRng() * 22);
      return d;
    };

    // 1. Transfer internal coworkers first (e.g. Zone A desks -> Zone D Lounge/Pantry for breaks/lunch)
    for (const def of deficits) {
      while (def.need > 0 && surpluses.length > 0) {
        const p = surpluses.pop();
        const seat = pickFreeSeat(def.z);
        const seats = ZONE_SEATS[def.z] || [];
        const overflowIdx = activeByZone[def.z].filter(x => !x.seat).length;
        const jOut = (occupancyRng() - 0.5) * 10;
        const jIn = (occupancyRng() - 0.5) * 10;
        const exitPts = routeExitToCorridor(p, jOut);

        p.zone = def.z;
        p.seat = seat;
        p.seatIdx = seat && typeof seat.deskIdx === 'number' ? seat.deskIdx : -1;
        p.kind = seat ? seat.kind : 'standing';
        p.quiet = seat ? !!seat.quiet : (def.z === 'C' || def.z === 'E');
        p.laptop = p.kind === 'desk' || p.kind === 'pod' || (p.kind === 'meeting' && occupancyRng() > 0.35);
        if (seat) {
          p.homeX = seat.x;
          p.homeY = seat.y;
        } else {
          const zn = ZONES[def.z];
          const col = overflowIdx % 4, row = Math.floor(overflowIdx / 4);
          p.homeX = zn.x + 28 + ((col * 46) % Math.max(24, zn.w - 60));
          p.homeY = zn.y + zn.h - 26 - row * 24;
        }
        p.seated = false;
        p.atDesk = false;
        p.talking = false;
        p.walkSpeed = 0.68 + occupancyRng() * 0.42;
        p.state = 'transferring';
        p.delayFrames = assignDelay();
        p.waypoints = [...exitPts, ...routeCorridorToSeat(def.z, seat, p.homeX, p.homeY, jIn)];
        activeByZone[def.z].push(p);
        def.need--;
      }
    }

    // 2. Remaining deficits arrive from outside through Main Entrance -> Entry/Lobby -> doorway
    let inDelay = 0;
    for (const def of deficits) {
      while (def.need > 0) {
        const seat = pickFreeSeat(def.z);
        const overflowIdx = activeByZone[def.z].filter(x => !x.seat).length;
        const person = new Person(nextId++, def.z, ZONES, colors, occupancyRng, seat, seat ? 0 : overflowIdx);
        const jDoor = (occupancyRng() - 0.5) * 26;
        const jIn = (occupancyRng() - 0.5) * 12;
        person.x = ENTRY_DOOR.x + jDoor;
        person.y = ENTRY_DOOR.y;
        person.seated = false;
        person.atDesk = false;
        person.walking = false;
        person.walkSpeed = 0.65 + occupancyRng() * 0.48;
        person.state = 'entering';
        person.delayFrames = inDelay;
        inDelay += 14 + Math.round(occupancyRng() * 26);
        person.waypoints = [
          { x: LOBBY_MID.x + (occupancyRng() - 0.5) * 38, y: LOBBY_MID.y + (occupancyRng() - 0.5) * 18 },
          { x: CORR_ENTRY.x + (occupancyRng() - 0.5) * 20, y: CORR_Y },
          ...routeCorridorToSeat(def.z, seat, person.homeX, person.homeY, jIn)
        ];
        people.push(person);
        activeByZone[def.z].push(person);
        def.need--;
      }
    }

    // 3. Remaining surpluses walk out their zone doorway -> corridor -> Entry/Lobby -> exit
    let outDelay = 0;
    for (const p of surpluses) {
      const jOut = (occupancyRng() - 0.5) * 12;
      p.seated = false;
      p.atDesk = false;
      p.talking = false;
      p.walkSpeed = 0.7 + occupancyRng() * 0.45;
      p.state = 'leaving';
      p.delayFrames = outDelay;
      outDelay += 14 + Math.round(occupancyRng() * 26);
      p.waypoints = [
        ...routeExitToCorridor(p, jOut),
        { x: CORR_ENTRY.x + (occupancyRng() - 0.5) * 20, y: CORR_Y },
        { x: LOBBY_MID.x + (occupancyRng() - 0.5) * 36, y: LOBBY_MID.y + (occupancyRng() - 0.5) * 18 },
        { x: ENTRY_DOOR.x + (occupancyRng() - 0.5) * 28, y: ENTRY_DOOR.y + 8 }
      ];
    }

    return targetTotal;
  }

  /**
   * Emergency smoke evacuation: splits occupants toward the nearest exit —
   * west/center zones (A, C) to lobby ENTRY/EXIT door; east zones (B, D, E) to east FIRE EXIT stairwell.
   */
  function evacuatePeople(people, occupancyRng) {
    let delay = 0;
    const FIRE_EXIT = { x: 874, y: CORR_Y };
    for (let i = 0; i < people.length; i++) {
      const p = people[i];
      if (p.exited || p.state === 'leaving') continue;
      const r = typeof occupancyRng === 'function' ? occupancyRng : Math.random;
      const jOut = (r() - 0.5) * 14;
      p.seated = false;
      p.atDesk = false;
      p.talking = false;
      p.walkSpeed = 1.25 + r() * 0.45;
      p.state = 'leaving';
      p.delayFrames = delay;
      delay += 6 + Math.round(r() * 12);
      const useEastExit = p.zone === 'B' || p.zone === 'D' || p.zone === 'E';
      p.waypoints = useEastExit
        ? [
            ...routeExitToCorridor(p, jOut),
            { x: FIRE_EXIT.x + 6, y: FIRE_EXIT.y + (r() - 0.5) * 10 }
          ]
        : [
            ...routeExitToCorridor(p, jOut),
            { x: CORR_ENTRY.x + (r() - 0.5) * 18, y: CORR_Y },
            { x: LOBBY_MID.x + (r() - 0.5) * 28, y: LOBBY_MID.y + (r() - 0.5) * 14 },
            { x: ENTRY_DOOR.x + (r() - 0.5) * 24, y: ENTRY_DOOR.y + 8 }
          ];
    }
  }

  const api = { Person, spawnPeople, applyScheduleTransit, evacuatePeople, ZONE_SEATS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.SmartOffice = global.SmartOffice || {};
  Object.assign(global.SmartOffice, api);
})(typeof globalThis !== 'undefined' ? globalThis : window);
