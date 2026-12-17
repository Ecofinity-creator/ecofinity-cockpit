/**
 * Voorraad — pure functies altijd; de SQL tegen een echte Postgres als TEST_PG_URL gezet is.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { quoteMaterialLines, matchItem } = require('../src/stock/stockService');

// ---- pure functies ----
const quotation = { grouped_lines: [{ line_items: [
  { description: 'Mitsubishi **PUZ-WM85VAA** buitenunit', quantity: 2, purchase_price: { amount: 2400 }, product: { type: 'product', id: 'prod-85' } },
  { description: 'Werkuren', quantity: 16, unit: { name: 'uur' } },
  { description: 'Hydrobox EHST20D', quantity: 1, purchase_price: { amount: 1800 } },
  { description: 'Verplaatsingskosten', quantity: 1 },
] }] };
const lines = quoteMaterialLines(quotation);
assert.deepEqual(lines.map((l) => l.description), ['Mitsubishi PUZ-WM85VAA buitenunit', 'Hydrobox EHST20D']);
assert.equal(lines[0].productId, 'prod-85'); assert.equal(lines[0].unitCost, 2400); assert.equal(lines[0].quantity, 2);
const items = [
  { id: 1, name: 'PUZ-WM85', tl_product_id: null, match_terms: null },
  { id: 2, name: 'PUZ-WM85VAA', tl_product_id: null, match_terms: null },
  { id: 3, name: 'Binnenunit', tl_product_id: null, match_terms: 'hydrobox ehst20d' },
  { id: 4, name: 'Iets anders', tl_product_id: 'prod-85', match_terms: null },
];
assert.equal(matchItem(lines[0], items).id, 4, 'Teamleader-artikel gaat voor');
assert.equal(matchItem({ ...lines[0], productId: null }, items).id, 2, 'langste naam wint');
assert.equal(matchItem(lines[1], items).id, 3, 'herkenningstekst');
assert.equal(matchItem({ description: 'Zonnepaneel 430 Wp' }, items), null);
assert.deepEqual(quoteMaterialLines(null), []);

if (!process.env.TEST_PG_URL) { console.log('STOCK TESTS OK (SQL overgeslagen, geen TEST_PG_URL)'); process.exit(0); }

const { Pool } = require('pg');
const { StockService } = require('../src/stock/stockService');
const build = require('../src/api/stockRoutes');

(async () => {
  const pool = new Pool({ connectionString: process.env.TEST_PG_URL });
  await pool.query(fs.readFileSync(path.join(__dirname, '../src/db/schema.sql'), 'utf8'));
  await pool.query('TRUNCATE stock_adjustments, stock_allocations, stock_purchases, material_items, suppliers RESTART IDENTITY CASCADE');
  await pool.query(`DELETE FROM deals WHERE deal_id LIKE 'sd%'`);
  await pool.query(`INSERT INTO deals (deal_id, customer, deal_closed_at) VALUES ('sd1','Familie Janssens','2026-11-02'), ('sd2','Familie Peeters','2026-11-05')`);
  await pool.query(`INSERT INTO projects (project_id, deal_id, current_phase_code) VALUES ('sp1','sd1','02'), ('sp2','sd2','02')`);
  const facq = (await pool.query(`INSERT INTO suppliers (name, kind) VALUES ('Facq','groothandel') RETURNING id`)).rows[0].id;
  await pool.query(`INSERT INTO material_items (grp, name) VALUES ('Warmtepompen','PUZ-WM85VAA')`);

  const tlClient = { call: async (ep) => (ep === 'deals.info' ? { data: { quotations: [{ id: 'q1' }] } }
    : { data: { status: 'accepted', name: 'Offerte 1', grouped_lines: [{ line_items: [
      { description: 'PUZ-WM85VAA buitenunit', quantity: 2, purchase_price: { amount: 2400 }, product: { id: 'aaaaaaaa-1111' } },
      { description: 'Hydrobox EHST20D', quantity: 1, purchase_price: { amount: 1800 } }] }] } }) };
  let role = 'admin';
  const app = express(); app.use((req, res, next) => { req.user = { name: 'Steven', role }; next(); });
  app.use(require('../src/auth/roles').financeFilter);
  app.use('/v', build({ stock: new StockService({ pool, getClient: () => tlClient }), allowedOrigins: ['https://ok.test'] }));
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}/v`;
  const call = (p, body, h = {}) => fetch(base + p, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...h }, body: body ? JSON.stringify(body) : undefined }).then(async (r) => ({ s: r.status, b: await r.json() }));
  const item = (o) => o.items.find((x) => x.name === 'PUZ-WM85VAA');
  try {
    // aankoop: 6 binnen aan 2000, 4 besteld aan 2100; nieuw artikel via naam
    let r = await call('/aankopen', { materialItemId: 1, supplierId: facq, quantity: 6, unitPrice: '2.000,00', purchasedOn: '2026-12-01', received: true });
    assert.equal(r.s, 200); const lotA = r.b.id;
    r = await call('/aankopen', { materialItemId: 1, quantity: 4, unitPrice: 2100, purchasedOn: '2026-12-10' }); const lotB = r.b.id;
    r = await call('/aankopen', { materialName: 'Hydrobox EHST20D', quantity: 3, unitPrice: 1500, received: true });
    assert.equal(r.b.materialItemId, 2, 'nieuw artikel in de materiaallijst');
    r = await call('/aankopen', { materialItemId: 1, quantity: 0 }); assert.equal(r.s, 400);
    r = await call('/'); let it = item(r.b);
    assert.equal(it.inStock, 6); assert.equal(it.onOrder, 4); assert.equal(it.free, 10); assert.equal(it.freeInStock, 6); assert.equal(it.freeValue, 6 * 2000 + 4 * 2100);

    // voorstellen uit de offerte
    r = await call('/project/sp1'); assert.equal(r.s, 200);
    const sg = r.b.suggestions.find((s) => s.description.startsWith('PUZ'));
    assert.equal(sg.materialItemId, 1); assert.equal(sg.suggest, 2); assert.equal(sg.quote_unit_cost, 2400);
    const hb = r.b.suggestions.find((s) => s.description.startsWith('Hydrobox')); assert.equal(hb.materialItemId, 2);

    // toewijzen: 2 voor Janssens (uit partij A), 5 voor Peeters (4 uit A, 1 uit B = besteld)
    r = await call('/project/sp1/toewijzen', { materialItemId: 1, quantity: 2, quoteUnitCost: 2400, learn: { productId: 'aaaaaaaa-1111' } });
    assert.equal(r.s, 200); assert.deepEqual(r.b.allocations.map((a) => [a.purchaseId, a.quantity]), [[lotA, 2]]);
    assert.equal((await pool.query('SELECT tl_product_id FROM material_items WHERE id = 1')).rows[0].tl_product_id, 'aaaaaaaa-1111', 'artikel geleerd');
    r = await call('/project/sp2/toewijzen', { materialItemId: 1, quantity: 5 });
    assert.deepEqual(r.b.allocations.map((a) => [a.purchaseId, a.quantity, a.fromOrder]), [[lotA, 4, false], [lotB, 1, true]]);
    r = await call('/project/sp2/toewijzen', { materialItemId: 1, quantity: 4 }); assert.equal(r.s, 409, 'maar 3 vrij'); assert.match(r.b.error, /3/);
    r = await call('/project/sp1'); assert.equal(r.b.suggestions.find((s) => s.materialItemId === 1).suggest, 0, 'al toegewezen');
    r = await call('/'); it = item(r.b);
    assert.equal(it.reserved, 7); assert.equal(it.free, 3); assert.equal(it.freeInStock, 0); assert.equal(it.inStock, 6);
    assert.equal(it.projects.length, 2);

    // partij B kan niet geannuleerd worden (toegewezen), wel binnenkomen
    r = await call(`/aankopen/${lotB}`, { action: 'cancel' }); assert.equal(r.s, 409);
    r = await call(`/aankopen/${lotB}`, { quantity: 0.5 }); assert.equal(r.s, 409);
    r = await call(`/aankopen/${lotB}`, { action: 'received' }); assert.equal(r.s, 200);

    // waarde voor Financieel
    r = await call('/waarde'); assert.equal(r.b.freeValue, 3 * 2100 + 3 * 1500);
    assert.equal(r.b.reservedValue.sp1, 4000); assert.equal(r.b.reservedValue.sp2, 4 * 2000 + 2100);

    // verbruikt zodra het project in Uitvoering afgewerkt staat
    await pool.query(`UPDATE projects SET current_phase_code = '06' WHERE project_id = 'sp1'`);
    r = await call('/'); it = item(r.b);
    assert.equal(it.inStock, 8, '10 binnen − 2 verbruikt'); assert.equal(it.reserved, 5); assert.equal(it.consumed, 2);
    r = await call('/project/sp1/vrijgeven', { materialItemId: 1 }); assert.equal(r.s, 409, 'verbruikt: niet meer vrij te geven');
    r = await call('/project/sp1/toewijzen', { materialItemId: 1, quantity: 1 }); assert.equal(r.s, 409);
    r = await call('/waarde'); assert.equal(r.b.reservedValue.sp1, undefined);

    // vrijgeven (klant annuleert) -> terug vrij
    r = await call('/project/sp2/vrijgeven', { materialItemId: 1 }); assert.equal(r.b.removed, 2);
    r = await call('/'); it = item(r.b); assert.equal(it.free, 8);

    // telling: 7 geteld i.p.v. 8 -> 1 afgeboekt; 9 geteld -> +2
    r = await call('/artikel/1/telling', { counted: 7 }); assert.equal(r.s, 400, 'reden verplicht');
    r = await call('/artikel/1/telling', { counted: 7, reason: 'breuk' }); assert.equal(r.b.diff, -1);
    r = await call('/'); it = item(r.b); assert.equal(it.inStock, 7); assert.equal(it.free, 7);
    r = await call('/artikel/1/telling', { counted: 9, reason: 'teruggevonden' }); assert.equal(r.b.diff, 2);
    r = await call('/'); it = item(r.b); assert.equal(it.inStock, 9);
    r = await call('/artikel/1/historiek'); assert.ok(r.b.some((h) => h.kind === 'correctie' && h.text === 'breuk'));

    // gewone gebruiker: geen prijzen, niets wijzigen
    role = 'user';
    r = await call('/'); it = item(r.b); assert.equal(it.freeValue, undefined); assert.equal(it.lots[0].unit_price, undefined); assert.equal(it.free, 9);
    r = await call('/aankopen', { materialItemId: 1, quantity: 1 }); assert.equal(r.s, 403);
    r = await call('/waarde'); assert.equal(r.s, 403);
    role = 'admin';
    r = await call('/', null, { Origin: 'https://evil.test' }); assert.equal(r.s, 403);

    // voorraadvoordeel voor de marge
    const gains = await new StockService({ pool }).gainsByDeal();
    assert.equal(gains.get('sd1'), 800, '(2400 − 2000) x 2');
    // materiaalfiche: wat er voor de klant in het magazijn klaarligt
    const { MaterialFicheService } = require('../src/projects/materialFicheService');
    assert.deepEqual(await new MaterialFicheService({ pool }).stockFor('sp1'), [{ name: 'PUZ-WM85VAA', quantity: 2, inStock: true }]);
    assert.deepEqual(await new MaterialFicheService({ pool }).stockFor('sp2'), []);
    console.log('STOCK TESTS OK');
  } finally { srv.close(); await pool.end(); }
})().catch((e) => { console.error(e); process.exit(1); });
