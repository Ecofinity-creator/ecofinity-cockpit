/**
 * Losse bestellingen — pure functies altijd; SQL + routes tegen Postgres als TEST_PG_URL gezet is.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { cleanLines, totalOf, vatFromInvoice } = require('../src/orders/looseOrderService');

// ---- pure functies ----
const L = cleanLines([
  { kind: 'artikel', description: 'Stopcontact Niko wit', quantity: '2', unitPrice: '12,50', productId: 'aaaaaaaa-1111' },
  { kind: 'regie', quantity: '1,5' },
  { kind: 'artikel', description: '' },
  { kind: 'artikel', description: 'Kabel', quantity: 10, unitPrice: '' },
], 65);
assert.equal(L.length, 3, 'lege lijn weg');
assert.deepEqual(L[1], { position: 1, kind: 'regie', productId: null, description: 'Regiewerk', quantity: 1.5, unitPrice: 65 });
assert.equal(L[0].unitPrice, 12.5); assert.equal(L[0].productId, 'aaaaaaaa-1111');
assert.equal(L[2].unitPrice, null, 'prijs nog in te vullen');
assert.equal(totalOf(L), 25 + 97.5);
const byId = new Map([['t6', 0.06], ['t21', 0.21]]);
assert.equal(vatFromInvoice({ grouped_lines: [{ line_items: [{ tax: { id: 't6' } }, { tax: { id: 't6' } }, { tax: { id: 't21' } }] }] }, byId), 0.06);
assert.equal(vatFromInvoice({ grouped_lines: [] }, byId), null);

if (!process.env.TEST_PG_URL) { console.log('LOOSE ORDERS OK (SQL overgeslagen)'); process.exit(0); }
const { Pool } = require('pg');
const { LooseOrderService } = require('../src/orders/looseOrderService');
const build = require('../src/api/looseOrderRoutes');

(async () => {
  const pool = new Pool({ connectionString: process.env.TEST_PG_URL });
  await pool.query(fs.readFileSync(path.join(__dirname, '../src/db/schema.sql'), 'utf8'));
  await pool.query('TRUNCATE loose_order_lines, loose_orders RESTART IDENTITY CASCADE');
  await pool.query(`DELETE FROM settings WHERE key = 'loose_orders'`);
  const drafts = [];
  const client = { async call(ep, body) {
    if (ep === 'invoices.list') return { data: body.filter.customer.id === 'cccccccc-0001' ? [{ id: 'inv1' }] : [] };
    if (ep === 'invoices.info') return { data: { invoice_number: '2026/0412', invoice_date: '2026-11-03', grouped_lines: [{ line_items: [{ tax: { id: 't6' } }, { tax: { id: 't6' } }] }] } };
    if (ep === 'contacts.info') return { data: { payment_term: { type: 'after_invoice_date', days: 14 } } };
    if (ep === 'invoices.draft') { drafts.push(body); return { data: { id: 'draft-1' } }; }
    if (ep === 'products.info') return { data: { id: body.id, selling_price: { amount: 7.1 } } };
    if (ep === 'products.list') return { data: [{ id: 'p1', name: 'Stopcontact Niko', code: 'NK1', selling_price: { amount: 12.5 } }] };
    throw new Error(ep);
  } };
  const billing = { async _taxRates() { return [{ id: 't6', rate: 0.06, department: { id: 'dep' } }, { id: 't21', rate: 0.21, department: { id: 'dep' } }]; } };
  let role = 'admin';
  const app = express(); app.use((req, res, next) => { req.user = { name: 'Steven', role }; next(); });
  app.use('/b', build({ orders: new LooseOrderService({ pool, client, billing }), allowedOrigins: ['https://ok.test'] }));
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}/b`;
  const call = (p, body) => fetch(base + p, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }).then(async (r) => ({ s: r.status, b: await r.json() }));
  try {
    let r = await call('/instellingen'); assert.equal(r.b.hourlyRate, 65);
    r = await call('/', { customer: { type: 'contact', id: 'cccccccc-0001', name: 'Patrick Duchau' }, title: 'Extra stopcontact garage',
      lines: [{ description: 'Stopcontact Niko', quantity: 2, unitPrice: 12.5, productId: 'aaaaaaaa-0001' }, { kind: 'regie', quantity: 1.5 }] });
    assert.equal(r.s, 200, JSON.stringify(r.b)); const id = r.b.id;
    assert.match(r.b.number, /^LB-\d{4}-001$/); assert.equal(r.b.vat_rate, 0.06); assert.match(r.b.vat_source, /2026\/0412/);
    assert.equal(r.b.total, 25 + 97.5);
    r = await call('/', { customer: { name: 'Buurman zonder TL' }, title: 'Kabel' }); assert.equal(r.b.vat_rate, 0.21, 'standaard'); assert.match(r.b.number, /-002$/);
    const id2 = r.b.id;
    r = await call('/', { customer: { name: 'X' } }); assert.equal(r.s, 400);

    r = await call(`/${id}/factureren`, {}); assert.equal(r.s, 409, 'eerst klaar');
    r = await call(`/${id}`, { action: 'ready' }); assert.equal(r.b.status, 'klaar');
    r = await call('/aantallen'); assert.deepEqual(r.b, { open: 1, klaar: 1, stale: 0, total: 122.5 });
    r = await call(`/${id}`, { title: 'iets' }); assert.equal(r.b.title, 'iets', 'klaar mag nog aangepast');
    r = await call(`/${id}/factureren`, {}); assert.equal(r.s, 200, JSON.stringify(r.b));
    assert.equal(drafts.length, 1);
    const d = drafts[0];
    assert.deepEqual(d.invoicee, { customer: { type: 'contact', id: 'cccccccc-0001' } });
    assert.equal(d.grouped_lines[0].line_items.length, 2); assert.equal(d.grouped_lines[0].line_items[0].tax_rate_id, 't6');
    assert.equal(d.grouped_lines[0].line_items[1].unit_price.amount, 65); assert.equal(d.grouped_lines[0].line_items[0].product_id, 'aaaaaaaa-0001');
    assert.equal(d.payment_term.days, 14);
    r = await call(`/${id}`); assert.equal(r.b.status, 'gefactureerd'); assert.equal(r.b.invoice_id, 'draft-1');
    r = await call(`/${id}/factureren`, {}); assert.equal(r.s, 409, 'geen tweede factuur');
    r = await call(`/${id}`, { title: 'nog iets' }); assert.equal(r.s, 409);

    // klant niet in Teamleader: manueel gefactureerd
    r = await call(`/${id2}`, { action: 'ready' }); assert.equal(r.s, 400, 'zonder lijnen niet klaar');
    r = await call(`/${id2}`, { lines: [{ description: 'Kabel', quantity: 10 }] });
    r = await call(`/${id2}`, { action: 'ready' }); r = await call(`/${id2}/factureren`, {}); assert.equal(r.s, 400);
    r = await call(`/${id2}/gefactureerd`, {}); assert.equal(r.b.status, 'gefactureerd');

    r = await call('/producten?q=stop'); assert.equal(r.b[0].price, 12.5);
    // regieprijs: +10% op de verkoopprijs; van een samenstelling enkel het materiaal
    await pool.query("DELETE FROM settings WHERE key = 'samenstellingen'"); await pool.query('DELETE FROM assembly_versions');
    const A = 'aaaaaaaa-0000-0000-0000-0000000000aa'; const prijs = async () => (await call(`/producten/${A}/prijs`)).b;
    assert.deepEqual(await prijs(), { price: 7.1, regie: 7.81, pct: 10, labour: 0 });
    await pool.query("INSERT INTO assembly_versions (assembly_id, tl_product_id, hours, labour, items, pushed_at) VALUES (999,$1,1,3,'[]','2027-01-01'),(999,$1,0.05,2.1,'[]','2027-01-02')", [A]);
    assert.deepEqual(await prijs(), { price: 7.1, regie: 5.5, pct: 10, labour: 2.1 });
    await pool.query("UPDATE assembly_versions SET labour = NULL"); await pool.query("INSERT INTO settings (key, value) VALUES ('samenstellingen', '{\"hourlyRate\": 60, \"regiePct\": 20}')");
    assert.deepEqual(await prijs(), { price: 7.1, regie: 4.92, pct: 20, labour: 3 }, 'oudere versie zonder bedrag: uren x uurtarief');
    assert.equal((await call('/instellingen')).b.regiePct, 20); await pool.query("DELETE FROM settings WHERE key = 'samenstellingen'"); await pool.query('DELETE FROM assembly_versions');
    { const o = (await call('', { customer: { name: 'Regie' }, title: 'x', regiePrices: true })).b; assert.equal(o.regie_prices, true); assert.equal((await call(`/${o.id}`, { regiePrices: false })).b.regie_prices, false); await pool.query('DELETE FROM loose_orders WHERE id = $1', [o.id]); }

    // vanuit een ticket: klant + onderwerp overgenomen, samen met de interventie gefactureerd
    await pool.query(`DELETE FROM tickets WHERE number = 'T-2099-0001'`);
    const tid = (await pool.query(`INSERT INTO tickets (number, subject, customer_type, customer_id, customer_name) VALUES ('T-2099-0001','Display defect','contact','cccccccc-0001','Patrick Duchau') RETURNING id`)).rows[0].id;
    const ivId = (await pool.query(`INSERT INTO interventions (customer_type, customer_id, customer_name, description, kind, ticket_id, billing, workorder)
      VALUES ('contact','cccccccc-0001','Patrick Duchau','Display vervangen','interventie',$1,'betalend',$2) RETURNING id`, [tid, JSON.stringify({ text: 'Display vervangen', hours: 1, travel: true, materials: [], at: '2026-12-17T09:00:00Z', by: 'Arne' })])).rows[0].id;
    r = await call('/', { ticketId: tid, lines: [{ description: 'Qbus display', quantity: 1, unitPrice: 180 }] });
    assert.equal(r.s, 200, JSON.stringify(r.b)); const lb = r.b;
    assert.equal(lb.customer_name, 'Patrick Duchau'); assert.equal(lb.title, 'Display defect'); assert.equal(lb.ticket.number, 'T-2099-0001');
    assert.equal(lb.withIntervention.id, ivId);
    assert.ok((await pool.query(`SELECT 1 FROM ticket_messages WHERE ticket_id = $1 AND body LIKE 'Losse bestelling%'`, [tid])).rows.length, 'notitie in het ticket');
    await call(`/${lb.id}`, { action: 'ready' });
    r = await call(`/${lb.id}/factureren`, {}); assert.equal(r.s, 409, 'samen met de interventie'); assert.match(r.b.error, /INT-/);
    const { InterventionService } = require('../src/interventions/interventionService');
    const ivs = new InterventionService({ pool, client, billing, mailService: null });
    const out = await ivs.createInvoice(ivId, 'Steven');
    assert.ok(out.created); assert.deepEqual(out.looseOrders, [lb.number]);
    const dr = drafts[drafts.length - 1].grouped_lines[0].line_items;
    const q = dr.find((l) => l.description === 'Qbus display'); assert.ok(q, JSON.stringify(dr)); assert.equal(q.unit_price.amount, 180);
    assert.equal(q.tax_rate_id, 't6', 'btw van de losse bestelling (laatste factuur 6%)');
    r = await call(`/${lb.id}`); assert.equal(r.b.status, 'gefactureerd'); assert.equal(r.b.invoice_state, 'met interventie');
    // zonder openstaande interventie: gewoon apart factureerbaar
    r = await call('/', { ticketId: tid, lines: [{ description: 'Extra kabel', quantity: 1, unitPrice: 5 }] });
    assert.equal(r.b.withIntervention, null); await call(`/${r.b.id}`, { action: 'ready' });
    r = await call(`/${r.b.id}/factureren`, {}); assert.equal(r.s, 200, JSON.stringify(r.b));
    role = 'user'; r = await call('/'); assert.equal(r.s, 403, 'enkel kantoor');
    console.log('LOOSE ORDERS OK');
  } finally { srv.close(); await pool.end(); }
})().catch((e) => { console.error(e); process.exit(1); });
