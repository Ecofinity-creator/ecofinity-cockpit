const assert = require('assert');
const N = require('../src/documents/nasMigration');

const csv = '\uFEFF"FullName","Length","LastWriteTime"\r\n"W:\\PV","",""\r\n"W:\\PV\\Bjorn Van Riet","",""\r\n"W:\\PV\\Bjorn Van Riet\\Bjorn Van Riet.pdf","1200","1/1/2026"\r\n'
  + '"W:\\PV\\Lijst.xlsx","50",""\r\n"W:\\Afgewerkte projecten\\X\\a.pdf","9",""\r\n"W:\\Michelbeke\\plan, versie 2.pdf","10",""\r\n"W:\\Warmtepompen\\Peter Billiet\\sub\\foto.jpg","20",""\r\n';
const rows = N.parseCsv(csv);
assert.strictEqual(rows.length, 7);
assert.strictEqual(rows[5].FullName, 'W:\\Michelbeke\\plan, versie 2.pdf', 'komma binnen aanhalingstekens');
const f = N.customerFolders(rows, 'projecten');
assert.deepStrictEqual(f.map((x) => [x.path, x.category, x.files]).sort(), [['Afgewerkte projecten\\X', null, 1], ['Michelbeke', null, 1], ['PV\\Bjorn Van Riet', 'PV', 1], ['Warmtepompen\\Peter Billiet', 'Warmtepompen', 1]]);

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
// namen: afkortingen van de NAS weg, leesbare mapnaam (Steven 31/12/2026)
assert.deepStrictEqual(N.splitName('Herst - WP - Johan Van den Dooren'), { kinds: ['Herstelling', 'Warmtepomp'], name: 'Johan Van den Dooren', tail: null });
const sf = (name, category, customer, finished = false) => N.customerSubfolder({ name, category, finished }, customer);
assert.strictEqual(sf('PV - Alain Blommaert', 'PV', 'ALAIN BLOMMAERT', true), 'Zonnepanelen (afgewerkt)');
assert.strictEqual(sf('WP - Els Jacobs', 'Warmtepompen', 'Els Jacobs', true), 'Warmtepomp (afgewerkt)');
assert.strictEqual(sf('Sofie Vanooteghem - Garage', 'PV', 'Sofie Vanooteghem'), 'Zonnepanelen - Garage');
assert.strictEqual(sf('Tracker Marc Seys', null, 'Marc SEYS', true), 'Zonnepanelen tracker (afgewerkt)');
assert.strictEqual(sf('Dirk Podevijn', 'Laadpunten', 'Dirk en Geertrui Podevijn - Dernau'), 'Laadpunt');
assert.strictEqual(sf('Beekstraat - Lierde', 'Totaalprojecten technieken', 'Arne De Guchteneire'), 'Totaalproject technieken - Beekstraat - Lierde', 'andere naam blijft herkenbaar');
assert.strictEqual(sf('25 jaar Huize Roborst', null, 'Huize Roborst', true), '25 jaar Huize Roborst (afgewerkt)');
assert.strictEqual(sf('Huize Roborst', null, 'Huize Roborst', true), 'Algemeen (afgewerkt)');
assert.strictEqual(sf('Tides - VDB Ninove', null, 'Tides', true), 'VDB Ninove (afgewerkt)');
assert.strictEqual(sf('BV Brelmo (Stijn Loosveld)', 'Laadpunten', 'Stijn Loosveld'), 'Laadpunt');
const idx = N.customerIndex(['Bruno Devleeschouwer', 'Frank Maes', 'Dirk en Geertrui Podevijn - Dernau', 'DAVID TAS', 'David Tas', 'Jan Peeters', 'Jan en An Peeters - Smets', 'Stijn De Meyer', 'Karel en Ria Claus - Dewit', 'Karel en Els Claus - Baert']);
assert.strictEqual(N.resolveCustomer('Bruno De Vleeschauwer', idx), 'Bruno Devleeschouwer');
assert.strictEqual(N.resolveCustomer('Frank Raes', idx), null, 'andere klant, geen tikfout');
assert.strictEqual(N.resolveCustomer('Dirk Podevijn', idx), 'Dirk en Geertrui Podevijn - Dernau');
assert.strictEqual(N.resolveCustomer('David Tas', idx), 'DAVID TAS', 'dubbel in Teamleader = één klantmap');
assert.strictEqual(N.resolveCustomer('Jan Peeters', idx), 'Jan Peeters');
assert.strictEqual(N.resolveCustomer('Karel Claus', idx), false, 'twee mogelijk = zelf kiezen');
assert.strictEqual(N.isoDay('15/12/2026 20:37:09'), '2026-12-15'); assert.strictEqual(N.isoDay('12/15/2026 8:37:09 PM'), '2026-12-15');
// archief
const af = N.customerFolders([
  { FullName: 'W:\\Afgewerkte projecten\\PV\\PV - Bjorn Van Riet', Length: '1' }, { FullName: 'W:\\Afgewerkte projecten\\PV\\PV - Bjorn Van Riet\\a.pdf', Length: '10', LastWriteTime: '01/02/2015 10:00:00' },
  { FullName: 'W:\\Afgewerkte projecten\\PV\\PV - Oude Klant\\a.pdf', Length: '10', LastWriteTime: '01/02/2015 10:00:00' }, { FullName: 'W:\\Afgewerkte projecten\\Zonneboilers\\ZB - Klant Oude\\b.pdf', Length: '10', LastWriteTime: '' },
  { FullName: 'W:\\Afgewerkte projecten\\PV\\PV - Leeg', Length: '1' }, { FullName: 'W:\\Afgewerkte projecten\\CASA\\x.pdf', Length: '5', LastWriteTime: '' }], 'projecten');
assert.strictEqual(af.length, 4, 'lege archiefmap telt niet mee'); assert.ok(af.every((f) => f.finished)); assert.strictEqual(af[0].path, 'Afgewerkte projecten\\PV\\PV - Bjorn Van Riet');
let ma = N.matchAll(af, projects.map((p) => ({ ...p, orderedAt: '2026-01-01' })));
assert.deepStrictEqual(ma.map((x) => [x.projectId, x.customer, x.isNew]), [[null, 'Bjorn Van Riet', false], [null, 'Oude Klant', true], [null, 'Oude Klant', true], [null, null, false]], 'werk van 2015 hoort niet bij een bestelling van 2026');
ma = N.matchAll([{ ...af[0], lastAt: '2026-03-01' }], projects.map((p) => ({ ...p, orderedAt: '2026-01-01' }))); assert.strictEqual(ma[0].projectId, 'p1');
const epc = N.customerFolders(['Filip Gevaert', 'Boekelbaan 135, Zwalm', 'Weistraat Zingem'].map((n) => ({ FullName: `W:\\Afgewerkte projecten\\EPC Type A\\${n}\\a.pdf`, Length: '1', LastWriteTime: '' })), 'projecten');
ma = N.matchAll(epc, projects);
assert.deepStrictEqual(ma.map((x, i) => `${x.customer}/${N.customerSubfolder(epc[i], x.customer)}`), ['Filip Gevaert/EPC Type A (afgewerkt)', '_EPC op adres/EPC Type A - Boekelbaan 135, Zwalm (afgewerkt)', '_EPC op adres/EPC Type A - Weistraat Zingem (afgewerkt)']);
assert.strictEqual(N.targetOf({ decision: 'customer', target_customer: 'X', auto_project_id: 'p' }).customer, 'X');
assert.strictEqual(N.targetOf({ decision: 'skip', auto_customer: 'X' }), null);
console.log('nasMigration OK');

assert.deepStrictEqual(['BAT - Jan Peeters PDF.pdf', 'BATT-De Ijsboetiek PDF.pdf', '24227 - S001A - Fundering_opmerkingen.pdf', 'kelder gelijkvloers.jpg', 'bijlagen.zip'].map((n) => (T(n, null, 'X') || '').slice(0, 2)), ['02', '02', '02', '03', '']);
const FT = (n) => (N.sortFolderTarget(n, subs) || '').slice(0, 2);
assert.deepStrictEqual(["Foto's", 'Foto\u2019s werf', 'fotos', 'Plannen', '02 Plannen', 'Keuringsverslagen', 'Facturen', 'Offertes', 'Handleidingen'].map(FT), ['03', '03', '03', '02', '02', '04', '05', '01', '06']);
assert.deepStrictEqual(['Gemeentehuis', 'PV - Eric De Koekelaere', 'Nakijken Elektriciteit 2026', 'Planet Fitness', 'Tides - Lemey', 'LOG', 'Fotografie Jan', '2026', 'en'].map(FT), ['', '', '', '', '', '', '', '', ''], 'eigen indeling blijft samen');
assert.deepStrictEqual(['Elektriciteit', 'Sanitair', 'Verwarming - Koeling', 'PV', 'Audio-Video', '03 Vloerverwarming', 'Centrale verwarming', 'HVAC & Sanitair', 'LL WP'].map(FT), Array(9).fill('02'));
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
  const base = { source: 'projecten', files: 1, bytes: 1, auto_project_id: null, chosen_project_id: null, auto_customer: null, target_customer: null, target_name: null, decision: null, copied_at: null, sorted_at: null, finished: false };
  const rows = [{ ...base, id: 1, path: 'PV\\Bjorn Van Riet', category: 'PV', name: 'Bjorn Van Riet', auto_project_id: 'p1' },
    { ...base, id: 2, path: 'Afgewerkte projecten\\Batterijen\\Batterij - Els De Smet', category: 'Batterijen', name: 'Batterij - Els De Smet', auto_customer: 'Els De Smet', finished: true },
    { ...base, id: 3, path: 'Afgewerkte projecten\\Batterijen\\Els De Smet', category: 'Batterijen', name: 'Els De Smet', auto_customer: 'Els De Smet', finished: true },
    { ...base, id: 4, path: 'Klus', category: null, name: 'Klus' }];
  const pool = { query: async (sql, p) => {
    if (/^SELECT \* FROM nas_folders ORDER BY/.test(sql)) return { rows: rows.map((r) => ({ ...r })) };
    if (/FROM document_folders/.test(sql)) return { rows: [{ project_id: 'p1', folder_id: projFolder.id }] };
    if (/FROM projects p JOIN deals/.test(sql)) return { rows: [{ project_id: 'p1', project_title: 'Zonnepanelen', customer: 'Bjorn Van Riet', closed: false }] };
    if (/SET target_name/.test(sql)) { p[0].forEach((id, i) => { rows.find((r) => r.id === id).target_name = p[1][i]; }); return { rows: [] }; }
    if (/SET copied_at/.test(sql)) { rows.forEach((r) => { if (p[0].includes(r.id)) r.copied_at = new Date(); }); return { rows: [] }; }
    if (/SET sorted_at/.test(sql)) { Object.assign(rows.find((r) => r.id === p[0]), { sorted_at: new Date(), sort_result: JSON.parse(p[1]) }); return { rows: [] }; }
    throw new Error(`onverwachte query ${sql}`);
  } };
  const svc = new N.NasMigrationService({ pool, documents });
  const plan = await svc.plan();
  assert.deepStrictEqual(plan.jobs.map((j) => [j.id, j.sub.join('/'), j.archive]), [[1, '00 Van NAS/Project', false],
    [2, 'Els De Smet/Thuisbatterij (afgewerkt)/00 Van NAS/Project', true], [3, 'Els De Smet/Thuisbatterij 2 (afgewerkt)/00 Van NAS/Project', true]], 'zonder keuze niet in het plan');
  assert.strictEqual(plan.jobs[0].targetId, projFolder.id); assert.strictEqual(items.get(plan.jobs[1].targetId).name, 'Klanten');
  // het script maakt de submappen aan en zet er bestanden in
  const put = (job) => { let id = job.targetId; for (const n of job.sub) id = mkOnce(n, id).id; return id; };
  const a1 = put(plan.jobs[0]); const a2 = put(plan.jobs[1]);
  mk('luchtfoto.JPG', mkOnce("03 Foto's", projFolder.id).id, false); // staat er al: mag niet overschreven worden
  mk('Bjorn Van Riet.pdf', a1, false); mk('luchtfoto.JPG', a1, false); mk('notities.docx', mk('oud', a1).id, false); mk('Factuur 1.pdf', a2, false);
  const ph = mk("Foto's werf 12.03.2024", a2); mk('IMG_1.jpg', mk('dag 1', ph.id).id, false); mk('Luchtfoto dak.jpg', mk('Gemeentehuis', a2).id, false);
  let r = await svc.sort();
  assert.strictEqual(r.folders, 0, 'niet sorteren voor de kopie klaar is');
  await svc.markCopied([1, 2]);
  r = await svc.sort({ budgetMs: -1 }); assert.strictEqual(r.left, 2, 'tijd op: volgende ronde verder');
  r = await svc.sort();
  assert.deepStrictEqual([r.folders, r.moved, r.kept, r.left, r.errors.length], [2, 4, 2, 0, 0]);
  assert.strictEqual(items.get(ph.parent).name, "03 Foto's", 'fotomap als geheel mee');
  const where = (n) => { const it = [...items.values()].find((i) => i.name === n); const d = items.get(it.parent); return [items.get(d.parent).name, d.name].join('/'); };
  assert.strictEqual(where('Bjorn Van Riet.pdf'), '2026-01-01 Zonnepanelen/02 Technisch & plannen');
  assert.strictEqual(where('luchtfoto.JPG'), "2026-01-01 Zonnepanelen/03 Foto's");
  assert.strictEqual(where('luchtfoto (NAS).JPG'), "2026-01-01 Zonnepanelen/03 Foto's", 'naamconflict: NAS-versie ernaast');
  assert.strictEqual(where('Factuur 1.pdf'), 'Thuisbatterij (afgewerkt)/05 Facturen');
  assert.strictEqual(where('notities.docx'), 'Project/oud');
  assert.strictEqual(where('IMG_1.jpg'), "Foto's werf 12.03.2024/dag 1"); assert.strictEqual(where('Luchtfoto dak.jpg'), 'Project/Gemeentehuis', 'indeling per gebouw blijft');
  // regels gewijzigd: wat in 00 Van NAS bleef, wordt nog eens bekeken; de rest niet
  mk('schema.trik', mk('Elektriciteit', a2).id, false); rows.forEach((x) => { if (x.sorted_at) x.sort_result = { kept: x.id === 2 ? 2 : 0 }; });
  assert.deepStrictEqual((await svc.list()).items.filter((x) => x.copiedAt && !x.sortedAt).map((x) => x.id), [2]);
  r = await svc.sort(); assert.deepStrictEqual([r.folders, r.moved, r.left], [1, 1, 0]);
  assert.strictEqual(where('schema.trik'), '02 Technisch & plannen/Elektriciteit'); assert.strictEqual(rows[1].sort_result.rules, 2);
  assert.deepStrictEqual((await svc.plan()).jobs.map((j) => [j.id, j.sub[1]]), [[3, 'Thuisbatterij 2 (afgewerkt)']], 'gekopieerd = niet opnieuw; naam blijft vast');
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
