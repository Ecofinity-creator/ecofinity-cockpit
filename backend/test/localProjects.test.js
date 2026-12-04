const assert = require('assert');
const SyncEngine = require('../src/sync/syncEngine');
const LiveProjectSync = require('../src/sync/liveProjectSync');
const { detectSchemeStrict, toDraftBody } = require('../src/billing/billingPlan');

// schema uit het dealveld: gekend of null (= te bevestigen), nooit stil een standaard
assert.strictEqual(detectSchemeStrict({ custom_fields: [{ value: '30 / 30 / 30 / 10' }] }), '30/30/30/10');
assert.strictEqual(detectSchemeStrict({ custom_fields: [{ value: '30/70' }] }), '30/70');
assert.strictEqual(detectSchemeStrict({ custom_fields: [{ value: '50/50' }] }), null);
assert.strictEqual(detectSchemeStrict({}), null);
// nieuwe schema's + offertetekst
const P = require('../src/billing/billingPlan');
assert.strictEqual(P.normalizeScheme('100% na plaatsing'), '100% na plaatsing');
assert.strictEqual(P.normalizeScheme('Betaling bij afhaling'), '100% bij ophaling');
assert.strictEqual(P.installmentFor('06', '100% na plaatsing').pct, 1);
assert.strictEqual(P.installmentFor('03', '100% bij ophaling').pct, 1);
assert.strictEqual(P.installmentFor('01', '100% na plaatsing'), null, 'geen voorschot');
const Q = (text) => ({ id: 'q', grouped_lines: [{ section: { title: 'Installatie' }, line_items: [] }], text });
assert.strictEqual(P.detectSchemeFromQuotation(Q('Betalingsvoorwaarden: 30% bij bestelling, 70% na uitvoering.')), '30/70');
assert.strictEqual(P.detectSchemeFromQuotation(Q('30% bij bestelling, 30% bij levering, 30% na plaatsing en 10% na oplevering')), '30/30/30/10');
assert.strictEqual(P.detectSchemeFromQuotation(Q('Betaling na plaatsing, zonder voorschot.')), '100% na plaatsing');
assert.strictEqual(P.detectSchemeFromQuotation(Q('Te betalen bij ophaling van het materiaal.')), '100% bij ophaling');
assert.strictEqual(P.detectSchemeFromQuotation(Q('Geen voorwaarden vermeld.')), null);
assert.strictEqual(P.detectSchemeFromQuotation(Q('30% bij bestelling, 70% na uitvoering. Of: betaling bij afhaling.')), null, 'twee schema\'s = twijfel');
assert.deepStrictEqual(P.resolveProjectScheme({ custom_fields: [{ value: '30/70' }] }, Q('Betaling bij ophaling')).scheme, null, 'tegenstrijdig = twijfel');
assert.strictEqual(P.resolveProjectScheme({ custom_fields: [] }, Q('30% bij bestelling en 70% na plaatsing')).scheme, '30/70');
// conceptfactuur zonder Teamleader-project: geen project_id meesturen
assert.ok(!('project_id' in toDraftBody({ customer: { type: 'contact', id: 'c' }, departmentId: 'd', projectId: undefined, sectionTitle: 'x', lines: [], invoiceDate: '2026-12-04' })));

(async () => {
  // cockpit-project: fase uit de cockpit (local_phase_done), Teamleader-groepen spelen geen rol
  const snaps = [];
  const done = { 'ck-d1': { '01': new Date('2026-12-01'), '02': new Date('2026-12-02') } };
  const projectsRepo = {
    upsertProjectSnapshot: async (x) => snaps.push(x),
    getLocalPhasesDone: async (id) => done[id] || {},
    getLocalProjectByDeal: async (dealId) => (dealId === 'd1' ? { project_id: 'ck-d1', project_title: 'Warmtepomp' } : null),
  };
  const engine = new SyncEngine({ dealsApi: {}, projectsApi: {}, dealsRepo: {}, projectsRepo, settingsRepo: { getPhaseAliases: async () => [] } });
  const d = await engine.saveProjectSnapshot('d1', { id: 'ck-d1', title: 'Warmtepomp', phases: [] }, null, { localOnly: true });
  assert.strictEqual(d.currentPhaseCode, '03', '01 en 02 klaar in de cockpit -> Materialen in afwachting');
  assert.strictEqual(snaps[0].cockpitManaged, true);
  const fresh = await engine.saveProjectSnapshot('d9', { id: 'ck-d9', title: 'Nieuw', phases: [] }, null, { localOnly: true });
  assert.strictEqual(fresh.currentPhaseCode, '01', 'nieuw cockpit-project start in Bij bestelling');
  assert.ok(!fresh.dataIssue, 'geen foutmelding voor een project zonder Teamleader-groepen');

  // deal-sync: deal met cockpit-project -> Teamleader-project wordt niet opgezocht
  let looked = false;
  const engine2 = new SyncEngine({
    dealsApi: { getDeal: async () => ({ id: 'd1', title: 'Warmtepomp', closed_at: '2026-12-01' }) },
    projectsApi: { findProjectIdByDealId: async () => { looked = true; return 'tl-1'; } },
    dealsRepo: { upsertDeal: async () => {} },
    projectsRepo: { ...projectsRepo, upsertProjectSnapshot: async (x) => snaps.push(x) },
    settingsRepo: { getPhaseAliases: async () => [] },
  });
  engine2._recomputePriorityRanking = async () => {};
  await engine2.syncOneDeal('d1');
  assert.strictEqual(looked, false, 'Teamleader-project genegeerd');
  assert.strictEqual(snaps[snaps.length - 1].projectId, 'ck-d1');

  // automatisch aanmaken: gewonnen deals zonder project
  const created = [];
  const pool = { query: async (sql) => (/FROM deals d/.test(sql) ? { rows: [{ deal_id: 'd5', title: 'Zonnepanelen' }, { deal_id: 'd6', title: 'Airco' }] } : { rows: [] }) };
  const deals = {
    d5: { id: 'd5', status: 'won', title: 'Zonnepanelen Janssens', custom_fields: [{ value: '30/30/30/10' }] },
    d6: { id: 'd6', status: 'won', title: 'Airco Peeters', custom_fields: [] },
  };
  const sync = new LiveProjectSync({
    pool, dealsApi: { getDeal: async (id) => deals[id] },
    syncEngine: { projectsRepo: { createLocalProject: async (x) => { created.push(x); return `ck-${x.dealId}`; } }, saveProjectSnapshot: async () => ({}) },
  });
  const n = await sync.createMissingProjects();
  assert.strictEqual(n, 2);
  assert.deepStrictEqual(created.map((c) => [c.dealId, c.scheme]), [['d5', '30/30/30/10'], ['d6', null]], 'onbekend schema = te bevestigen');
  console.log('LOCAL PROJECT TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });
