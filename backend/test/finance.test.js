const assert = require('assert');
const FinanceService = require('../src/billing/financeService');

const inv = (id, date, status, amt, extra = {}) => ({ id, invoice_date: date, status, total: { tax_exclusive: { amount: amt } }, ...extra });

// per project
const s = FinanceService.summarizeProjectInvoices([inv('a', '2026-03-01', 'matched', 3000), inv('b', '2026-11-30', 'draft', 7000), inv('c', '2026-06-01', 'outstanding', 1000)]);
assert.deepEqual([s.invoicedExcl, s.draftsExcl, s.paidExcl, s.count], [4000, 7000, 3000, 3]);

// per jaar: concepten inbegrepen, ander jaar niet, creditnota's apart
const vy = FinanceService.summarizeYear(2026, [{ id: 'a', status: 'matched', invoice_date: '2026-02-01', total: { tax_exclusive: { amount: 100 }, tax_inclusive: { amount: 106 } } }, { id: 'b', status: 'outstanding', invoice_date: '2026-02-01', total: { tax_exclusive: { amount: 100 }, tax_inclusive: { amount: 121 } } }], [], null);
assert.strictEqual(vy.vatFactor, 1.135);
assert.strictEqual(FinanceService.summarizeYear(2026, [], [], null).vatFactor, null);
const y = FinanceService.summarizeYear(2026,
  [inv('a', '2026-01-15', 'matched', 1000), inv('b', '2026-11-03', 'outstanding', 500), inv('old', '2025-12-31', 'matched', 999)],
  [inv('d', '2026-11-30', 'draft', 200), inv('d2', null, 'draft', 50), inv('dOld', '2025-05-01', 'draft', 77)],
  [{ id: 'cn', credit_note_date: '2026-02-01', total: { tax_exclusive: { amount: 100 } } }]);
assert.equal(y.bookedExcl, 1500); assert.equal(y.draftsExcl, 250); assert.equal(y.totalExcl, 1750);
assert.equal(y.paidExcl, 1000); assert.equal(y.outstandingExcl, 500);
assert.deepEqual(y.creditNotes, { totalExcl: 100, count: 1 }); assert.equal(y.netExcl, 1650);
assert.equal(y.months[0].booked, 1000); assert.equal(y.months.reduce((t, m) => t + m.drafts, 0), 250, 'concept zonder datum telt mee (huidige maand)');

(async () => {
  // jaarlijst: stopt bij vorig jaar, filtert zelf op datum
  const pages = {
    1: Array.from({ length: 100 }, (_, i) => inv('x' + i, '2026-10-01', 'matched', 10)),
    2: [inv('y1', '2026-01-02', 'matched', 5), inv('y2', '2025-12-30', 'matched', 999)],
  };
  const calls = [];
  const client = { call: async (ep, b) => {
    calls.push([ep, b]);
    if (ep === 'invoices.list' && b.filter && b.filter.status) return { data: [inv('dr', '2026-11-30', 'draft', 300)] };
    if (ep === 'invoices.list' && b.filter && b.filter.project_id) return { data: [inv('p1', '2026-09-01', 'outstanding', 1784.96)] };
    if (ep === 'invoices.list') return { data: pages[b.page.number] || [] };
    if (ep === 'creditNotes.list') throw new Error('niet beschikbaar');
    return { data: [] };
  } };
  const db = [];
  const pool = { query: async (sql, p) => {
    if (/INSERT INTO project_invoice_totals/.test(sql)) { db.push(p); return { rows: [] }; }
    if (/SELECT p.project_id, p.legacy_project_id/.test(sql)) return { rows: [{ project_id: 'P1', legacy_project_id: 'L1' }] };
    return { rows: [] };
  } };
  const fs = new FinanceService({ client, pool });
  const year = await fs.yearSummary(2026);
  assert.equal(year.bookedExcl, 1005); assert.equal(year.draftsExcl, 300);
  assert.equal(calls.filter((c) => c[0] === 'invoices.list' && !c[1].filter).length, 2, 'stopt na vorig jaar');
  assert.equal(year.creditNotes, null); assert.match(year.creditNotesError, /niet beschikbaar/);
  const b = await fs.refreshProjectsBatch(10);
  assert.equal(b.done, 1); assert.equal(db[0][0], 'P1'); assert.equal(db[0][1], 1784.96);
  assert.equal(calls.find((c) => c[1].filter && c[1].filter.project_id)[1].filter.project_id, 'L1', 'oude-module-ID');
  console.log('FINANCE TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });

// standen op dit moment
{
  const B = require('../src/billing/financeService').balances;
  const P = (id, code, sell, cost, extra = {}) => ({ projectId: id, currentPhaseCode: code, financials: { totalExcl: sell, purchasePrice: cost }, ...extra });
  const b = B([
    P('a', '02', 10000, 6000), P('b', '03', 5000, 3000), P('c', '04', 8000, 5000), P('d', '03b', 2000, 1000),
    P('e', '06', 9000, 5000), P('f', '07', 4000, 2000), P('g', '05', 1000, null), P('x', '02', 1, 1, { closed: true }),
  ], { a: { invoicedExcl: 3000, draftsExcl: 0 }, e: { invoicedExcl: 2700, draftsExcl: 0 }, f: { invoicedExcl: 1200, draftsExcl: 2800 } });
  assert.equal(b.notDelivered, 3000); assert.equal(b.pending, 1, 'b nog niet opgehaald');
  assert.equal(b.inStockCost, 6000); assert.equal(b.inStockSell, 11000);
  assert.equal(b.executedOpen, 6300, '9000-2700 + 4000-4000');
  console.log('FINANCE BALANCES OK');
}

// fout bij één project: bewaard als fout, blokkeert niet
(async () => {
  const FS = require('../src/billing/financeService');
  const writes = [];
  const pool = { query: async (sql, p) => {
    if (/SELECT p.project_id, p.legacy_project_id/.test(sql)) return { rows: [{ project_id: 'A', legacy_project_id: 'LA' }, { project_id: 'B', legacy_project_id: 'LB' }] };
    if (/INSERT INTO project_invoice_totals/.test(sql)) { writes.push([/error/.test(sql.split('VALUES')[0]) ? 'error' : 'ok', p[0]]); return { rows: [] }; }
    return { rows: [] };
  } };
  const client = { call: async (ep, b) => { if (b.filter.project_id === 'LA') throw new Error('stuk'); return { data: [] }; } };
  const fs = new FS({ client, pool });
  const r = await fs.refreshProjectsBatch(10);
  assert.equal(r.done, 1);
  assert.deepEqual(writes, [['error', 'A'], ['ok', 'B']]);
  // vastgelopen ronde wordt na 15 min vrijgegeven
  fs._running = true; fs._runningSince = Date.now() - 16 * 60 * 1000;
  assert.notEqual((await fs.refreshProjectsBatch(1)).skipped, true);
  console.log('FINANCE ERROR HANDLING OK');
})().catch((e) => { console.error(e); process.exit(1); });

// lijst met concepten voor de controle in Financieel
assert.deepStrictEqual(y.draftList.map((d) => d.id).sort(), ['d', 'd2']);
assert.strictEqual(y.draftList.find((d) => d.id === 'd').totalExcl, 200);
console.log('ok draftList');
