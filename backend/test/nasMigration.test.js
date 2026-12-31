const assert = require('assert');
const N = require('../src/documents/nasMigration');

const csv = '\uFEFF"FullName","Length","LastWriteTime"\r\n"W:\\PV","",""\r\n"W:\\PV\\Bjorn Van Riet","",""\r\n"W:\\PV\\Bjorn Van Riet\\Bjorn Van Riet.pdf","1200","1/1/2026"\r\n'
  + '"W:\\PV\\Lijst.xlsx","50",""\r\n"W:\\Afgewerkte projecten\\X\\a.pdf","9",""\r\n"W:\\Michelbeke\\plan, versie 2.pdf","10",""\r\n"W:\\Warmtepompen\\Peter Billiet\\sub\\foto.jpg","20",""\r\n';
const rows = N.parseCsv(csv);
assert.strictEqual(rows.length, 7);
assert.strictEqual(rows[5].FullName, 'W:\\Michelbeke\\plan, versie 2.pdf', 'komma binnen aanhalingstekens');
const f = N.customerFolders(rows, 'projecten');
assert.deepStrictEqual(f.map((x) => [x.path, x.category, x.files]).sort(), [['Michelbeke', null, 1], ['PV\\Bjorn Van Riet', 'PV', 1], ['Warmtepompen\\Peter Billiet', 'Warmtepompen', 1]]);

const projects = [
  { projectId: 'p1', customer: 'Bjorn Van Riet', title: 'Zonnepanelen 6 kWp' },
  { projectId: 'p2', customer: 'Bjorn Van Riet', title: 'Thuisbatterij AlphaESS' },
  { projectId: 'p3', customer: 'Familie Billiet Peter', title: 'Lucht/water warmtepomp' },
  { projectId: 'p4', customer: 'Jan De Smet', title: 'Laadpunt' },
  { projectId: 'p5', customer: 'Els De Smet', title: 'Laadpunt' },
];
let m = N.matchFolder({ name: 'Bjorn Van Riet', category: 'PV' }, projects);
assert.ok(m.auto); assert.strictEqual(m.best.projectId, 'p1', 'PV-map -> zonnepanelenproject');
m = N.matchFolder({ name: 'Bjorn Van Riet', category: 'Batterijen' }, projects);
assert.ok(m.auto); assert.strictEqual(m.best.projectId, 'p2');
m = N.matchFolder({ name: 'Peter Billiet', category: 'Warmtepompen' }, projects);
assert.ok(m.auto); assert.strictEqual(m.best.projectId, 'p3');
m = N.matchFolder({ name: 'De Smet', category: 'Laadpunten' }, projects);
assert.ok(!m.auto, 'twee kandidaten -> twijfel'); assert.ok(m.candidates.length >= 2);
m = N.matchFolder({ name: 'Onbekende Klant', category: 'PV' }, projects);
assert.ok(!m.auto); assert.strictEqual(m.candidates.length, 0);
m = N.matchFolder({ name: 'Bjorn Van Riet', category: null }, projects);
assert.ok(!m.auto, 'zonder categorie en twee projecten -> twijfel');

const subs = ['01 Offerte & bestelling', '02 Technisch & plannen', "03 Foto's", '04 Keuring & AREI', '05 Facturen', '06 Documentatie & handleidingen'];
const T = (n, c, fn) => N.sortTarget(n, { category: c, folderName: fn }, subs);
assert.strictEqual(T('Bjorn Van Riet - 3x230V.pdf', 'PV', 'Bjorn Van Riet'), '02 Technisch & plannen');
assert.strictEqual(T('Peter Billiet - Ecodan.pdf', 'Warmtepompen', 'Peter Billiet'), '02 Technisch & plannen');
assert.strictEqual(T('Peter Billiet offerte.pdf', 'Warmtepompen', 'Peter Billiet'), '01 Offerte & bestelling', 'offerte nooit in 02');
assert.strictEqual(T('Factuur 2026-001.pdf', 'PV', 'x'), '05 Facturen');
assert.strictEqual(T('luchtfoto.JPG', 'PV', 'x'), "03 Foto's");
assert.strictEqual(T('Opstelling.jpg', 'PV', 'x'), '02 Technisch & plannen');
assert.strictEqual(T('keuringsverslag.pdf', 'PV', 'x'), '04 Keuring & AREI');
assert.strictEqual(T('Brief.docx', 'PV', 'x'), null);
assert.strictEqual(T('Andere Klant.pdf', 'PV', 'Bjorn Van Riet'), null, 'PDF van een andere naam blijft in 00 Van NAS');
m = N.matchFolder({ name: 'BJORN VAN RIET', category: 'Totaalprojecten technieken' }, projects);
assert.ok(!m.auto); assert.strictEqual(m.customer, 'Bjorn Van Riet', 'klant zeker, project niet');
assert.strictEqual(N.matchFolder({ name: 'De Smet', category: 'Laadpunten' }, projects).customer, null, 'enkel een deel van de naam = twijfel');
assert.strictEqual(N.customerSubfolder({ name: 'Bjorn Van Riet - Garage', category: 'PV' }, 'Bjorn Van Riet'), 'NAS - PV - Bjorn Van Riet - Garage');
assert.strictEqual(N.targetOf({ decision: 'customer', target_customer: 'X', auto_project_id: 'p' }).customer, 'X');
assert.strictEqual(N.targetOf({ decision: 'skip', auto_customer: 'X' }), null);
console.log('nasMigration OK');

// plan + sorteren met een nep-SharePoint
(async () => {
  const items = new Map(); let seq = 0;
  const mk = (name, parent, isFolder = true) => { const id = `id${seq += 1}xx`; items.set(id, { id, name, parent, folder: isFolder ? {} : undefined, file: isFolder ? undefined : {} }); return items.get(id); };
  const root = mk('root', null);
  const child = (pid, name) => [...items.values()].find((i) => i.parent === pid && i.name === name);
  const mkOnce = (n, p) => child(p, n) || mk(n, p);
  const projFolder = mk('2026-01-01 Zonnepanelen', root.id);
  const subs = ['01 Offerte & bestelling', '02 Technisch & plannen', "03 Foto's", '04 Keuring & AREI', '05 Facturen', '06 Documentatie & handleidingen'];
  const graph = { request: async (method, url, body) => {
    let m = /items\/([^/?]+)\/children/.exec(url);
    if (method === 'GET' && m) return { value: [...items.values()].filter((i) => i.parent === m[1]) };
    if (method === 'GET' && /\/root\?/.test(url)) return { id: root.id };
    m = /items\/([^/?]+)$/.exec(url);
    if (method === 'PATCH' && m) { const it = items.get(m[1]); const n = body.name || it.name; if (child(body.parentReference.id, n)) throw new Error('nameAlreadyExists'); it.parent = body.parentReference.id; it.name = n; return {}; }
    throw new Error(`onverwacht ${method} ${url}`);
  } };
  const documents = {
    configured: true, graph,
    drive: async () => ({ driveId: 'd1' }),
    getSettings: async () => ({ subfolders: subs }),
    ensureProjectFolder: async () => projFolder,
    _rootFolder: async () => mkOnce('Klanten', root.id),
    _ensureChild: async (d, pid, name) => child(pid, name) || mk(name, pid),
  };
  const rows = [{ id: 1, source: 'projecten', path: 'PV\\Bjorn Van Riet', category: 'PV', name: 'Bjorn Van Riet', files: 3, bytes: 10, auto_project_id: 'p1', chosen_project_id: null, decision: null, copied_at: null, sorted_at: null }];
  const pool = { query: async (sql, p) => {
    if (/FROM nas_folders WHERE decision IS DISTINCT FROM 'skip' AND sorted_at IS NULL ORDER BY source/s.test(sql)) return { rows: rows.filter((r) => !r.sorted_at) };
    if (/copied_at IS NOT NULL AND sorted_at IS NULL ORDER BY id/.test(sql)) return { rows: rows.filter((r) => r.copied_at && !r.sorted_at) };
    if (/count\(\*\)/.test(sql)) return { rows: [{ n: rows.filter((r) => r.copied_at && !r.sorted_at).length }] };
    if (/UPDATE nas_folders SET copied_at/.test(sql)) { rows.forEach((r) => { if (p[0].includes(r.id)) r.copied_at = new Date(); }); return { rows: [] }; }
    if (/UPDATE nas_folders SET sorted_at/.test(sql)) { rows.find((r) => r.id === p[0]).sorted_at = new Date(); return { rows: [] }; }
    return { rows: [] };
  } };
  const svc = new N.NasMigrationService({ pool, documents });
  const plan = await svc.plan();
  assert.strictEqual(plan.jobs.length, 2);
  assert.strictEqual(plan.jobs[0].drive, 'W'); assert.strictEqual(plan.jobs[0].source, 'PV\\Bjorn Van Riet');
  assert.ok(plan.jobs[0].target.endsWith('00 Van NAS/Project'));
  assert.ok(plan.jobs[1].archive && plan.jobs[1].target === 'Archief NAS/Afgewerkte projecten');
  // script "kopieert" drie bestanden in 00 Van NAS/Project
  const inboxSub = items.get(plan.jobs[0].targetId);
  mk('luchtfoto.JPG', mkOnce("03 Foto's", projFolder.id).id, false); // staat er al: mag niet overschreven worden
  mk('Bjorn Van Riet.pdf', inboxSub.id, false); mk('luchtfoto.JPG', inboxSub.id, false);
  const nested = mk('oud', inboxSub.id); mk('notities.docx', nested.id, false);
  let r = await svc.sort();
  assert.strictEqual(r.folders, 0, 'niet sorteren voor de kopie klaar is');
  await svc.markCopied([1]);
  r = await svc.sort();
  assert.strictEqual(r.folders, 1); assert.strictEqual(r.moved, 2); assert.strictEqual(r.kept, 1); assert.strictEqual(r.left, 0);
  const where = (n) => items.get([...items.values()].find((i) => i.name === n).parent).name;
  assert.strictEqual(where('Bjorn Van Riet.pdf'), '02 Technisch & plannen');
  assert.strictEqual(where('luchtfoto.JPG'), "03 Foto's");
  assert.strictEqual(where('luchtfoto (NAS).JPG'), "03 Foto's", 'naamconflict: NAS-versie ernaast');
  assert.strictEqual(where('notities.docx'), 'oud');
  // klaar = niet opnieuw in het plan; klant zeker maar project niet = map onder de klant
  rows.length = 0; rows.push({ id: 2, source: 'projecten', path: 'Batterijen\\Els De Smet', category: 'Batterijen', name: 'Els De Smet', files: 1, bytes: 1, auto_customer: 'Els De Smet', auto_project_id: null, chosen_project_id: null, decision: null });
  const p2 = await svc.plan({ includeArchive: false });
  assert.deepStrictEqual(p2.jobs.map((j) => j.target), ['Els De Smet/NAS - Batterijen']);
  assert.strictEqual(items.get(items.get(p2.jobs[0].targetId).parent).name, 'Els De Smet');
  console.log('nas plan+sorteren OK');
})().catch((e) => { console.error(e); process.exit(1); });
{
  // klantmap onder Batterijen, maar het (afgewerkte) project is zonnepanelen -> voorstel, geen automatische koppeling
  const m = N.matchFolder({ name: 'Anke Verleysen', category: 'Batterijen' }, [{ projectId: 'a1', customer: 'Anke Verleysen', title: 'Zonnepanelen', closed: true }]);
  assert.ok(!m.auto); assert.strictEqual(m.candidates[0].projectId, 'a1'); assert.ok(m.candidates[0].closed);
  // lopend project gaat voor op een afgewerkt project van hetzelfde type
  const m2 = N.matchFolder({ name: 'Anke Verleysen', category: 'PV' }, [{ projectId: 'old', customer: 'Anke Verleysen', title: 'Zonnepanelen', closed: true }, { projectId: 'new', customer: 'Anke Verleysen', title: 'Zonnepanelen uitbreiding' }]);
  assert.strictEqual(m2.best.projectId, 'new'); assert.ok(!m2.auto, 'twee zonnepanelenprojecten -> twijfel');
  console.log('afgewerkte projecten OK');
}
