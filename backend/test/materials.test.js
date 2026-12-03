const assert = require('assert');
const express = require('express');
const http = require('http');
const build = require('../src/api/materialsRoutes');

(async () => {
  const calls = [];
  const pool = { query: async (sql, args) => { calls.push({ sql, args }); if (/^SELECT \* FROM suppliers/.test(sql)) return { rows: [{ id: 1, name: 'X', webshop_url: null }] }; if (/RETURNING/.test(sql)) return { rows: [{ id: 9 }] }; return { rows: [] }; } };
  const app = express();
  app.use('/m', build({ pool, findIcon: async () => null }));
  const srv = http.createServer(app).listen(0);
  const base = `http://127.0.0.1:${srv.address().port}/m`;
  const post = (p, b) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }).then(async (r) => ({ status: r.status, body: await r.json() }));
  assert.equal((await post('/items', { grp: 'Omvormers' })).status, 400);
  const ok = await post('/items', { grp: 'Omvormers', name: 'Huawei', supplier_id: '1', url: 'shop.example.com/x' });
  assert.equal(ok.status, 200);
  const ins = calls.find((c) => /INSERT INTO material_items/.test(c.sql));
  assert.equal(ins.args[2], 1); assert.equal(ins.args[5], 'https://shop.example.com/x');
  assert.equal((await post('/suppliers', { name: 'Y', email: 'fout' })).status, 400);
  assert.equal((await post('/suppliers', { name: 'Y', kind: 'groothandel' })).status, 200);
  const g = await fetch(base + '/').then((r) => r.json());
  assert.ok(Array.isArray(g.suppliers) && Array.isArray(g.items));
  srv.close();
  console.log('MATERIALS OK');
})().catch((e) => { console.error(e); process.exit(1); });

// Teamleader-aanvulling bij een nieuwe leverancier
(async () => {
  const calls = [];
  const pool = { query: async (sql, args) => { calls.push({ sql, args });
    if (/SELECT \* FROM suppliers WHERE id/.test(sql)) return { rows: [{ id: 9, name: 'Alpha ESS', teamleader_company_id: null }] };
    if (/RETURNING/.test(sql)) return { rows: [{ id: 9 }] }; return { rows: [] }; } };
  const client = { call: async (ep) => {
    if (ep === 'companies.list') return { data: [{ id: 'c1', name: 'Alpha ESS Benelux BV' }] };
    if (ep === 'companies.info') return { data: { id: 'c1', name: 'Alpha ESS Benelux BV', website: 'www.alpha-ess.be', telephones: [{ type: 'phone', number: '011 22 33 44' }], emails: [{ type: 'primary', email: 'info@alpha-ess.be' }] } };
    if (ep === 'contacts.list') return { data: [{ first_name: 'Piet', last_name: 'Peeters' }] };
    return { data: [] };
  } };
  const app = express();
  app.use('/m', build({ pool, getClient: () => client, findIcon: async () => null }));
  const srv = http.createServer(app).listen(0);
  const base = `http://127.0.0.1:${srv.address().port}/m`;
  const r = await fetch(base + '/suppliers', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Alpha ESS' }) });
  assert.equal(r.status, 200);
  await new Promise((ok) => setTimeout(ok, 100));
  const upd = calls.find((c) => /teamleader_company_id = \$2/.test(c.sql));
  assert.ok(upd, 'aanvulling uitgevoerd');
  assert.deepEqual(upd.args.slice(0, 6), [9, 'c1', 'https://www.alpha-ess.be', '011 22 33 44', 'info@alpha-ess.be', 'Piet Peeters']);
  const lk = await fetch(base + '/suppliers/lookup?q=alpha').then((x) => x.json());
  assert.equal(lk.results[0].contactName, 'Piet Peeters');
  srv.close();
  console.log('MATERIALS TEAMLEADER OK');
})().catch((e) => { console.error(e); process.exit(1); });
