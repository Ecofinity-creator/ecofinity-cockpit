const assert = require('assert');
const { buildLedger, offerRef, invoiceLines, stepLabel, vatRate } = require('../src/billing/ledger');
const { amount } = require('../src/billing/ledgerService');

(async () => {
  // cijfers uit de Excel van Isabel
  assert.equal(stepLabel(1810.35, 6034.49, { first: true }), '30% bij bestelling'); assert.equal(stepLabel(4128.47, 6880.78), '60% na plaatsing');
  assert.equal(stepLabel(1642.3, 2346.14, { rest: true }), '70% na opstart'); assert.equal(stepLabel(500, 1300), '38% tussentijds');
  assert.equal(vatRate([{ rate: 0.06, taxable: 100 }]), 0.06); assert.equal(vatRate([]), null);
  assert.equal(amount('1.234,56'), 1234.56); assert.equal(amount('1234.5'), 1234.5); assert.equal(amount(''), null); assert.throws(() => amount('abc'), (e) => e.status === 400);
  const t = [{ rate: 0.06, taxable: 1 }]; const deal = (dealId, title, total, x = {}) => ({ dealId, projectId: `p${dealId}`, customerId: 'C', customer: 'Divine', title, orderedOn: '2025-06-24', total, taxes: t, refs: [`L${dealId}`], ...x });
  const inv = (id, excl, x = {}) => ({ id, kind: 'factuur', status: 'matched', excl, incl: Math.round(excl * 106) / 100, customer_id: 'C', invoice_date: '2025-06-24', ...x });
  const deals = [deal('1', 'Zonnepanelen', 6034.49), deal('2', 'Geothermie', 16219.04), deal('3', 'Vloerverwarming', 7102.5), deal('4', 'Oud', 1000, { orderedOn: '2020-01-01' }), deal('regie-5', 'Regie', null, { regie: true })];
  const invoices = [inv('a', 1810.35, { number: '2025 / 303', project_ref: 'L1' }), inv('b', 1810.35, { status: 'draft', project_ref: 'L1', invoice_date: '2026-10-05' }), inv('c', 4865.71, { number: '2025 / 301', project_ref: 'L2' }), inv('d', 11353.33, { number: '2026 / 955', deal_ref: '2', invoice_date: '2026-12-09' }),
    inv('e', 2130.75, { number: '2025 / 302', project_ref: 'L3' }), inv('f', 2130.75, { kind: 'creditnota', status: 'booked', number: '2025/9', invoice_ref: 'e', invoice_date: '2025-07-01' }), inv('g', 68.75, { number: '2025 / 641', title: 'Nakijken elektriciteit' }), inv('h', 300, { status: 'draft' })];
  const run = (x = {}) => { const r = buildLedger({ deals, invoices, owners: new Map([['h', 'regie-5']]), ...x }); const w = {}; r.customers.forEach((c) => c.items.forEach((i) => { w[i.key] = i; })); return { ...r, w }; };
  const r = run(); const L = (w) => w.lines.map((l) => [l.label, l.excl, l.number, l.color]);
  assert.deepStrictEqual(L(r.w['d:1']), [['30% bij bestelling', 1810.35, '2025/303', null], ['30% tussentijds', 1810.35, null, 'blauw'], ['40% na opstart', 2413.79, null, 'oranje']]);
  assert.deepStrictEqual(L(r.w['d:2']), [['30% bij bestelling', 4865.71, '2025/301', null], ['70% na opstart', 11353.33, '2026/955', null]]); assert.equal(r.w['d:2'].open, false);
  assert.equal(r.w['d:3'].lines[1].label, 'creditering'); assert.equal(r.w['d:3'].invoiced, 0);
  assert.equal(r.w['i:g'].title, 'Nakijken elektriciteit'); assert.equal(r.w['i:g'].lines.length, 1); assert.equal(r.w['d:4'].open, false, 'bestelling van voor de periode: saldo onbekend');
  assert.equal(r.w['d:regie-5'].lines[0].label, 'regie');
  // concept geboekt: zelfde rij, geen blauw, wel een nummer
  const booked = run({ invoices: invoices.map((i) => (i.id === 'b' ? { ...i, status: 'outstanding', number: '2026 / 960' } : i)) });
  assert.deepStrictEqual(L(booked.w['d:1'])[1], ['30% tussentijds', 1810.35, '2026/960', null]); assert.equal(booked.w['d:1'].lines[1].key, r.w['d:1'].lines[1].key);
  // aanvullingen: niets meer te factureren, bedrag, verplaatsen, eigen omschrijving via factuurnummer (geen dubbele regel)
  const e = run({ edits: new Map([['d:3', { done: true }], ['c:C', { name: 'Crappé Divine', note: 'x' }], ['i:g', { item: 'd:regie-5' }], ['d:1', { amount: 3000 }]]), lines: [{ id: 1, item_key: 'd:2', number: '2025/301', label: 'voorschot', excl: 1 }, { id: 2, item_key: 'd:2', label: 'extra', excl: 10, color: 'oranje', vat_rate: 0.21 }] });
  assert.equal(e.w['d:3'].open, false); assert.equal(e.customers[0].customer, 'Crappé Divine'); assert.equal(e.w['i:g'], undefined); assert.equal(e.w['d:regie-5'].lines.length, 2); assert.equal(e.w['d:1'].over, 620.7);
  assert.deepStrictEqual(e.w['d:2'].lines.map((l) => l.label), ['voorschot', '70% na opstart', 'extra']); assert.equal(e.w['d:2'].lines[2].vat, 2.1);

  // facturen van een project dat de cockpit niet als project kent: via Teamleader-project naar de deal, of samen onder de projecttitel
  const pr = run({ projects: new Map([['X1', { dealId: '3', title: 'x' }], ['X2', { dealId: null, title: 'Oud project' }]]), invoices: [inv('q', 2130.75, { number: '1', project_ref: 'X1' }), inv('r', 100, { number: '2', project_ref: 'X2' }), inv('s', 50, { number: '3', project_ref: 'X2' })] });
  assert.equal(pr.w['d:3'].lines[0].label, '30% bij bestelling'); assert.deepStrictEqual([pr.w['p:X2'].title, pr.w['p:X2'].lines.length], ['Oud project', 2]);
  // offertenummer op de factuur (Lucas Staudt: 2025/684 stond los) en factuur die precies het saldo is (Jolan De Prijck: 2026/382)
  assert.deepStrictEqual(['Onze referentie: 3058', 'Leveren en plaatsen volgens offerte 2025/3058', 'Offerte nr. 412', 'offerte van 12/05', '30% na plaatsing', null].map(offerRef), ['3058', '3058', '412', null, null, null]);
  const lu = run({ deals: [deal('8', 'PV', 10433.99, { reference: '3058' }), deal('9', 'PV 2', 6232.5, { reference: '3087' })], owners: new Map(), invoices: [inv('l1', 3130.2, { project_ref: 'L8' }), inv('l2', 2768.61, { title: 'x volgens offerte 2025/3058' }), inv('l3', 4173.6, { project_ref: 'L8' }), inv('j1', 1869.75, { project_ref: 'L9' }), inv('j2', 2493, { project_ref: 'L9' }), inv('j3', 1869.75, { title: '30% na plaatsing panelen' })] });
  assert.equal(lu.w['d:8'].lines.find((l) => l.rest).excl, 361.58); assert.equal(lu.w['d:9'].open, false); assert.equal(lu.w['d:9'].lines.length, 3);
  // 2025/684: 30% na plaatsing min de verrekening voor minder panelen -> juiste omschrijving en geen saldo
  const il = invoiceLines([{ line_items: [{ description: '30% na plaatsing', total: { tax_exclusive: { amount: 3130.2 } } }, { description: 'Verrekening 4 panelen minder', quantity: 1, unit_price: { amount: -361.59 } }] }]);
  assert.deepStrictEqual(il, { step: '30% na plaatsing', stepTotal: 3130.2, settled: 361.59 }); assert.equal(invoiceLines([{ line_items: [{ description: 'Werken', total: { tax_exclusive: { amount: 100 } } }, { description: 'Reeds gefactureerd voorschot', total: { tax_exclusive: { amount: -30 } } }] }]).settled, 0);
  const st = run({ deals: [deal('8', 'PV', 10433.99, { reference: '3058' })], owners: new Map(), invoices: [inv('l1', 3130.2, { project_ref: 'L8' }), inv('l2', 2768.61, { offer_ref: '3058', ...il, step_total: il.stepTotal, invoice_date: '2025-12-29' }), inv('l3', 4173.6, { project_ref: 'L8', invoice_date: '2026-06-02' })] });
  assert.deepStrictEqual(st.w['d:8'].lines.map((l) => l.label), ['30% bij bestelling', '30% na plaatsing (met verrekening)', '40% na plaatsing']); assert.equal(st.w['d:8'].adjust, -361.59); assert.equal(st.w['d:8'].check || st.w['d:8'].open, false);
  // Danny Vanbergen: 70% min niet geplaatste zaken; met of zonder schijfregel op de factuur. Meerwerk op een schijf is geen "te veel gefactureerd"
  const vb = (x) => run({ deals: [deal('8', 'LW', 18708.5)], owners: new Map(), invoices: [inv('v1', 5612.55, { project_ref: 'L8' }), inv('v2', 11736.2, { project_ref: 'L8', invoice_date: '2026-11-06', ...x })] }).w['d:8'];
  for (const x of [{ step: '70% na opstart', step_total: 13095.95, settled: 1359.75 }, { step: '', step_total: 0, settled: 1359.75 }]) { const v = vb(x); assert.deepStrictEqual(v.lines.map((l) => l.label), ['30% bij bestelling', '70% na opstart (met verrekening)']); assert.equal(v.open, false); }
  assert.equal(vb({}).lines.length, 3); assert.equal(vb({ step: '70% na opstart', step_total: 13095.95, settled: 0, excl: 13595.95 }).over, undefined);
  // korting achteraf met een creditnota: geen saldo (Casières); volledig gecrediteerde factuur zonder nieuwe: wel nog te factureren
  const cn = (excl) => run({ deals: [deal('8', 'LL', 8374.5)], owners: new Map(), invoices: [inv('v1', 2512.35, { project_ref: 'L8' }), inv('v2', 5862.15, { project_ref: 'L8', invoice_date: '2026-07-09' }), inv('v3', excl, { kind: 'creditnota', number: '2026/21', project_ref: 'L8', invoice_date: '2026-10-16' })] }).w['d:8'];
  assert.equal(cn(100).open, false); assert.equal(cn(5862.15).lines.find((l) => l.rest).excl, 5862.15);
  // exact bedrag, één mogelijkheid -> gekoppeld; twee gelijke facturen -> niet gokken; afgewerkt project met saldo -> na te kijken
  const g = run({ deals: [deal('6', 'A', 1000, { closed: true }), deal('7', 'B', 5000, { closed: true })], invoices: [inv('m', 300, { number: '4' }), inv('n', 700, { number: '5', invoice_date: '2025-08-01' }), inv('o', 1500, { number: '6' }), inv('p', 1500, { number: '7' })], owners: new Map() });
  assert.equal(g.w['d:6'].lines.length, 2); assert.equal(g.w['d:6'].check, false); assert.equal(g.w['i:m'], undefined); assert.ok(g.w['i:o'] && g.w['i:p']);
  assert.deepStrictEqual([g.w['d:7'].check, g.w['d:7'].open, g.totals.open, g.totals.check, g.totals.checkCount], [true, false, 0, 5000, 1]);

  if (!process.env.TEST_DATABASE_URL) { console.log('LEDGER TESTS OK (zonder database)'); return; }
  const { Pool } = require('pg'); const { LedgerService } = require('../src/billing/ledgerService'); const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  await pool.query("DELETE FROM tl_invoices; DELETE FROM tl_projects; DELETE FROM ledger_edits; DELETE FROM ledger_items; DELETE FROM ledger_lines; DELETE FROM deals WHERE deal_id LIKE 'lg-%'; DELETE FROM settings WHERE key = 'ledger_editors'");
  await pool.query("INSERT INTO deals (deal_id, customer, title, deal_closed_at, customer_id) VALUES ('lg-1', 'Ledger Klant', 'Zonnepanelen', '2025-06-19', 'LGC')");
  await pool.query("INSERT INTO projects (project_id, deal_id, project_title) VALUES ('lg-p1', 'lg-1', 'Zonnepanelen')");
  await pool.query("INSERT INTO deal_financials (deal_id, total_excl, taxes) VALUES ('lg-1', 6034.49, '[{\"rate\":0.06,\"taxable\":6034.49}]') ON CONFLICT (deal_id) DO NOTHING");
  const tl = (id, status, number, excl, x = {}) => ({ id, status, invoice_number: number, invoice_date: '2026-10-05', invoicee: { name: 'Ledger Klant', customer: { type: 'contact', id: 'LGC' } }, total: { tax_exclusive: { amount: excl }, tax_inclusive: { amount: Math.round(excl * 106) / 100 } }, project: { type: 'project', id: 'lg-L1' }, ...x });
  let store = [tl('lgi1', 'matched', '2025 / 303', 1810.35, { invoice_date: '2025-06-24' }), tl('lgi2', 'draft', null, 1810.35), tl('lgi3', 'matched', '2026 / 1', 51.5, { project: null }), tl('lgi4', 'draft', null, 10)]; let stale = false; let broken = false;
  const client = { call: async (a, b) => { // eslint-disable-line
    if (broken) throw new Error('429'); const f = b.filter || {};
    if (a === 'invoices.list') return { data: store.filter((i) => (f.ids ? f.ids.includes(i.id) : f.status ? i.status === 'draft' : !(stale && f.updated_since))) };
    if (a === 'projects.list') return { data: [{ id: 'lg-L1', title: 'Zonnepanelen', source: { type: 'deal', id: 'lg-1' } }] };
    if (a === 'deals.list') return { data: f.ids.map((id) => ({ id, reference: '2025/2717' })) }; if (a === 'invoices.info') return { data: { grouped_lines: [{ section: { title: '' }, line_items: [{ description: 'Onderdelen kraan\nx' }] }] } };
    return { data: [] };
  } };
  const s = new LedgerService({ pool, client }); const isa = { name: 'Isabel', email: 'Isabel@ecofinity.eu', role: 'supervisor' };
  assert.equal((await s.run()).error, null); assert.equal((await s.run()).skipped, true);
  const get = async (u = isa) => (await s.overview({ q: 'ledger klant', show: 'alles' }, u)); let o = await get(); const item = (k) => o.customers[0].items.find((w) => w.key === k);
  assert.equal(o.canEdit, true); assert.equal((await get({ name: 'Matthias', email: 'matthias@ecofinity.eu', role: 'supervisor' })).canEdit, false); assert.equal(item('d:lg-1').offer, '2025/2717'); assert.equal(item('i:lgi3').title, 'Onderdelen kraan');
  assert.deepStrictEqual(item('d:lg-1').lines.map((l) => l.color), [null, 'blauw', 'blauw', 'oranje']);
  // concept 2 geboekt (en Teamleader meldt de wijziging niet), concept 4 gewist
  store = store.filter((i) => i.id !== 'lgi4').map((i) => (i.id === 'lgi2' ? { ...i, status: 'outstanding', invoice_number: '2026 / 960' } : i)); stale = true; await s.run({ force: true }); o = await get();
  assert.deepStrictEqual(item('d:lg-1').lines.map((l) => [l.key, l.number, l.color]), [['i:lgi1', '2025/303', null], ['i:lgi2', '2026/960', null], [null, null, 'oranje']]);
  broken = true; assert.ok((await s.run({ force: true })).error); assert.equal((await get()).customers[0].items.length, 2, 'Teamleader onbereikbaar: overzicht blijft'); broken = false;
  // aanpassen
  await assert.rejects(s.edit({ key: 'd:lg-1', field: 'note', value: 'x' }, { email: 'matthias@ecofinity.eu' }), (e) => e.status === 403); await assert.rejects(s.edit({ key: 'd:lg-1', field: 'constructor', value: 'x' }, isa), (e) => e.status === 400);
  await s.edit({ key: 'd:lg-1', field: 'note', value: 'Keuring PV voorzien' }, isa); await s.edit({ key: 'i:lgi1', field: 'label', value: 'voorschot' }, isa); await s.edit({ key: 'c:LGC', field: 'note', value: 'Aangifte 1\n2' }, isa);
  const li = (await s.addLine({ itemKey: 'd:lg-1' }, isa)).key; await s.edit({ key: li, field: 'excl', value: '1.000,50' }, isa); const wk = (await s.addItem({ customerId: 'LGC', customerName: 'Ledger Klant' }, isa)).key; await s.edit({ key: 'i:lgi3', field: 'item', value: wk }, isa);
  o = await get(); assert.equal(o.customers[0].note, 'Aangifte 1\n2'); assert.equal(item('d:lg-1').note, 'Keuring PV voorzien'); assert.equal(item('d:lg-1').lines[0].label, 'voorschot'); assert.equal(item('d:lg-1').lines.find((l) => l.key === li).excl, 1000.5); assert.equal(item(wk).lines[0].key, 'i:lgi3');
  const x = await s.excel({ show: 'alles', q: 'ledger klant' }, isa); const wb = new (require('exceljs')).Workbook(); await wb.xlsx.load(x); const ws = wb.worksheets[0]; assert.equal(ws.getCell('A2').value, 'Ledger Klant'); assert.equal(ws.getCell('J2').value, '2025/303'); assert.equal(ws.getCell('G2').value, 1810.35);
  await s.remove({ key: wk }, isa); await s.remove({ key: li }, isa); await assert.rejects(s.remove({ key: 'i:lgi1' }, isa), (e) => e.status === 400); await s.edit({ key: 'd:lg-1', field: 'note', value: '' }, isa); o = await get(); assert.ok(item('i:lgi3')); assert.equal(item('d:lg-1').note, null);
  await pool.end(); console.log('LEDGER TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });
