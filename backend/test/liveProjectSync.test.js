const assert = require('assert');
const { mapV2Groups } = require('../src/teamleader/projectsApi');
const LiveProjectSync = require('../src/sync/liveProjectSync');
const SyncEngine = require('../src/sync/syncEngine');

const G = (title, start, end) => ({ id: title, title, start_date: start, end_date: end });
const SEVEN = (dates) => ['Bij bestelling', 'Materiaal bestellen', 'Materialen in afwachting van levering', 'Uitvoering in te plannen',
  'Uitvoering ingepland', 'Uitvoering afgewerkt', 'Administratie afgewerkt'].map((t, i) => G(t, dates[i][0], dates[i][1]));

(async () => {
  // --- datumregel
  const ph = mapV2Groups([G('B', '2026-12-06', '2026-12-13'), G('A', '2026-11-20', '2026-11-27')], '2026-11-28');
  assert.deepEqual(ph.map((p) => [p.title, p.closed]), [['A', true], ['B', false]], 'gesorteerd op start + afgerond als einddatum voorbij');
  assert.equal(mapV2Groups([G('X', null, '2026-11-28')], '2026-11-28')[0].closed, false, 'einddatum vandaag = nog niet afgerond');

  const { toSeconds } = require('../src/teamleader/projectsApi');
  assert.equal(toSeconds({ value: 3600, unit: 'seconds' }), 3600);
  assert.equal(toSeconds({ value: 2, unit: 'hours' }), 7200);
  assert.equal(toSeconds(null), null);
  assert.equal(mapV2Groups([{ title: 'X', time_estimated: { value: 3600, unit: 'seconds' }, time_tracked: null }])[0].timeEstimated, 3600);

  // --- volledige ronde met fakes
  const db = { deals: new Map([['dOld', {}]]), snaps: [], closedUpdate: null };
  const pool = { query: async (sql, params) => {
    if (/SELECT deal_id FROM deals/.test(sql)) return { rows: [...db.deals.keys()].map((deal_id) => ({ deal_id })) };
    if (/UPDATE projects SET closed = TRUE/.test(sql)) { db.closedUpdate = params[0]; return { rowCount: 2 }; }
    return { rows: [] };
  } };
  const projectsRepo = { upsertProjectSnapshot: async (s) => db.snaps.push(s), recomputePriorityByDealClosedAt: async () => {} };
  const settingsRepo = { getPhaseAliases: async () => [], setLastSyncTimestamp: async () => {} };
  const dealsRepo = { upsertDeal: async (d) => db.deals.set(d.dealId, d) };
  const calls = [];
  const dealsApi = { getDeal: async (id) => (calls.push(['deals.info', id]), { id, title: 'T', closed_at: '2026-11-01', _resolvedCustomerName: 'Klant ' + id }) };
  const projectsApi = {
    detectModuleVersion: async () => 'v2',
    listOpenProjectsV2: async () => [
      { id: 'p1', title: 'WP Janssens', dealIds: ['dOld'] },
      { id: 'p2', title: 'PV Peeters', dealIds: ['dNew'] },
      { id: 'p3', title: 'Zonder deal', dealIds: [] },
    ],
    listGroupsV2: async (id) => (id === 'p1'
      ? SEVEN([['2026-11-01', '2026-11-05'], ['2026-11-06', '2026-11-10'], ['2026-11-11', '2026-11-20'], ['2026-11-21', '2026-12-10'], ['2026-12-11', '2026-12-20'], ['2026-12-21', '2026-12-30'], ['2027-01-01', '2027-01-10']])
      : SEVEN(Array(7).fill(['2026-01-01', '2026-01-02']))), // alles verstreken maar project open
  };
  const client = { call: async () => ({ data: [{ id: 'dOld' }, { id: 'dRecent' }] }) };
  const engine = new SyncEngine({ dealsApi, projectsApi, dealsRepo, projectsRepo, settingsRepo });
  const live = new LiveProjectSync({ client, projectsApi, dealsApi, dealsRepo, syncEngine: engine, pool, settingsRepo });
  const r = await live.run();
  assert.equal(r.error, null, r.error);
  assert.equal(r.openProjects, 3); assert.equal(r.synced, 2); assert.equal(r.withoutDeal, 1);
  const s1 = db.snaps.find((s) => s.projectId === 'p1');
  // vandaag is echte datum; p1 heeft fase 4 tot 10/12/2026 -> op 28/11 = 'Uitvoering in te plannen'
  const today = require('../src/teamleader/projectsApi').todayBrussels();
  if (today >= '2026-11-21' && today <= '2026-12-10') assert.equal(s1.currentPhaseCode, '04');
  const s2 = db.snaps.find((s) => s.projectId === 'p2');
  assert.equal(s2.closed, false, 'open project nooit als afgewerkt'); assert.equal(s2.currentPhaseCode, '07'); assert.ok(s2.dataIssue);
  assert.deepEqual(db.closedUpdate, ['p1', 'p2'], 'enkel niet-meer-lopende projecten worden afgesloten');
  assert.ok(calls.some((c) => c[1] === 'dNew') && calls.some((c) => c[1] === 'dRecent'), 'nieuwe deals opgehaald');
  assert.ok(!calls.some((c) => c[1] === 'dOld'), 'gekende deal niet opnieuw opgehaald');
  assert.equal((await Promise.all([live.run(), live.run()]))[1].skipped, true, 'geen overlappende rondes');
  console.log('LIVE SYNC TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });
