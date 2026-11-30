const assert = require('assert');
const { stripFinance, canSeeFinance, financeFilter, requireFinance } = require('../src/auth/roles');

assert.equal(canSeeFinance(null), true, 'overgang zonder login');
assert.equal(canSeeFinance({ role: 'admin' }), true);
assert.equal(canSeeFinance({ role: 'supervisor' }), true);
assert.equal(canSeeFinance({ role: 'user' }), false);

const data = { projects: [{ customer: 'X', currentPhaseCode: '03', financials: { totalExcl: 5000, purchasePrice: 3000 }, history: { '01': { done: true } } }],
  items: [{ dealId: 'd', estimatedValue: { amount: 100, currency: 'EUR' }, daysOpen: 4 }],
  stats: { followedPct: 50, wonValue: 1234, wonCount: 2 },
  preview: { installment: { key: 'bestelling', label: 'Voorschot 30%' }, totalExcl: 1784.96, lines: [{ amount: 1 }], existingInvoices: [{ totalExcl: 3 }] } };
const s = stripFinance(data);
assert.equal(s.projects[0].financials, undefined); assert.equal(s.projects[0].customer, 'X'); assert.deepEqual(s.projects[0].history, data.projects[0].history);
assert.equal(s.items[0].estimatedValue, undefined); assert.equal(s.items[0].daysOpen, 4);
assert.deepEqual(s.stats, { followedPct: 50, wonCount: 2 });
assert.deepEqual(s.preview, { installment: { key: 'bestelling', label: 'Voorschot 30%' } });

let sent; const res = { json: (b) => { sent = b; }, status(c) { this.code = c; return this; } };
financeFilter({ user: { role: 'user' } }, res, () => {}); res.json(data); assert.equal(sent.projects[0].financials, undefined);
const res2 = { json: (b) => { sent = b; } }; financeFilter({ user: { role: 'supervisor' } }, res2, () => {}); res2.json(data); assert.equal(sent.projects[0].financials.totalExcl, 5000);
let nextCalled = false; const res3 = { status(c) { this.code = c; return this; }, json() {} };
requireFinance({ user: { role: 'user' } }, res3, () => { nextCalled = true; }); assert.equal(res3.code, 403); assert.equal(nextCalled, false);
requireFinance({ user: { role: 'supervisor' } }, res3, () => { nextCalled = true; }); assert.equal(nextCalled, true);
console.log('ROLES TESTS OK');
