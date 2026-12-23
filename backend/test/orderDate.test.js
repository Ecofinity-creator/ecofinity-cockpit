// Besteldatum ligt vast: een latere windatum uit Teamleader (deal verzet) wijzigt ze niet.
const assert = require('assert');
const DealsRepo = require('../src/db/repositories/dealsRepo');
(async () => {
  const q = []; const seen = [];
  const Repo = DealsRepo.DealsRepo || DealsRepo;
  const repo = new Repo({ query: async (sql, p) => { q.push(sql); return { rows: [{ deal_closed_at: '2026-08-12' }] }; } });
  repo.onWonDeal = async (id, at) => { seen.push([id, at]); };
  await repo.upsertDeal({ dealId: 'd1', customer: 'Janssens', title: 'PV', dealClosedAt: '2026-12-22' });
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(/deal_closed_at = COALESCE\(deals\.deal_closed_at, EXCLUDED\.deal_closed_at\)/.test(q[0]));
  assert.deepStrictEqual(seen, [['d1', '2026-08-12']], 'vervolgacties krijgen de vaste besteldatum');
  console.log('orderDate.test.js OK');
})().catch((e) => { console.error(e); process.exit(1); });
