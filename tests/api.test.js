// Node tests for the OpsCore traffic engine: node tests/api.test.js
const assert = require('assert');
const { makeApi, memory } = require('../engine.js');
let passed = 0;
async function t(name, fn) { try { await fn(); passed++; console.log('ok  ', name); } catch (e) { console.error('FAIL', name, '\n    ', e.message); process.exitCode = 1; } }
const mk = (storage) => { const clock = { t: 1700000000, n() { return this.t; } }; const api = makeApi({ clock: () => clock.t, storage: storage || { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = v; } } }); return { api, clock }; };
const fresh = async (api) => { await api('POST', '/api/control/reset', { seed: false }); await api('PATCH', '/api/junctions/1/config', { arrival_rate: 0 }); };
const j = async (api) => (await api('GET', '/api/dashboard')).junction;
const rejects = async (p, status, code) => { try { await p; } catch (e) { assert.strictEqual(e.status, status); if (code) assert.strictEqual(e.code, code); return; } assert.fail('expected rejection ' + status); };
async function run(api, n) {
  const trace = []; let last = (await j(api)).phase;
  for (let i = 0; i < n; i++) {
    await api('POST', '/api/control/tick', { seconds: 1 }); const x = await j(api);
    assert.ok(Object.values(x.signals).filter((s) => s !== 'RED').length <= 1, 'two lit signals');
    const ok = { GREEN: ['GREEN', 'YELLOW'], YELLOW: ['YELLOW', 'ALL_RED'], ALL_RED: ['ALL_RED', 'GREEN'] }[last];
    assert.ok(ok.includes(x.phase), 'illegal phase change ' + last + ' -> ' + x.phase); last = x.phase; trace.push([x.phase, x.active_direction]);
  }
  return trace;
}
(async () => {
  await t('seeded demo data labelled, 8 vehicles', async () => { const { api } = mk(); const d = await api('GET', '/api/dashboard'); assert.strictEqual(d.metrics.total_vehicles, 8); const v = await api('GET', '/api/vehicles'); assert.ok(v.items.every((x) => x.is_demo && x.vehicle_code.startsWith('DEMO-'))); });
  await t('switch sequence and durations (6s green, 3s yellow, 2s all-red)', async () => {
    const { api } = mk(); await fresh(api); await api('POST', '/api/vehicles', { direction: 'EAST', vehicle_type: 'ORDINARY' });
    const tr = (await run(api, 20)).map((x) => x[0]); const y = tr.indexOf('YELLOW');
    assert.strictEqual(y, 5); assert.deepStrictEqual(tr.slice(y, y + 5), ['YELLOW', 'YELLOW', 'YELLOW', 'ALL_RED', 'ALL_RED']); assert.strictEqual(tr[y + 5], 'GREEN');
  });
  await t('holds green with no competing demand', async () => { const { api } = mk(); await fresh(api); await run(api, 60); const x = await j(api); assert.deepStrictEqual([x.phase, x.active_direction], ['GREEN', 'NORTH']); });
  await t('emergency goes YELLOW first, never straight to GREEN, and completes', async () => {
    const { api } = mk(); await fresh(api); await run(api, 1);
    const r = await api('POST', '/api/control/emergency', { direction: 'SOUTH' }); assert.strictEqual(r.dashboard.junction.phase, 'YELLOW');
    await run(api, 12); const x = await j(api); assert.strictEqual(x.active_direction, 'SOUTH');
    const a = await api('GET', '/api/analytics'); assert.strictEqual(a.emergency_history[0].status, 'COMPLETED');
  });
  await t('duplicate emergency rejected (409) and logged', async () => {
    const { api } = mk(); await fresh(api); await api('POST', '/api/control/emergency', { direction: 'EAST' });
    await rejects(api('POST', '/api/control/emergency', { direction: 'EAST' }), 409, 'DUPLICATE_EMERGENCY');
    const e = await api('GET', '/api/events?type=request_rejected'); assert.strictEqual(e.total, 1); assert.strictEqual(e.items[0].severity, 'WARNING');
  });
  await t('manual request switches mode, holds green, blocked during emergency', async () => {
    const { api } = mk(); await fresh(api); const r = await api('POST', '/api/control/manual', { direction: 'EAST' }); assert.strictEqual(r.dashboard.junction.mode, 'MANUAL');
    await run(api, 15); assert.strictEqual((await j(api)).active_direction, 'EAST'); await api('POST', '/api/vehicles', { direction: 'SOUTH', vehicle_type: 'TRUCK' }); await run(api, 60); assert.strictEqual((await j(api)).active_direction, 'EAST');
    await api('POST', '/api/control/emergency', { direction: 'WEST' }); await rejects(api('POST', '/api/control/manual', { direction: 'SOUTH' }), 409, 'EMERGENCY_ACTIVE');
  });
  await t('manual already-active rejected; invalid values 422; missing fields 400', async () => {
    const { api } = mk(); await fresh(api);
    await rejects(api('POST', '/api/control/manual', { direction: 'NORTH' }), 409, 'ALREADY_ACTIVE'); await rejects(api('POST', '/api/control/manual', { direction: 'up' }), 422, 'INVALID_DIRECTION');
    await rejects(api('POST', '/api/vehicles', { direction: 'EAST' }), 400, 'MISSING_FIELDS'); await rejects(api('POST', '/api/vehicles', { direction: 'EAST', vehicle_type: 'PLANE' }), 422);
    await rejects(api('POST', '/api/vehicles', { direction: 'EAST', vehicle_type: 'TRUCK', vehicle_code: '<script>' }), 422, 'INVALID_VEHICLE_CODE'); await rejects(api('POST', '/api/control/tick', { seconds: 99999 }), 422);
    assert.strictEqual((await api('GET', '/api/dashboard')).metrics.total_vehicles, 0);
  });
  await t('duplicate vehicle code 409; get/serve/cancel and 404', async () => {
    const { api } = mk(); await fresh(api); await api('POST', '/api/vehicles', { direction: 'EAST', vehicle_type: 'TRUCK', vehicle_code: 'ABC-1' });
    await rejects(api('POST', '/api/vehicles', { direction: 'WEST', vehicle_type: 'TRUCK', vehicle_code: 'ABC-1' }), 409, 'DUPLICATE_VEHICLE');
    const a = await api('POST', '/api/vehicles', { direction: 'NORTH', vehicle_type: 'ORDINARY' }), e = (await api('GET', '/api/vehicles?direction=east')).items[0];
    await rejects(api('POST', '/api/vehicles/' + e.id + '/serve'), 409, 'NOT_ACTIVE_DIRECTION'); assert.strictEqual((await api('POST', '/api/vehicles/' + a.id + '/serve')).status, 'SERVED');
    assert.strictEqual((await api('PATCH', '/api/vehicles/' + e.id, { status: 'CANCELLED' })).status, 'CANCELLED'); await rejects(api('GET', '/api/vehicles/9999'), 404); await rejects(api('GET', '/api/nothing'), 404);
  });
  await t('scheduler: starvation, priority weights', async () => {
    const { api } = mk(); await fresh(api); await api('POST', '/api/vehicles', { direction: 'EAST', vehicle_type: 'ORDINARY' });
    await api('POST', '/api/control/mode', { mode: 'MANUAL' }); await api('POST', '/api/control/tick', { seconds: 45 });
    const d = (await api('GET', '/api/dashboard')).directions.EAST; assert.ok(d.breakdown.starvation_bonus >= 150);
  });
  await t('pause freezes time; resume continues; catch-up capped at 30s', async () => {
    const { api, clock } = mk(); await fresh(api); await api('POST', '/api/control/pause', { paused: true }); const t0 = (await j(api)).sim_time; clock.t += 20; assert.strictEqual((await j(api)).sim_time, t0);
    await api('POST', '/api/control/pause', { paused: false }); clock.t += 5; assert.strictEqual((await j(api)).sim_time, t0 + 5); clock.t += 100000; assert.strictEqual((await j(api)).sim_time, t0 + 35);
  });
  await t('simulate one cycle completes when others wait', async () => { const { api } = mk(); await fresh(api); await api('POST', '/api/vehicles', { direction: 'EAST', vehicle_type: 'ORDINARY' }); const r = await api('POST', '/api/control/cycle', {}); assert.strictEqual(r.result.completed_cycle, true); assert.strictEqual(r.dashboard.junction.active_direction, 'EAST'); });
  await t('config update + validation', async () => {
    const { api } = mk(); const o = await api('PATCH', '/api/junctions/1/config', { green_min: 4, weights: { TRUCK: 8 } }); assert.strictEqual(o.config.green_min, 4); assert.strictEqual(o.config.weights.TRUCK, 8);
    for (const bad of [{ green_min: 500 }, { green_min: 50, green_max: 10 }, { nonsense: 1 }, { yellow: 'x' }, {}, { weights: { PLANE: 1 } }]) await rejects(api('PATCH', '/api/junctions/1/config', bad), 422);
    assert.strictEqual((await api('GET', '/api/junctions/1')).config.green_min, 4);
  });
  await t('persistence: a new engine on the same storage keeps data and does not reseed', async () => {
    const store = { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = v; } }; const a = mk(store); await a.api('POST', '/api/vehicles', { direction: 'EAST', vehicle_type: 'TRUCK', vehicle_code: 'KEEP-1' });
    const b = mk(store); const v = await b.api('GET', '/api/vehicles?limit=100'); assert.ok(v.items.some((x) => x.vehicle_code === 'KEEP-1')); assert.strictEqual(v.total, 9);
  });
  await t('reset wipes and restores (seed true -> 8 demo vehicles)', async () => { const { api } = mk(); await api('POST', '/api/vehicles', { direction: 'EAST', vehicle_type: 'TRUCK' }); const r = await api('POST', '/api/control/reset', { seed: true }); assert.strictEqual(r.dashboard.metrics.total_vehicles, 8); assert.strictEqual(r.dashboard.junction.mode, 'AUTO'); });
  await t('events filter, severity, pagination cap, bad filters', async () => {
    const { api } = mk(); await api('POST', '/api/vehicles', { direction: 'EAST', vehicle_type: 'TRUCK' }); const e = await api('GET', '/api/events?limit=500'); assert.strictEqual(e.limit, 100);
    await rejects(api('GET', '/api/events?type=NOPE'), 422); await rejects(api('GET', '/api/events?severity=LOUD'), 422); await rejects(api('GET', '/api/events?limit=0'), 422);
  });
  await t('analytics is built from real stored data', async () => {
    const { api } = mk(); await fresh(api); const empty = await api('GET', '/api/analytics'); assert.deepStrictEqual(empty.timeline.labels, []); assert.strictEqual(empty.overall_wait.avg_seconds, null);
    for (const d of ['EAST', 'EAST', 'SOUTH']) await api('POST', '/api/vehicles', { direction: d, vehicle_type: 'TRUCK' }); await api('POST', '/api/control/tick', { seconds: 30 });
    const a = await api('GET', '/api/analytics'); assert.strictEqual(a.vehicle_types.TRUCK.total, 3); assert.strictEqual(a.timeline.arrivals.reduce((x, y) => x + y, 0), 3); assert.strictEqual(a.timeline.served.reduce((x, y) => x + y, 0), a.overall_wait.served);
  });
  await t('randomised safety fuzz (400 steps): never two lit signals, only legal phase changes', async () => {
    const { api } = mk(); await fresh(api); let seed = 42; const rnd = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296); const D = ['NORTH', 'EAST', 'SOUTH', 'WEST'];
    let last = 'GREEN';
    for (let i = 0; i < 400; i++) {
      const r = rnd(); try {
        if (r < 0.25) await api('POST', '/api/vehicles', { direction: D[Math.floor(rnd() * 4)], vehicle_type: ['ORDINARY', 'TRUCK', 'FORKLIFT'][Math.floor(rnd() * 3)] });
        else if (r < 0.30) await api('POST', '/api/control/emergency', { direction: D[Math.floor(rnd() * 4)] });
        else if (r < 0.36) await api('POST', '/api/control/manual', { direction: D[Math.floor(rnd() * 4)] });
        else if (r < 0.38) await api('POST', '/api/control/mode', { mode: rnd() < 0.5 ? 'AUTO' : 'MANUAL' });
      } catch (e) { /* rejections are fine */ }
      await api('POST', '/api/control/tick', { seconds: 1 }); const x = await j(api);
      assert.ok(Object.values(x.signals).filter((s) => s !== 'RED').length <= 1); assert.ok({ GREEN: ['GREEN', 'YELLOW'], YELLOW: ['YELLOW', 'ALL_RED'], ALL_RED: ['ALL_RED', 'GREEN'] }[last].includes(x.phase)); last = x.phase;
    }
  });
  await t('auto traffic: labelled SIM-, logged, capped, deterministic, validated', async () => {
    const { api } = mk(); await fresh(api); await api('PATCH', '/api/junctions/1/config', { arrival_rate: 1, auto_cap: 10 }); await api('POST', '/api/control/mode', { mode: 'MANUAL' }); await api('POST', '/api/control/tick', { seconds: 60 }); await api('POST', '/api/control/tick', { seconds: 60 });
    const v = (await api('GET', '/api/vehicles?status=WAITING&limit=100')).items; assert.ok(v.length > 0 && v.length <= 10); assert.ok(v.every((x) => x.vehicle_code.startsWith('SIM-')));
    const ev = (await api('GET', '/api/events?type=VEHICLE_ARRIVAL&limit=100')).items; assert.ok(ev.some((e) => e.details.auto === true));
    for (const bad of [{ arrival_rate: 5 }, { arrival_rate: -1 }, { auto_cap: 2 }]) await rejects(api('PATCH', '/api/junctions/1/config', bad), 422);
    const seq = async () => { const x = mk(); await fresh(x.api); await x.api('PATCH', '/api/junctions/1/config', { arrival_rate: 0.5 }); await x.api('POST', '/api/control/tick', { seconds: 30 }); return (await x.api('GET', '/api/vehicles?limit=100')).items.map((i) => i.direction + i.vehicle_type).join(); };
    assert.strictEqual(await seq(), await seq());
  });
  console.log(passed + ' passed' + (process.exitCode ? ', some FAILED' : ''));
})();
