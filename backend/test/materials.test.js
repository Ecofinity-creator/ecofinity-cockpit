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
