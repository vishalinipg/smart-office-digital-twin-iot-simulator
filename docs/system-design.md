# System Design & Endpoint Inventory

Detailed reference for the **Smart Office Digital Twin — IoT Simulator** moved out of the main README to keep the landing page concise and easy to scan.

> **Disclaimer:** Pure-software simulation. All hardware buses, ESP32 controllers, sensor endpoints, and camera streams below are modeled in JavaScript rather than wired to physical devices.

---

## Inventory Summary

| Category | Count | Details |
| :--- | :---: | :--- |
| **Registered Telemetry Endpoints** | **36** | 35 single-device endpoints + 1 grouped `ESP32-CAM` array endpoint |
| **Simulated ESP32 Controllers** | **6** | `ESP32-A`, `ESP32-B`, `ESP32-C`, `ESP32-D`, `ESP32-E`, `ESP32-PWR` (+ `ESP32-CAM` coordinator) |
| **Simulated Camera Channels** | **8** | `CAM-1`–`CAM-8` stream health models under `ESP32-CAM` |
| **Simulated Office Zones** | **5** | Zone A (Open), Zone B (MR1/MR2), Zone C (Focus), Zone D (Lounge + Pantry), Zone E (Server) |

---

## Modeled Buses & Protocol Mapping

| Bus / Protocol | Simulated Devices |
| :--- | :--- |
| **Single-Wire Digital** | `DHT22` (temperature & humidity) |
| **I²C** | `BMP280`, `SCD41`, `SGP30`, `VEML7700`, `INA219` |
| **SPI** | `MFRC522` (RFID readers) |
| **UART** | `SDS011`, `PZEM004T`, `LD2410` |
| **ADC** | `ACS712`, `MAX4466`, `LDR`, `MQ-135`, `MQ-9`, `MQ-2 AO` |
| **GPIO** | `HC-SR501` PIR, `IR-Pair`, `Reed SW`, `MQ-2 DO` |

---

## Zone Breakdown & Canonical Registry

| Zone | Name | Controller | Modeled Sensors / Actuators |
| :--- | :--- | :--- | :--- |
| **A** | Open Workspace (`480 m³`) | `ESP32-A` | `DHT22` (Temp/RH), `SCD41` (CO₂), `VEML7700` (Lux), `HC-SR501` (PIR), `MAX4466` (dB), `SDS011` (PM2.5/PM10), `LD2410` (mmWave), `IR-Pair` (Main Flow), `MFRC522` (Main Entry) |
| **B** | Meeting Rooms MR1 & MR2 (`240 m³`) | `ESP32-B` | `DHT22` (Temp), `SCD41` (MR2 CO₂), `MAX4466` (MR1 dB), `VEML7700` (Lux), `HC-SR501` (PIR), `Reed SW` (MR1/MR2 doors), `IR-Pair` (Room counter), `BMP280` (Corridor pressure), `SGP30` (Corridor TVOC/eCO₂) |
| **C** | Focus Pods (`150 m³`) | `ESP32-C` | `DHT22` (Temp), `LDR` (Ambient), `MAX4466` (dB), `HC-SR501` (PIR) |
| **D** | Lounge + Pantry (`260 m³`) | `ESP32-D` | `DHT22` (Temp), `MQ-135` (CO₂ eq.), `MQ-2` (Smoke/Gas), `HC-SR501` (PIR), `MQ-9` (CO/LPG) |
| **E** | Server Room & MDP (`90 m³`) | `ESP32-E`, `ESP32-PWR`, `ESP32-CAM` | `BMP280` (Rack Temp), `MFRC522` (Server RFID), `ESP32-CAM` (8-stream array), `ACS712` (Main Load), `PZEM004T` (HVAC & PF), `INA219` (24V UPS) |

---

## MQTT-Style Topic Hierarchy & Subscribers

| Topic Filter | Registered Consumer | Purpose |
| :--- | :--- | :--- |
| `office/#` | `telemetry-store` | Stores latest formatted endpoint readings per zone |
| `energy/#` | `energy-meter` | Tracks power, HVAC, UPS voltage, and power factor feeds |
| `security/#` | `security-audit` | Tracks door contacts, RFID scans, and camera health |
| `alerts/#` | `alert-watcher` | Tracks active fault broadcasts (`SMOKE`, `HVAC_FAULT`, `COMM_LOSS`) |

All default consumers run in **idempotent mode** so retransmitted `dup: true` packets during QoS 1 retry recovery do not trigger repeated side effects.
