const assert = require('assert');
const SyncEngine = require('../src/sync/syncEngine');
(async () => {
  const snaps = []; let queue = null;
  const eng = new SyncEngine({
    dealsApi: { listWonDealIdsNewestFirst: async () => ['d1', 'd2', 'd3', 'd4'] },
    projectsApi: { listAllProjectsWithDeals: async () => [
      { id: 'p1', title: 'A', status: 'open', dealIds: ['d1'] },
      { id: 'p2', title: 'B', status: 'closed', dealIds: ['d2'] },
      { id: 'p3', title: 'C', status: 'closed', dealIds: ['d4'] },
      { id: 'p4', title: 'D', status: 'open', dealIds: ['d4'] },
    ] },
    projectsRepo: { upsertProjectSnapshot: async (s) => snaps.push(s) },
    settingsRepo: { setPendingSyncQueue: async (q) => { queue = q; } },
    dealsRepo: {},
  });
  eng._recomputePriorityRanking = async () => {};
  eng._runInBackground = () => {};
  const r = await eng.resyncAllNewestFirst();
  assert.deepEqual(queue, ['d1', 'd4'], 'enkel deals met een lopend project in de wachtrij');
  assert.deepEqual(r, { total: 4, toSync: 2, closed: 1, withoutProject: 1 });
  assert.equal(snaps[0].dealId, 'd2'); assert.equal(snaps[0].closed, true); assert.equal(snaps[0].currentPhaseCode, '07');
  console.log('RESYNC TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });
