const assert = require('assert');
const { DocumentService, safeName, parseSiteUrl } = require('../src/documents/documentService');

assert.equal(safeName('Familie "De Smet": W/P?'), 'Familie -De Smet-- W-P-');
assert.equal(safeName('  naam.  '), 'naam');
assert.deepEqual(parseSiteUrl('https://ecofinity.sharepoint.com/sites/Dossiers'), { hostname: 'ecofinity.sharepoint.com', path: '/sites/Dossiers' });
assert.equal(parseSiteUrl('http://evil.com/sites/x'), null);

// nep-SharePoint: mappen in een boom
function fakeGraph() {
  const items = new Map(); let n = 0;
  const DRIVE = 'drv1';
  const mk = (name, parent, folder = true) => {
    const id = `item${++n}xx`; const parentPath = parent ? (parent.id === 'rootid' ? `/drives/${DRIVE}/root:` : `${parent.parentReference.path}/${parent.name}`) : null;
    const it = { id, name, folder: folder ? { childCount: 1 } : undefined, file: folder ? undefined : { mimeType: 'application/pdf' }, parentReference: parentPath ? { path: parentPath, id: parent.id } : undefined, webUrl: `https://sp/${name}` };
    items.set(id, it); return it;
  };
  items.set('rootid', { id: 'rootid', name: 'root', folder: {} });
  const children = (pid) => [...items.values()].filter((i) => i.parentReference && i.parentReference.id === pid);
  const calls = [];
  const g = { configured: true, calls, items, downloadUrl: async (d, i, it) => it['@microsoft.graph.downloadUrl'], readFile: async () => Buffer.from('inhoud'),
    fetch: async () => ({ ok: true, status: 201, json: async () => ({ id: 'big', name: 'groot.pdf', file: {} }) }),
    request: async (method, path, body) => {
      calls.push([method, path]);
      if (path.startsWith('/sites/ecofinity.sharepoint.com:')) return { id: 'site1', displayName: 'Dossiers' };
      if (path.startsWith('/sites/site1/drive')) return { id: DRIVE, webUrl: 'https://sp/lib' };
      if (path.startsWith(`/drives/${DRIVE}/root?`)) return { id: 'rootid' };
      let m = /^\/drives\/drv1\/items\/([^/?:]+)\/children$/.exec(path);
      if (m && method === 'POST') {
        const parent = items.get(m[1]);
        const exist = children(m[1]).find((c) => c.name === body.name);
        if (exist && body['@microsoft.graph.conflictBehavior'] === 'fail') throw Object.assign(new Error('bestaat'), { status: 409 });
        return mk(exist ? `${body.name} 1` : body.name, parent);
      }
      m = /^\/drives\/drv1\/items\/([^/?:]+):\/([^?]+)\?/.exec(path);
      if (m && method === 'GET') { const c = children(m[1]).find((x) => x.name === decodeURIComponent(m[2])); if (!c) throw Object.assign(new Error('nf'), { status: 404 }); return c; }
      m = /^\/drives\/drv1\/items\/([^/?:]+)\/children\?/.exec(path);
      if (m) return { value: children(m[1]) };
      m = /^\/drives\/drv1\/items\/([^/?:]+):\/([^:]+):\/content/.exec(path);
      if (m) return mk(decodeURIComponent(m[2]), items.get(m[1]), false);
      m = /^\/drives\/drv1\/items\/([^/?:]+)\?/.exec(path);
      if (m && method === 'GET') { const it = items.get(m[1]); if (!it) throw Object.assign(new Error('nf'), { status: 404 }); return { ...it, '@microsoft.graph.downloadUrl': 'https://dl/' + it.id }; }
      m = /^\/drives\/drv1\/items\/([^/?:]+)$/.exec(path);
      if (m && method === 'DELETE') { items.delete(m[1]); return null; }
      if (m && method === 'PATCH') { const it = items.get(m[1]); it.name = body.name; return it; }
      m = /^\/drives\/drv1\/root:\/(.+)\?/.exec(path);
      if (m) {
        const segs = m[1].split('/').map(decodeURIComponent); let cur = items.get('rootid');
        for (const s of segs) cur = children(cur.id).find((c) => c.name === s);
        return cur;
      }
      throw new Error('onbekend ' + method + ' ' + path);
    } };
  return g;
}

(async () => {
  const graph = fakeGraph();
  const db = { settings: null, folders: [] };
  const pool = { query: async (sql, p) => {
    if (/FROM settings/.test(sql)) return { rows: db.settings ? [{ value: db.settings }] : [] };
    if (/INSERT INTO settings/.test(sql)) { db.settings = JSON.parse(p[1]); return { rows: [] }; }
    if (/SELECT \* FROM document_folders/.test(sql)) return { rows: db.folders.filter((f) => f.project_id === p[0]) };
    if (/INSERT INTO document_folders/.test(sql)) { db.folders = db.folders.filter((f) => f.project_id !== p[0]); db.folders.push({ project_id: p[0], folder_id: p[1] }); return { rows: [] }; }
    if (/FROM projects p JOIN deals d/.test(sql)) return { rows: [{ project_id: p[0], project_title: 'Lucht-water warmtepomp', customer: 'Familie De Smet', deal_closed_at: '2026-11-28' }] };
    if (/LEFT JOIN document_folders/.test(sql)) return { rows: [{ project_id: 'P1' }] };
    return { rows: [] };
  } };
  const docs = new DocumentService({ graph, pool, siteUrl: 'https://ecofinity.sharepoint.com/sites/Dossiers' });
  assert.equal(docs.configured, true);
  const folder = await docs.ensureProjectFolder('P1');
  assert.equal(folder.name, '2026-11-28 Lucht-water warmtepomp');
  const admin = { role: 'admin' }; const user = { role: 'user' };
  let l = await docs.list(folder.id, admin);
  assert.deepEqual(l.items.map((i) => i.name), ['Keuring & AREI', 'Technisch & plannen']); assert.equal(l.shared.length, 4); assert.equal(l.shared[2].name, "03 Foto's"); assert.deepEqual(l.path, ['Familie De Smet', '2026-11-28 Lucht-water warmtepomp']);
  await docs._ensureChild('drv1', folder.id, '05 Facturen'); // afgeschermde map
  l = await docs.list(folder.id, user);
  assert.equal(l.items.length, 2, 'afgeschermde map verborgen'); assert.ok(!l.items.some((i) => i.name === '05 Facturen'));
  const fact = [...graph.items.values()].find((i) => i.name === '05 Facturen');
  await assert.rejects(docs.list(fact.id, user), /Geen toegang/);
  assert.equal((await docs.list(fact.id, admin)).items.length, 0);
  // tweede keer: zelfde map, geen nieuwe
  const again = await docs.ensureProjectFolder('P1'); assert.equal(again.id, folder.id);
  // upload, hernoemen, verwijderen
  const foto = [...graph.items.values()].find((i) => i.name === "03 Foto's");
  const up = await docs.upload(foto.id, 'dak:voorkant.jpg', Buffer.from('x'), user);
  assert.equal(up.name, 'dak-voorkant.jpg');
  const ren = await docs.rename(up.id, 'dak.jpg', user); assert.equal(ren.name, 'dak.jpg');
  await assert.rejects(docs.rename(folder.id, 'x', admin), /SharePoint zelf/);
  await assert.rejects(docs.remove(folder.id, admin), /niet vanuit de cockpit/);
  assert.equal((await docs.downloadUrl(up.id, user)).url, 'https://dl/' + up.id);
  // Microsoft laat de downloadlink soms weg: dan via de doorverwijzing van /content
  const { GraphClient } = require('../src/m365/graphClient');
  const seen = []; const gc = new GraphClient({ tenantId: 't', clientId: 'c', clientSecret: 's', fetchImpl: async (u, o) => { if (/oauth2/.test(u)) return { ok: true, json: async () => ({ access_token: 'tok', expires_in: 3600 }) };
    seen.push([u, o.redirect]); return o.redirect === 'manual' ? { status: 302, headers: new Headers({ location: 'https://tijdelijk/x' }) } : { ok: true, status: 200, arrayBuffer: async () => Buffer.from('pdf') }; } });
  assert.equal(await gc.downloadUrl('d', 'i', { '@microsoft.graph.downloadUrl': 'https://dl' }), 'https://dl'); assert.equal(seen.length, 0);
  assert.equal(await gc.downloadUrl('d', 'i', {}), 'https://tijdelijk/x'); assert.equal(String(await gc.readFile('d', 'i')), 'pdf');
  assert.ok(seen.every(([u]) => u === 'https://graph.microsoft.com/v1.0/drives/d/items/i/content'));
  gc.fetch = async () => ({ status: 404, ok: false, headers: new Headers() }); await assert.rejects(gc.downloadUrl('d', 'i'), /geen downloadlink/); await assert.rejects(gc.readFile('d', 'i'), /fout 404/);
  assert.equal(String(await docs.readFile(up.id, user)), 'inhoud');
  await docs.remove(up.id, user);
  // zoeken: klant op naam, overige woorden filteren de bestanden; financiële map verborgen
  const keur = [...graph.items.values()].find((i) => i.name === 'Keuring & AREI');
  const kv = await docs.upload(keur.id, 'Keuringsverslag 2026-12-01.pdf', Buffer.from('x'), admin); const fa = await docs.upload(fact.id, 'Factuur 12.pdf', Buffer.from('x'), admin);
  const names = (x) => x.items.map((i) => i.name);
  assert.deepEqual(names(await docs.search('desmet', admin)), []); assert.deepEqual(names(await docs.search('smet', admin)).sort(), ['Factuur 12.pdf', 'Familie De Smet', 'Keuringsverslag 2026-12-01.pdf']);
  assert.ok(!names(await docs.search('smet', user)).includes('Factuur 12.pdf')); assert.deepEqual(names(await docs.search('keuringsverslag Sm\u00e9t', user)), ['Familie De Smet', 'Keuringsverslag 2026-12-01.pdf']);
  const only = await docs.search('de smet', user, { only: /keuring/i }); assert.deepEqual(names(only), ['Keuringsverslag 2026-12-01.pdf']); assert.equal(only.items[0].path, 'Familie De Smet / 2026-11-28 Lucht-water warmtepomp / Keuring & AREI');
  const man = new DocumentService({ graph, pool, siteUrl: 'https://ecofinity.sharepoint.com/sites/Dossiers', settingsKey: 'manuals' }); assert.deepEqual(names(await man.search('smet keuringsverslag', user)), ['Keuringsverslag 2026-12-01.pdf']);
  // zoeken binnen de geopende map: mappen en bestanden, alle submappen, afgeschermde map verborgen
  const klant = [...graph.items.values()].find((i) => i.name === 'Familie De Smet');
  let si = await docs.searchIn(klant.id, 'keuring', user);
  assert.deepEqual(names(si), ['Keuring & AREI', 'Keuringsverslag 2026-12-01.pdf']); assert.equal(si.items[1].path, '2026-11-28 Lucht-water warmtepomp / Keuring & AREI');
  assert.deepEqual(names(await docs.searchIn(klant.id, 'factu', admin)), ['05 Facturen', 'Factuur 12.pdf']);
  const before = graph.calls.length; assert.deepEqual(names(await docs.searchIn(klant.id, 'factu', user)), [], 'financiële map en inhoud verborgen');
  assert.ok(graph.calls.slice(before).every(([, p]) => !p.includes('/children')), 'boom onthouden tijdens het typen');
  assert.deepEqual(names(await docs.searchIn(klant.id, 'warmtepomp verslag', admin)), ['Keuringsverslag 2026-12-01.pdf'], 'woorden uit map en naam samen');
  await assert.rejects(docs.searchIn(fact.id, 'fac', user), /Geen toegang/);
  await docs.remove(kv.id, admin); assert.ok(!names(await docs.searchIn(klant.id, 'verslag', admin)).length, 'na verwijderen meteen weg');
  docs._walks = null; assert.equal((await docs.searchIn(klant.id, 'keuring', admin, { maxFolders: 1 })).truncated, true);
  docs._walks = null; await docs.remove(fa.id, admin);
  // groot bestand -> uploadsessie
  graph.request = ((orig) => async (m, p, b, o) => (p.includes('createUploadSession') ? { uploadUrl: 'https://upload/x' } : orig(m, p, b, o)))(graph.request);
  const big = await docs.upload(foto.id, 'groot.pdf', Buffer.alloc(5 * 1024 * 1024), admin);
  assert.equal(big.name, 'groot.pdf');
  // buiten de hoofdmap -> geweigerd
  const outside = [...graph.items.values()].find((i) => i.name === 'Klanten');
  const other = { id: 'zzzzz9', name: 'Geheim', folder: {}, parentReference: { path: '/drives/drv1/root:', id: 'rootid' } };
  graph.items.set(other.id, other);
  await assert.rejects(docs.list(other.id, admin), /buiten de documentenmap/);
  assert.ok(outside);
  // breadcrumb
  const crumbs = await docs.breadcrumb(foto.id, admin);
  assert.deepEqual(crumbs.map((c) => c.name), ['Klanten', 'Familie De Smet', "03 Foto's"]);
  // instellingen
  const st = await docs.saveSettings({ subfolders: 'Offerte\nFoto\'s\n', restricted: ['Facturen'] });
  assert.deepEqual(st.subfolders, ['Offerte', "Foto's"]);
  // niet ingesteld
  const off = new DocumentService({ graph: { configured: false }, pool, siteUrl: '' });
  assert.equal((await off.check()).ok, false);
  console.log('DOCUMENTS TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });
