const assert = require('assert');
const { InvoiceMaterials, lineKind, splitCode, compactLines } = require('../src/billing/invoiceMaterials');
const { buildDays, regieLines } = require('../src/regie/regieService');

(async () => {
  // soort: twijfel = materiaal
  const k = (d, q = 1) => lineKind(splitCode(d).description, q);
  for (const d of ['R9F64216: RESI9 automaat 2P 16A C  3kA', 'Stopcontact Niko', 'Werkdoos', 'Onderhoudsset filter', 'Glycol 30% 10 liter', 'Zonnepaneel Q.TRON', 'Diverse kosten']) assert.equal(k(d), 'materiaal', d);
  for (const [d, x] of [['Werkuren Arne', 'uren'], ['Werk boring', 'uren'], ['Diamantboring kachel', 'uren'], ['Verplaatsing: Verplaatsing', 'verplaatsing'], ['Voorrijkosten ', 'verplaatsing'], ['30% bij bestelling', 'schijf'], ['Saldo 70% na afwerking', 'schijf'], ['Bij levering van de materialen', 'schijf'], ['Werkure Jeffrey', 'uren'], ['Uitvoering ingepland', 'schijf'], ['Documentatie', 'nota'], ['OpmerkingAlg: Opmerking', 'nota']]) assert.equal(k(d), x, d);
  assert.equal(k('REL08: relaismodule', 0), 'nota', 'aantal 0 is niet gefactureerd');
  assert.deepStrictEqual(splitCode('R9F64220: Automaat\nextra'), { code: 'R9F64220', description: 'Automaat' });
  assert.deepStrictEqual(splitCode('XGB3G1,5-CCA: XGB3G1,5-CCA'), { code: null, description: 'XGB3G1,5-CCA' });
  assert.equal(splitCode('Extra: kabel').description, 'Extra: kabel');
  assert.deepStrictEqual(compactLines([{ section: { title: 'Materiaal' }, line_items: [{ description: 'Kabel', quantity: 3, unit_price: { amount: 2 }, unit: { id: 'u' }, total: { tax_exclusive: { amount: 5.4 } } }] }]), [{ s: 'Materiaal', d: 'Kabel', q: 3, p: 2, t: 5.4, u: 'u' }]);

  // materiaal dat na het factureren op de werkbon bijkomt, mag niet verdwijnen en niet dubbel vertrekken
  const price = { rate: 65, kmPrice: 1, travelRate: 30, perPerson: true, route: null }; const billed = new Set();
  const round = (materials) => { const r = regieLines(buildDays({ workOrders: [{ id: 7, ref: 'WB', date: '2027-01-05', hours: 0, travel: false, materials }], billed }).days, price); return r; };
  const book = (r) => { r.keys.forEach((x) => billed.add(x)); return r.lines.map((l) => [l.description, l.quantity]); };
  assert.deepStrictEqual(book(round([{ desc: 'Kabel', qty: 5 }, { desc: 'Doos', qty: 1 }, { desc: 'Doos', qty: 1 }])), [['Kabel', 5], ['Doos', 1], ['Doos', 1]]);
  assert.deepStrictEqual(book(round([{ desc: 'Kabel', qty: 5 }, { desc: 'doos', qty: 1 }, { desc: 'Doos', qty: 1 }])), []);
  const late = round([{ desc: 'Kabel', qty: 8 }, { desc: 'Doos', qty: 1 }, { desc: 'Doos', qty: 1 }, { desc: 'Automaat', qty: 2 }]); assert.equal(late.late, 2);
  assert.deepStrictEqual(book(late), [['Kabel', 3], ['Automaat', 2]]);
  assert.deepStrictEqual(book(round([{ desc: 'Kabel', qty: 11 }, { desc: 'Doos', qty: 3 }, { desc: 'Automaat', qty: 2 }])), [['Kabel', 3], ['Doos', 1]], 'twee keer 3 meter telt als 6');
  assert.deepStrictEqual(book(round([{ desc: 'Kabel', qty: 11 }, { desc: 'Doos', qty: 3 }, { desc: 'Automaat', qty: 2 }])), []);
  const old = buildDays({ workOrders: [{ id: 8, date: '2027-01-05', hours: 0, materials: [{ desc: 'X', qty: 1 }] }], billed: new Set(['m:8', 'm:80:abc:1:1']) }).days[0].materials;
  assert.deepStrictEqual(old.map((m) => m.billed), [true], 'oude facturen zonder detail: alles gefactureerd');

  if (!process.env.TEST_DATABASE_URL) { console.log('INVOICE MATERIALS OK (zonder database)'); return; }
  const { Pool } = require('pg'); const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL }); const { LedgerService } = require('../src/billing/ledgerService');
  const FinanceService = require('../src/billing/financeService'); const { DraftLinks } = require('../src/billing/draftLinks');
  const wipe = () => pool.query("DELETE FROM tl_invoices; DELETE FROM regie_invoices WHERE project_id LIKE 'im%'; DELETE FROM project_invoice_totals WHERE project_id LIKE 'im%'; DELETE FROM projects WHERE project_id LIKE 'im%'; DELETE FROM deals WHERE deal_id LIKE '%im-%'; DELETE FROM material_line_kinds; DELETE FROM ledger_edits WHERE key LIKE 'i:%'; DELETE FROM customer_groups; DELETE FROM settings WHERE key = 'ledger_editors'");
  await wipe();
  await pool.query("INSERT INTO deals (deal_id, customer, title, deal_closed_at, customer_id, customer_tl_id) VALUES ('regie-im-1','Jan','Regie','2026-12-28','imC','imC'), ('im-2','Jan','PV','2026-01-01','imC',NULL)");
  await pool.query("INSERT INTO projects (project_id, deal_id, project_title, current_phase_code, local_only, legacy_project_id) VALUES ('imp1','regie-im-1','Regiewerken','06',TRUE,NULL), ('imp2','im-2','Zonnepanelen','06',FALSE,'imL2')");
  const mk = (id, c, x = {}) => ({ id, status: 'matched', invoice_number: id, invoice_date: '2026-05-01', updated_at: 'a', invoicee: { name: 'Jan', customer: { type: 'contact', id: c } }, total: { tax_exclusive: { amount: 100 }, tax_inclusive: { amount: 106 } }, grouped_lines: [{ section: { title: 'Werk' }, line_items: [{ description: 'Werkuren Arne', quantity: 1, unit_price: { amount: 65 } }, { description: `Kabel ${id}`, quantity: 2, unit_price: { amount: 3 } }] }], ...x });
  const inv = { a: mk('a', 'imC'), b: mk('b', 'imC', { project: { id: 'imL2' } }), d: mk('d', 'imC', { status: 'draft', invoice_number: null }), z: mk('z', 'ander') }; let infos = [];
  const client = { async call(ep, b) {
    if (ep === 'invoices.info') { infos.push(b.id); if (!inv[b.id]) throw Object.assign(new Error('weg'), { status: 404 }); return { data: JSON.parse(JSON.stringify(inv[b.id])) }; }
    if (ep === 'invoices.list') { const f = b.filter || {}; return { data: Object.values(inv).filter((i) => (f.ids ? f.ids.includes(i.id) : f.status ? i.status === 'draft' : f.project_id ? i.project && i.project.id === f.project_id : f.deal_id ? false : true)) }; }
    if (ep === 'creditNotes.list') return { data: [{ id: 'cr', credit_note_date: '2026-06-01', invoice: { id: 'b' }, invoicee: { customer: { id: 'imC' } }, total: { tax_exclusive: { amount: 100 } } }] };
    return { data: [] };
  } };
  const ledger = new LedgerService({ pool, client }); await ledger._save('factuur', Object.values(inv)); await ledger._save('creditnota', (await client.call('creditNotes.list')).data);
  await pool.query("INSERT INTO regie_invoices (project_id, invoice_id) VALUES ('imp1','d')");
  const s = new InvoiceMaterials({ pool, client, ledger }); const isa = { email: 'isabel@ecofinity.eu' }; let r = await s.forCustomer('imC');
  assert.deepStrictEqual(r.invoices.map((i) => [i.id, i.project && i.project.title, i.credited]), [['d', 'Regiewerken', null], ['b', 'Zonnepanelen', 'volledig'], ['a', null, null]], 'ook zonder project; nooit van een andere klant');
  assert.deepStrictEqual(r.invoices[0].lines.map((l) => l.material), [false, true]); assert.equal(r.pending, 0);
  infos = []; await s.forCustomer('imC'); assert.deepStrictEqual(infos, [], 'niets opnieuw gelezen');
  // wijziging in Teamleader zonder ander totaal -> opnieuw lezen via de achtergrondronde
  inv.a.updated_at = 'b'; inv.a.grouped_lines[0].line_items[1].description = 'Buis'; await ledger._save('factuur', [inv.a]); await ledger._titles(); assert.deepStrictEqual(infos.sort(), ['a', 'b', 'd', 'z']);
  r = await s.forCustomer('imC'); assert.equal(r.invoices[2].lines[1].description, 'Buis'); infos = []; await ledger._titles(); assert.deepStrictEqual(infos, []);
  await s.setKind({ key: 'buis', material: false }, 'S'); r = await s.forCustomer('imC'); assert.deepStrictEqual([r.invoices[2].lines[1].material, r.invoices[2].lines[1].manual], [false, true]);
  await s.setKind({ key: 'buis', material: null }); assert.equal((await s.forCustomer('imC')).invoices[2].lines[1].material, true);
  await assert.rejects(s.setKind({ key: 'BUIS', material: true }), (e) => e.status === 400); await assert.rejects(s.forCustomer("x'"), (e) => e.status === 400);
  // zelf toewijzen: enkel in de cockpit, ook zichtbaar in het facturatieoverzicht
  assert.equal(r.canEdit, false); assert.equal((await s.forCustomer('imC', isa)).canEdit, true); assert.deepStrictEqual(r.choices.map((c) => c.key).sort(), ['d:im-2', 'd:regie-im-1']);
  const calls = []; const real = client.call; client.call = (ep, b) => { calls.push(ep); return real(ep, b); };
  await ledger.edit({ key: 'i:a', field: 'item', value: 'd:regie-im-1' }, isa); const at = async () => (await s.forCustomer('imC')).invoices.find((i) => i.id === 'a').project;
  assert.deepStrictEqual(await at(), { key: 'd:regie-im-1', id: 'imp1', title: 'Regiewerken' }); await ledger.edit({ key: 'i:a', field: 'item', value: null }, isa); assert.equal(await at(), null);
  assert.deepStrictEqual(calls.filter((x) => !/\.(info|list)$/.test(x)), [], 'niets gewijzigd in Teamleader'); client.call = real;
  // klanten die samen horen: aan beide kanten zichtbaar, en weer los te maken
  const J = { id: 'imC', name: 'Jan' }; const Z = { id: 'ander', name: 'Jan BV' }; const Q = { id: 'derde', name: 'X' }; const see = async (id) => (await s.forCustomer(id)).invoices.map((i) => i.id).sort();
  await assert.rejects(s.join({ a: J, b: Z }, { email: 'x@y.be' }), (e) => e.status === 403); await assert.rejects(s.join({ a: J, b: J }, isa), (e) => e.status === 400);
  await s.join({ a: J, b: Z }, isa); await s.join({ a: J, b: Z }, isa); assert.deepStrictEqual([await see('imC'), await see('ander')], [['a', 'b', 'd', 'z'], ['a', 'b', 'd', 'z']]);
  const gr = await s.forCustomer('ander'); assert.deepStrictEqual(gr.group.map((g) => [g.id, g.self]).sort(), [['ander', true], ['imC', false]]); assert.equal(gr.choices.length, 2, 'ook de projecten van de andere klant');
  await s.join({ a: Q, b: { id: 'vierde', name: 'Y' } }, isa); await s.join({ a: Q, b: Z }, isa); assert.equal((await s.forCustomer('imC')).group.length, 4, 'groepen vloeien samen');
  for (const id of ['derde', 'vierde', 'ander']) await s.leave({ id }, isa); // eslint-disable-line no-await-in-loop
  assert.deepStrictEqual([await see('imC'), (await s.forCustomer('imC')).group, (await pool.query('SELECT 1 FROM customer_groups')).rows.length], [['a', 'b', 'd'], [], 0]);
  const slow = new InvoiceMaterials({ pool, client, ledger, budgetMs: -1 }); await pool.query('UPDATE tl_invoices SET lines = NULL, lines_at = NULL'); assert.equal((await slow.forCustomer('imC')).pending, 3);
  delete inv.d; assert.deepStrictEqual((await s.forCustomer('imC')).invoices.map((i) => i.id), ['b', 'a'], 'gewist concept'); inv.d = mk('d', 'imC', { status: 'draft', invoice_number: null });

  // concept van een regieproject hangt al aan dat project
  const fs = new FinanceService({ client, pool }); assert.deepStrictEqual(await fs.diagnoseDrafts([{ id: 'd' }], {}), { d: { linkedProjectId: 'imp1' } });
  await fs.refreshProject('imp1', null, 'regie-im-1'); assert.equal((await fs.projectTotals()).projects.imp1.draftsExcl, 100);
  await assert.rejects(new DraftLinks({ client, pool, financeService: fs }).link('d', 'imp2'), /gemaakt voor het project "Regiewerken"/);
  await wipe(); await pool.end(); console.log('INVOICE MATERIALS OK');
})().catch((e) => { console.error(e); process.exit(1); });
