# OpsCore - Smart Traffic Management System

**Intelligent Traffic. Safer Intersections. Smarter Decisions.**

OpsCore is a Python/Flask **educational simulator** of a four-way junction (North, East, South, West) with a live operations dashboard. It manages vehicle queues, schedules signal phases with a transparent scoring rule, handles emergency vehicles and manual requests, stores everything in SQLite and shows it in a dark, reference-inspired dashboard.

> **Safety notice.** OpsCore is a software simulation. It is **not certified** for real roads and is **not connected** to real traffic lights, loop detectors or cameras. Never use it to control real signals.

---

## 1. Problem statement
Fixed-time signals waste green time on empty approaches and make ambulances wait. This project explores a rule-based controller that (a) gives green to the approach with the strongest claim, (b) never lets a direction starve, (c) lets emergency vehicles cut the queue **without ever breaking the safe signal sequence**, and (d) makes every decision visible and explainable.

## 2. Objectives
1. Model a junction, vehicles, signal commands and events in a relational database.
2. Implement an explicit signal state machine (GREEN -> YELLOW -> ALL_RED) that cannot produce two conflicting greens.
3. Implement an explainable scheduler (priority weights, queue demand, waiting time, starvation prevention, hysteresis).
4. Expose a validated REST API with correct HTTP status codes.
5. Build a dashboard where every control calls a real endpoint.
6. Prove behaviour with automated tests that use a controllable clock.

## 3. Scope and limitations
In scope: one simulated junction, single-phase plan (one approach at a time), vehicles as queue entries, emergency/manual/automatic control, analytics, event log.
Out of scope: real hardware, multi-junction coordination, pedestrians, turning movements, authentication. See section 14.

## 4. Features
- **Auto traffic** (simulated, deterministic): vehicles labelled `SIM-` arrive by themselves (rate and cap are editable on the Junction page or with the *Auto traffic* button), so queues build and cars keep moving. It is off by default in tests.
- Live **3D intersection** (`static/js/scene3d.js`, a small dependency-free Canvas renderer with a perspective camera): road with markings and crosswalks, tiered buildings with shop awnings and lit windows, trees, bushes, parked cars, street lights, cast shadows, cars with sloped windscreens, wheels, headlight beams and brake lights, trucks, forklifts and emergency vans that accelerate, queue and drive through on green. Night/Day view button; drag to rotate, double-click to reset. Signals, queues and countdown come from `/api/dashboard`.
- 8 summary cards, signal-status panel, control center (mode, manual direction, emergency, add vehicle, simulate one cycle, step 5 s, pause/resume, reset).
- Vehicle monitoring (filter, paginate, release, remove), junction management (editable scheduler settings, score breakdown per approach), analytics (5 charts + emergency history), event log (filter by type/severity, pagination), system information.
- Persistent SQLite storage; demo data (clearly labelled `DEMO-xxx`) is loaded **only** when the database is empty.
- Centralised JSON error handling; no stack traces leak to clients.
- 78 automated Python tests (plus 18 for the optional JavaScript static engine).

## 5. Technology stack
| Layer | Choice |
|---|---|
| Backend | Python 3.11+ (developed on 3.12), Flask 3, Blueprints |
| Database | SQLite through Python's built-in `sqlite3` module (see note below) |
| Frontend | HTML5, CSS3, vanilla JavaScript, Chart.js 4.4.1 (CDN) |
| Tests | `unittest`-style test classes, run by pytest or `python -m unittest` |

**Why `sqlite3` and not SQLAlchemy?** The build environment had no network access, so Flask-SQLAlchemy and pytest could not be installed there. To deliver code that was genuinely executed and tested, persistence uses plain `sqlite3` with explicit transactions and SQL. All SQL lives in `models/schema.py` and `services/`, so moving to SQLAlchemy later is a contained change. The tests were executed with `python -m unittest`; they are written as `unittest.TestCase` classes, which pytest also collects (**the pytest run itself was not executed in the build environment**).

## 6. Architecture
```
Browser (HTML/CSS/JS, Chart.js)
        | JSON over HTTP, polling every 2-5 s
Flask app (app.py)  -- error handlers, security headers
  routes/        thin HTTP layer: parse, call a service, return JSON
  services/
    traffic_engine.py          the only code that changes junction state (transactions, commands, events)
    signal_state_machine.py    legal phase transitions + conflict check (pure Python)
    scheduler.py               scoring + switching rules (pure Python)
    analytics_service.py       aggregate queries
    event_service.py           event history queries
    validation.py, errors.py   input validation, DomainError(code, status)
  db.py, models/schema.py      connection, transactions, SQL schema + allowed values
SQLite file (instance/opscore.db)
```
**Simulation clock.** Each junction has a `sim_time`. It advances (a) lazily by real elapsed time whenever the junction is read or changed while not paused (capped at 30 s per gap) and (b) explicitly via `/api/control/tick` and `/api/control/cycle`. Time moves in steps of at most 1 s, so behaviour is deterministic and tests use a fake clock instead of sleeping. Consequence: `GET /api/dashboard` writes to the database (it saves the new simulation state).

**Directory layout**
```
app.py  config.py  db.py  extensions.py
models/ routes/ services/ templates/ static/{css,js,vendor}/ tests/ instance/
requirements.txt  requirements-dev.txt  .env.example  README.md  VIVA_PREPARATION.md
```

## 7. Database schema
| Table | Purpose | Key columns / constraints |
|---|---|---|
| `junctions` | one row per junction + live signal state | `mode` (AUTO/MANUAL), `paused`, `phase` (GREEN/YELLOW/ALL_RED), `active_direction`, `next_direction`, `phase_started`, `sim_time`, `last_sync`, `config` (JSON scheduler settings); CHECK constraints on every enumerated column |
| `vehicles` | queue entries | `vehicle_code` UNIQUE, `junction_id` FK, `direction`, `vehicle_type`, `status` (WAITING/SERVED/CANCELLED), `arrival_time`, `served_time`, `wait_seconds`, `is_demo`; index on (junction_id, status, direction) |
| `traffic_events` | audit log | `event_type`, `severity`, `description`, `details` (JSON), `created_at`, `sim_time`; indexes on type and time |
| `signal_commands` | manual / emergency / mode requests | `command_type`, `direction`, `status` (PENDING, ACKNOWLEDGED, COMPLETED, SUPERSEDED, REJECTED), `vehicle_id` FK, `created_at`, `acknowledged_at`, `completed_at` |

Relationships: `junctions 1 - N vehicles`, `junctions 1 - N traffic_events`, `junctions 1 - N signal_commands`, `vehicles 1 - 0..1 signal_commands` (emergency). Foreign keys are enforced (`PRAGMA foreign_keys = ON`). Tables are created with `CREATE TABLE IF NOT EXISTS`; the database is **never** recreated per request or per start.

## 8. Signal state machine
```
GREEN(A) --> YELLOW(A) --> ALL_RED --> GREEN(B)
```
- Only these three transitions exist. `GREEN->GREEN`, `GREEN->ALL_RED`, `YELLOW->GREEN` etc. raise `InvalidTransition`.
- Single-phase plan: at most one approach shows GREEN/YELLOW; all others are RED, so two conflicting greens cannot occur. `validate_signals()` re-checks after every transition.
- Defaults: min green 6 s, max green 20 s, yellow 3 s, all-red 2 s (editable, stored per junction).
- **Manual and emergency requests never set a lamp.** They only choose the *next* approach. An emergency may skip the min-green hold, **never** YELLOW or ALL_RED.

## 9. Scheduling algorithm (rule-based, not AI/ML)
For each approach `d` with waiting vehicles `V`:
```
score(d) = W_p * sum(weight(v))            priority load      (W_p = 1.0)
         + W_q * |V|                       queue demand      (W_q = 0.5)
         + W_w * oldest_wait_seconds       waiting-time score (W_w = 0.5)
         + starvation_bonus(d)
starvation_bonus = B * (1 + (oldest_wait - T)/T)  if oldest_wait >= T  else 0   (B = 150, T = 40 s)
```
Weights: emergency 100, truck 4, forklift 2, ordinary 1. Why each term: priority load favours important vehicles; queue demand favours long queues; waiting time stops short queues being ignored; the starvation bonus grows without bound so a waiting approach eventually wins.

Switching rules while GREEN (AUTO mode): never before `green_min`; if the active queue is empty and someone else waits -> switch (gap-out); at `green_max` -> switch if someone waits; otherwise switch only if `best_other > active_score * (1 + hysteresis)` (hysteresis 0.25 stops flip-flopping). Ties: NORTH, EAST, SOUTH, WEST order.

Service: while GREEN, vehicles leave one at a time (emergency first, then arrival order); service time per vehicle: emergency 1 s, ordinary 2 s, truck/forklift 3 s.

**Emergency policy.** `POST /api/control/emergency` (or adding an EMERGENCY vehicle) stores an emergency vehicle and a command. Emergency vehicles take precedence over scoring in AUTO and MANUAL modes: if the active approach has no waiting emergency vehicle, YELLOW starts at once; ALL_RED follows; then the emergency approach gets GREEN. Multiple emergencies are served in request order. A second request for an approach that already has a waiting emergency is rejected (409). While an emergency is waiting, manual requests are rejected (409). A pending manual request that an emergency overtakes is marked SUPERSEDED.

**Manual mode.** A manual request switches to MANUAL mode, waits for min green, then goes through YELLOW and ALL_RED. In MANUAL mode the scheduler does not switch; the green holds until another request or return to AUTO.

## 10. API documentation
All responses: `{"ok": true, "data": ...}` or `{"ok": false, "error": {"code", "message", "details"}}`. `junction_id` (query or body) is optional and defaults to the first junction.

| Method & path | Purpose | Success | Errors |
|---|---|---|---|
| GET `/api/health` | DB reachability, row counts | 200 | |
| GET `/api/dashboard` | junction, per-direction data, metrics, recent events | 200 | 404, 422 |
| GET `/api/junctions`, `/api/junctions/<id>` | junction state | 200 | 404 |
| PATCH `/api/junctions/<id>/config` | change scheduler settings | 200 | 404, 422 |
| GET `/api/vehicles?direction=&status=&type=&limit=&offset=` | list (limit max 100) | 200 | 422 |
| POST `/api/vehicles` `{direction, vehicle_type, vehicle_code?}` | add vehicle (EMERGENCY creates an emergency request) | 201 | 400, 409, 422 |
| GET `/api/vehicles/<id>` | one vehicle | 200 | 404 |
| POST `/api/vehicles/<id>/serve` | release a vehicle (only while its approach is GREEN) | 200 | 404, 409 |
| PATCH `/api/vehicles/<id>` `{"status":"CANCELLED"}` | remove from queue | 200 | 404, 409, 422 |
| GET `/api/events?type=&severity=&limit=&offset=` | event history (newest first, limit max 100) | 200 | 422 |
| GET `/api/analytics` | queues, types, waits, timeline, event counts, emergency history | 200 | |
| POST `/api/control/mode` `{mode: AUTO\|MANUAL}` | change mode (repeat is harmless: `changed:false`) | 200 | 400, 422 |
| POST `/api/control/manual` `{direction}` | request next green | 202 | 409 (ALREADY_ACTIVE, ALREADY_PENDING, EMERGENCY_ACTIVE), 422 |
| POST `/api/control/emergency` `{direction, vehicle_code?}` | emergency priority | 202 | 409 (DUPLICATE_EMERGENCY), 422 |
| POST `/api/control/tick` `{seconds: 0.1-120}` | advance simulation | 200 | 422 |
| POST `/api/control/cycle` | advance until the signal changes (bounded) | 200 | |
| POST `/api/control/pause` `{paused: true\|false}` | pause / resume | 200 | 422 |
| POST `/api/control/reset` `{seed: true\|false}` | wipe vehicles/events/commands, restore state | 200 | |

Control endpoints return `{"result": ..., "dashboard": <fresh dashboard>}`.

Example - add a vehicle:
```
POST /api/vehicles   {"direction":"east","vehicle_type":"truck"}
201 {"ok":true,"data":{"id":9,"vehicle_code":"VEH-00009","direction":"EAST","vehicle_type":"TRUCK","status":"WAITING","wait_seconds":0.0,"is_demo":false,"junction_id":1,"arrival_time":"2026-10-11T04:28:16.053Z","served_time":null}}
```
Example - validation error:
```
POST /api/vehicles   {"direction":"up","vehicle_type":"truck"}
422 {"ok":false,"error":{"code":"INVALID_DIRECTION","message":"'direction' must be one of: NORTH, EAST, SOUTH, WEST.","details":{"field":"direction","allowed":["NORTH","EAST","SOUTH","WEST"]}}}
```
Example - manual request:
```
POST /api/control/manual   {"direction":"SOUTH"}
202 {"ok":true,"data":{"result":{"command_id":1,"direction":"SOUTH","message":"SOUTH will receive green after the safe YELLOW and ALL-RED phases."},"dashboard":{...}}}
```
Rejected control requests (409/422 from the engine) are also stored as `REQUEST_REJECTED` events (severity WARNING). Malformed JSON (400) and unknown resources (404) are not.

## 11. Installation and run (Windows)
Requires Python 3.11+ (`py --version`).
```bat
cd opscore-traffic
py -m venv venv
venv\Scripts\activate
pip install -r requirements.txt
python app.py
```
Open http://127.0.0.1:5000. (PowerShell: if activation is blocked, run `Set-ExecutionPolicy -Scope Process RemoteSigned` first.)

Configuration (optional): copy `.env.example` to `.env`, or set variables, e.g. `set OPSCORE_ENV=production` (cmd) / `$env:OPSCORE_ENV="production"` (PowerShell). The Flask development server is for demos; for real hosting use a production WSGI server (not set up or tested here).

**Charts and internet.** Chart.js is loaded from jsDelivr (pinned 4.4.1). For offline demos, download that file once and save it as `static/vendor/chart.umd.min.js`; the page falls back to it automatically. Without Chart.js everything else works and chart panels show an explanatory message.

## 12. Running the tests
```bat
pip install -r requirements-dev.txt
pytest
```
or, with no extra packages: `python -m unittest discover -s tests -t .`

Tests use a temporary SQLite file per test and a `FakeClock`; nothing sleeps. They cover startup, DB initialisation, persistence across restarts, vehicle validation and duplicates, queue counts, scoring, starvation, hysteresis, state-machine transitions, a 400-step randomised safety test (never two lit signals, only legal phase changes), emergency/manual/auto behaviour, event logging, analytics, error handling and the 500 handler (no stack trace in the response).

## 13. Sample workflow
1. Open the dashboard: NORTH is green and serving demo vehicles.
2. Click **Simulate one cycle**: watch GREEN -> YELLOW -> ALL RED -> next GREEN.
3. Add a truck on WEST, then an ambulance on SOUTH (Control Center): the signal goes YELLOW immediately, passes ALL RED, then SOUTH turns green.
4. Click **East** under manual control: mode becomes MANUAL; EAST gets green after the safe sequence and stays green.
5. Return to **Automatic**; open Analytics and Event Logs to see recorded data.

Screenshots: run the app, open each page, and capture them (Windows: Win+Shift+S). Store them in `docs/screenshots/` for your report.

## 14. Known limitations
- Single-phase plan (opposite approaches cannot run together), no turns or pedestrians.
- Vehicles are abstract queue entries, not sensor data. Waits are in *simulated* seconds.
- `sqlite3` instead of SQLAlchemy (section 5). No login or roles.
- Real-time progress is computed lazily on requests; with no browser open the simulation does not advance.
- Chart rendering needs Chart.js (CDN or vendored file).
- The 3D view is a lightweight painter's-algorithm renderer (not WebGL): objects are depth-sorted by their centres, so very close objects can occasionally overlap oddly when the camera is rotated to extreme angles.
- Verified in a headless Chromium session with a stubbed Chart.js; real Chart.js rendering and pytest were not executed in the build environment. Use the manual checklist below.

**Manual browser checklist:** dashboard loads without console errors; signal lights change after Simulate one cycle; emergency button turns the signal YELLOW (never straight GREEN); duplicate emergency shows an error toast; pause freezes the clock; charts show data after a few vehicles are served; stopping the server shows the red banner; resizing to phone width has no sideways scrolling.

## 15. Future improvements
SQLAlchemy/Alembic migrations, multi-junction coordination, compatible-movement phases (N+S together), real detector input, authentication, WebSockets, a production WSGI deployment.

## 16. Static version for Netlify / Vercel / GitHub Pages (optional)
Netlify, Vercel and GitHub Pages host static files, so they cannot run the Flask server. For a shareable demo link, `build_static.py` builds **one HTML file** (`static_site/index.html`) that contains the same dashboard plus `static/js/static-api.js`, a JavaScript port of the backend (state machine, scheduler, emergency/manual logic, events, analytics). Data is stored in the visitor's browser (`localStorage`), so each visitor has their own simulation.
```bat
python build_static.py
```
Deploy: **Netlify** - open app.netlify.com/drop and drag the `static_site` folder. **Vercel** - `npx vercel` inside `static_site`, or import the folder from GitHub. **GitHub Pages** - put `index.html` in a repository and enable Pages.

Important: this is a *demo build*. The graded Python/Flask backend, SQLite database and pytest-style tests are **not** part of it. Submit the Flask project; use the static link only to show the interface. The JavaScript port has its own tests: `node tests_js/static-api.test.js` (18 tests, run and passing in the build environment). Because Python and JavaScript are two separate implementations, keep them in sync if you change the rules.
