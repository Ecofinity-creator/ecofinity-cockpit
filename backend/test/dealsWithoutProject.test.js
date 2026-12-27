const assert = require('assert');
const { billingState } = require('../src/projects/dealsWithoutProject');
const inv = (...a) => a.map(([status, amount]) => ({ status, amount }));
assert.deepStrictEqual(billingState(1000, []), { invoiced: 0, drafts: 0, open: 1000, state: 'open' });
assert.deepStrictEqual(billingState(1000, inv(['matched', 300], ['draft', 200])), { invoiced: 300, drafts: 200, open: 500, state: 'open' });
assert.strictEqual(billingState(1000, inv(['outstanding', 995])).state, 'klaar', 'afrondingsverschil');
assert.strictEqual(billingState(1000, inv(['outstanding', 1200])).open, 0);
assert.strictEqual(billingState(null, []).state, 'onbekend'); assert.strictEqual(billingState(0, inv(['matched', 50])).state, 'klaar');
console.log('dealsWithoutProject.test.js OK');
