const assert = require('assert');
const { parseAmount, addCost } = require('../src/billing/extraCost');
const BillingService = require('../src/billing/billingService');
const LiveDataProvider = require('../src/data/liveDataProvider');

for (const [v, n] of [['1.234,56', 1234.56], ['1234.56', 1234.56], ['€ 1 250', 1250], ['1.250', 1250], ['12,5', 12.5], ['', 0], [null, 0], ['abc', null], ['-5', null], ['9999999', null], ['1,2,3', null]]) assert.strictEqual(parseAmount(v), n, String(v));
for (const [v, n] of [['-3.677,96', -3677.96], ['\u2212 500', -500], ['-0', 0], ['12', 12], ['--5', null], ['-', null]]) assert.strictEqual(parseAmount(v, { signed: true }), n, `min: ${v}`);
assert.strictEqual(addCost(7313.11, -3677.96), 3635.15);
assert.strictEqual(addCost(100.1, 50.2), 150.3);
assert.strictEqual(addCost(null, 50), 50);
assert.strictEqual(addCost(null, null), null);
assert.strictEqual(addCost(100, null), 100);

// projectpagina: som + beide delen apart, marge op de som
const f = new BillingService({ client: {}, pool: {} })._finOut({ total_excl: '1000', purchase_price: '400', quotation_id: 'q', taxes: [] }, { amount: 150 });
assert.deepStrictEqual([f.purchasePrice, f.quoteCost, f.extraCost.amount, f.margin, f.marginPct], [550, 400, 150, 450, 45]);

// Kanban / Financieel: met offerte, zonder aankoopprijs, zonder iets
const fin = LiveDataProvider.prototype;
const ctx = { _finByDeal: new Map([['a', { totalExcl: 1000, purchasePrice: 400 }], ['b', { totalExcl: 1000, purchasePrice: null }]]), _extraByDeal: new Map([['a', 150], ['b', 70], ['c', 20]]) };
const run = (id, v = null) => fin._financialsFor.call(fin, { deal_id: id, estimated_value: v }, ctx);
assert.strictEqual(run('a').purchasePrice, 550);
assert.strictEqual(run('b').purchasePrice, 70);
assert.deepStrictEqual([run('c').purchasePrice, run('c', 500).totalExcl], [20, 500]);
assert.strictEqual(run('d'), null);
(async () => {
  const { setExtraCost } = require('../src/billing/extraCost'); const wrote = [];
  const pool = { query: async (q, p) => { if (/FROM deal_financials/.test(q)) return { rows: [{ purchase_price: '100' }] }; if (/INSERT/.test(q)) wrote.push(p[1]); return { rows: [{ amount: p[1] }] }; } };
  await setExtraCost(pool, 'a', { amount: -80 }); await assert.rejects(() => setExtraCost(pool, 'a', { amount: -120 }), (e) => e.status === 400); assert.deepStrictEqual(wrote, [-80]);
  console.log('extraCost.test.js OK');
})().catch((e) => { console.error(e); process.exit(1); });
