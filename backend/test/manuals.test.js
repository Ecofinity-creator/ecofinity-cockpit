const assert = require('assert');
const express = require('express');
const http = require('http');
const { DocumentService, MANUAL_DEFAULTS } = require('../src/documents/documentService');
const buildRouter = require('../src/api/documentRoutes');

(async () => {
  // eigen instellingen-sleutel + hoofdmap
  const queries = [];
  const pool = { query: async (sql, args) => { queries.push(args); return { rows: [] }; } };
  const m = new DocumentService({ graph: null, pool, siteUrl: '', settingsKey: 'manuals', defaults: MANUAL_DEFAULTS, minEditDepth: 1 });
  const st = await m.getSettings();
  assert.equal(st.root, 'Handleidingen'); assert.deepEqual(st.restricted, []);
  assert.equal(queries[0][0], 'manuals');

  // QR-route
  const docs = { _checkedItem: async (id) => ({ item: { id, name: 'Altherma 3' } }) };
  const app = express();
  app.use('/m', buildRouter({ documents: docs, projects: false, allowedOrigins: ['https://ecofinity-creator.github.io'], qrcode: require('qrcode') }));
  const srv = http.createServer(app).listen(0);
  const port = srv.address().port;
  const get = (p) => fetch(`http://127.0.0.1:${port}${p}`).then(async (r) => ({ status: r.status, body: await r.json() }));
  const ok = await get('/m/items/ABCDEF123/qr?base=' + encodeURIComponent('https://ecofinity-creator.github.io/ecofinity-cockpit/frontend/ecofinity-cockpit.html'));
  assert.equal(ok.status, 200);
  assert.match(ok.body.svg, /^<svg/);
  assert.equal(ok.body.link, 'https://ecofinity-creator.github.io/ecofinity-cockpit/frontend/ecofinity-cockpit.html#handleiding=ABCDEF123');
  const bad = await get('/m/items/ABCDEF123/qr?base=' + encodeURIComponent('https://evil.example/x'));
  assert.equal(bad.status, 400);
  const proj = await fetch(`http://127.0.0.1:${port}/m/project/123/folder`, { method: 'POST' });
  assert.equal(proj.status, 404);
  srv.close();
  console.log('MANUALS OK');
})().catch((e) => { console.error(e); process.exit(1); });
