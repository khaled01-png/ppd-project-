/* OpsCore front-end core: API client, helpers, router, polling, connection status.
 * All dynamic text is inserted with textContent (never innerHTML), so event
 * messages and vehicle codes cannot inject HTML. */
(function () {
  'use strict';
  const OC = (window.OpsCore = {
    state: { online: null, data: null, recvAt: 0, view: 'overview', interval: 2000, lastOk: null, inflight: false, cfgDirty: false },
  });
  const S = OC.state;

  /* ---------- tiny DOM helper ---------- */
  OC.el = function (tag, props, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') n.className = v;
      else if (k === 'text') n.textContent = v;
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else n.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) {
      if (kid == null || kid === false) continue;
      n.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    }
    return n;
  };
  OC.$ = (sel, root) => (root || document).querySelector(sel);
  OC.$$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

  /* ---------- API client ---------- */
  class ApiError extends Error {
    constructor(message, code, status, details) { super(message); this.code = code; this.status = status; this.details = details; }
  }
  OC.ApiError = ApiError;
  OC.api = async function (method, path, body) {
    let resp;
    try {
      resp = await fetch(path, {
        method, cache: 'no-store',
        headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (e) {
      throw new ApiError('Cannot reach the OpsCore server. Is it still running?', 'NETWORK', 0);
    }
    let json = null;
    try { json = await resp.json(); } catch (e) { /* non-JSON body */ }
    if (!resp.ok || !json || json.ok === false) {
      const err = json && json.error;
      throw new ApiError(err ? err.message : 'Server returned HTTP ' + resp.status, err ? err.code : 'HTTP_' + resp.status, resp.status, err && err.details);
    }
    return json.data;
  };

  /* ---------- formatting ---------- */
  OC.fmtSec = (s) => {
    if (s === null || s === undefined) return '\u2014';
    s = Math.round(s);
    return s < 60 ? s + 's' : Math.floor(s / 60) + 'm ' + String(s % 60).padStart(2, '0') + 's';
  };
  OC.fmtTime = (iso) => {
    if (!iso) return '\u2014';
    const d = new Date(iso);
    return isNaN(d) ? '\u2014' : d.toLocaleTimeString([], { hour12: false });
  };
  OC.title = (s) => s.charAt(0) + s.slice(1).toLowerCase().replace(/_/g, ' ');
  const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  OC.setNumber = function (node, value, decimals) {
    decimals = decimals || 0;
    if (value === null || value === undefined) { node.textContent = '\u2014'; node._v = null; return; }
    const from = typeof node._v === 'number' ? node._v : value;
    node._v = value;
    if (reduced || from === value) { node.textContent = value.toFixed(decimals); return; }
    const t0 = performance.now();
    const step = (t) => {
      const k = Math.min(1, (t - t0) / 450);
      node.textContent = (from + (value - from) * k).toFixed(decimals);
      if (k < 1 && node._v === value) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  };

  /* ---------- toasts (shown only AFTER the API call resolved) ---------- */
  OC.toast = function (message, type) {
    const box = OC.$('#toasts');
    const t = OC.el('div', { class: 'toast ' + (type || 'info'), role: type === 'error' ? 'alert' : 'status', text: message });
    box.appendChild(t);
    setTimeout(() => t.remove(), type === 'error' ? 8000 : 4500);
  };

  /* ---------- connection status ---------- */
  OC.setOnline = function (ok, err) {
    const pill = OC.$('#conn-pill'), text = OC.$('#conn-text'), banner = OC.$('#banner');
    S.online = ok;
    if (ok) {
      S.lastOk = new Date();
      banner.hidden = true;
      OC.$('#last-refresh').textContent = 'Updated ' + S.lastOk.toLocaleTimeString([], { hour12: false });
      const paused = S.data && S.data.junction.paused;
      pill.className = 'pill ' + (paused ? 'paused' : 'ok');
      text.textContent = paused ? 'Simulator paused' : 'Simulator online';
    } else {
      pill.className = 'pill bad';
      text.textContent = 'Server unreachable';
      banner.hidden = false;
      banner.textContent = (err && err.message ? err.message : 'Connection problem.') + (S.lastOk ? ' Showing data from ' + S.lastOk.toLocaleTimeString([], { hour12: false }) + '.' : '') + ' Retrying every ' + S.interval / 1000 + 's.';
    }
  };

  /* ---------- router ---------- */
  const VIEWS = {
    overview: 'Operations Overview', intersection: 'Live Intersection', junction: 'Junction Management',
    vehicles: 'Vehicle Monitoring',
  };
  OC.route = function () {
    let v = (location.hash || '#overview').slice(1);
    if (!VIEWS[v]) v = 'overview';
    S.view = v;
    OC.$$('.view').forEach((s) => { s.hidden = s.dataset.view !== v; });
    OC.$$('[data-nav]').forEach((a) => { const on = a.dataset.nav === v; a.classList.toggle('active', on); on ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current'); });
    OC.$('#page-title').textContent = VIEWS[v];
    OC.$('#crumbs').textContent = 'OpsCore / ' + VIEWS[v];
    document.title = VIEWS[v] + ' - OpsCore';
    OC.$('#app').classList.remove('nav-open');
    window.scrollTo(0, 0);
    if (OC.onView) OC.onView(v);
  };

  /* ---------- polling ---------- */
  OC.refresh = async function () {
    if (S.inflight) return;
    S.inflight = true;
    try {
      const data = await OC.api('GET', '/api/dashboard');
      OC.applyData(data);
      OC.setOnline(true);
      await OC.loadExtras();
    } catch (e) {
      if (e.status === 0 || S.online === null) OC.setOnline(false, e);
      else OC.toast(e.message, 'error');
    } finally { S.inflight = false; }
  };
  let timer = null;
  OC.schedule = function () {
    clearTimeout(timer);
    timer = setTimeout(async () => { if (!document.hidden) await OC.refresh(); OC.schedule(); }, S.interval);
  };

  OC.initShell = function () {
    try { const saved = Number(localStorage.getItem('opscore.interval')); if ([2000, 3000, 5000].includes(saved)) S.interval = saved; } catch (e) { /* storage unavailable */ }
    const app = OC.$('#app');
    OC.$('#menu').addEventListener('click', () => app.classList.toggle('nav-open'));
    OC.$('#scrim').addEventListener('click', () => app.classList.remove('nav-open'));
    OC.$('#collapse').addEventListener('click', () => app.classList.toggle('collapsed'));
    window.addEventListener('hashchange', OC.route);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) OC.refresh(); });
    const tick = () => { OC.$('#clock').textContent = new Date().toLocaleTimeString([], { hour12: false }); };
    tick(); setInterval(tick, 1000);
  };
  OC.boot = function () {
    OC.initShell();
    if (OC.initUI) OC.initUI();
    OC.route();
    OC.refresh().then(OC.schedule);
  };
})();
