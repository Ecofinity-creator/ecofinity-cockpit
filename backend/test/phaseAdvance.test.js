const assert = require('assert');
const express = require('express');
const build = require('../src/api/phaseAdvanceRoutes');
const { mapLegacyMilestones } = require('../src/teamleader/projectsApi');

const NAMES = ['Bij bestelling', 'Materiaal bestellen', 'Materialen in afwachting van levering', 'Uitvoering in te plannen',
  'Uitvoering ingepland', 'Uitvoering afgewerkt', 'Administratie afgewerkt'];

(async () => {
  let closedCount = 2;
  const closed = []; const writes = []; const moves = []; let dealPhase = 'dp1';
  const app = express();
  app.use('/api/phase-advance', build({
    allowedOrigins: ['https://cockpit.test'],
    projectsRepo: { getLegacyProjectId: async (id) => (id === 'p1' ? 'L1' : null), findDealIdByProjectId: async () => 'd1' },
    dealsApi: { getDeal: async () => ({ id: 'd1', pipeline: { id: 'pl' }, current_phase: { id: dealPhase } }) },
    client: {
      listAll: async () => ['Nieuw', 'Aanvaard', 'Materialen besteld', 'Materialen geleverd', 'Afgewerkt'].map((name, i) => ({ id: 'dp' + i, name, pipeline: { id: 'pl' } })),
      call: async (ep, body) => { moves.push([ep, body]); },
    },
    settingsRepo: { getPhaseAliases: async () => [] },
    projectsApi: {
      listLegacyPhases: async () => mapLegacyMilestones(NAMES.map((name, i) => ({ id: 'm' + i, name, starts_on: `2026-0${i + 1}-01`, status: i < closedCount ? 'closed' : 'open' }))),
      closeLegacyMilestone: async (id) => { closed.push(id); closedCount += 1; },
    },
    syncEngine: { syncByLegacyProjectId: async () => ({ currentPhaseCode: '04', closed: false }) },
    pool: { query: async (sql, p) => writes.push(p) },
  }));
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}/api/phase-advance/`;
  const post = (id, body, origin = 'https://cockpit.test') => fetch(base + id, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(body) })
    .then(async (r) => ({ status: r.status, body: await r.json() }));
  try {
    let r = await post('p1', { fromPhaseCode: '03' });
    assert.equal(r.status, 400, 'zonder bevestiging niets doen'); assert.equal(closed.length, 0);
    r = await post('p1', { fromPhaseCode: '03', confirm: true }, 'https://evil.test');
    assert.equal(r.status, 403); assert.equal(closed.length, 0);
    r = await post('p1', { fromPhaseCode: '02', confirm: true });
    assert.equal(r.status, 409, 'kaart staat op verouderde fase'); assert.equal(closed.length, 0);
    r = await post('p1', { fromPhaseCode: '03', confirm: true, author: 'Steven' });
    assert.equal(r.status, 200, JSON.stringify(r.body)); assert.deepEqual(closed, ['m2'], 'enkel de huidige fase op klaar');
    assert.equal(r.body.closedPhaseCode, '03'); assert.equal(r.body.currentPhaseCode, '04');
    assert.deepEqual(writes[0], ['p1', 'm2', '03', 'Steven'], 'audit');
    assert.deepEqual(moves, [['deals.move', { id: 'd1', phase_id: 'dp3' }]], '03 klaar -> deal naar Materialen geleverd');
    assert.equal(r.body.deal.to, 'Materialen geleverd');
    // deal staat al verder: niet terugzetten
    dealPhase = 'dp4'; closedCount = 1; moves.length = 0;
    r = await post('p1', { fromPhaseCode: '02', confirm: true });
    assert.equal(r.status, 200); assert.equal(moves.length, 0); assert.equal(r.body.deal.moved, false);
    // fase zonder dealkoppeling (04): deal blijft
    dealPhase = 'dp1'; closedCount = 3;
    r = await post('p1', { fromPhaseCode: '04', confirm: true });
    assert.equal(r.status, 200); assert.equal(r.body.deal, null); assert.equal(moves.length, 0);
    r = await post('p2', { fromPhaseCode: '01', confirm: true });
    assert.equal(r.status, 409, 'geen oud project gekend');
    console.log('PHASE ADVANCE TESTS OK');
  } finally { srv.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
