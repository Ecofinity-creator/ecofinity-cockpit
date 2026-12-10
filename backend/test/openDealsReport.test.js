const assert = require('assert');
const { buildReport, OpenDealsReport } = require('../src/phases/openDealsReport');
const phases = [{ id: 'a', name: 'Materialen geleverd' }, { id: 'z', name: 'Afgewerkt' }];
const d = (id, ph, status = 'won') => ({ id, title: id, status, current_phase: { id: ph }, closed_at: '2026-01-01T00:00:00Z', lead: {} });
const out = buildReport({ phases, included: [],
  deals: [d('dicht', 'a'), d('klaar', 'z'), d('loopt', 'a'), d('deels', 'a'), d('zonder', 'a'), d('verloren', 'a', 'lost'), d('open', 'a', 'open'), d('oudklaar', 'a'), d('lokaal', 'a')],
  projects: [{ dealIds: ['dicht'], status: 'closed' }, { dealIds: ['klaar'], status: 'closed' }, { dealIds: ['loopt'], status: 'open' },
    { dealIds: ['deels'], status: 'closed' }, { dealIds: ['deels'], status: 'open' }, { dealIds: ['verloren', 'open'], status: 'closed' },
    { dealIds: ['oudklaar'], status: 'open' }, { dealIds: ['lokaal'], status: 'closed' }],
  rows: [{ deal_id: 'oudklaar', closed: true }, { deal_id: 'lokaal', closed: false }] });
assert.deepStrictEqual(out.items.map((x) => x.dealId).sort(), ['dicht', 'open', 'oudklaar']);
(async () => {
  const calls = [];
  const r = new OpenDealsReport({ pool: { query: async () => ({ rows: [] }) }, projectsApi: { listAllProjectsWithDeals: async () => [{ dealIds: ['dicht'], status: 'closed' }] },
    client: { listAll: async (e) => { calls.push(e); return phases; }, call: async (e) => { calls.push(e); return { data: [d('dicht', 'a')], included: { contact: [] } }; } } });
  assert.deepStrictEqual(r.get(), { running: true });
  await r._running;
  assert.strictEqual(r.get().items.length, 1);
  assert.deepStrictEqual(calls, ['dealPhases', 'deals.list'], 'enkel lezen');
  // afwerken: enkel deals uit de controle, en maar één keer
  const moved = [];
  r.closer = { _moveDeal: async (id) => { moved.push(id); return { moved: true, to: 'Afgewerkt' }; } };
  await assert.rejects(r.finish('vreemd'), (e) => e.status === 409);
  assert.strictEqual((await r.finish('dicht', 'Steven')).moved, true);
  await assert.rejects(r.finish('dicht'), (e) => e.status === 409);
  assert.deepStrictEqual(moved, ['dicht']);
  console.log('openDealsReport.test.js OK');
})().catch((e) => { console.error(e); process.exit(1); });
