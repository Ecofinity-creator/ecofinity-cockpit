// Bedragen aanvullen: alle gewonnen deals één keer per dag, tussendoor enkel lopende projecten; na een fout opnieuw alles.
const assert = require('assert');
const BillingService = require('../src/billing/billingService');
(async () => {
  const asked = []; const updates = []; let broken = true;
  const pool = { query: async (q, p) => { if (/^UPDATE/.test(q)) { updates.push(p); return { rows: [] }; } asked.push(p[0]); return { rows: [{ deal_id: 'a' }, { deal_id: 'b' }] }; } };
  const svc = Object.create(BillingService.prototype);
  Object.assign(svc, { pool, client: { call: async () => { if (broken) throw new Error('429'); return { data: [{ id: 'a', estimated_value: { amount: 10 } }, { id: 'b' }, { id: 'vreemd', estimated_value: { amount: 5 } }] }; } } });
  await assert.rejects(() => svc.fillDealValues()); broken = false;
  assert.deepStrictEqual(await svc.fillDealValues(), { requested: 2, updated: 1 }); await svc.fillDealValues();
  assert.deepStrictEqual(asked, [true, true, false]); assert.deepStrictEqual(updates[0], ['a', 10]);
  console.log('dealValues.test.js OK');
})().catch((e) => { console.error(e); process.exit(1); });
