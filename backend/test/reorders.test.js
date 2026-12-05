/**
 * Bestellingen verbruiksmateriaal — tegen een echte Postgres (SQL is hier de kern).
 * Draait enkel als TEST_PG_URL gezet is (bv. postgres://postgres@/ck?host=/tmp&port=5499), anders overgeslagen.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const express = require('express');

if (!process.env.TEST_PG_URL) { console.log('REORDER TESTS OVERGESLAGEN (geen TEST_PG_URL)'); process.exit(0); }
const { Pool } = require('pg');
const { ReorderService } = require('../src/reorders/reorderService');
const build = require('../src/api/reorderRoutes');

(async () => {
  const pool = new Pool({ connectionString: process.env.TEST_PG_URL });
  await pool.query(fs.readFileSync(path.join(__dirname, '../src/db/schema.sql'), 'utf8'));
  await pool.query('TRUNCATE reorder_requests, material_items, suppliers RESTART IDENTITY CASCADE');
  const lev = (await pool.query(`INSERT INTO suppliers (name, kind, webshop_url) VALUES ('Würth','leverancier','https://eshop.wurth.be') RETURNING id`)).rows[0].id;
  const gh = (await pool.query(`INSERT INTO suppliers (name, kind) VALUES ('Cebeo','groothandel') RETURNING id`)).rows[0].id;
  const kabel = (await pool.query(`INSERT INTO material_items (grp, name, supplier_id) VALUES ('Bevestiging','Kabelbinders 200 mm', $1) RETURNING id`, [lev])).rows[0].id;
  const tape = (await pool.query(`INSERT INTO material_items (grp, name, wholesaler_id) VALUES ('Elektro','Isolatietape zwart', $1) RETURNING id`, [gh])).rows[0].id;
  const schuim = (await pool.query(`INSERT INTO material_items (grp, name) VALUES ('Afdichting','PU-schuim') RETURNING id`)).rows[0].id;

  const app = express(); app.use((req, res, next) => { req.user = { name: req.get('x-user') || 'Jonas' }; next(); });
  app.use('/b', build({ reorders: new ReorderService({ pool }), allowedOrigins: ['https://ok.test'] }));
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}/b`;
  const call = (p, body, h = {}) => fetch(base + p, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...h }, body: body ? JSON.stringify(body) : undefined }).then(async (r) => ({ s: r.status, b: await r.json() }));
  try {
    let r = await call('/requests', { materialItemId: kabel, quantity: '2 zakjes' });
    assert.equal(r.s, 200); assert.equal(r.b.supplier_name, 'Würth'); assert.equal(r.b.supplier_source, 'leverancier'); assert.equal(r.b.requested_by, 'Jonas');
    const k1 = r.b.id;
    r = await call('/requests', { materialItemId: kabel }, { 'x-user': 'Pieter' }); assert.equal(r.b.duplicate, true, 'zelfde materiaal: geen tweede aanvraag'); assert.equal(r.b.id, k1);
    r = await call('/requests', { materialItemId: tape }); assert.equal(r.b.supplier_name, 'Cebeo'); assert.equal(r.b.supplier_source, 'groothandel');
    r = await call('/requests', { materialItemId: schuim }); assert.equal(r.b.supplier_name, null, 'geen leverancier -> melding'); const s1 = r.b.id;
    r = await call('/requests', { description: 'Siliconenspray' }); assert.equal(r.b.material_item_id, null); const free = r.b.id;
    r = await call('/requests', { description: 'siliconenspray' }); assert.equal(r.b.duplicate, true, 'vrije tekst: hoofdletters maken niet uit');
    r = await call('/requests', { description: '' }); assert.equal(r.s, 400);
    r = await call('/requests', {}, { Origin: 'https://evil.test' }); assert.equal(r.s, 403);
    r = await call('/counts'); assert.deepEqual(r.b, { te_bestellen: 4, zonder_leverancier: 2, besteld: 0 });
    // kantoor koppelt een leverancier aan het materiaal -> volgende keer vanzelf
    r = await call(`/requests/${s1}`, { supplierId: gh, linkToMaterial: true }); assert.equal(r.b.supplier_name, 'Cebeo'); assert.equal(r.b.supplier_source, 'groothandel');
    assert.equal((await pool.query('SELECT wholesaler_id FROM material_items WHERE id = $1', [schuim])).rows[0].wholesaler_id, gh);
    // vrij gemeld -> opnemen in de materiaallijst met leverancier
    r = await call(`/requests/${free}/to-materials`, { supplierId: lev, grp: 'Onderhoud' }); assert.ok(r.b.material_item_id); assert.equal(r.b.supplier_name, 'Würth');
    r = await call('/counts'); assert.equal(r.b.zonder_leverancier, 0);
    // artikelnummer (Ref Cebeo) invullen vanuit de bestellijst -> bewaard bij het materiaal
    r = await call(`/requests/${s1}/ref`, { ref: '7816868' }); assert.equal(r.b.supplier_ref, '7816868');
    assert.equal((await pool.query('SELECT wholesaler_ref FROM material_items WHERE id = $1', [schuim])).rows[0].wholesaler_ref, '7816868');
    r = await call(`/requests/${k1}/ref`, { ref: 'W-0558' }); assert.equal(r.b.supplier_ref, 'W-0558');
    assert.equal((await pool.query('SELECT supplier_ref FROM material_items WHERE id = $1', [kabel])).rows[0].supplier_ref, 'W-0558');
    // bestellen per leverancier, ontvangen
    r = await call('/requests/ordered', { ids: [k1, free], orderRef: 'WEB-1234' }); assert.equal(r.b.updated, 2);
    r = await call(`/requests/${k1}`); assert.equal(r.b.status, 'besteld'); assert.equal(r.b.order_ref, 'WEB-1234'); assert.ok(r.b.ordered_at);
    r = await call('/requests', { materialItemId: kabel }); assert.equal(r.b.duplicate, true, 'al besteld, nog niet binnen: geen nieuwe aanvraag'); assert.equal(r.b.status, 'besteld');
    r = await call(`/requests/${k1}`, { action: 'received' }); assert.equal(r.b.status, 'ontvangen'); assert.equal(r.b.received_by, 'Jonas');
    r = await call(`/requests/${k1}`, { action: 'ordered' }); assert.equal(r.s, 400);
    r = await call('/requests', { materialItemId: kabel }); assert.equal(r.b.duplicate, undefined, 'na ontvangst: nieuwe melding = nieuwe aanvraag'); assert.equal(r.b.status, 'te_bestellen');
    r = await call(`/requests/${s1}`, { action: 'cancel', reason: 'niet meer nodig' }); assert.equal(r.b.status, 'geannuleerd'); assert.match(r.b.note, /niet meer nodig/);
    r = await call('/requests'); assert.ok(r.b.every((x) => ['te_bestellen', 'besteld'].includes(x.status)), 'standaard enkel open');
    r = await call('/requests?q=wurth'); assert.equal(r.b.length, 0, 'ü vs u: zoekt letterlijk'); r = await call('/requests?q=würth'); assert.ok(r.b.length >= 1);
    console.log('REORDER TESTS OK');
  } finally { srv.close(); await pool.end(); }
})().catch((e) => { console.error(e); process.exit(1); });
