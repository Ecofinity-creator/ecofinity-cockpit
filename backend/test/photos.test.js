const assert = require('assert');
const express = require('express');
const { PhotoService } = require('../src/photos/photoService');
const buildRouter = require('../src/api/photoRoutes');

const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 1)]);

/** Nagebootste Graph/SharePoint: mappen + bestanden in het geheugen. */
function fakeGraph() {
  const items = { root: { id: 'root', children: {} } }; let n = 0; const calls = [];
  const g = {
    configured: true, calls, items,
    token: async () => 'tok',
    request: async (method, path, body) => {
      calls.push([method, path]);
      if (path.endsWith('/root?$select=id')) return { id: 'root' };
      let m = /items\/([^/?]+)\/children$/.exec(path);
      if (method === 'POST' && m) {
        const parent = items[m[1]];
        if (parent.children[body.name]) throw Object.assign(new Error('bestaat'), { status: 409 });
        const id = `f${++n}xxxxx`; items[id] = { id, name: body.name, children: {} }; parent.children[body.name] = id; return items[id];
      }
      m = /items\/([^/?:]+):\/([^?]+)\?\$select/.exec(path);
      if (method === 'GET' && m) { const id = items[m[1]].children[decodeURIComponent(m[2])]; if (!id) throw Object.assign(new Error('nf'), { status: 404 }); return items[id]; }
      m = /items\/([^/?:]+):\/([^:]+):\/content/.exec(path);
      if (method === 'PUT' && m) { const id = `p${++n}xxxxx`; items[id] = { id, name: decodeURIComponent(m[2]), data: body }; return { id, name: items[id].name, webUrl: `https://sp/${id}` }; }
      m = /items\/([^/?]+)\?\$select=id$/.exec(path);
      if (method === 'GET' && m) { if (!items[m[1]]) throw Object.assign(new Error('nf'), { status: 404 }); return { id: m[1] }; }
      m = /items\/([^/?]+)$/.exec(path);
      if (method === 'DELETE' && m) { delete items[m[1]]; return null; }
      throw new Error(`onverwacht: ${method} ${path}`);
    },
    fetch: async (url) => ({ ok: true, status: 200, headers: { get: () => 'image/jpeg' }, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer, url }),
  };
  return g;
}

(async () => {
  assert.equal(PhotoService.detectType(JPG).ext, 'jpg');
  assert.equal(PhotoService.detectType(Buffer.from('<html>hallo wereld</html>')), null);

  // In-memory pool met precies de queries die de service gebruikt
  const db = { repairs: [{ id: 1, ref: 'HST-2026-0001', brand: 'Hilti', model: 'TE 30' }], loans: [], photos: [], folders: [], events: [] };
  const pool = { query: async (sql, p) => {
    if (/FROM repairs WHERE id/.test(sql)) return { rows: db.repairs.filter((r) => r.id === p[0]) };
    if (/FROM loans WHERE id/.test(sql)) return { rows: db.loans.filter((r) => r.id === p[0]) };
    if (/SELECT folder_id FROM photo_folders/.test(sql)) return { rows: db.folders.filter((f) => f.kind === p[0] && f.entity_id === p[1]) };
    if (/INSERT INTO photo_folders/.test(sql)) { db.folders.push({ kind: p[0], entity_id: p[1], folder_id: p[2] }); return { rows: [] }; }
    if (/INSERT INTO photos/.test(sql)) { const row = { id: db.photos.length + 1, kind: p[0], entity_id: p[1], drive_item_id: p[2], name: p[3], size: p[4], caption: p[6], created_by: p[7], created_at: new Date() }; db.photos.push(row); return { rows: [row] }; }
    if (/FROM photos WHERE kind = \$1 AND entity_id/.test(sql)) return { rows: db.photos.filter((x) => x.kind === p[0] && x.entity_id === p[1]) };
    if (/FROM photos WHERE kind = \$1 GROUP BY/.test(sql)) return { rows: [{ entity_id: 1, n: db.photos.length }] };
    if (/SELECT \* FROM photos WHERE id/.test(sql)) return { rows: db.photos.filter((x) => x.id === p[0]) };
    if (/DELETE FROM photos/.test(sql)) { db.photos = db.photos.filter((x) => x.id !== p[0]); return { rows: [] }; }
    if (/INSERT INTO repair_events/.test(sql)) { db.events.push(p[1]); return { rows: [] }; }
    throw new Error(`onverwachte query: ${sql}`);
  } };
  const graph = fakeGraph();
  const documents = { configured: true, drive: async () => ({ driveId: 'd1' }), _ensureChild: async (driveId, parentId, name) => {
    try { return await graph.request('POST', `/drives/${driveId}/items/${parentId}/children`, { name, folder: {} }); } catch (e) {
      return graph.request('GET', `/drives/${driveId}/items/${parentId}:/${encodeURIComponent(name)}?$select=id`);
    } } };
  const svc = new PhotoService({ pool, graph, documents });

  const app = express();
  app.use((req, res, next) => { req.user = { name: req.get('x-user') || 'Jonas', role: req.get('x-role') || 'user' }; next(); });
  app.use('/f', buildRouter({ photos: svc, allowedOrigins: ['https://ok.test'] }));
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}/f`;
  const call = (path, { body, type = 'image/jpeg', headers = {}, method } = {}) => fetch(base + path, { method: method || (body ? 'POST' : 'GET'), headers: { ...(body ? { 'Content-Type': type } : {}), ...headers }, body })
    .then(async (r) => ({ s: r.status, t: r.headers.get('content-type'), b: (r.headers.get('content-type') || '').includes('json') ? await r.json() : await r.arrayBuffer() }));
  try {
    let r = await call('/herstelling/1?caption=voor%20verzending', { body: JPG });
    assert.equal(r.s, 200, JSON.stringify(r.b)); assert.equal(r.b.caption, 'voor verzending'); assert.equal(r.b.created_by, 'Jonas');
    const root = graph.items.root.children.Werkplaats; const sub = graph.items[root].children.Herstellingen;
    assert.ok(graph.items[sub].children['HST-2026-0001 Hilti TE 30'], 'map per herstelling');
    r = await call('/herstelling/1', { body: JPG }); assert.equal(r.s, 200);
    assert.equal(db.folders.length, 1, 'map wordt hergebruikt');
    assert.deepEqual(db.events, ['foto toegevoegd', 'foto toegevoegd']);
    r = await call('/herstelling/1'); assert.equal(r.b.length, 2);
    r = await call('/herstelling/counts'); assert.deepEqual(r.b, { 1: 2 });
    r = await call('/herstelling/1', { body: Buffer.from('<script>alert(1)</script> nep'), type: 'image/jpeg' }); assert.equal(r.s, 400, 'geen foto');
    r = await call('/herstelling/1', { body: Buffer.concat([JPG, Buffer.alloc(4.5 * 1024 * 1024)]) }); assert.equal(r.s, 413);
    r = await call('/herstelling/99', { body: JPG }); assert.equal(r.s, 404);
    r = await call('/garage/1', { body: JPG }); assert.equal(r.s, 400);
    r = await call('/herstelling/1', { body: JPG, headers: { Origin: 'https://evil.test' } }); assert.equal(r.s, 403);
    r = await call('/foto/1?size=large'); assert.equal(r.s, 200); assert.equal(r.t, 'image/jpeg');
    r = await call('/foto/1/delete', { method: 'POST', body: 'x', type: 'text/plain', headers: { 'x-user': 'Pieter' } }); assert.equal(r.s, 403, 'andermans foto');
    r = await call('/foto/1/delete', { method: 'POST', body: 'x', type: 'text/plain' }); assert.equal(r.s, 200, 'eigen foto');
    r = await call('/foto/2/delete', { method: 'POST', body: 'x', type: 'text/plain', headers: { 'x-user': 'Steven', 'x-role': 'admin' } }); assert.equal(r.s, 200, 'beheerder');
    assert.equal(db.photos.length, 0);
    console.log('PHOTOS TESTS OK');
  } finally { srv.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
