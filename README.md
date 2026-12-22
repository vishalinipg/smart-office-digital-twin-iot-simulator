<div align="center">

# Smart Office Digital Twin — IoT Simulator

**Explore, automate, and stress-test a smart office floor in your browser—no hardware required.**

[Live Demo](https://vishalinipg.github.io/smart-office-digital-twin-iot-simulator/) · [Repository](https://github.com/vishalinipg/smart-office-digital-twin-iot-simulator)

Smart Office Digital Twin is an interactive, pure-software simulation of a five-zone office floor where you can watch occupancy patterns unfold over 24 hours, inspect 36 simulated sensor endpoints, inject faults like smoke alarms or grid outages, and trace how automation rules and telemetry respond in real time.

[![HTML5](https://img.shields.io/badge/HTML5-E34F26?style=for-the-badge&logo=html5&logoColor=white)](https://developer.mozilla.org/en-US/docs/Web/HTML)
[![CSS3](https://img.shields.io/badge/CSS3-1572B6?style=for-the-badge&logo=css3&logoColor=white)](https://developer.mozilla.org/en-US/docs/Web/CSS)
[![JavaScript](https://img.shields.io/badge/JavaScript-ES6%2B-F7DF1E?style=for-the-badge&logo=javascript&logoColor=black)](https://developer.mozilla.org/en-US/docs/Web/JavaScript)
[![HTML5 Canvas](https://img.shields.io/badge/HTML5%20Canvas-2D%2FIsometric-0F172A?style=for-the-badge&logo=html5&logoColor=white)](https://developer.mozilla.org/en-US/docs/Web/API/Canvas_API)
[![Node.js](https://img.shields.io/badge/Node.js-Test%20Runner-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)](https://nodejs.org/api/test.html)

</div>

![Smart Office Digital Twin — Interactive Floor 3 Spatial View](./screenshots/01-3d-floor-day.png)

> **Disclaimer:** Pure-software simulation. It does not connect to physical ESP32 boards, real cameras, or an external MQTT broker. All controllers, sensors, camera channels, and MQTT-style QoS 1 messages are simulated in the browser.

---

## Why I Built This

Most IoT portfolio dashboards display static cards driven by arbitrary random numbers. I wanted a testbed that behaves like a connected system—where people arriving changes CO₂ and energy draw, time of day and weather shift natural daylight and lighting power, a communication outage queues unacknowledged messages, and a smoke alarm triggers doors, HVAC shutdowns, and evacuations together.

---

## Key Features

- **Interactive Spatial Floor View:** Rotate 360°, zoom, and switch between Isometric, Top-Down, and Side views of Floor 3. Click any zone or sensor pin to inspect live readings or toggle Lights and AC directly.
- **24-Hour Office Simulation & Dynamic Lighting:** People arrive, take breaks, eat lunch, leave at 5 PM, and clear out overnight—while lighting and UI colors smoothly shift from morning daylight to midnight dark mode.
- **Interactive Fault Injection & Emergency Response:** Inject smoke alarms, server HVAC failures, communication loss, stale sensors, or denied RFID badges and watch interlocks, egress routes, and alerts react immediately.
- **Energy Monitoring, Automation & Telemetry:** Track simulated power draw by circuit and zone, tune hysteresis thresholds, toggle automation policies, monitor MQTT-style Pub/Sub traffic, and export telemetry as CSV or JSON.
- **Zero-Build Setup & Automated Testing:** Opens directly in a browser with no build step, while the core simulation modules run and pass automated unit tests inside Node.js.

---

## Screenshots

### Office Overview
KPIs, dynamic SVG sparklines, sensor summary cards, telemetry feed, and active automation summary.

![Office Overview](./screenshots/03-overview.png)

### MQTT-Style Telemetry Feed
Simulated Pub/Sub stream showing packet IDs, modeled `PUBACK` / `PENDING` / `DUP` states, topic filters, search, and CSV/JSON export.

![MQTT-Style Telemetry Feed](./screenshots/11-mqtt-feed.png)

### Energy & Load Simulation
Circuit share breakdown, per-zone loads, cumulative session energy (`Σ P·Δt`), counterfactual savings, and interactive policy toggles.

![Energy & Load Simulation](./screenshots/05-energy.png)

<details>
<summary><strong>More Tab Screenshots (8)</strong></summary>

### 3D Floor View — Full Page
Complete Floor 3 Spatial Twin tab with header, sidebar, KPIs, controls, zoomed `1.24×` model, legend, and status cards.

![3D Floor View — Full Page](./screenshots/00-3d-floor-fullpage.png)

### 3D Floor View — Midnight (Auto Dark Theme)
Empty rooms with OFF office fixtures, dim corridor security lights, locked front door, and cool `20.8°C` server standby.

![3D Floor View — Midnight](./screenshots/02-3d-floor-night.png)

### Sensor Network (36 Endpoints)
Grouped monitoring across Environment, Air Quality, Motion, Light/Audio, Power, and Access with filters and export.

![Sensor Network](./screenshots/04-sensors.png)

### Alerts & Fault Lab
Fault injection buttons, hysteresis threshold sliders, and dynamic alert cards.

![Alerts & Fault Lab](./screenshots/06-alerts.png)

### Room & Zone Control
Occupancy, MR1/MR2 readouts, `MQ-9` status, and manual Lights/AC overrides (blocked when hubs are offline).

![Room & Zone Control](./screenshots/07-rooms.png)

### Security Dashboard
RFID clearance state machine, reed contacts, 8 simulated camera monitors, and live access event log.

![Security Dashboard](./screenshots/08-security.png)

### System Architecture
Modeled architecture overview, topic hierarchy, inventory counts, and bus/protocol mapping.

![System Architecture](./screenshots/09-architecture.png)

### Automation & Rule Engine
Active actuator decisions, configurable IF/THEN rules, trigger counts, and simulated comfort index.

![Automation & Rule Engine](./screenshots/10-automation.png)

</details>

---

## System Architecture

Each advancing simulation tick runs a single coherent timestep (`dtSeconds`) through state, physics, messaging, control, energy, and rendering:

```mermaid
flowchart TD
    ST["Simulation State (S, ZONES, clock.js, rng.js)"]
    ENV["1. Environment Physics (environment.js: CO2, Temp, RH)"]
    RE["2. Rule Engine (rule-engine.js: Hysteresis & Load Shed)"]
    ACT["3. Lagged Actuators (actuators.js: Lights, Damper, Cooling)"]
    EN["4. Energy Integrator (energy-model.js: Σ P·Δt & UPS Load)"]
    SM["5. Sensor Sampling (sensor-models.js: ONLINE / STALE / OFFLINE)"]
    BRK["6. In-Browser Broker (simulated-broker.js: Modeled QoS 1 & DUP)"]
    SUB["7. Idempotent Subscribers (telemetry / energy / security / alerts)"]
    UI["8. Presentation Sync (dashboard.js & canvas.js)"]

    ST --> ENV --> RE --> ACT --> EN
    ACT -->|"Feedback (next tick)"| ENV
    ENV --> SM --> BRK --> SUB --> UI
    EN --> UI
    ST --> UI
```

- **State & Determinism:** Isolated `sensor`, `occupancy`, and `network` PRNG streams ensure rendering frames never alter telemetry sequences.
- **Messaging Layer:** All 36 endpoints publish through `simulated-broker.js` each advancing tick, with four registered wildcard consumers (`office/#`, `energy/#`, `security/#`, `alerts/#`).
- **Actuator Feedback Loop:** Rule triggers adjust target setpoints on lagged floating-point actuators (`_raw`), which feed back into both the next environmental tick and the power model.

For the full 36-endpoint inventory, zone air volumes, and modeled bus/protocol mapping (`I²C`, `SPI`, `UART`, `ADC`, `GPIO`, `Single-Wire`), see [docs/system-design.md](./docs/system-design.md).

---

## Simulation Methodology

- **Split Seeded PRNG (`rng.js`):** Separate 32-bit LCG streams (`sensor`, `occupancy`, `network`); preserves seed `0` distinctly.
- **Simulated Broker (`simulated-broker.js`):** Strict `+`/`#` wildcard validation, separate `dropPacket` vs. `dropAck` loss, finite retry queues (`drop-newest` / `drop-oldest`), bounded deduplication, exception-isolated subscribers, and idempotent delivery tracking.
- **Environment (`environment.js`):** Noise-free `trueCo2`, `trueTemp`, and `trueHum` integrated analytically over `dtSeconds` so equivalent durations match across `1×`, `2×`, and `Auto Cycle` timesteps:
  $$\frac{dC}{dt} = G - k(C - C_{\text{out}})$$
- **Energy (`energy-model.js`):** Cumulative session energy integrated from illustrative equipment profiles (`outage` ticks never credit `savedKwh`):
  $$E_{\text{kWh}} = \sum_i P_{\text{kW},i} \cdot \Delta t_{\text{hours},i}, \qquad I_L = \frac{P_{\text{kW}} \times 1000}{\sqrt{3} \cdot 400 \cdot \text{PF}}$$
- **Security (`security.js`):** Badge clearance checks (`A3F7`, `B2C1`, `E901`, revoked `BAD9`), invalid door rejection, `OPEN → CLOSED → LOCKED` transit timers, and fail-secure server room locking on smoke alarms.

---

## Scenarios (9)

| Scenario | Behavior |
| :--- | :--- |
| **Normal Day** | 24h schedule: arrival, breaks, lunch transfers, 5 PM departure, empty overnight |
| **Meeting Rush** | High Zone B load, CO₂/noise alerts, damper boost (`55%`), peak load shedding |
| **Server Overheat** | Elevated Zone E heat gain triggering CRAC ramp toward `100%` |
| **After Hours** | `0` occupants, locked doors, comfort HVAC/lights off (~`4.8 kW` standby) |
| **Heatwave** | `+9.5°C` outdoor boost, stronger sun shafts, automatic `loadShed` |
| **Monsoon** | `0.35×` daylight, rain VFX, `+24%` RH, low pressure (`~1002 hPa`) |
| **Weekend** | Empty daytime office, natural daylight, active lights off (~`4.75 kW` standby) |
| **Grid Outage** | `0.0 kW` mains (`0.00 PF`), non-essential power off, draining 24V UPS (`upsLoadKw`) |
| **Night Crew** | Fixed 2-person overnight shift (`22:00`), occupied zones lit only |

---

## Tech Stack

| Layer | Technology | Role |
| :--- | :--- | :--- |
| **Markup** | HTML5 | 10-tab dashboard shell and accessible controls |
| **Styling** | CSS3 (Custom Properties) | Responsive layout, Light Blueprint (default) & Dark Graphite themes |
| **Logic** | Vanilla JavaScript (ES6+) | Simulation modules, rule engine, broker, export, and `localStorage` |
| **Rendering** | HTML5 2D Canvas API | Isometric / Top-Down / Side views, lighting pools, rain/smoke VFX |
| **Charts** | Inline SVG | Dynamic sparklines with min/max bounds |
| **Storage & Export** | Web Storage & Blob APIs | `smartOfficeTwin_v2` preferences and CSV / JSON export |
| **Testing** | Node.js Test Runner | Unit & integration tests with `--experimental-test-coverage` |
| **Verification** | Chrome DevTools Protocol | Headless browser checks and screenshot captures |

---

## Repository Structure

```text
smart-office-digital-twin-iot-simulator/
├── index.html
├── css/styles.css
├── docs/
│   └── system-design.md # 36-endpoint inventory, protocols & topic map
├── js/
│   ├── main.js
│   ├── config/          # scenarios.js, sensors.js
│   ├── simulation/      # rng.js, clock.js, sensor-models.js, environment.js, occupancy.js, security.js
│   ├── communication/   # simulated-broker.js
│   ├── controllers/     # actuators.js, rule-engine.js
│   ├── energy/          # energy-model.js
│   └── visualization/   # canvas.js, dashboard.js
├── screenshots/
└── tests/               # 65 tests across 9 files
```

---

## Getting Started

No build step or package installation is required.

1. Open [`index.html`](./index.html) directly in Chrome, Edge, or Firefox.
2. Or serve the folder locally and run the automated test suite:

```bash
# Clone the repository
git clone https://github.com/vishalinipg/smart-office-digital-twin-iot-simulator.git
cd smart-office-digital-twin-iot-simulator

# Start a local HTTP server
python -m http.server 8000

# Run unit & integration tests with coverage
node --test --experimental-test-coverage tests/*.test.js
```

### Keyboard Shortcuts

| Key | Action |
| :--- | :--- |
| `Space` | Pause / resume |
| `1` / `2` / `3` | Isometric / Top-Down / Side view |
| `+` / `-` / Wheel | Zoom in / out |
| `0` | Reset camera |
| `Esc` | Close tooltip |

---

## Testing & Coverage

**`65/65` automated tests passed** across **9** test files (`0` failed, `0` skipped, ~223 ms).

Because this is a browser app with zero build tooling, coverage splits cleanly into three tiers:

- **Simulation core (unit-tested in Node):** `84%–100%` line coverage across config, physics, broker, rules, actuators, energy, and security (coverage measures execution, not proof of correctness).
- **Browser UI (verified via headless Chrome CDP):** `js/main.js` (`64.14%` line in Node) and `js/visualization/dashboard.js` (`32.64%` line in Node) depend on DOM APIs. All 10 dashboard tabs were opened during headless Chrome smoke-test and screenshot capture sessions. No console or runtime errors were observed during those sessions. This does not represent exhaustive end-to-end testing.
- **Canvas rendering (automated test gap):** `js/visualization/canvas.js` (`3.53%` line in Node) is verified through headless screenshot inspection across views and scenarios rather than automated pixel/interaction assertions.

Combined Node.js coverage: `52.82%` line / `83.17%` branch / `80.94%` func.

<details>
<summary><strong>View per-module Node coverage table</strong></summary>

| Module | Line % | Branch % | Func % |
| :--- | :---: | :---: | :---: |
| `js/communication/simulated-broker.js` | 95.74% | 91.22% | 94.74% |
| `js/config/scenarios.js` | 100.00% | 60.00% | 100.00% |
| `js/config/sensors.js` | 100.00% | 97.28% | 100.00% |
| `js/controllers/actuators.js` | 100.00% | 93.10% | 100.00% |
| `js/controllers/rule-engine.js` | 100.00% | 91.93% | 100.00% |
| `js/energy/energy-model.js` | 100.00% | 95.24% | 100.00% |
| `js/simulation/clock.js` | 98.58% | 85.71% | 100.00% |
| `js/simulation/environment.js` | 99.55% | 93.89% | 100.00% |
| `js/simulation/occupancy.js` | 84.29% | 82.24% | 94.44% |
| `js/simulation/rng.js` | 100.00% | 83.33% | 90.00% |
| `js/simulation/security.js` | 100.00% | 94.92% | 100.00% |
| `js/simulation/sensor-models.js` | 98.68% | 79.07% | 100.00% |

</details>

---

## Limitations & Assumptions

- Pure-software model: no real hardware, CCTV streams, or TCP MQTT broker; several endpoints derive from shared zone state.
- Simplified physics & illustrative wattages: first-order approximations and assumed ₹8/kWh tariff, not calibrated building or utility measurements.
- `localStorage` persists settings and thresholds only, not full historical telemetry arrays.
- Optional Google Fonts require internet; falls back cleanly to system fonts offline.

---

## Roadmap

- **Reliability & Automated Browser Testing:** Add Playwright/CDP end-to-end checks in CI covering canvas interactions, fault recovery, and visual regressions.
- **Simulation Fidelity:** Model independent localized microclimates per sensor pin rather than deriving nearby sensors from shared zone state.
- **Modular Architecture:** Migrate IIFE globals (`window.SmartOffice`) to native ES modules with explicit imports and exports.
- **Integration Capabilities:** Add an optional WebSocket/MQTT bridge adapter so the simulator can replay or stream telemetry to external tools.

---

## Contributing & License

Pull requests, bug reports, and simulation accuracy improvements are welcome.

1. Fork the repository.
2. Create a feature branch (`git checkout -b fix/your-change`).
3. Run the test suite (`node --test --experimental-test-coverage tests/*.test.js`).
4. Open a pull request describing what changed and why.

- **License:** MIT — feel free to use, learn from, and adapt with attribution.
