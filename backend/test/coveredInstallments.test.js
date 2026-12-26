const assert = require('assert');
const { coveredInstallments } = require('../src/billing/billingPlan');
const { InvoiceHoldService } = require('../src/billing/invoiceHoldService');
const BillingService = require('../src/billing/billingService');

const inv = (n, totalExcl, date = '2026-02-09', id = `i-${n}`) => ({ id, number: `2026 / ${n}`, date, status: 'matched', totalExcl });
const run = (scheme, invoices, cockpitInvoices = [], totalExcl = 7303.34) => { const r = coveredInstallments({ scheme, totalExcl, invoices, cockpitInvoices }); return [[...r.covered.keys()], r.unclear.map((i) => i.number)]; };

assert.deepStrictEqual(run('30/70', [inv(78, 2191)]), [['bestelling'], []], 'manueel voorschot van 30%');
assert.deepStrictEqual(run('30/70', []), [[], []]);
assert.deepStrictEqual(run('30/70', [inv(78, 2191), inv(90, 5112.34)]), [['bestelling', 'afwerking'], []], 'alles gefactureerd');
assert.deepStrictEqual(run('30/70', [inv(78, 500)]), [[], ['2026 / 78']], 'te klein bedrag: melden, niet als voorschot tellen');
assert.deepStrictEqual(run('30/70', [inv(78, 2191), inv(80, 500)]), [['bestelling'], ['2026 / 80']]);
assert.deepStrictEqual(run('30/30/30/10', [inv(1, 2191), inv(2, 2191)]), [['bestelling', 'levering'], []]);
assert.deepStrictEqual(run('100% na plaatsing', [inv(1, 7303.34)]), [['afwerking'], []]);
// saldo via de cockpit gemaakt: telt niet mee als manueel voorschot
assert.deepStrictEqual(run('30/70', [inv(9, 5112.34)], [{ installment: 'afwerking', invoice_id: 'i-9' }]), [[], []]);
// voorschot via de cockpit: de manuele factuur dekt het saldo
assert.deepStrictEqual(run('30/70', [inv(1, 2191), inv(2, 5112.34)], [{ installment: 'bestelling', invoice_id: 'i-1' }]), [['afwerking'], []]);
assert.deepStrictEqual(run('30/70', [inv(78, 2191)], [], null), [[], ['2026 / 78']], 'geen offertebedrag: enkel melden');

(async () => {
  let down = false; let list = [{ id: 'a', invoice_number: '2026 / 78', invoice_date: '2026-02-09', status: 'matched', total: { tax_exclusive: { amount: 2191 } } }];
  const row = { project_id: 'p1', deal_id: 'd1', legacy_project_id: 'L1', local_only: false, current_phase_code: '06', cockpit_phase_code: '06b', closed: false };
  const pool = { query: async () => ({ rows: [] }) };
  const billing = new BillingService({ pool, projectsRepo: { getProjectRow: async () => row }, client: { call: async (ep, b) => { if (down) throw new Error('down'); assert.deepStrictEqual([ep, b.filter], ['invoices.list', { project_id: 'L1' }]); return { data: list }; } } });
  billing.getFinancials = async () => ({ scheme: '30/70', totalExcl: 7303.34 });
  const made = []; billing.createDraft = async (id, ph) => { made.push(ph); return { created: true, installment: { label: 'x' } }; };
  const holds = new InvoiceHoldService({ pool, billing, projectsRepo: billing.projectsRepo });
  let p = await holds.pending('p1');
  assert.deepStrictEqual(p.items.map((i) => i.key), ['afwerking']);
  assert.deepStrictEqual(p.invoiced.map((i) => [i.key, i.by[0].number]), [['bestelling', '2026 / 78']]);
  assert.ok(!/2191/.test(JSON.stringify(p)), 'geen bedragen in het antwoord (gewone gebruikers)');
  await assert.rejects(() => holds.createNow('p1', '01', {}), /al gefactureerd in Teamleader/);
  await holds.createNow('p1', '06', {}); assert.deepStrictEqual(made, ['06']);
  list = []; p = await holds.pending('p1'); assert.deepStrictEqual(p.items.map((i) => i.key), ['bestelling', 'afwerking']);
  // Teamleader niet bereikbaar: geen knop, geen factuur
  down = true; p = await holds.pending('p1'); assert.deepStrictEqual(p.items, []); assert.ok(p.note);
  await assert.rejects(() => holds.createNow('p1', '01', {}), /niet nagekeken/); assert.strictEqual(made.length, 1);
  console.log('coveredInstallments.test.js OK');
})().catch((e) => { console.error(e); process.exit(1); });
