/* OpsCore dashboard rendering + control actions. Everything shown comes from the API. */
(function () {
  'use strict';
  const OC = window.OpsCore, S = OC.state, el = OC.el, $ = OC.$, $$ = OC.$$;
  const DIRS = ['NORTH', 'EAST', 'SOUTH', 'WEST'];
    const CAT = { VEHICLE_ARRIVAL: 'Arrival', VEHICLE_SERVED: 'Served', SIGNAL_TRANSITION: 'Signal', EMERGENCY_REQUEST: 'Emergency', EMERGENCY_SERVED: 'Emergency', MANUAL_OVERRIDE: 'Manual', MODE_CHANGE: 'Mode', REQUEST_REJECTED: 'Rejected', SIMULATION_RESET: 'Reset', SIMULATION_CONTROL: 'Simulation', CONFIG_CHANGE: 'Config', SYSTEM: 'System' };
  const DIR_COLOR = { NORTH: '#22d3ee', EAST: '#3b82f6', SOUTH: '#19e68c', WEST: '#a78bfa' };

  /* ======================= summary cards ======================= */
  const CARDS = [
    { id: 'total', label: 'Total vehicles', icon: 'car', tone: 'blue', sub: (m) => 'recorded in the database' },
    { id: 'waiting', label: 'Waiting now', icon: 'timer', tone: 'amber', sub: (m, d) => 'in ' + DIRS.filter((x) => d.directions[x].queue > 0).length + ' queue(s)' },
    { id: 'served', label: 'Vehicles served', icon: 'check', tone: 'green', sub: () => 'since last reset' },
    { id: 'avg', label: 'Average wait', icon: 'clock', tone: 'purple', unit: 's', dec: 1, sub: (m) => m.avg_wait_seconds === null ? 'no vehicle served yet' : 'simulated seconds' },
    { id: 'junctions', label: 'Active junctions', icon: 'junction', tone: 'blue', sub: () => 'running (not paused)' },
    { id: 'phase', label: 'Signal phase', icon: 'signal', tone: 'green', text: true, sub: (m, d) => d.junction.active_direction + ' approach \u00b7 ' + d.junction.mode },
    { id: 'emerg', label: 'Emergency requests', icon: 'alert', tone: 'red', sub: (m) => m.emergencies_open + ' open now' },
    { id: 'health', label: 'Simulator', icon: 'shield', tone: 'green', text: true, sub: () => 'simulation only' },
  ];
  const cardRefs = {};
  function buildCards() {
    const box = $('#cards');
    for (const c of CARDS) {
      const val = el('span', { class: 'v', text: '\u2014' });
      const sub = el('div', { class: 'sub', text: '' });
      const ico = el('div', { class: 'ico' });
      ico.innerHTML = '<svg class="ic"><use href="#i-' + c.icon + '"/></svg>'; // constant markup only
      const card = el('div', { class: 'stat t-' + c.tone }, ico,
        el('div', {}, el('div', { class: 'lbl', text: c.label }), el('div', { class: 'val' }, val, c.unit ? el('small', { text: c.unit }) : null), sub));
      box.appendChild(card);
      cardRefs[c.id] = { val, sub, card };
    }
  }
  function renderCards(d) {
    const m = d.metrics, map = { total: m.total_vehicles, waiting: m.waiting, served: m.served, avg: m.avg_wait_seconds, junctions: m.active_junctions, emerg: m.emergency_requests };
    for (const c of CARDS) {
      const r = cardRefs[c.id];
      if (c.id === 'phase') r.val.textContent = d.junction.phase === 'ALL_RED' ? 'ALL RED' : d.junction.phase;
      else if (c.id === 'health') r.val.textContent = m.simulator === 'RUNNING' ? 'Running' : 'Paused';
      else OC.setNumber(r.val, map[c.id], c.dec || 0);
      r.sub.textContent = c.sub(m, d);
    }
    cardRefs.phase.card.className = 'stat t-' + ({ GREEN: 'green', YELLOW: 'amber', ALL_RED: 'red' }[d.junction.phase]);
    cardRefs.health.card.className = 'stat t-' + (m.simulator === 'RUNNING' ? 'green' : 'amber');
    cardRefs.emerg.card.className = 'stat t-red';
  }

  /* ======================= intersection (3D scene, see scene3d.js) ======================= */
  const SHORT = Scene3D.SHORT;
  const SIG_COLOR = { GREEN: '#19e68c', YELLOW: '#f7b32b', RED: '#ff4d5e' };
  const summary = (bt) => { const e = Object.entries(bt).sort((a, b) => b[1] - a[1]); return e.length ? e.slice(0, 2).map(([k, c]) => SHORT[k] + ' \u00d7' + c).join(', ') + (e.length > 2 ? '\u2026' : '') : 'No vehicles'; };

  class Intersection {
    constructor(host) {
      const canvas = el('canvas', { class: 'scene3d', role: 'img', 'aria-label': 'Interactive 3D view of the four-way intersection with live signals and vehicle queues. Drag to rotate.' });
      host.appendChild(canvas);
      this.scene = new Scene3D(canvas);
      this.scene.textFn = () => this.ringText();
      this.themeBtn = el('button', { class: 'btn ghost small', type: 'button', 'aria-label': 'Switch between night and day view', text: 'Day view', onclick: () => Intersection.toggleTheme() });
      host.appendChild(el('div', { class: 'legend' }, ...[['#3b82f6', 'Car'], ['#e58a1f', 'Truck'], ['#f2b705', 'Forklift'], ['#ff4d5e', 'Emergency']].map(([c, t]) => el('span', {}, el('i', { style: 'background:' + c }), t)),
        el('span', { text: 'Drag to rotate' }), this.themeBtn));
    }
    update(data) {
      const dirs = {};
      for (const d of DIRS) {
        const x = data.directions[d];
        dirs[d] = { signal: x.signal, queue: x.queue, emergency: x.has_emergency, summary: summary(x.by_type),
          vehicles: x.preview.map((v) => ({ id: v.id, type: v.type, code: v.code, demo: v.demo })) };
      }
      this.scene.setData({ dirs, ring: { color: { GREEN: '#19e68c', YELLOW: '#f7b32b', ALL_RED: '#ff4d5e' }[data.junction.phase] } });
    }
    ringText() {
      const d = S.data; if (!d) return ['', '', ''];
      const j = d.junction, dt = j.paused ? 0 : (performance.now() - S.recvAt) / 1000;
      if (j.phase === 'GREEN') return ['GREEN', j.active_direction + ' \u00b7 ' + Math.floor(j.phase_elapsed + dt) + 's', j.paused ? 'PAUSED' : (j.next_direction ? 'next ' + j.next_direction : j.mode + ' mode')];
      return [j.phase === 'ALL_RED' ? 'ALL RED' : j.phase, Math.ceil(Math.max(0, j.countdown_seconds - dt)) + 's', j.paused ? 'PAUSED' : (j.next_direction ? 'next ' + j.next_direction : '')];
    }
    tickLocal() { /* the scene redraws itself every frame */ }
    static toggleTheme() {
      Intersection.theme = Intersection.theme === 'day' ? 'night' : 'day';
      xsecs.forEach((x) => { x.scene.setTheme(Intersection.theme); x.themeBtn.textContent = Intersection.theme === 'day' ? 'Night view' : 'Day view'; });
    }
  }
  Intersection.theme = 'night';

  /* ======================= chips, status list, controls ======================= */
  function renderChips(d) {
    const j = d.junction, m = d.metrics, chips = [];
    chips.push(el('span', { class: 'chip cyan', text: j.mode === 'AUTO' ? 'Automatic mode' : 'Manual mode' }));
    chips.push(el('span', { class: 'chip ' + ({ GREEN: 'green', YELLOW: 'amber', ALL_RED: 'amber' }[j.phase]), text: j.active_direction + ' ' + (j.phase === 'ALL_RED' ? 'cleared (all red)' : j.phase) }));
    if (j.next_direction) chips.push(el('span', { class: 'chip', text: 'Next: ' + j.next_direction }));
    if (j.paused) chips.push(el('span', { class: 'chip amber', text: 'Paused' }));
    if (m.emergencies_open) chips.push(el('span', { class: 'chip red', text: 'Emergency priority active (' + m.emergencies_open + ')' }));
    $$('.mount-chips').forEach((box) => box.replaceChildren(...chips.map((c) => c.cloneNode(true))));
  }
  function renderStatus(d) {
    $$('.mount-status').forEach((box) => {
      const ul = el('ul', { class: 'sig-list' });
      for (const dir of DIRS) {
        const x = d.directions[dir];
        ul.appendChild(el('li', {},
          el('span', { class: 'sig-lamp ' + x.signal, 'aria-hidden': 'true' }),
          el('div', {}, el('div', { class: 'sig-name', text: OC.title(dir) }),
            el('div', { class: 'sig-meta' }, x.queue + ' waiting \u00b7 oldest ' + OC.fmtSec(x.queue ? x.oldest_wait : null) + ' \u00b7 score ' + x.score, x.has_emergency ? el('span', { class: 'sig-em', text: ' \u00b7 EMERGENCY' }) : null)),
          el('span', { class: 'sig-state ' + x.signal, text: x.signal })));
      }
      ul.appendChild(el('li', {}, el('span', { class: 'sig-lamp ' + (d.junction.phase === 'ALL_RED' ? '' : 'GREEN'), style: 'visibility:hidden' }),
        el('div', { class: 'sig-meta', text: 'Mode: ' + (d.junction.mode === 'AUTO' ? 'Automatic scheduling' : 'Manual hold') + (d.junction.paused ? ' (paused)' : '') }), el('span')));
      box.replaceChildren(ul);
    });
  }
  function renderControls(d) {
    $$('.seg [data-mode]').forEach((b) => { const on = b.dataset.mode === d.junction.mode; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); });
    $$('[data-role=auto-btn]').forEach((b) => { const on = (d.junction.config.arrival_rate || 0) > 0; b.querySelector('span').textContent = 'Auto traffic: ' + (on ? 'on' : 'off'); b.classList.toggle('primary', on); });
    $$('[data-role=pause-btn]').forEach((b) => {
      b.querySelector('span').textContent = d.junction.paused ? 'Resume' : 'Pause';
      b.querySelector('use').setAttribute('href', d.junction.paused ? '#i-play' : '#i-pause');
    });
  }

  /* ======================= event feed ======================= */
  function renderFeed(ul, items, firstRender) {
    const sig = items.map((e) => e.id).join(',');
    if (ul._sig === sig) return;
    const known = ul._ids || new Set();
    const frag = document.createDocumentFragment();
    for (const e of items) {
      frag.appendChild(el('li', { class: !firstRender && ul._ids && !known.has(e.id) ? 'new' : '', 'data-id': e.id },
        el('i', { class: 'sev ' + e.severity, title: e.severity }),
        el('span', { class: 'time', text: OC.fmtTime(e.created_at) }),
        el('span', { class: 'msg' }, el('span', { class: 'cat', text: CAT[e.event_type] || e.event_type }), e.description)));
    }
    ul.replaceChildren(frag);
    ul._sig = sig; ul._ids = new Set(items.map((e) => e.id));
  }

  /* ======================= charts ======================= */
  let chartsReady = false;
  const charts = {};
  function initCharts() {
    if (!window.Chart || chartsReady) return !!window.Chart;
    Chart.defaults.color = '#93a8cf'; Chart.defaults.font.family = "Manrope, system-ui, sans-serif"; Chart.defaults.borderColor = 'rgba(88,150,255,.14)';
    chartsReady = true; return true;
  }
  const base = (extra) => Object.assign({ responsive: true, maintainAspectRatio: false, animation: { duration: 350 }, plugins: { legend: { display: false } } }, extra || {});
  const intY = { beginAtZero: true, ticks: { precision: 0 }, grid: { color: 'rgba(88,150,255,.1)' } };
  const specs = {
    timeline: (a) => ({ type: 'line', empty: !a.timeline.labels.length, emptyText: 'No arrivals or served vehicles yet. Add a vehicle or press Simulate one cycle.',
      data: { labels: a.timeline.labels, datasets: [
        { label: 'Arrivals', data: a.timeline.arrivals, borderColor: '#22d3ee', backgroundColor: 'rgba(34,211,238,.15)', fill: true, tension: .3, pointRadius: 3 },
        { label: 'Served', data: a.timeline.served, borderColor: '#19e68c', backgroundColor: 'rgba(25,230,140,.12)', fill: true, tension: .3, pointRadius: 3 }] },
      options: base({ plugins: { legend: { display: true, labels: { boxWidth: 10 } } }, scales: { y: intY, x: { grid: { display: false } } } }) }),
    queue: (a) => ({ type: 'bar', empty: !DIRS.some((d) => a.waiting_by_direction[d] > 0), emptyText: 'No vehicles are waiting right now.',
      data: { labels: DIRS.map(OC.title), datasets: [{ label: 'Waiting', data: DIRS.map((d) => a.waiting_by_direction[d]), backgroundColor: DIRS.map((d) => DIR_COLOR[d]), borderRadius: 8 }] },
      options: base({ scales: { y: intY, x: { grid: { display: false } } } }) }),
    types: (a) => { const t = Object.keys(a.vehicle_types); return { type: 'doughnut', empty: t.every((k) => !a.vehicle_types[k].total), emptyText: 'No vehicles recorded yet.',
      data: { labels: t.map(OC.title), datasets: [{ data: t.map((k) => a.vehicle_types[k].total), backgroundColor: ['#ff4d5e', '#f7b32b', '#a78bfa', '#3b82f6'], borderColor: '#08122b', borderWidth: 3 }] },
      options: base({ cutout: '62%', plugins: { legend: { display: true, position: 'bottom', labels: { boxWidth: 10 } } } }) }; },
    wait: (a) => ({ type: 'bar', empty: !a.overall_wait.served, emptyText: 'No vehicle has been served yet, so there is no waiting-time data.',
      data: { labels: DIRS.map(OC.title), datasets: [{ label: 'Average wait (s)', data: DIRS.map((d) => a.wait_by_direction[d].avg_wait_seconds || 0), backgroundColor: DIRS.map((d) => DIR_COLOR[d]), borderRadius: 8 }] },
      options: base({ scales: { y: { beginAtZero: true, grid: { color: 'rgba(88,150,255,.1)' } }, x: { grid: { display: false } } } }) }),
    events: (a) => { const k = Object.keys(a.event_counts).filter((x) => a.event_counts[x] > 0); return { type: 'bar', empty: !k.length, emptyText: 'No events recorded yet.',
      data: { labels: k.map((x) => CAT[x] || x), datasets: [{ data: k.map((x) => a.event_counts[x]), backgroundColor: '#3b82f6', borderRadius: 6 }] },
      options: base({ indexAxis: 'y', scales: { x: intY, y: { grid: { display: false } } } }) }; },
  };
  function drawChart(id, kind, a) {
    const canvas = document.getElementById(id); if (!canvas) return;
    const box = canvas.parentElement, empty = box.querySelector('.empty');
    if (!initCharts()) { empty.hidden = false; empty.textContent = 'Chart.js could not be loaded (no internet?). See README: add static/vendor/chart.umd.min.js for offline use.'; return; }
    const spec = specs[kind](a);
    empty.hidden = !spec.empty; if (spec.empty) empty.textContent = spec.emptyText;
    if (charts[id]) { const c = charts[id]; c.data.labels = spec.data.labels; spec.data.datasets.forEach((ds, i) => { Object.assign(c.data.datasets[i], ds); }); c.update(); }
    else charts[id] = new Chart(canvas, { type: spec.type, data: spec.data, options: spec.options });
  }
  function renderAnalytics(a) {
    if (S.view === 'overview') { drawChart('ov-timeline', 'timeline', a); drawChart('ov-queue', 'queue', a); }
  }

  /* ======================= per-view loaders ======================= */
  const vf = { offset: 0, limit: 12, total: 0 };
  async function loadVehicles() {
    const q = new URLSearchParams({ limit: vf.limit, offset: vf.offset });
    [['direction', '#vf-direction'], ['status', '#vf-status'], ['type', '#vf-type']].forEach(([k, s]) => { if ($(s).value) q.set(k, $(s).value); });
    const r = await OC.api('GET', '/api/vehicles?' + q);
    vf.total = r.total;
    const j = S.data.junction, body = $('#veh-table tbody'); body.replaceChildren();
    for (const v of r.items) {
      const canRelease = v.status === 'WAITING' && j.phase === 'GREEN' && j.active_direction === v.direction;
      body.appendChild(el('tr', {},
        el('td', {}, v.vehicle_code, v.is_demo ? el('span', { class: 'demo-badge', text: 'demo' }) : null),
        el('td', {}, el('span', { class: 'tag ' + v.vehicle_type, text: OC.title(v.vehicle_type) })),
        el('td', { text: OC.title(v.direction) }),
        el('td', {}, el('span', { class: 'tag ' + v.status, text: v.status })),
        el('td', { text: OC.fmtSec(v.wait_seconds) }),
        el('td', { text: OC.fmtTime(v.arrival_time) }),
        el('td', {}, v.status === 'WAITING' ? el('span', { class: 'row' },
          el('button', { class: 'btn ghost small', type: 'button', 'data-action': 'release', 'data-id': v.id, disabled: !canRelease, title: canRelease ? 'Release this vehicle now' : 'Only possible while its approach has GREEN', text: 'Release' }),
          el('button', { class: 'btn ghost small', type: 'button', 'data-action': 'remove', 'data-id': v.id, text: 'Remove' })) : null)));
    }
    $('#veh-empty').hidden = r.items.length > 0;
    $('#veh-page').textContent = r.total ? (vf.offset + 1) + '\u2013' + (vf.offset + r.items.length) + ' of ' + r.total : '0 vehicles';
  }
  function renderJunctionView(d) {
    const j = d.junction, kv = $('#junction-kv'); kv.replaceChildren();
    [['Name', j.name], ['Location', j.location], ['Mode', j.mode], ['Phase', j.phase], ['Active approach', j.active_direction], ['Next approach', j.next_direction || '\u2014'], ['Simulation clock', OC.fmtSec(j.sim_time)], ['Paused', j.paused ? 'Yes' : 'No']]
      .forEach(([k, v]) => kv.append(el('dt', { text: k }), el('dd', { text: String(v) })));
    const form = $('#cfg-form');
    if (!S.cfgDirty) {
      for (const k of ['green_min', 'green_max', 'yellow', 'all_red', 'hysteresis', 'starvation_threshold', 'starvation_bonus', 'arrival_rate', 'auto_cap']) form.elements[k].value = j.config[k];
      for (const t of ['EMERGENCY', 'TRUCK', 'FORKLIFT', 'ORDINARY']) form.elements['w_' + t].value = j.config.weights[t];
    }
    const body = $('#score-table tbody'); body.replaceChildren();
    for (const dir of DIRS) {
      const x = d.directions[dir], b = x.breakdown;
      body.appendChild(el('tr', {}, el('td', { text: OC.title(dir) }), el('td', {}, el('span', { class: 'sig-state ' + x.signal, text: x.signal })), el('td', { text: x.queue }),
        el('td', { text: b.priority_term }), el('td', { text: b.queue_term }), el('td', { text: b.wait_term }), el('td', { text: b.starvation_bonus }), el('td', {}, el('b', { text: x.score })), el('td', { text: OC.fmtTime(x.last_update) })));
    }
  }

  /* ======================= main render hooks ======================= */
  const xsecs = [];
  OC.applyData = function (data) {
    S.data = data; S.recvAt = performance.now();
    renderCards(data); renderChips(data); renderStatus(data); renderControls(data);
    xsecs.forEach((x) => x.update(data));
    renderFeed($('#ov-feed'), data.recent_events, !S.firstFeedDone);
    S.firstFeedDone = true;
    const alerts = data.recent_events.filter((e) => e.severity === 'WARNING' || e.severity === 'CRITICAL').length;
    const badge = $('#alert-badge'); badge.hidden = !alerts; badge.textContent = alerts;
    if (S.view === 'junction') renderJunctionView(data);
    const p = $('#conn-pill'); if (S.online) { p.className = 'pill ' + (data.junction.paused ? 'paused' : 'ok'); $('#conn-text').textContent = data.junction.paused ? 'Simulator paused' : 'Simulator online'; }
  };
  OC.loadExtras = async function () {
    try {
      if (S.view === 'overview') renderAnalytics(await OC.api('GET', '/api/analytics'));
      else if (S.view === 'vehicles') await loadVehicles();
      else if (S.view === 'junction') renderJunctionView(S.data);
    } catch (e) { if (e.status === 0) OC.setOnline(false, e); else OC.toast(e.message, 'error'); }
  };
  OC.onView = function () { if (S.data) OC.loadExtras(); };

  /* ======================= actions ======================= */
  async function perform(btn, call, message) {
    if (btn) btn.setAttribute('aria-busy', 'true');
    try {
      const out = await call();                       // toast only after the server said OK
      if (out && out.dashboard) OC.applyData(out.dashboard);
      OC.toast(typeof message === 'function' ? message(out) : message, 'success');
      await OC.loadExtras();
    } catch (e) { OC.toast(e.message, 'error'); await OC.refresh(); }
    finally { if (btn) btn.removeAttribute('aria-busy'); }
  }
  const field = (box, name) => box.querySelector('[name=' + name + ']');
  const ACTIONS = {
    mode: (b) => perform(b, () => OC.api('POST', '/api/control/mode', { mode: b.dataset.mode }), (o) => o.result.message),
    manual: (b) => perform(b, () => OC.api('POST', '/api/control/manual', { direction: b.dataset.dir }), (o) => o.result.message),
    emergency: (b) => perform(b, () => OC.api('POST', '/api/control/emergency', { direction: field(b.closest('.controls'), 'em-direction').value }),
      (o) => 'Emergency priority requested for ' + o.result.direction + '. YELLOW and ALL-RED still run first.'),
    'add-vehicle': (b) => {
      const box = b.closest('.addv'), code = field(box, 'vehicle_code'), body = { direction: field(box, 'direction').value, vehicle_type: field(box, 'vehicle_type').value };
      if (code && code.value.trim()) body.vehicle_code = code.value.trim();
      return perform(b, async () => { const v = await OC.api('POST', '/api/vehicles', body); if (code) code.value = ''; await OC.refresh(); return v; },
        (v) => (v.vehicle_type === 'EMERGENCY' ? 'Emergency request recorded: ' : 'Added ') + v.vehicle_code + ' to the ' + OC.title(v.direction) + ' queue.');
    },
    'auto-traffic': (b) => { const on = (S.data.junction.config.arrival_rate || 0) > 0; return perform(b, async () => { await OC.api('PATCH', '/api/junctions/1/config', { arrival_rate: on ? 0 : 0.3 }); await OC.refresh(); return {}; }, () => on ? 'Auto traffic turned off.' : 'Auto traffic on: simulated vehicles (SIM-) now arrive by themselves.'); },
    cycle: (b) => perform(b, () => OC.api('POST', '/api/control/cycle', {}), (o) => o.result.message),
    tick: (b) => perform(b, () => OC.api('POST', '/api/control/tick', { seconds: 5 }), () => 'Advanced the simulation by 5 seconds.'),
    'toggle-pause': (b) => { const next = !S.data.junction.paused; return perform(b, () => OC.api('POST', '/api/control/pause', { paused: next }), () => next ? 'Simulation paused.' : 'Simulation resumed.'); },
    reset: (b) => perform(b, () => OC.api('POST', '/api/control/reset', { seed: true }), () => 'Demo state reset. 8 demo vehicles loaded.'),
    release: (b) => perform(b, () => OC.api('POST', '/api/vehicles/' + b.dataset.id + '/serve'), (v) => v.vehicle_code + ' released.'),
    remove: (b) => perform(b, () => OC.api('PATCH', '/api/vehicles/' + b.dataset.id, { status: 'CANCELLED' }), (v) => v.vehicle_code + ' removed from the queue.'),
    'save-config': (b) => {
      const f = $('#cfg-form'), body = { weights: {} };
      for (const k of ['green_min', 'green_max', 'yellow', 'all_red', 'hysteresis', 'starvation_threshold', 'starvation_bonus', 'arrival_rate', 'auto_cap']) if (f.elements[k].value !== '') body[k] = Number(f.elements[k].value);
      for (const t of ['EMERGENCY', 'TRUCK', 'FORKLIFT', 'ORDINARY']) if (f.elements['w_' + t].value !== '') body.weights[t] = Number(f.elements['w_' + t].value);
      return perform(b, async () => { const out = await OC.api('PATCH', '/api/junctions/1/config', body); S.cfgDirty = false; await OC.refresh(); return out; }, () => 'Scheduler settings saved.');
    },
    'veh-prev': () => { vf.offset = Math.max(0, vf.offset - vf.limit); loadVehicles(); },
    'veh-next': () => { if (vf.offset + vf.limit < vf.total) { vf.offset += vf.limit; loadVehicles(); } },
  };

  OC.initUI = function () {
    buildCards();
    $$('.mount-xsec').forEach((h) => xsecs.push(new Intersection(h)));
    const tc = $('#tpl-controls'), ta = $('#tpl-addv');
    $$('.mount-controls').forEach((m) => m.appendChild(tc.content.cloneNode(true)));
    $$('.mount-addv').forEach((m) => m.appendChild(ta.content.cloneNode(true)));
    document.addEventListener('click', (ev) => { const b = ev.target.closest('[data-action]'); if (b && ACTIONS[b.dataset.action] && !b.disabled) ACTIONS[b.dataset.action](b); });
    [['#vf-direction', () => { vf.offset = 0; loadVehicles(); }], ['#vf-status', () => { vf.offset = 0; loadVehicles(); }], ['#vf-type', () => { vf.offset = 0; loadVehicles(); }]]
      .forEach(([s, f]) => $(s).addEventListener('change', f));
    $('#cfg-form').addEventListener('input', () => { S.cfgDirty = true; });
    setInterval(() => xsecs.forEach((x) => x.tickLocal()), 250);
  };

  OC.boot();
})();
