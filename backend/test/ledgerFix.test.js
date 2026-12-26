const assert = require('assert');
const { LedgerFixService, unsafe, withCategory, missingCount } = require('../src/billing/ledgerFixService');

const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const make = (n, over = {}) => ({ id: id(n), invoice_number: `2026 / ${n}`, invoice_date: '2026-11-04', status: 'outstanding', department: { id: 'dep' }, invoicee: { name: 'Voorbeeld', customer: { id: 'c' } },
  total: { tax_exclusive: { amount: 100 }, tax_inclusive: { amount: 106 } }, discounts: [],
  grouped_lines: [{ section: { title: 'Project' }, line_items: [
    { quantity: 2, description: 'Voorschot', extended_description: 'x', unit: { id: 'u' }, unit_price: { amount: 40, tax: 'excluding' }, tax: { id: 't6' }, discount: { type: 'percentage', value: 10 }, product: null, product_category: null },
    { quantity: 1, description: 'Onderhoud', extended_description: null, unit: null, unit_price: { amount: 28, tax: 'excluding' }, tax: { id: 't6' }, discount: null, product: { id: 'p' }, product_category: { id: 'eigen' } }] }], ...over });

const g = withCategory(make(1), 'CAT');
assert.deepStrictEqual(g, [{ section: { title: 'Project' }, line_items: [
  { quantity: 2, description: 'Voorschot', extended_description: 'x', unit_of_measure_id: 'u', unit_price: { amount: 40, tax: 'excluding' }, tax_rate_id: 't6', discount: { type: 'percentage', value: 10 }, product_category_id: 'CAT' },
  { quantity: 1, description: 'Onderhoud', unit_price: { amount: 28, tax: 'excluding' }, tax_rate_id: 't6', product_id: 'p', product_category_id: 'eigen' }] }], 'enkel de ontbrekende categorie wijzigt');
assert.strictEqual(missingCount(make(1)), 1); assert.strictEqual(unsafe(make(1)), null);
assert.match(unsafe(make(1, { discounts: [{ type: 'percentage', value: 5 }] })), /algemene korting/);

(async () => {
  const tl = new Map([[id(1), make(1)], [id(2), make(2, { status: 'draft' })], [id(3), make(3)], [id(4), make(4, { discounts: [{}] })]]);
  const calls = []; let sabotage = false; const log = [];
  const client = { call: async (ep, b) => {
    calls.push(ep);
    if (ep === 'invoices.info') return { data: JSON.parse(JSON.stringify(tl.get(b.id))) };
    if (ep === 'invoices.list') { assert.strictEqual(b.filter.invoice_date_after, '2026-10-30'); return { data: [{ id: id(1) }, { id: id(3) }] }; }
    if (ep === 'invoices.update' || ep === 'invoices.updateBooked') {
      const inv = tl.get(b.id); assert.strictEqual(ep, inv.status === 'draft' ? 'invoices.update' : 'invoices.updateBooked'); assert.deepStrictEqual(Object.keys(b), ['id', 'grouped_lines']);
      inv.grouped_lines.forEach((x, i) => x.line_items.forEach((l, k) => { l.product_category = { id: b.grouped_lines[i].line_items[k].product_category_id }; }));
      if (sabotage) inv.total.tax_inclusive.amount = 999;
      return {};
    }
    throw new Error(ep);
  } };
  const pool = { query: async (sql, p) => {
    if (/FROM cockpit_invoices/.test(sql)) return { rows: [{ invoice_id: id(1), at: '2026-11-01T10:00:00Z' }, { invoice_id: id(2), at: '2026-12-01T10:00:00Z' }, { invoice_id: id(4), at: '2026-12-01T10:00:00Z' }] };
    if (/INSERT INTO invoice_ledger_fixes/.test(sql)) { log.push({ id: log.length + 1, before: JSON.parse(p[2]) }); return { rows: [{ id: log.length }] }; }
    if (/UPDATE invoice_ledger_fixes/.test(sql)) { Object.assign(log[p[0] - 1], { ok: p[1], error: p[2] }); return { rows: [] }; }
    return { rows: [] };
  } };
  const s = new LedgerFixService({ client, pool, billing: { _ledgerCategoryId: async (d) => (d === 'dep' ? 'CAT' : null) } });
  s.startScan(); assert.throws(() => s.startScan(), /loopt al/);
  while (s._busy) await new Promise((r) => setTimeout(r, 5)); // eslint-disable-line no-await-in-loop
  assert.deepStrictEqual(s.state.items.map((i) => [i.number, i.cockpit, !!i.unsafe]), [['2026 / 1', true, false], ['2026 / 2', true, false], ['2026 / 4', true, true], ['2026 / 3', false, false]]);
  assert.ok(!calls.some((c) => /update/.test(c)), 'nakijken schrijft niets');
  const r = await s.fix([id(1), id(2)], 'Steven'); assert.deepStrictEqual([r.stopped, r.results.map((x) => x.ok)], [false, [true, true]]);
  assert.strictEqual(missingCount(tl.get(id(1))), 0); assert.strictEqual(tl.get(id(1)).grouped_lines[0].line_items[1].product_category.id, 'eigen'); assert.strictEqual(missingCount(log[0].before), 1);
  // factuur met algemene korting: niets wijzigen en stoppen; afwijkend bedrag na aanpassing: stoppen
  assert.match((await s.fix([id(4), id(3)], 'x')).results[0].error, /algemene korting/); assert.strictEqual(missingCount(tl.get(id(3))), 1);
  sabotage = true; const bad = await s.fix([id(3)], 'x'); assert.ok(bad.stopped); assert.match(bad.results[0].error, /iets anders gewijzigd/); assert.strictEqual(log[2].ok, false);
  await assert.rejects(() => s.fix([], 'x'), /Geen facturen/);
  console.log('ledgerFix.test.js OK');
})().catch((e) => { console.error(e); process.exit(1); });
