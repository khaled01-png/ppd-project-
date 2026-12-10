/* OpsCore traffic engine (Node.js in-memory implementation).
 * Preserves the exact state machine, scheduler, validation, emergency/manual logic,
 * analytics, and event logging of the Flask/SQLite backend using in-memory storage. */
'use strict';

const DIRS = ['NORTH', 'EAST', 'SOUTH', 'WEST'];
const TYPES = ['EMERGENCY', 'TRUCK', 'FORKLIFT', 'ORDINARY'];
const MODES = ['AUTO', 'MANUAL'];
const EVENT_TYPES = [
  'VEHICLE_ARRIVAL',
  'VEHICLE_SERVED',
  'SIGNAL_TRANSITION',
  'EMERGENCY_REQUEST',
  'EMERGENCY_SERVED',
  'MANUAL_OVERRIDE',
  'MODE_CHANGE',
  'REQUEST_REJECTED',
  'SIMULATION_RESET',
  'SIMULATION_CONTROL',
  'CONFIG_CHANGE',
  'SYSTEM',
];
const SEVERITIES = ['INFO', 'SUCCESS', 'WARNING', 'CRITICAL'];
const EPS = 1e-9;
const KEY = 'opscore.state.v1';

const DEFAULT = {
  green_min: 6,
  green_max: 20,
  yellow: 3,
  all_red: 2,
  weights: { EMERGENCY: 100, TRUCK: 4, FORKLIFT: 2, ORDINARY: 1 },
  service_seconds: { EMERGENCY: 1, TRUCK: 3, FORKLIFT: 3, ORDINARY: 2 },
  priority_weight: 1,
  queue_weight: 0.5,
  wait_weight: 0.5,
  starvation_threshold: 40,
  starvation_bonus: 150,
  hysteresis: 0.25,
  arrival_rate: 0,
  auto_cap: 24,
};

const INT_CFG = {
  green_min: [2, 120],
  green_max: [5, 300],
  yellow: [1, 10],
  all_red: [1, 10],
  starvation_threshold: [5, 600],
  auto_cap: [4, 60],
};

const NUM_CFG = {
  hysteresis: [0, 2],
  priority_weight: [0, 100],
  queue_weight: [0, 100],
  wait_weight: [0, 100],
  starvation_bonus: [0, 10000],
  arrival_rate: [0, 2],
};

const DEMO = [
  ['NORTH', 'ORDINARY'],
  ['NORTH', 'TRUCK'],
  ['NORTH', 'ORDINARY'],
  ['EAST', 'ORDINARY'],
  ['EAST', 'FORKLIFT'],
  ['SOUTH', 'ORDINARY'],
  ['SOUTH', 'ORDINARY'],
  ['WEST', 'TRUCK'],
];

const ALLOWED = { GREEN: ['YELLOW'], YELLOW: ['ALL_RED'], ALL_RED: ['GREEN'] };

class DomainError extends Error {
  constructor(code, message, status, details) {
    super(message);
    this.code = code;
    this.status = status || 400;
    this.details = details || {};
    this.log = this.status !== 404 && this.status !== 400;
  }
}

class ApiError extends Error {
  constructor(message, code, status, details) {
    super(message);
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

const NotFound = (code, msg) => new DomainError(code, msg, 404);

/* ---------- validation ---------- */
const oneOf = (v, list, field, code) => {
  if (typeof v !== 'string' || !list.includes(v.trim().toUpperCase())) {
    throw new DomainError(code, `'${field}' must be one of: ${list.join(', ')}.`, 422, { field, allowed: list });
  }
  return v.trim().toUpperCase();
};

const vDir = (v) => oneOf(v, DIRS, 'direction', 'INVALID_DIRECTION');
const vType = (v) => oneOf(v, TYPES, 'vehicle_type', 'INVALID_VEHICLE_TYPE');
const vMode = (v) => oneOf(v, MODES, 'mode', 'INVALID_MODE');

const vCode = (v) => {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v !== 'string' || !/^[A-Za-z0-9_-]{3,32}$/.test(v)) {
    throw new DomainError(
      'INVALID_VEHICLE_CODE',
      "'vehicle_code' must be 3-32 characters: letters, digits, '-' or '_'.",
      422,
      { field: 'vehicle_code' }
    );
  }
  return v;
};

const vNum = (v, field, lo, hi, isInt) => {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new DomainError('INVALID_NUMBER', `'${field}' must be a number.`, 422, { field });
  }
  if (isInt && !Number.isInteger(v)) {
    throw new DomainError('INVALID_NUMBER', `'${field}' must be a whole number.`, 422, { field });
  }
  if (v < lo || v > hi) {
    throw new DomainError('OUT_OF_RANGE', `'${field}' must be between ${lo} and ${hi}.`, 422, { field, min: lo, max: hi });
  }
  return v;
};

const mergeCfg = (o) => {
  const c = JSON.parse(JSON.stringify(DEFAULT));
  for (const k in o || {}) {
    if (o[k] && typeof o[k] === 'object' && c[k] && typeof c[k] === 'object') {
      Object.assign(c[k], o[k]);
    } else {
      c[k] = o[k];
    }
  }
  return c;
};

/* ---------- scheduler ---------- */
function scoresOf(waiting, now, cfg) {
  const out = {};
  DIRS.forEach((d) => {
    const q = waiting.filter((v) => v.direction === d);
    const load = q.reduce((a, v) => a + cfg.weights[v.vehicle_type], 0);
    const oldest = q.reduce((m, v) => Math.max(m, now - v.arrival_sim), 0);
    const T = cfg.starvation_threshold;
    const bonus = q.length && oldest >= T ? cfg.starvation_bonus * (1 + (oldest - T) / T) : 0;
    const pt = cfg.priority_weight * load;
    const qt = cfg.queue_weight * q.length;
    const wt = cfg.wait_weight * oldest;
    out[d] = {
      queue: q.length,
      priority_load: load,
      oldest_wait: Math.max(0, oldest),
      priority_term: pt,
      queue_term: qt,
      wait_term: wt,
      starvation_bonus: bonus,
      emergency: q.some((v) => v.vehicle_type === 'EMERGENCY'),
      score: pt + qt + wt + bonus,
    };
  });
  return out;
}

function pickBest(sc, exclude) {
  let best = null;
  DIRS.forEach((d) => {
    if (d !== exclude && sc[d].queue > 0 && (best === null || sc[d].score > sc[best].score)) {
      best = d;
    }
  });
  return best;
}

function shouldSwitch(sc, active, elapsed, cfg) {
  if (elapsed < cfg.green_min) return [null, 'minimum green not yet reached'];
  const best = pickBest(sc, active);
  if (best === null) return [null, 'no other approach is waiting'];
  const cur = sc[active];
  if (cur.queue === 0) return [best, 'active queue empty (gap-out)'];
  if (elapsed >= cfg.green_max) return [best, 'maximum green reached'];
  if (sc[best].score > cur.score * (1 + cfg.hysteresis)) return [best, 'higher priority score'];
  return [null, 'active approach still has the best claim'];
}

function createMemoryStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => {
      m.set(k, String(v));
    },
  };
}

function makeApi(opts) {
  const options = opts || {};
  const clock = options.clock || (() => Date.now() / 1000);
  const storage = options.storage || createMemoryStorage();
  const maxCatchup = options.maxCatchup || Number(process.env.OPSCORE_MAX_CATCHUP) || 30;
  const seedDemo = options.seedDemo !== undefined ? options.seedDemo : process.env.OPSCORE_SEED_DEMO !== '0';
  const started = clock();
  let st;

  function fresh() {
    const s = {
      ids: {},
      vehicles: [],
      events: [],
      commands: [],
      j: {
        id: 1,
        name: 'Junction 1',
        location: 'Demo four-way intersection (simulated)',
        mode: 'AUTO',
        paused: 0,
        phase: 'GREEN',
        active: 'NORTH',
        next: null,
        phase_started: 0,
        sim_time: 0,
        last_sync: clock(),
        service_credit: 0,
        cfg: mergeCfg({ arrival_rate: 0.3 }),
        updated_at: '',
      },
    };
    st = s;
    log('SYSTEM', 'INFO', 'Junction created (simulation only - not connected to real signals)');
    if (seedDemo) seed();
    return s;
  }

  function load() {
    try {
      const raw = storage.getItem(KEY);
      if (raw) {
        const s = JSON.parse(raw);
        if (s && s.j && s.j.cfg) return s;
      }
    } catch {
      /* ignore corrupt storage */
    }
    return fresh();
  }

  function save() {
    try {
      storage.setItem(KEY, JSON.stringify(st));
    } catch {
      /* ignore storage failures */
    }
  }

  const iso = () => new Date(clock() * 1000).toISOString();
  const nid = (k) => (st.ids[k] = (st.ids[k] || 0) + 1);
  const J = () => st.j;
  const cap = (s) => s.charAt(0) + s.slice(1).toLowerCase();

  function log(type, sev, desc, details) {
    st.events.push({
      id: nid('e'),
      junction_id: 1,
      event_type: type,
      severity: sev,
      description: desc,
      details: details || {},
      created_at: iso(),
      sim_time: J().sim_time,
    });
    if (st.events.length > 600) st.events.splice(0, st.events.length - 600);
  }

  function seed() {
    DEMO.forEach((d, i) => insertVehicle(d[0], d[1], 'DEMO-' + String(i + 1).padStart(3, '0'), true, false));
    log('SYSTEM', 'INFO', 'Demo data loaded: ' + DEMO.length + ' simulated vehicles (labelled DEMO)');
  }

  function insertVehicle(d, t, code, demo, logArrival) {
    const v = {
      id: nid('v'),
      vehicle_code: code,
      junction_id: 1,
      direction: d,
      vehicle_type: t,
      status: 'WAITING',
      arrival_time: iso(),
      arrival_sim: J().sim_time,
      served_time: null,
      served_sim: null,
      wait_seconds: null,
      is_demo: !!demo,
    };
    st.vehicles.push(v);
    if (st.vehicles.length > 1500) {
      const i = st.vehicles.findIndex((x) => x.status !== 'WAITING');
      if (i >= 0) st.vehicles.splice(i, 1);
    }
    if (logArrival !== false) {
      log('VEHICLE_ARRIVAL', 'INFO', `${code} (${cap(t)}) joined the ${d} queue`, {
        vehicle_code: code,
        direction: d,
        vehicle_type: t,
      });
    }
    return v;
  }

  const waiting = () =>
    st.vehicles
      .filter((v) => v.status === 'WAITING')
      .sort((a, b) => (b.vehicle_type === 'EMERGENCY') - (a.vehicle_type === 'EMERGENCY') || a.id - b.id);

  function transition(to, dir) {
    const j = J();
    if (!ALLOWED[j.phase].includes(to)) {
      throw new DomainError('INVALID_TRANSITION', `${j.phase} -> ${to} is not a legal transition`, 409);
    }
    if (to === 'GREEN') {
      if (!DIRS.includes(dir)) throw new DomainError('INVALID_TRANSITION', 'GREEN needs a valid direction', 409);
      j.active = dir;
    }
    j.phase = to;
    j.phase_started = j.sim_time;
  }

  const signals = () => {
    const j = J();
    const s = {};
    DIRS.forEach((d) => {
      s[d] = j.phase !== 'ALL_RED' && j.active === d ? j.phase : 'RED';
    });
    return s;
  };

  function sync() {
    const j = J();
    const now = clock();
    if (!j.paused) advance(Math.max(0, Math.min(now - j.last_sync, maxCatchup)));
    j.last_sync = now;
  }

  function advance(sec) {
    let rem = sec;
    while (rem > EPS) {
      const dt = Math.min(1, rem);
      step(dt);
      rem -= dt;
    }
  }

  function step(dt) {
    const j = J();
    const cfg = j.cfg;
    j.sim_time += dt;
    if (cfg.arrival_rate > 0) autoArrival(dt);
    const el = j.sim_time - j.phase_started;
    if (j.phase === 'GREEN') {
      serve(dt);
      consider();
    } else if (j.phase === 'YELLOW' && el >= cfg.yellow - EPS) {
      transition('ALL_RED');
      log('SIGNAL_TRANSITION', 'INFO', `${j.active} YELLOW -> RED (all-red clearance)`, {
        direction: j.active,
        from: 'YELLOW',
        to: 'ALL_RED',
      });
    } else if (j.phase === 'ALL_RED' && el >= cfg.all_red - EPS) {
      grantGreen();
    }
  }

  function rnd(seedVal) {
    let t = (seedVal + 0x6d2b79f5) | 0;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  function autoArrival(dt) {
    const j = J();
    const cfg = j.cfg;
    const base = Math.round(j.sim_time * 1000) * 7919 + 1;
    if (rnd(base) >= cfg.arrival_rate * dt) return;
    if (st.vehicles.filter((v) => v.status === 'WAITING').length >= cfg.auto_cap) return;
    const d = DIRS[Math.floor(rnd(base + 1) * 4)];
    const r = rnd(base + 2);
    const t = r < 0.72 ? 'ORDINARY' : r < 0.88 ? 'TRUCK' : 'FORKLIFT';
    const code = vehicleCode(null, 'SIM');
    insertVehicle(d, t, code, false, false);
    log('VEHICLE_ARRIVAL', 'INFO', `${code} (${cap(t)}) joined the ${d} queue (auto traffic)`, {
      vehicle_code: code,
      direction: d,
      vehicle_type: t,
      auto: true,
    });
  }

  function serve(dt) {
    const j = J();
    j.service_credit += dt;
    const q = waiting().filter((v) => v.direction === j.active);
    while (q.length) {
      const cost = j.cfg.service_seconds[q[0].vehicle_type];
      if (j.service_credit + EPS < cost) break;
      j.service_credit -= cost;
      markServed(q.shift());
    }
    if (!q.length) j.service_credit = 0;
  }

  function markServed(v) {
    const j = J();
    const wait = Math.max(0, j.sim_time - v.arrival_sim);
    v.status = 'SERVED';
    v.served_time = iso();
    v.served_sim = j.sim_time;
    v.wait_seconds = wait;
    log('VEHICLE_SERVED', 'SUCCESS', `${v.vehicle_code} (${cap(v.vehicle_type)}) departed ${v.direction} after ${Math.round(wait)}s`, {
      vehicle_code: v.vehicle_code,
      direction: v.direction,
      wait_seconds: Math.round(wait * 10) / 10,
    });
    if (v.vehicle_type === 'EMERGENCY') {
      st.commands.forEach((c) => {
        if (c.vehicle_id === v.id && c.command_type === 'EMERGENCY') {
          c.status = 'COMPLETED';
          c.completed_at = iso();
        }
      });
      log('EMERGENCY_SERVED', 'SUCCESS', `Emergency vehicle ${v.vehicle_code} cleared ${v.direction} (waited ${Math.round(wait)}s)`, {
        vehicle_code: v.vehicle_code,
        direction: v.direction,
        wait_seconds: Math.round(wait * 10) / 10,
      });
    }
  }

  function emTarget(w) {
    const j = J();
    const ems = w.filter((v) => v.vehicle_type === 'EMERGENCY');
    if (!ems.length) return null;
    if (j.phase === 'GREEN' && ems.some((v) => v.direction === j.active)) return null;
    return ems.reduce((a, b) => (b.id < a.id ? b : a)).direction;
  }

  function consider() {
    const j = J();
    const cfg = j.cfg;
    const el = j.sim_time - j.phase_started;
    const w = waiting();
    const em = emTarget(w);
    if (em) {
      beginYellow(em, 'emergency priority', true);
      return;
    }
    if (j.next) {
      if (el >= cfg.green_min - EPS) beginYellow(j.next, 'manual request');
      return;
    }
    if (j.mode === 'AUTO') {
      const r = shouldSwitch(scoresOf(w, j.sim_time, cfg), j.active, el, cfg);
      if (r[0]) beginYellow(r[0], r[1]);
    }
  }

  function beginYellow(target, reason, isEmergency) {
    const j = J();
    const prev = j.active;
    transition('YELLOW');
    j.next = target;
    if (isEmergency) supersedeManual(target);
    log('SIGNAL_TRANSITION', isEmergency ? 'WARNING' : 'INFO', `${prev} GREEN -> YELLOW; next approach ${target} (${reason})`, {
      direction: prev,
      from: 'GREEN',
      to: 'YELLOW',
      next: target,
      reason,
    });
  }

  function grantGreen() {
    const j = J();
    const prev = j.active;
    const w = waiting();
    const em = emTarget(w);
    let target;
    let reason;
    if (em) {
      target = em;
      reason = 'emergency priority';
      if (j.next && j.next !== em) supersedeManual(em);
    } else if (j.next) {
      target = j.next;
      reason = 'scheduled / requested';
    } else if (j.mode === 'AUTO') {
      target = pickBest(scoresOf(w, j.sim_time, j.cfg), null) || prev;
      reason = 'best score';
    } else {
      target = prev;
      reason = 'manual mode: holding approach';
    }
    transition('GREEN', target);
    j.next = null;
    j.service_credit = 0;
    ackCommands(target);
    log('SIGNAL_TRANSITION', 'SUCCESS', `${target} RED -> GREEN (${reason})`, {
      direction: target,
      from: 'ALL_RED',
      to: 'GREEN',
      reason,
    });
  }

  function ackCommands(d) {
    const now = iso();
    st.commands.forEach((c) => {
      if (c.status !== 'PENDING' || c.direction !== d) return;
      if (c.command_type === 'MANUAL') {
        c.status = 'COMPLETED';
        c.acknowledged_at = now;
        c.completed_at = now;
      } else if (c.command_type === 'EMERGENCY') {
        c.status = 'ACKNOWLEDGED';
        c.acknowledged_at = now;
      }
    });
  }

  function supersedeManual(keep) {
    st.commands.forEach((c) => {
      if (c.command_type === 'MANUAL' && c.status === 'PENDING' && (keep == null || c.direction !== keep)) {
        c.status = 'SUPERSEDED';
        c.completed_at = iso();
      }
    });
  }

  function newCommand(type, d, vid, status) {
    const c = {
      id: nid('c'),
      junction_id: 1,
      command_type: type,
      direction: d,
      status: status || 'PENDING',
      vehicle_id: vid || null,
      created_at: iso(),
      acknowledged_at: null,
      completed_at: null,
    };
    st.commands.push(c);
    return c;
  }

  function vehicleCode(requested, prefix) {
    if (requested) {
      if (st.vehicles.some((v) => v.vehicle_code === requested)) {
        throw new DomainError('DUPLICATE_VEHICLE', `Vehicle code '${requested}' already exists.`, 409, { field: 'vehicle_code' });
      }
      return requested;
    }
    let n = (st.ids.v || 0) + 1;
    let code;
    do {
      code = prefix + '-' + String(n).padStart(5, '0');
      n++;
    } while (st.vehicles.some((v) => v.vehicle_code === code));
    return code;
  }

  function vOut(v) {
    const o = Object.assign({}, v);
    o.wait_seconds =
      v.status === 'WAITING'
        ? Math.round(Math.max(0, J().sim_time - v.arrival_sim) * 10) / 10
        : v.wait_seconds == null
          ? null
          : Math.round(v.wait_seconds * 10) / 10;
    delete o.arrival_sim;
    delete o.served_sim;
    return o;
  }

  function tx(action, fn) {
    const backup = JSON.stringify(st);
    try {
      const r = fn();
      J().updated_at = iso();
      save();
      return r;
    } catch (e) {
      st = JSON.parse(backup);
      if (e instanceof DomainError && e.log) {
        log('REQUEST_REJECTED', 'WARNING', `${action} rejected: ${e.message}`, { code: e.code, action });
        save();
      }
      throw e;
    }
  }

  const read = (fn) =>
    tx('Read', () => {
      sync();
      return fn();
    });

  function addVehicle(b) {
    return tx('Add vehicle', () => {
      const d = vDir(b.direction);
      const t = vType(b.vehicle_type);
      const code = vCode(b.vehicle_code);
      sync();
      if (t === 'EMERGENCY') return emergency(d, code);
      const v = insertVehicle(d, t, vehicleCode(code, 'VEH'), false, true);
      return vOut(v);
    });
  }

  function emergency(d, code) {
    const j = J();
    if (st.vehicles.some((v) => v.status === 'WAITING' && v.vehicle_type === 'EMERGENCY' && v.direction === d)) {
      throw new DomainError('DUPLICATE_EMERGENCY', `An emergency request for ${d} is already active.`, 409, { direction: d });
    }
    const v = insertVehicle(d, 'EMERGENCY', vehicleCode(code, 'EMG'), false, false);
    const c = newCommand('EMERGENCY', d, v.id);
    log('EMERGENCY_REQUEST', 'CRITICAL', `Emergency vehicle ${v.vehicle_code} requested priority on ${d}`, {
      vehicle_code: v.vehicle_code,
      direction: d,
      command_id: c.id,
      mode: j.mode,
    });
    if (j.phase === 'GREEN' && j.active === d) ackCommands(d);
    else if (j.phase === 'GREEN') consider();
    const out = vOut(v);
    out.command_id = c.id;
    return out;
  }

  function manual(b) {
    return tx('Manual request', () => {
      const d = vDir(b.direction);
      sync();
      const j = J();
      if (waiting().some((v) => v.vehicle_type === 'EMERGENCY')) {
        throw new DomainError(
          'EMERGENCY_ACTIVE',
          'An emergency vehicle is waiting; manual requests are blocked until it has been served.',
          409
        );
      }
      if (j.phase === 'GREEN' && j.active === d) {
        throw new DomainError('ALREADY_ACTIVE', `${d} already has green.`, 409, { direction: d });
      }
      if (j.phase !== 'GREEN' && j.next === d) {
        throw new DomainError('ALREADY_PENDING', `${d} is already the next approach.`, 409, { direction: d });
      }
      if (j.mode !== 'MANUAL') {
        j.mode = 'MANUAL';
        log('MODE_CHANGE', 'INFO', 'Mode changed to MANUAL (manual direction request)', { from: 'AUTO', to: 'MANUAL' });
      }
      supersedeManual(null);
      const c = newCommand('MANUAL', d);
      j.next = d;
      log('MANUAL_OVERRIDE', 'INFO', `Manual request: give ${d} the next green`, { direction: d, command_id: c.id });
      if (j.phase === 'GREEN') consider();
      return {
        command_id: c.id,
        direction: d,
        message: `${d} will receive green after the safe YELLOW and ALL-RED phases.`,
      };
    });
  }

  function setMode(b) {
    return tx('Mode change', () => {
      const m = vMode(b.mode);
      sync();
      const j = J();
      if (j.mode === m) return { mode: m, changed: false, message: `Already in ${m} mode.` };
      const old = j.mode;
      j.mode = m;
      if (m === 'AUTO' && j.phase === 'GREEN') {
        j.next = null;
        supersedeManual(null);
      }
      const c = newCommand('MODE', null, null, 'COMPLETED');
      c.completed_at = iso();
      log('MODE_CHANGE', 'INFO', `Mode changed ${old} -> ${m}`, { from: old, to: m });
      return { mode: m, changed: true, message: `Mode set to ${m}.` };
    });
  }

  function setPaused(b) {
    return tx('Pause/resume', () => {
      const paused = b.paused === undefined ? true : b.paused;
      if (typeof paused !== 'boolean') {
        throw new DomainError('INVALID_FIELD', "'paused' must be true or false.", 400);
      }
      sync();
      const j = J();
      if (!!j.paused === paused) return { paused, changed: false };
      j.paused = paused ? 1 : 0;
      j.last_sync = clock();
      log('SIMULATION_CONTROL', 'INFO', paused ? 'Simulation paused' : 'Simulation resumed');
      return { paused, changed: true };
    });
  }

  function tick(b) {
    return tx('Tick', () => {
      const s = vNum(b.seconds === undefined ? 1 : b.seconds, 'seconds', 0.1, 120);
      sync();
      advance(s);
      return { advanced_seconds: s };
    });
  }

  function cycle() {
    return tx('Simulate cycle', () => {
      sync();
      const j = J();
      const cfg = j.cfg;
      const limit = Math.floor(cfg.green_max + cfg.yellow + cfg.all_red + 5);
      let left = j.phase !== 'GREEN';
      let seconds = 0;
      let completed = false;
      for (let i = 0; i < limit; i++) {
        step(1);
        seconds++;
        if (j.phase !== 'GREEN') left = true;
        else if (left) {
          completed = true;
          break;
        }
      }
      const msg = completed
        ? `Simulated ${seconds}s: signal changed to ${j.active} GREEN.`
        : `Simulated ${seconds}s: no signal change (no competing demand or manual hold).`;
      log('SIMULATION_CONTROL', 'INFO', msg);
      return { advanced_seconds: seconds, completed_cycle: completed, message: msg };
    });
  }

  function updateConfig(b) {
    return tx('Settings update', () => {
      if (!b || typeof b !== 'object' || Array.isArray(b) || !Object.keys(b).length) {
        throw new DomainError('INVALID_CONFIG', 'Send a JSON object with the settings to change.', 422);
      }
      const allowed = Object.keys(INT_CFG).concat(Object.keys(NUM_CFG), ['weights', 'service_seconds']);
      const unknown = Object.keys(b).filter((k) => !allowed.includes(k));
      if (unknown.length) {
        throw new DomainError('UNKNOWN_SETTING', `Unknown setting(s): ${unknown.sort().join(', ')}.`, 422, {
          allowed: allowed.sort(),
        });
      }
      const cfg = JSON.parse(JSON.stringify(J().cfg));
      for (const k in b) {
        if (INT_CFG[k]) {
          cfg[k] = vNum(b[k], k, INT_CFG[k][0], INT_CFG[k][1], true);
        } else if (NUM_CFG[k]) {
          cfg[k] = vNum(b[k], k, NUM_CFG[k][0], NUM_CFG[k][1]);
        } else {
          if (!b[k] || typeof b[k] !== 'object' || Array.isArray(b[k])) {
            throw new DomainError('INVALID_CONFIG', `'${k}' must be an object keyed by vehicle type.`, 422);
          }
          for (const t in b[k]) {
            cfg[k][vType(t)] = vNum(b[k][t], `${k}.${t}`, k === 'service_seconds' ? 0.5 : 0, 1000);
          }
        }
      }
      if (cfg.green_min > cfg.green_max) {
        throw new DomainError('INVALID_CONFIG', 'green_min cannot exceed green_max.', 422);
      }
      J().cfg = cfg;
      log('CONFIG_CHANGE', 'INFO', `Scheduler settings updated: ${Object.keys(b).sort().join(', ')}`, {
        changed: Object.keys(b).sort(),
      });
      return pub();
    });
  }

  function reset(b) {
    return tx('Reset', () => {
      const seedIt = b.seed === undefined ? true : b.seed;
      if (typeof seedIt !== 'boolean') {
        throw new DomainError('INVALID_FIELD', "'seed' must be true or false.", 400);
      }
      const j = J();
      st.vehicles = [];
      st.commands = [];
      st.events = [];
      Object.assign(j, {
        mode: 'AUTO',
        paused: 0,
        phase: 'GREEN',
        active: 'NORTH',
        next: null,
        phase_started: 0,
        sim_time: 0,
        last_sync: clock(),
        service_credit: 0,
      });
      log('SIMULATION_RESET', 'WARNING', 'Simulation reset to a clean demo state');
      if (seedIt) seed();
      return { seeded: seedIt };
    });
  }

  function serveVehicle(id) {
    const v0 = st.vehicles.find((v) => v.id === id);
    if (!v0) throw NotFound('VEHICLE_NOT_FOUND', `Vehicle ${id} does not exist.`);
    return tx('Release vehicle', () => {
      sync();
      const j = J();
      const v = st.vehicles.find((x) => x.id === id);
      if (v.status !== 'WAITING') {
        throw new DomainError('NOT_WAITING', `Vehicle ${v.vehicle_code} is already ${v.status}.`, 409);
      }
      if (!(j.phase === 'GREEN' && j.active === v.direction)) {
        throw new DomainError(
          'NOT_ACTIVE_DIRECTION',
          `${v.direction} does not have a green signal; the vehicle cannot be released.`,
          409
        );
      }
      markServed(v);
      return vOut(v);
    });
  }

  function cancelVehicle(id) {
    if (!st.vehicles.find((v) => v.id === id)) {
      throw NotFound('VEHICLE_NOT_FOUND', `Vehicle ${id} does not exist.`);
    }
    return tx('Cancel vehicle', () => {
      sync();
      const v = st.vehicles.find((x) => x.id === id);
      if (v.status !== 'WAITING') {
        throw new DomainError('NOT_WAITING', `Vehicle ${v.vehicle_code} is already ${v.status}.`, 409);
      }
      v.status = 'CANCELLED';
      if (v.vehicle_type === 'EMERGENCY') {
        st.commands.forEach((c) => {
          if (c.vehicle_id === v.id && c.command_type === 'EMERGENCY' && ['PENDING', 'ACKNOWLEDGED'].includes(c.status)) {
            c.status = 'REJECTED';
            c.completed_at = iso();
          }
        });
      }
      log('SYSTEM', 'INFO', `${v.vehicle_code} removed from the ${v.direction} queue (cancelled)`);
      return vOut(v);
    });
  }

  const r1 = (x) => Math.round(x * 10) / 10;
  const r2 = (x) => Math.round(x * 100) / 100;

  function pub() {
    const j = J();
    const el = j.sim_time - j.phase_started;
    const cfg = j.cfg;
    const cd = j.phase === 'YELLOW' ? Math.max(0, cfg.yellow - el) : j.phase === 'ALL_RED' ? Math.max(0, cfg.all_red - el) : null;
    return {
      id: 1,
      name: j.name,
      location: j.location,
      mode: j.mode,
      paused: !!j.paused,
      phase: j.phase,
      active_direction: j.active,
      next_direction: j.next,
      signals: signals(),
      sim_time: r1(j.sim_time),
      phase_elapsed: r1(el),
      countdown_seconds: cd === null ? null : r1(cd),
      min_green_remaining: j.phase === 'GREEN' ? r1(Math.max(0, cfg.green_min - el)) : null,
      config: cfg,
      updated_at: j.updated_at,
    };
  }

  function pageArgs(q, def) {
    const l = q.get('limit') === null ? def : Number(q.get('limit'));
    const o = q.get('offset') === null ? 0 : Number(q.get('offset'));
    if (!Number.isInteger(l) || !Number.isInteger(o) || l < 1 || o < 0) {
      throw new DomainError('INVALID_PAGINATION', 'limit and offset must be integers (limit >= 1, offset >= 0).', 422);
    }
    return { limit: Math.min(l, 100), offset: o };
  }

  function listEvents(q, lim) {
    const page = pageArgs(q, 25);
    let items = st.events.slice().reverse();
    const t = q.get('type');
    const s = q.get('severity');
    if (t) {
      if (!EVENT_TYPES.includes(t.toUpperCase())) {
        throw new DomainError('INVALID_EVENT_TYPE', 'Unknown event type.', 422, { allowed: EVENT_TYPES });
      }
      items = items.filter((e) => e.event_type === t.toUpperCase());
    }
    if (s) {
      if (!SEVERITIES.includes(s.toUpperCase())) {
        throw new DomainError('INVALID_SEVERITY', 'Unknown severity.', 422, { allowed: SEVERITIES });
      }
      items = items.filter((e) => e.severity === s.toUpperCase());
    }
    const limit = lim || page.limit;
    return { items: items.slice(page.offset, page.offset + limit), total: items.length, limit, offset: page.offset };
  }

  function snapshot() {
    const j = J();
    const w = waiting();
    const sc = scoresOf(w, j.sim_time, j.cfg);
    const sg = signals();
    const directions = {};
    DIRS.forEach((d) => {
      const q = w.filter((v) => v.direction === d);
      const bt = {};
      q.forEach((v) => {
        bt[v.vehicle_type] = (bt[v.vehicle_type] || 0) + 1;
      });
      const s = sc[d];
      const last = st.events
        .slice()
        .reverse()
        .find((e) => e.event_type === 'SIGNAL_TRANSITION' && e.details.direction === d);
      directions[d] = {
        signal: sg[d],
        queue: s.queue,
        by_type: bt,
        oldest_wait: r1(s.oldest_wait),
        score: r2(s.score),
        breakdown: {
          priority_term: r2(s.priority_term),
          queue_term: r2(s.queue_term),
          wait_term: r2(s.wait_term),
          starvation_bonus: r2(s.starvation_bonus),
        },
        has_emergency: s.emergency,
        last_update: last ? last.created_at : null,
        preview: q.slice(0, 12).map((v) => ({ id: v.id, code: v.vehicle_code, type: v.vehicle_type, demo: !!v.is_demo })),
      };
    });
    const served = st.vehicles.filter((v) => v.status === 'SERVED');
    return {
      junction: pub(),
      directions,
      metrics: {
        total_vehicles: st.vehicles.length,
        waiting: w.length,
        served: served.length,
        avg_wait_seconds: served.length ? r1(served.reduce((a, v) => a + v.wait_seconds, 0) / served.length) : null,
        active_junctions: j.paused ? 0 : 1,
        emergency_requests: st.commands.filter((c) => c.command_type === 'EMERGENCY').length,
        emergencies_open: w.filter((v) => v.vehicle_type === 'EMERGENCY').length,
        current_phase: j.phase,
        mode: j.mode,
        simulator: j.paused ? 'PAUSED' : 'RUNNING',
      },
      recent_events: listEvents(new URLSearchParams(), 12).items,
      server_time: iso(),
    };
  }

  function analytics() {
    const waitingBy = {};
    const types = {};
    const wbd = {};
    DIRS.forEach((d) => {
      waitingBy[d] = 0;
      wbd[d] = { avg_wait_seconds: null, served: 0 };
    });
    TYPES.forEach((t) => {
      types[t] = { total: 0, waiting: 0 };
    });
    st.vehicles.forEach((v) => {
      types[v.vehicle_type].total++;
      if (v.status === 'WAITING') {
        types[v.vehicle_type].waiting++;
        waitingBy[v.direction]++;
      }
    });
    const served = st.vehicles.filter((v) => v.status === 'SERVED');
    DIRS.forEach((d) => {
      const s = served.filter((v) => v.direction === d);
      if (s.length) {
        wbd[d] = {
          avg_wait_seconds: r1(s.reduce((a, v) => a + v.wait_seconds, 0) / s.length),
          served: s.length,
        };
      }
    });
    const arr = {};
    const srv = {};
    st.vehicles.forEach((v) => {
      const b = v.arrival_time.slice(0, 16);
      arr[b] = (arr[b] || 0) + 1;
      if (v.status === 'SERVED' && v.served_time) {
        const c = v.served_time.slice(0, 16);
        srv[c] = (srv[c] || 0) + 1;
      }
    });
    const labels = Object.keys(Object.assign({}, arr, srv)).sort().slice(-30);
    const ec = {};
    EVENT_TYPES.forEach((t) => {
      ec[t] = 0;
    });
    st.events.forEach((e) => {
      ec[e.event_type]++;
    });
    const em = st.commands
      .filter((c) => c.command_type === 'EMERGENCY')
      .slice()
      .reverse()
      .slice(0, 10)
      .map((c) => {
        const v = st.vehicles.find((x) => x.id === c.vehicle_id);
        return {
          id: c.id,
          direction: c.direction,
          status: c.status,
          created_at: c.created_at,
          acknowledged_at: c.acknowledged_at,
          completed_at: c.completed_at,
          vehicle_code: v ? v.vehicle_code : null,
          wait_seconds: v && v.wait_seconds != null ? r1(v.wait_seconds) : null,
        };
      });
    const ws = served.map((v) => v.wait_seconds);
    return {
      waiting_by_direction: waitingBy,
      vehicle_types: types,
      wait_by_direction: wbd,
      overall_wait: {
        avg_seconds: ws.length ? r1(ws.reduce((a, b) => a + b, 0) / ws.length) : null,
        max_seconds: ws.length ? r1(Math.max.apply(null, ws)) : null,
        served: ws.length,
      },
      timeline: {
        bucket: 'minute (UTC)',
        labels: labels.map((b) => b.slice(11, 16)),
        arrivals: labels.map((b) => arr[b] || 0),
        served: labels.map((b) => srv[b] || 0),
      },
      event_counts: ec,
      emergency_history: em,
      has_data: true,
    };
  }

  function listVehicles(q) {
    const page = pageArgs(q, 25);
    let items = st.vehicles.slice();
    if (q.get('direction')) {
      const d = vDir(q.get('direction'));
      items = items.filter((v) => v.direction === d);
    }
    if (q.get('type')) {
      const t = vType(q.get('type'));
      items = items.filter((v) => v.vehicle_type === t);
    }
    if (q.get('status')) {
      const s = q.get('status').toUpperCase();
      if (!['WAITING', 'SERVED', 'CANCELLED'].includes(s)) {
        throw new DomainError('INVALID_STATUS', 'status must be WAITING, SERVED or CANCELLED.', 422);
      }
      items = items.filter((v) => v.status === s);
    }
    items.sort((a, b) => (b.status === 'WAITING') - (a.status === 'WAITING') || b.id - a.id);
    return { items: items.slice(page.offset, page.offset + page.limit).map(vOut), total: items.length, limit: page.limit, offset: page.offset };
  }

  function health() {
    const counts = {
      junctions: 1,
      vehicles: st.vehicles.length,
      traffic_events: st.events.length,
      signal_commands: st.commands.length,
    };
    return {
      status: 'healthy',
      database: 'in-memory (Node.js)',
      environment: process.env.OPSCORE_ENV || 'development',
      uptime_seconds: r1(clock() - started),
      row_counts: counts,
      simulation_only: true,
      note: 'Educational simulator. Not connected to real traffic signals or sensors.',
    };
  }

  const respond = (result) => ({ result, dashboard: read(snapshot) });

  function route(m, p, q, b) {
    let r;
    const jq = q.get('junction_id');
    if (jq !== null && jq !== '') {
      if (!/^\d+$/.test(jq)) throw new DomainError('INVALID_JUNCTION_ID', 'junction_id must be an integer.', 422);
      if (Number(jq) !== 1) throw NotFound('JUNCTION_NOT_FOUND', `Junction ${jq} does not exist.`);
    }
    if (m === 'GET' && p === '/api/health') return health();
    if (m === 'GET' && p === '/api/dashboard') return read(snapshot);
    if (m === 'GET' && p === '/api/analytics') return read(analytics);
    if (m === 'GET' && p === '/api/events') return read(() => listEvents(q));
    if (m === 'GET' && p === '/api/junctions') return read(() => [pub()]);
    if ((r = p.match(/^\/api\/junctions\/(\d+)$/)) && m === 'GET') {
      if (+r[1] !== 1) throw NotFound('JUNCTION_NOT_FOUND', `Junction ${r[1]} does not exist.`);
      return read(pub);
    }
    if ((r = p.match(/^\/api\/junctions\/(\d+)\/config$/)) && m === 'PATCH') {
      if (+r[1] !== 1) throw NotFound('JUNCTION_NOT_FOUND', `Junction ${r[1]} does not exist.`);
      return updateConfig(b);
    }
    if (p === '/api/vehicles') {
      if (m === 'GET') return read(() => listVehicles(q));
      if (m === 'POST') {
        const miss = ['direction', 'vehicle_type'].filter((f) => !(f in b));
        if (miss.length) {
          throw new DomainError('MISSING_FIELDS', `Missing required field(s): ${miss.join(', ')}.`, 400, { missing: miss });
        }
        return addVehicle(b);
      }
    }
    if ((r = p.match(/^\/api\/vehicles\/(\d+)$/))) {
      const id = +r[1];
      if (m === 'GET') {
        return read(() => {
          const v = st.vehicles.find((x) => x.id === id);
          if (!v) throw NotFound('VEHICLE_NOT_FOUND', `Vehicle ${id} does not exist.`);
          return vOut(v);
        });
      }
      if (m === 'PATCH') {
        if (String(b.status || '').toUpperCase() !== 'CANCELLED') {
          throw new DomainError(
            'INVALID_STATUS',
            "Only status 'CANCELLED' can be set by hand. Vehicles are served by the signal logic or /serve.",
            422
          );
        }
        return cancelVehicle(id);
      }
    }
    if ((r = p.match(/^\/api\/vehicles\/(\d+)\/serve$/)) && m === 'POST') return serveVehicle(+r[1]);
    if (m === 'POST' && p.indexOf('/api/control/') === 0) {
      switch (p.slice(13)) {
        case 'mode':
          if (!('mode' in b)) throw new DomainError('MISSING_FIELDS', 'Missing required field: mode.', 400);
          return respond(setMode(b));
        case 'manual':
          if (!('direction' in b)) throw new DomainError('MISSING_FIELDS', 'Missing required field: direction.', 400);
          return respond(manual(b));
        case 'emergency':
          if (!('direction' in b)) throw new DomainError('MISSING_FIELDS', 'Missing required field: direction.', 400);
          return respond(
            tx('Emergency request', () => {
              const d = vDir(b.direction);
              const code = vCode(b.vehicle_code);
              sync();
              return emergency(d, code);
            })
          );
        case 'tick':
          return respond(tick(b));
        case 'cycle':
          return respond(cycle());
        case 'pause':
          return respond(setPaused(b));
        case 'reset':
          return respond(reset(b));
        default:
          break;
      }
    }
    if (p.indexOf('/api/') === 0 && ['GET', 'POST', 'PATCH'].includes(m)) {
      throw NotFound('NOT_FOUND', 'The requested URL was not found on the server.');
    }
    throw new DomainError('METHOD_NOT_ALLOWED', 'The method is not allowed for the requested URL.', 405);
  }

  st = load();
  return async function api(method, path, body) {
    const i = path.indexOf('?');
    const p = i < 0 ? path : path.slice(0, i);
    const q = new URLSearchParams(i < 0 ? '' : path.slice(i + 1));
    try {
      return JSON.parse(JSON.stringify(route(method, p, q, body || {})));
    } catch (e) {
      if (e instanceof DomainError) {
        throw new ApiError(e.message, e.code, e.status, e.details);
      }
      console.error(e);
      throw new ApiError(
        'Something went wrong on the server. Please try again.',
        'INTERNAL_ERROR',
        500
      );
    }
  };
}

const memory = createMemoryStorage();
module.exports = { makeApi, memory, ApiError };
