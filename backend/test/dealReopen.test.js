const assert = require('assert');
const SyncEngine = require('../src/sync/syncEngine');
const LiveProjectSync = require('../src/sync/liveProjectSync');

(async () => {
  // 1. webhook/sync per deal: deal terug op open -> heropend, project niet aangeraakt
  const reopened = [];
  let upserts = 0;
  let snapshots = 0;
  const engine = new SyncEngine({
    dealsApi: { getDeal: async (id) => ({ id, title: 'Laadpunt', status: 'open', closed_at: null }) },
    projectsApi: {},
    dealsRepo: { upsertDeal: async () => { upserts += 1; }, markReopened: async (id, st) => { reopened.push([id, st]); return true; } },
    projectsRepo: { upsertProjectSnapshot: async () => { snapshots += 1; }, getLocalProjectByDeal: async () => ({ project_id: 'ck-d1' }) },
    settingsRepo: { getPhaseAliases: async () => [] },
  });
  let ranked = 0;
  engine._recomputePriorityRanking = async () => { ranked += 1; };
  await engine.syncOneDeal('d1');
  assert.deepStrictEqual(reopened, [['d1', 'open']], 'deal als heropend gemarkeerd');
  assert.strictEqual(upserts, 0, 'deal niet als gewonnen bijgewerkt');
  assert.strictEqual(snapshots, 0, 'cockpit-project niet aangeraakt');
  assert.strictEqual(ranked, 1, 'bestelprioriteit herberekend');

  // gewonnen deal (of zonder status) -> gewone sync
  const engine2 = new SyncEngine({
    dealsApi: { getDeal: async (id) => ({ id, title: 'x', status: 'won', closed_at: '2026-12-12' }) },
    projectsApi: {},
    dealsRepo: { upsertDeal: async () => { upserts += 1; }, markReopened: async () => { throw new Error('mag niet'); } },
    projectsRepo: { upsertProjectSnapshot: async () => {}, getLocalPhasesDone: async () => ({}), getLocalProjectByDeal: async () => ({ project_id: 'ck-d2', project_title: 'x' }) },
    settingsRepo: { getPhaseAliases: async () => [] },
  });
  engine2._recomputePriorityRanking = async () => {};
  await engine2.syncOneDeal('d2');
  assert.strictEqual(upserts, 1, 'gewonnen deal gewoon gesynct');

  // 2. periodieke controle: actief maar niet meer gewonnen -> heropend; heropend maar weer gewonnen -> opnieuw gesynct
  const marked = [];
  const resynced = [];
  const sync = new LiveProjectSync({
    client: {},
    projectsApi: {},
    dealsApi: {
      listWonDeals: async () => [{ id: 'a' }, { id: 'r' }],
      getDeal: async (id) => ({ id, status: id === 'b' ? 'open' : 'won' }),
    },
    dealsRepo: { markReopened: async (id, st) => { marked.push([id, st]); return true; }, listActiveDealIds: async () => ['a', 'b'] },
    syncEngine: { projectsRepo: null, syncOneDeal: async (id) => { resynced.push(id); } },
    pool: { query: async () => ({ rows: [{ deal_id: 'r' }, { deal_id: 'z' }] }) },
    settingsRepo: {},
  });
  const r = await sync.reconcileDealStatus({ force: true });
  assert.deepStrictEqual(marked, [['b', 'open']]);
  assert.deepStrictEqual(resynced, ['r'], 'enkel de opnieuw gewonnen deal');
  assert.deepStrictEqual(r, { reopenedNow: 1, rewon: 1 });
  // niet geforceerd binnen het interval -> niets
  assert.strictEqual(await sync.reconcileDealStatus(), null);

  // lege lijst gewonnen deals (fout?) -> niets heropenen
  const sync2 = new LiveProjectSync({
    client: {}, projectsApi: {},
    dealsApi: { listWonDeals: async () => [], getDeal: async () => { throw new Error('mag niet'); } },
    dealsRepo: { markReopened: async () => { throw new Error('mag niet'); }, listActiveDealIds: async () => ['a'] },
    syncEngine: { projectsRepo: null }, pool: {}, settingsRepo: {},
  });
  assert.strictEqual(await sync2.reconcileDealStatus({ force: true }), null);

  console.log('dealReopen.test.js OK');
})().catch((err) => { console.error(err); process.exit(1); });
