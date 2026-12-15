const assert = require('assert');
const express = require('express');
const build = require('../src/api/phaseAdvanceRoutes');
const { mapLegacyMilestones } = require('../src/teamleader/projectsApi');

(async () => {
  const names = ['Bij bestelling', 'Materiaal bestellen', 'Materialen in afwachting van levering', 'Geleverd, wachten op OK', 'Uitvoering in te plannen', 'Uitvoering ingepland', 'Uitvoering afgewerkt', 'Administratie afgewerkt'];
  let closedCount = 1; const closed = []; const writes = []; const moves = []; const local = [];
  const rows = { p1: { current_phase_code: '02', closed: false, deal_id: 'd1' }, p3: { current_phase_code: '03', closed: false, deal_id: 'd1' }, pc: { current_phase_code: '02', closed: false, deal_id: 'd2', cockpit_managed: true } };
  const app = express();
  app.use('/api/phase-advance', build({
    allowedOrigins: ['https://cockpit.test'],
    projectsRepo: {
      getLegacyProjectId: async (id) => (id === 'p1' || id === 'p3' ? 'L1' : null),
      getProjectRow: async (id) => rows[id] || null,
      setLocalPhaseDone: async (id, code, a) => local.push([id, code, a]),
    },
    dealsApi: { getDeal: async () => ({ id: 'd1', pipeline: { id: 'pl' }, current_phase: { id: 'dp1' } }) },
    client: {
      listAll: async () => ['Nieuw', 'Aanvaard', 'Materialen besteld', 'Materialen geleverd', 'Afgewerkt'].map((name, i) => ({ id: 'dp' + i, name, pipeline: { id: 'pl' } })),
      call: async (ep, body) => { moves.push([ep, body]); },
    },
    settingsRepo: { getPhaseAliases: async () => [] },
    projectsApi: {
      listLegacyPhases: async () => mapLegacyMilestones(names.map((name, i) => ({ id: 'm' + i, name, starts_on: `2026-0${i + 1}-01`, status: i < closedCount ? 'closed' : 'open' }))),
      closeLegacyMilestone: async (id) => { closed.push(id); },
    },
    syncEngine: { syncByLegacyProjectId: async () => {}, syncOneDeal: async () => {} },
    pool: { query: async (sql, p) => writes.push(p) },
  }));
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}/api/phase-advance/`;
  const post = (id, body, origin = 'https://cockpit.test') => fetch(base + id + '/from-stock', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(body) })
    .then(async (r) => ({ status: r.status, body: await r.json() }));
  try {
    let r = await post('p1', {});
    assert.equal(r.status, 400); assert.equal(closed.length, 0);
    r = await post('p1', { confirm: true }, 'https://evil.test');
    assert.equal(r.status, 403);
    r = await post('p3', { confirm: true });
    assert.equal(r.status, 409, 'enkel vanuit Materiaal bestellen'); assert.equal(closed.length, 0);
    r = await post('p1', { confirm: true, author: 'Steven' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(closed, ['m1', 'm2', 'm3'], '02, 03 en 03b op klaar');
    assert.deepEqual(r.body.closed, ['02', '03', '03b']);
    assert.deepEqual(writes.map((w) => w[2]), ['02', '03', '03b']);
    assert.deepEqual(moves, [['deals.move', { id: 'd1', phase_id: 'dp3' }]], 'deal meteen naar Materialen geleverd');
    // Teamleader staat intussen verder -> niets doen
    closed.length = 0; closedCount = 2;
    r = await post('p1', { confirm: true });
    assert.equal(r.status, 409); assert.equal(closed.length, 0);
    // cockpit-beheerd project: lokaal op klaar
    r = await post('pc', { confirm: true, author: 'Steven' });
    assert.equal(r.status, 200); assert.deepEqual(local, [['pc', '02', 'Steven'], ['pc', '03', 'Steven']]); assert.equal(closed.length, 0);
    console.log('fromStock OK');
  } finally { srv.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
