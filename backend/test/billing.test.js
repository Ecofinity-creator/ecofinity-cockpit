const assert = require('assert');
const plan = require('../src/billing/billingPlan');
const BillingService = require('../src/billing/billingService');

const TAX = [
  { id: 't6v', rate: 0.06, department: { id: 'dep' } }, { id: 't6', rate: 0.06, department: { id: 'dep' } },
  { id: 't21', rate: 0.21, department: { id: 'dep' } },
];
// vorm zoals Teamleader quotations.info (gezien bij Emily Motte / Thibault Vo)
const quote = (taxes, lineTax = 't6v') => ({
  id: 'q1', name: 'Offerte WP', status: 'accepted', created_at: '2026-09-03',
  total: { tax_exclusive: { amount: taxes.reduce((s, t) => s + t[1], 0) }, purchase_price: { amount: 5863.81 },
    taxes: taxes.map(([rate, taxable]) => ({ rate, taxable: { amount: taxable }, tax: { amount: rate * taxable } })) },
  grouped_lines: [{ line_items: [{ tax: { id: lineTax } }, { tax: { id: lineTax } }, { tax: { id: 't21' } }] }],
});

// schema's
assert.equal(plan.detectScheme({ custom_fields: [{ value: 'Lucht-lucht' }] }), '30/70', 'standaard');
assert.equal(plan.detectScheme({ custom_fields: [{ value: '30 / 30 / 30 / 10' }] }), '30/30/30/10');
assert.equal(plan.installmentFor('01', '30/70').pct, 0.3);
assert.equal(plan.installmentFor('04', '30/70'), null, 'geen schijf bij levering in 30/70');
assert.equal(plan.installmentFor('04', '30/30/30/10').key, 'levering');
assert.equal(plan.installmentFor('05', '30/30/30/10').key, 'plaatsing');
assert.equal(plan.installmentFor('06', '30/70').pct, 0.7);
assert.equal(plan.installmentFor('06', '30/30/30/10').pct, 0.1);
assert.equal(plan.installmentFor('07', '30/70'), null);
assert.equal(plan.pickAcceptedQuotation([{ status: 'expired' }, { status: 'accepted', id: 'a', created_at: '2026-01-01' }, { status: 'accepted', id: 'b', created_at: '2026-02-01' }]).id, 'b');

// lijnen: 30% van 11002.59 aan 6%, met het btw-ID van de offerte ("6% verbouwing")
let r = plan.buildInvoiceLines({ quotation: quote([[0.06, 11002.59]]), installment: plan.installmentFor('01', '30/70'), taxRates: TAX });
assert.equal(r.lines.length, 1); assert.equal(r.lines[0].amount, 3300.78); assert.equal(r.lines[0].taxRateId, 't6v');
assert.equal(r.totalExcl, 3300.78);
// gemengde btw: een lijn per tarief
r = plan.buildInvoiceLines({ quotation: quote([[0.06, 8000], [0.21, 2000]]), installment: plan.installmentFor('01', '30/70'), taxRates: TAX });
assert.deepEqual(r.lines.map((l) => [l.amount, l.taxRateId]), [[2400, 't6v'], [600, 't21']]);
assert.match(r.lines[0].description, /btw 6%/);
// laatste schijf: + Documentatie + Onderhoud aan 0, met het hoofd-btw-tarief
r = plan.buildInvoiceLines({ quotation: quote([[0.06, 11002.59]]), installment: plan.installmentFor('06', '30/30/30/10'), taxRates: TAX,
  products: { Documentatie: { id: 'pd' }, Onderhoud: { id: 'po' } } });
assert.deepEqual(r.lines.map((l) => [l.description, l.amount, l.productId || null, l.taxRateId]),
  [['Saldo 10% na afwerking', 1100.26, null, 't6v'], ['Documentatie', 0, 'pd', 't6v'], ['Onderhoud', 0, 'po', 't6v']]);
// extra omschrijving van het artikel gaat mee op de factuurregel
r = plan.buildInvoiceLines({ quotation: quote([[0.06, 1000]]), installment: plan.installmentFor('06', '30/70'), taxRates: TAX,
  products: { Documentatie: { id: 'pd', description: 'Handleidingen en attesten' }, Onderhoud: { id: 'po' } } });
const items = plan.toDraftBody({ customer: { type: 'contact', id: 'c1' }, departmentId: 'dep', projectId: 'L1', sectionTitle: 'WP', lines: r.lines, invoiceDate: '2026-11-29' }).grouped_lines[0].line_items;
assert.equal(items[1].extended_description, 'Handleidingen en attesten');
assert.equal(items[1].product_id, 'pd');
assert.equal('extended_description' in items[2], false, 'geen omschrijving -> veld weglaten');
r = plan.buildInvoiceLines({ quotation: quote([[0.06, 1000]]), installment: plan.installmentFor('06', '30/70'), taxRates: TAX, products: {} });
assert.equal(r.warnings.length, 2, 'ontbrekende artikels gemeld');
let body = plan.toDraftBody({ customer: { type: 'contact', id: 'c1' }, departmentId: 'dep', projectId: 'L1', sectionTitle: 'WP', lines: r.lines, paymentTerm: { type: 'after_invoice_date', days: 30 }, invoiceDate: '2026-11-29' });
assert.deepEqual(body.payment_term, { type: 'after_invoice_date', days: 30 }, 'termijn van de klant');
body = plan.toDraftBody({ customer: { type: 'contact', id: 'c1' }, departmentId: 'dep', projectId: 'L1', sectionTitle: 'WP', lines: r.lines, paymentTerm: null, invoiceDate: '2026-11-29' });
assert.equal('payment_term' in body, false, 'geen termijn bij klant -> Teamleader-standaard');
assert.equal(body.project_id, 'L1'); assert.equal(body.grouped_lines[0].line_items[0].unit_price.tax, 'excluding');

// service: concept + blokkering dubbele schijf + vrijgeven bij fout
(async () => {
  const db = { inv: [], fin: new Map() };
  const pool = { query: async (sql, p = []) => {
    if (/SELECT id, invoice_id FROM cockpit_invoices/.test(sql)) return { rows: db.inv.filter((i) => i.project_id === p[0] && i.installment === p[1]) };
    if (/FROM phase_writes/.test(sql)) return { rows: [{ d: phaseDay }] };
    if (/SELECT installment, label/.test(sql)) return { rows: db.inv.filter((i) => i.project_id === p[0]) };
    if (/SELECT 1 FROM cockpit_invoices/.test(sql)) return { rows: db.inv.filter((i) => i.project_id === p[0] && i.installment === p[1]) };
    if (/INSERT INTO cockpit_invoices/.test(sql)) {
      if (db.inv.some((i) => i.project_id === p[0] && i.installment === p[2])) return { rows: [] };
      const row = { id: db.inv.length + 1, project_id: p[0], installment: p[2] }; db.inv.push(row); return { rows: [{ id: row.id }] };
    }
    if (/DELETE FROM cockpit_invoices/.test(sql)) { db.inv = db.inv.filter((i) => i.id !== p[0]); return { rows: [] }; }
    if (/UPDATE cockpit_invoices/.test(sql)) { const i = db.inv.find((x) => x.id === p[0]); i.invoice_id = p[1]; return { rows: [] }; }
    if (/SELECT \* FROM deal_financials/.test(sql)) return { rows: db.fin.has(p[0]) ? [db.fin.get(p[0])] : [] };
    if (/INSERT INTO deal_financials/.test(sql)) { db.fin.set(p[0], { deal_id: p[0], quotation_id: p[1], quotation_name: p[2], total_excl: p[3], purchase_price: p[4], taxes: p[5], scheme: p[6], fetched_at: new Date() }); return { rows: [] }; }
    return { rows: [] };
  } };
  const calls = []; let failDraft = false; const deletedInTl = new Set(); let infoFails = false; let tlInvoices = null; let phaseDay = '2026-12-20';
  const client = {
    listAll: async () => TAX,
    call: async (ep, b) => {
      calls.push([ep, b]);
      if (ep === 'deals.info') return { data: { id: 'd1', title: 'Lucht-water warmtepomp', lead: { customer: { type: 'contact', id: 'c1' } }, department: { id: 'dep' }, quotations: [{ id: 'q1' }], custom_fields: [] } };
      if (ep === 'quotations.info') return { data: quote([[0.06, 11002.59]]) };
      if (ep === 'contacts.info') return { data: { id: 'c1', payment_term: { type: 'end_of_month', days: 30 } } };
      if (ep === 'unitsOfMeasure.list') return { data: [{ id: 'st', name: 'stuk' }, { id: 'uu', name: 'Uur' }] };
      if (ep === 'invoices.list' && tlInvoices) return { data: tlInvoices };
      if (ep === 'invoices.list') return { data: [{ invoice_number: '2026/0412', status: 'booked', total: { tax_exclusive: { amount: 3300.78 } } }] };
      if (ep === 'products.list') return { data: [{ id: 'p-' + b.filter.term, name: b.filter.term }, { id: 'x', name: b.filter.term + ' ventilatie' }] };
      if (ep === 'invoices.info') {
        if (infoFails) throw Object.assign(new Error('down'), { status: 503 });
        if (deletedInTl.has(b.id)) throw Object.assign(new Error('not found'), { status: 404 });
        return { data: { id: b.id } };
      }
      if (ep === 'invoices.draft') { if (failDraft) throw new Error('boom'); return { data: { type: 'invoice', id: 'inv1' } }; }
      return { data: null };
    },
  };
  const projectsRepo = { getProjectRow: async () => ({ project_id: 'p1', deal_id: 'd1', legacy_project_id: 'L1' }) };
  const svc = new BillingService({ client, projectsRepo, pool });

  const pv = await svc.preview('p1', '01');
  assert.equal(pv.totalExcl, 3300.78); assert.equal(pv.blocked, null); assert.equal(pv.existingInvoices[0].number, '2026/0412');
  assert.equal(pv.alreadyInvoiced[0].number, '2026/0412', 'manuele factuur van 30% = voorschot al gefactureerd');
  assert.equal(await svc.preview('p1', '03'), null, 'geen schijf bij deze fase');

  failDraft = true;
  await assert.rejects(svc.createDraft('p1', '01', 'Steven'));
  assert.equal(db.inv.length, 0, 'reservering vrijgegeven na fout');
  failDraft = false;
  let c = await svc.createDraft('p1', '01', 'Steven');
  assert.equal(c.created, true); assert.equal(c.invoiceId, 'inv1');
  const draft = calls.filter((x) => x[0] === 'invoices.draft').at(-1)[1];
  assert.equal(draft.project_id, 'L1', 'gekoppeld aan het (oude) project');
  assert.deepEqual(draft.invoicee, { customer: { type: 'contact', id: 'c1' } });
  assert.deepEqual(draft.payment_term, { type: 'end_of_month', days: 30 }, 'betaaltermijn uit de klantgegevens');
  c = await svc.createDraft('p1', '01', 'Steven');
  assert.equal(c.created, false); assert.match(c.reason, /al gefactureerd/, 'geen dubbele schijf');
  // Teamleader onbereikbaar -> schijf blijft geblokkeerd
  infoFails = true; deletedInTl.add('inv1');
  c = await svc.createDraft('p1', '01', 'Steven');
  assert.equal(c.created, false, 'bij twijfel nooit dubbel factureren');
  infoFails = false;
  // factuur in Teamleader verwijderd -> schijf automatisch vrijgegeven
  c = await svc.createDraft('p1', '01', 'Steven');
  assert.equal(c.created, true, 'verwijderde factuur -> opnieuw factureren mag');
  assert.equal(db.inv.filter((i) => i.installment === 'bestelling').length, 1);
  deletedInTl.clear();

  const last = await svc.createDraft('p1', '06', 'Steven');
  const lastDraft = calls.filter((x) => x[0] === 'invoices.draft').at(-1)[1];
  assert.equal(last.created, true);
  assert.deepEqual(lastDraft.grouped_lines[0].line_items.map((l) => l.product_id || null), [null, 'p-Documentatie', 'p-Onderhoud'], 'exacte artikelnaam, niet "Onderhoud ventilatie"');

  // 70% maken terwijl de 30% nog openstaat: melden, en samen op één factuur kunnen zetten
  db.inv = []; tlInvoices = [];
  const open = await svc.preview('p1', '06');
  assert.deepEqual(open.earlier.map((i) => [i.key, i.totalExcl]), [['bestelling', 3300.78]]);
  failDraft = true; await assert.rejects(svc.createDraft('p1', '06', 'S', { include: ['bestelling'] })); assert.equal(db.inv.length, 0, 'beide reserveringen vrij na fout'); failDraft = false;
  const both = await svc.createDraft('p1', '06', 'S', { include: ['bestelling'] });
  const bothDraft = calls.filter((x) => x[0] === 'invoices.draft').at(-1)[1].grouped_lines[0].line_items;
  assert.deepEqual([both.created, both.totalExcl, both.installment.label], [true, 11002.59, 'Voorschot 30% bij bestelling + Saldo 70% na afwerking']);
  assert.deepEqual(bothDraft.map((l) => [l.description, l.unit_price.amount]), [['Voorschot 30% bij bestelling', 3300.78], ['Saldo 70% na afwerking', 7701.81], ['Documentatie', 0], ['Onderhoud', 0]]);
  assert.deepEqual(db.inv.map((i) => [i.installment, i.invoice_id]), [['bestelling', 'inv1'], ['afwerking', 'inv1']], 'beide schijven staan als gefactureerd');
  db.inv = []; const alone = await svc.createDraft('p1', '06', 'S'); assert.equal(alone.totalExcl, 7701.81, 'zonder keuze enkel de eigen schijf');
  db.inv = [{ id: 90, project_id: 'p1', installment: 'bestelling', invoice_id: 'x' }];
  const no = await svc.createDraft('p1', '06', 'S', { include: ['bestelling'] }); assert.equal(no.created, false, 'intussen al gefactureerd: niets maken'); assert.equal(db.inv.length, 1);
  // geen afspraak: de dag waarop de uitvoering klaar stond, anders vandaag; een aangepaste datum gaat voor
  db.inv = []; const dd = await svc.preview('p1', '06'); assert.deepEqual([dd.deliveryDate, dd.deliverySource], ['2026-12-20', 'dag van doorschuiven naar "Uitvoering afgewerkt"']);
  phaseDay = null; assert.match((await svc.deliveryGuess('p1', { id: 'd1' })).source, /vandaag/); phaseDay = '2026-12-20';
  const sent = () => calls.filter((x) => x[0] === 'invoices.draft').at(-1)[1].delivery_date;
  await svc.createDraft('p1', '06', 'S', { deliveryDate: '2026-12-18' }); assert.equal(sent(), '2026-12-18');
  db.inv = []; await svc.createDraft('p1', '06', 'S', { deliveryDate: '2999-01-01' }); assert.equal(sent(), '2026-12-20', 'toekomst of onzin: het voorstel');
  assert.ok(!plan.validDeliveryDate('2026-02-31') && !plan.validDeliveryDate('x') && plan.validDeliveryDate('2026-02-28'));
  // manuele factuur met een ander bedrag: melden als onduidelijk
  db.inv = []; tlInvoices = [{ id: 'm1', status: 'booked', invoice_date: '2026-10-01', total: { tax_exclusive: { amount: 500 } } }];
  const odd = await svc.preview('p1', '06'); assert.deepEqual([odd.earlier.length, odd.unclear.map((i) => i.id)], [1, ['m1']]);
  tlInvoices = null;

  // project volledig in regie: eindfactuur uit de uren, min wat al gefactureerd is; openstaande schijven gaan erin op
  const marked = []; let mode = 'volledig'; const part = () => ({ mode, lines: [{ section: 'Dag 1', description: 'Werkuren Jan', quantity: 10, unit: 'uur', amount: 65 }, { section: 'Dag 1', description: 'Verplaatsing', quantity: 24, unit: 'km', amount: 0.5 }], keys: ['u:1', 't:d'], total: 662, hours: 10, trips: 1, km: 24, travel: 0.6, warnings: [], blocked: null, vat: null, billedIds: ['oud'], lastDay: '2026-12-17' });
  svc.regie = { part: async () => part(), mark: async (...a) => { marked.push(a); } };
  const inv = (id, amount) => ({ id, invoice_number: id, status: 'booked', invoice_date: '2026-11-04', total: { tax_exclusive: { amount } } });
  db.inv = []; tlInvoices = [inv('v1', 200), inv('oud', 999)];
  let rp = await svc.preview('p1', '06'); assert.deepEqual([rp.totalExcl, rp.deliveryDate, rp.blocked, rp.earlier.length], [462, '2026-12-17', null, 0]); assert.ok(rp.lines.every((x) => x.taxRateId === 't6v'));
  let rc = await svc.createDraft('p1', '06', 'S'); assert.equal(rc.created, true, rc.reason);
  const groups = calls.filter((x) => x[0] === 'invoices.draft').at(-1)[1].grouped_lines; assert.deepEqual(groups.map((g) => [g.section.title, g.line_items.length]), [['Dag 1', 2], ['Reeds gefactureerd', 1], ['Lucht-water warmtepomp', 2]]);
  assert.deepEqual(groups[0].line_items.map((x) => [x.description, x.unit_of_measure_id]), [['Werkuren Jan', 'uu'], ['Verplaatsing (km)', undefined]], 'eenheid uur; km bestaat niet in Teamleader');
  const items = groups.flatMap((g) => g.line_items); assert.deepEqual(items.map((x) => x.quantity * x.unit_price.amount), [650, 12, -200, 0, 0]);
  assert.deepEqual(db.inv.map((x) => x.installment), ['bestelling', 'afwerking']); assert.deepEqual(marked[0].slice(1, 4), ['inv1', ['u:1', 't:d'], 662]);
  db.inv = []; tlInvoices = [inv('v1', 5000)]; assert.match((await svc.preview('p1', '06')).blocked, /evenveel of meer/);
  // regie bovenop de offerte: enkel mee als het gevraagd wordt
  mode = 'bovenop'; tlInvoices = [inv('v1', 3300.78)]; rp = await svc.preview('p1', '06'); assert.equal(rp.regieExtra.totalExcl, 662); assert.equal(rp.totalExcl, 7701.81);
  rc = await svc.createDraft('p1', '06', 'S', { include: ['regie'] }); assert.equal(rc.totalExcl, 8363.81); assert.equal(marked.length, 2); assert.match(rc.installment.label, /regiewerken/);
  db.inv = []; rc = await svc.createDraft('p1', '06', 'S'); assert.equal(rc.totalExcl, 7701.81); assert.equal(marked.length, 2);
  svc.regie = null; db.inv = []; tlInvoices = null;

  const fin = await svc.getFinancials('d1');
  assert.deepEqual([fin.totalExcl, fin.purchasePrice, fin.margin, fin.marginPct], [11002.59, 5863.81, 5138.78, 46.7]);
  console.log('BILLING TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });

// leverdatum = laatste afspraak op de deal (of klant) sinds de bestelling, nooit in de toekomst
{
  const ev = (id, s, e, links) => ({ id, starts_at: s, ends_at: e, links });
  const D = { type: 'deal', id: 'd1' }; const C = { type: 'contact', id: 'c1' };
  const opts = { dealId: 'd1', customerId: 'c1', closedAt: '2026-09-01', today: '2026-12-11' };
  const evs = [
    ev('voor', '2026-08-20T08:00:00+00:00', '2026-08-20T10:00:00+00:00', [D]),     // vóór bestelling
    ev('plaatsing', '2026-11-18T07:00:00+00:00', '2026-11-19T15:00:00+00:00', [D]), // meerdaags
    ev('klant', '2026-12-02T07:00:00+00:00', '2026-12-02T09:00:00+00:00', [C]),     // enkel klant
    ev('later', '2026-12-20T07:00:00+00:00', '2026-12-20T09:00:00+00:00', [D]),     // toekomst
  ];
  assert.strictEqual(plan.pickDeliveryDate(evs, opts), '2026-11-19');
  assert.strictEqual(plan.pickDeliveryDate([evs[2]], opts), '2026-12-02');           // geen deal-afspraak -> klant
  assert.strictEqual(plan.pickDeliveryDate([evs[0], evs[3]], opts), null);           // niets bruikbaars -> leeg
  const b = plan.toDraftBody({ customer: { type: 'contact', id: 'c1' }, departmentId: 'dep', sectionTitle: 'WP', lines: [], invoiceDate: '2026-12-11', deliveryDate: '2026-11-19' });
  assert.strictEqual(b.delivery_date, '2026-11-19');
  assert.ok(!('delivery_date' in plan.toDraftBody({ customer: { type: 'contact', id: 'c1' }, departmentId: 'dep', sectionTitle: 'WP', lines: [], invoiceDate: '2026-12-11' })));
  console.log('ok leverdatum');
}

// grootboekrekening: standaard 700000 via de productcategorie op elke lijn (anders faalt de Yuki-sync)
{
  const cats = [
    { id: 'cat-andere', ledgers: [{ department: { type: 'department', id: 'dep' }, ledger_account_number: '70100' }] },
    { id: 'cat-700000-ander', ledgers: [{ department: { type: 'department', id: 'dep2' }, ledger_account_number: '700000' }] },
    { id: 'cat-700000', ledgers: [{ department: { type: 'department', id: 'dep' }, ledger_account_number: '700000' }] },
  ];
  assert.strictEqual(plan.pickLedgerCategory(cats, 'dep'), 'cat-700000', 'categorie van de juiste afdeling');
  assert.strictEqual(plan.pickLedgerCategory(cats, 'dep3'), 'cat-700000-ander', 'geen match op afdeling -> eerste met 700000');
  assert.strictEqual(plan.pickLedgerCategory([], 'dep'), null);
  const b = plan.toDraftBody({ customer: { type: 'contact', id: 'c1' }, departmentId: 'dep', sectionTitle: 'WP', invoiceDate: '2026-12-21', productCategoryId: 'cat-700000',
    lines: [{ description: 'A', quantity: 1, amount: 10, taxRateId: 't' }, { description: 'Onderhoud', quantity: 1, amount: 0, taxRateId: 't', productId: 'p' }] });
  assert.ok(b.grouped_lines[0].line_items.every((l) => l.product_category_id === 'cat-700000'), 'elke lijn krijgt rekening 700000');
  const b2 = plan.toDraftBody({ customer: { type: 'contact', id: 'c1' }, departmentId: 'dep', sectionTitle: 'WP', invoiceDate: '2026-12-21', lines: [{ description: 'A', quantity: 1, amount: 10, taxRateId: 't' }] });
  assert.ok(!('product_category_id' in b2.grouped_lines[0].line_items[0]));
  console.log('ok grootboekrekening 700000');
}
