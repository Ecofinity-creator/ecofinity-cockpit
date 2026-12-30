const assert = require('assert');
const { DraftMaterial, cleanLines } = require('../src/billing/draftMaterial');

(async () => {
  const L = (d, q, a, tax = 't0') => ({ description: d, quantity: q, unit_price: { amount: a, currency: 'EUR' }, tax: { id: tax }, unit: { id: 'u-uur' }, extended_description: d === 'Werkuren Jan' ? 'nota' : null, product_category: { id: 'eigen' } });
  const inv = { d1: { id: 'd1', status: 'draft', department: { id: 'dep' }, total: { tax_exclusive: { amount: 100 }, tax_inclusive: { amount: 100 } }, invoicee: { name: 'Adco' },
    grouped_lines: [{ section: { title: 'Regie 20/08' }, line_items: [L('Werkuren Jan', 2, 55)] }, { section: { title: 'Regie 21/08' }, line_items: [L('Werkuren An', 1, 55), L('Verplaatsing', 11.4, 1)] }] } };
  const sent = []; let spoil = null; const rows = [];
  const client = { async call(ep, b) {
    if (ep === 'invoices.info') { if (!inv[b.id]) throw Object.assign(new Error('weg'), { status: 404 }); return { data: JSON.parse(JSON.stringify(inv[b.id])) }; }
    if (ep === 'unitsOfMeasure.list') return { data: [{ id: 'u-uur', name: 'uur' }, { id: 'u-m', name: 'meter' }] };
    if (ep === 'invoices.update') { sent.push(b); if (spoil === 'weiger') throw Object.assign(new Error('nee'), { status: 400 });
      inv[b.id].grouped_lines = b.grouped_lines.map((g) => ({ section: g.section, line_items: g.line_items.map((l) => ({ ...l, tax: { id: l.tax_rate_id }, unit: l.unit_of_measure_id ? { id: l.unit_of_measure_id } : null, product_category: { id: l.product_category_id } })) }));
      if (spoil === 'lijn') inv[b.id].grouped_lines[0].line_items[0].quantity = 9; return null; }
    throw new Error(ep);
  } };
  const pool = { async query(s, p) { if (/^INSERT/.test(s)) { rows.push({ before: JSON.parse(p[1]) }); return { rows: [{ id: rows.length }] }; } rows[p[0] - 1].ok = p[1]; return { rows: [] }; } };
  const m = new DraftMaterial({ client, pool, billing: { _ledgerCategoryId: async () => 'cat', _cached: (k, f) => f() } });
  const start = JSON.parse(JSON.stringify(inv.d1));

  const v = await m.add('d1', [{ description: 'Kast  2 rijen', quantity: 1 }, { description: 'Kabel 4x10', quantity: 5, unit: 'm' }], 'S');
  assert.deepStrictEqual(sent[0].grouped_lines.map((g) => g.section.title), ['Regie 20/08', 'Regie 21/08', 'Materiaal'], 'achteraan, niet tussen de uren');
  assert.deepStrictEqual(sent[0].grouped_lines[2].line_items, [{ quantity: 1, description: 'Kast 2 rijen', unit_price: { amount: 0, tax: 'excluding' }, tax_rate_id: 't0', product_category_id: 'cat' },
    { quantity: 5, description: 'Kabel 4x10', unit_of_measure_id: 'u-m', unit_price: { amount: 0, tax: 'excluding' }, tax_rate_id: 't0', product_category_id: 'cat' }]);
  assert.deepStrictEqual(sent[0].grouped_lines[0].line_items[0], { quantity: 2, description: 'Werkuren Jan', extended_description: 'nota', unit_of_measure_id: 'u-uur', unit_price: { amount: 55, tax: 'excluding' }, tax_rate_id: 't0', product_category_id: 'eigen' });
  assert.deepStrictEqual([v.groups.length, rows[0].ok, rows[0].before], [3, true, start]);
  await assert.rejects(m.add('d1', [{ description: 'kast 2 rijen', quantity: 1 }]), (e) => e.status === 409 && /Staat al/.test(e.message)); assert.strictEqual(sent.length, 1, 'geen tweede keer');

  const reset = (x = {}) => { inv.d1 = { ...JSON.parse(JSON.stringify(start)), ...x }; }; const one = [{ description: 'X', quantity: 1 }];
  reset({ status: 'outstanding' }); await assert.rejects(m.add('d1', one), (e) => e.status === 409 && /geboekt/.test(e.message)); assert.strictEqual((await m.lines('d1')).groups[1].lines.length, 2, 'lezen mag wel');
  reset(); inv.d1.grouped_lines[0].line_items[0].tax.id = 't21'; await assert.rejects(m.add('d1', one), /btw/);
  reset({ discounts: [{}] }); await assert.rejects(m.add('d1', one), /korting/); assert.strictEqual(sent.length, 1);
  reset(); spoil = 'weiger'; await assert.rejects(m.add('d1', one), (e) => e.status === 409); assert.strictEqual(rows[rows.length - 1].ok, false);
  reset(); spoil = 'lijn'; await assert.rejects(m.add('d1', one), /bestaande lijnen/); assert.strictEqual(rows[rows.length - 1].ok, false);
  await assert.rejects(m.add('weg', one), (e) => e.status === 404);
  for (const bad of [null, [], [{ description: '', quantity: 1 }], [{ description: 'a', quantity: 0 }], [{ description: 'a', quantity: 1, price: -1 }], [{ description: 'a', quantity: 1, unit: 'kg' }], [{ description: 'a', quantity: 1 }, { description: 'A ', quantity: 2 }]]) assert.throws(() => cleanLines(bad), (e) => e.status === 400);
  console.log('DRAFT MATERIAL OK');
})().catch((e) => { console.error(e); process.exit(1); });
