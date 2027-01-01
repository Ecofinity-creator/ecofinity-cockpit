const assert = require('assert');
const D = require('../src/documents/dossierLayout');

const dest = (name, general, o = {}) => { const d = D.destination({ name, isFolder: !/\.\w+$/.test(name), ...o }, general); return [d.at, d.key, d.name].filter(Boolean).join(':'); };
assert.deepStrictEqual(['Elektriciteit', 'Sanitair', 'Plannen', "Foto's", 'Facturen', 'Schemas', 'Gemeentehuis', 'plan zolder.pdf', 'Jan.trik', 'IMG_1.jpg', 'Keuringsverslag.pdf', 'offerte.pdf', 'Handleiding X.pdf', 'vreemd.zip'].map((n) => dest(n, true)),
  ['tech:technisch:Elektriciteit', 'tech:technisch:Sanitair', 'shared:plannen', 'shared:foto', 'shared:offerte', 'tech:technisch:Elektriciteit', 'root', 'shared:plannen', 'tech:technisch:Elektriciteit', 'shared:foto', 'tech:keuring:Elektriciteit', 'shared:offerte', 'shared:asbuilt', 'todo']);
assert.deepStrictEqual(['Elektriciteit', 'Plannen', 'Versie 2', 'plan zolder.pdf', 'Jan.trik', 'Keuringsverslag.pdf', 'Logbestanden.zip', 'vreemd.zip'].map((n) => dest(n, false)),
  ['own:technisch', 'own:technisch', 'own', 'own:technisch', 'own:technisch', 'own:keuring', 'own', 'todo']);
const P = (...t) => t.map((title, i) => ({ projectId: `p${i}`, title }));
assert.strictEqual(D.projectForTech('Sanitair', P('Sanitaire circulatiepomp', 'Sanitaire installatie', 'Sanitaire materialen')), 'p1');
assert.strictEqual(D.projectForTech('Elektriciteit', P('Regiewerken elektriciteit')), null); assert.strictEqual(D.projectForTech('Zonnepanelen', P('Zonnepanelen', 'Extra zonnepanelen')), null, 'twee passende: niet gokken');
assert.strictEqual(D.projectForTech('Vloerverwarming', P('Warmtepomp', 'Vloerverwarming')), 'p1');
const w1 = D.works([{ title: 'A', orderedAt: '2025-06-19' }, { title: 'B', orderedAt: '2025-09-01' }], [{ finished: false, target_name: 'Totaalproject technieken' }]);
assert.strictEqual(D.bucket(w1, '2025'), null, 'één jaar: geen submappen');
{ // Divine: "Vloerverwarming - aanpassing" een jaar later is nawerk, geen tweede werk
  const ps = [{ title: 'Vloerverwarming', orderedAt: '2025-06-19' }, { title: 'Vloerverwarming - aanpassing', orderedAt: '2026-10-02' }, { title: 'Regiewerken elektriciteit', orderedAt: '2025-09-11' }];
  assert.strictEqual(D.bucket(D.works(ps, []), '2025'), null); assert.strictEqual(D.workKey(ps[1], ps), '2025');
  const q = [...ps, { title: 'Airco', orderedAt: '2027-01-02' }]; assert.strictEqual(D.workKey(ps[1], q), '2025'); assert.strictEqual(D.bucket(D.works(q, []), '2027'), '2027 Airco');
  const r = [{ title: 'Onderhoud', orderedAt: '2024-01-01' }, { title: 'Herstelling', orderedAt: '2026-01-01' }]; assert.strictEqual(D.works(r, []).size, 2, 'enkel nawerk: gewoon per jaar');
}
const w2 = D.works([{ title: 'Zonnepanelen', orderedAt: '2023-02-01' }, { title: 'A', orderedAt: '2026-01-01' }, { title: 'B', orderedAt: '2026-02-01' }], [{ finished: true, target_name: 'Airco (afgewerkt)' }]);
assert.deepStrictEqual(['2023', '2026', 'nas:airco (afgewerkt)'].map((k) => D.bucket(w2, k)), ['2023 Zonnepanelen', '2026 Bestelling', 'Airco (afgewerkt)']);

(async () => {
  // ---------- nep-SharePoint ----------
  const items = new Map(); let seq = 0; let deletes = 0; let failOn = null;
  const mk = (name, parent, file) => { seq += 1; const it = { id: `i${seq}`, name, parent, file }; items.set(it.id, it); return it; };
  const kids = (id) => [...items.values()].filter((x) => x.parent === id);
  const view = (x) => ({ id: x.id, name: x.name, ...(x.file ? { file: {} } : { folder: { childCount: kids(x.id).length } }) });
  const clash = (p, n, self) => kids(p).some((x) => x !== self && x.name.toLowerCase() === n.toLowerCase());
  const graph = { request: async (m, url, body) => {
    const id = /items\/([^/?]+)/.exec(url)[1]; const it = items.get(id); if (!it) throw new Error(`404 ${id}`);
    if (failOn && it.name === failOn) throw new Error('storing');
    if (m === 'GET') return { value: kids(id).map(view) };
    if (m === 'POST') { if (clash(id, body.name)) throw Object.assign(new Error('bestaat'), { status: 409 }); return view(mk(body.name, id)); }
    if (m === 'PATCH') { const p = body.parentReference ? body.parentReference.id : it.parent; const n = body.name || it.name; assert.ok(!clash(p, n, it), `naamconflict ${n}`); it.parent = p; it.name = n; return view(it); }
    if (m === 'DELETE') { assert.ok(!it.file, 'nooit een bestand verwijderen'); assert.strictEqual(kids(id).length, 0, `map ${it.name} is niet leeg`); items.delete(id); deletes += 1; return null; }
    throw new Error(m);
  } };
  const root = mk('Klanten', null);
  const put = (path) => { const seg = path.split('/'); let cur = root; seg.forEach((s, i) => { const last = i === seg.length - 1 && /\.\w{2,5}$/.test(s); cur = (!last && kids(cur.id).find((x) => x.name === s)) || mk(s, cur.id, last || undefined); }); return cur; };
  const OLD = D.LEGACY_NAMES; const project = (c, p, files = []) => { const f = put(`${c}/${p}`); OLD.forEach((o) => put(`${c}/${p}/${o}`)); files.forEach((x) => put(`${c}/${p}/${x}`)); return f; };
  const tree = (id = root.id, p = '') => kids(id).flatMap((x) => (x.file ? [p + x.name] : [`${p}${x.name}/`, ...tree(x.id, `${p}${x.name}/`)])).sort();
  const files = (c) => tree().filter((x) => x.startsWith(`${c}/`) && !x.endsWith('/')).map((x) => x.slice(c.length + 1));

  // Divine: 4 projecten in één jaar + totaalmap van de NAS (al volgens de oude indeling gesorteerd)
  const T = 'Totaalproject technieken'; const inbox = `${T}/00 Van NAS/Project`;
  const pj = { zon: project('Divine Crappé', '2025-06-19 Zonnepanelen', ['Veiligheid/LMRA.pdf']), wp: project('Divine Crappé', '2025-06-19 Geothermische warmtepomp', ['06 Documentatie & handleidingen/Premieattest.pdf']), reg: project('Divine Crappé', '2025-09-11 Regiewerken elektriciteit') };
  put('Divine Crappé/04 As-built documentatie & handleidingen/2025 Bestelling/attest2.pdf');
  project('Divine Crappé', T, ['02 Technisch & plannen/Plan zolder.pdf', '02 Technisch & plannen/Plannen/IMG_1.jpeg'].map((x) => x));
  ["Elektriciteit/Elektrische Schema's/Divine.trik", 'Elektriciteit/notas.pdf', 'Zonnepanelen/Divine.pdf', 'Warmtepomp/flexo.pdf', 'Vloerverwarming/x.pdf', 'Bestaande_toestand.pdf', 'iets.zip'].forEach((x) => put(`Divine Crappé/${inbox}/${x}`));
  // Zwalm: gebouwen blijven samen
  project('Gemeente Zwalm', 'Algemeen', ["03 Foto's/IMG_9.jpg", '00 Van NAS/Project/Sporthal/plan.pdf', '00 Van NAS/Project/Loods/Loods.trik']);
  // Karel: oud en nieuw werk + naamconflict; de afgewerkte map is nog niet volledig gekopieerd
  pj.k23 = project('Karel', '2023-01-01 Zonnepanelen', ["03 Foto's/dak.jpg", '05 Facturen/F1.pdf', '02 Technisch & plannen/plan.pdf', 'Technisch & plannen/plan.pdf']); pj.k26 = project('Karel', '2026-01-01 Airco', ["03 Foto's/dak.jpg"]);
  put('Karel/Batterij (afgewerkt)/00 Van NAS/Project/half.jpg'); put('Karel/Eigen map/iets.docx');
  put('_EPC op adres/EPC Type A - Dorp 1/00 Van NAS/Project/plan.pdf');

  const proj = [['zon', 'Zonnepanelen', 'Divine Crappé', '2025-06-19'], ['wp', 'Geothermische warmtepomp', 'Divine Crappé', '2025-06-19'], ['reg', 'Regiewerken elektriciteit', 'Divine Crappé', '2025-09-11'], ['aan', 'Vloerverwarming - aanpassing', 'Divine Crappé', '2026-10-02'], ['k23', 'Zonnepanelen', 'Karel', '2023-01-01'], ['k26', 'Airco', 'Karel', '2026-01-01']];
  const row = (id, customer, target, o = {}) => ({ id, source: 'projecten', category: null, name: customer, finished: false, decision: null, chosen_project_id: null, auto_project_id: null, auto_customer: customer, target_customer: null, target_name: target, copied_at: new Date(Date.now() - 1000), name_checked_at: new Date(), ...o });
  const nas = [row(1, 'Divine Crappé', T, { category: 'Totaalprojecten technieken' }), row(2, 'Gemeente Zwalm', 'Algemeen'), row(3, 'Karel', 'Batterij (afgewerkt)', { finished: true, copied_at: null }), row(4, '_EPC op adres', 'EPC Type A - Dorp 1', { finished: true })];
  const done = new Map(); const sortedIds = [];
  const pool = { query: async (sql, p) => {
    if (/FROM document_folders/.test(sql)) return { rows: Object.entries(pj).map(([k, f]) => ({ project_id: k, folder_id: f.id })) };
    if (/FROM projects p JOIN deals/.test(sql)) return { rows: proj.map(([id, t, c, d]) => ({ project_id: id, project_title: t, customer: c, ordered_at: d })) };
    if (/FROM nas_folders/.test(sql)) return { rows: nas };
    if (/FROM document_dossiers/.test(sql)) return { rows: [...done.values()] };
    if (/INSERT INTO document_dossiers/.test(sql)) { done.set(p[0], { folder_id: p[0], version: p[2], done_at: new Date() }); return { rows: [] }; }
    if (/UPDATE nas_folders/.test(sql)) { sortedIds.push(...p[0]); return { rows: [] }; }
    throw new Error(sql);
  } };
  const DS = require('../src/documents/documentService').DocumentService; const real = await DS.prototype.getSettings.call({ pool: { query: async () => ({ rows: [{ value: { subfolders: OLD } }] }) }, settingsKey: 'documents', defaults: new DS({ graph: null, pool: null, siteUrl: '' }).defaults });
  assert.deepStrictEqual(real.subfolders, ['Technisch & plannen', 'Keuring & AREI'], 'bewaarde instellingen van de oude indeling tellen niet meer');
  const documents = { configured: true, graph, drive: async () => ({ driveId: 'd' }), getSettings: async () => real, _rootFolder: async () => root };
  const svc = new D.DossierService({ pool, documents }); const before = tree().filter((x) => !x.endsWith('/')).length;

  // proef met één klant
  let r = await svc.run({ customer: 'divine crappé' }); assert.deepStrictEqual([r.folders, r.errors], [1, []]);
  assert.deepStrictEqual(files('Divine Crappé'), ['02 Algemene plannen/Bestaande_toestand.pdf', '02 Algemene plannen/Plan zolder.pdf', '02 Algemene plannen/Plannen/IMG_1.jpeg', '04 As-built documentatie & handleidingen/Premieattest.pdf', '04 As-built documentatie & handleidingen/attest2.pdf',
    '2025-06-19 Geothermische warmtepomp/Technisch & plannen/flexo.pdf', '2025-06-19 Zonnepanelen/Technisch & plannen/Divine.pdf', '2025-06-19 Zonnepanelen/Veiligheid/LMRA.pdf',
    "Elektriciteit/Technisch & plannen/Elektrische Schema's/Divine.trik", 'Elektriciteit/Technisch & plannen/notas.pdf', 'Nog te sorteren/iets.zip', 'Vloerverwarming/Technisch & plannen/x.pdf']);
  const dv = [...new Set(tree().filter((x) => x.startsWith('Divine Crappé/') && x.split('/')[1]).map((x) => x.split('/')[1]))];
  assert.deepStrictEqual(dv.slice().sort(), ['01 Offerte & bestelling', '02 Algemene plannen', "03 Foto's", '04 As-built documentatie & handleidingen', '2025-06-19 Geothermische warmtepomp', '2025-06-19 Zonnepanelen', '2025-09-11 Regiewerken elektriciteit', 'Elektriciteit', 'Nog te sorteren', 'Vloerverwarming'].sort());
  assert.ok(!tree().some((x) => x.startsWith('Divine') && /Facturen|00 Van NAS|Totaalproject/.test(x)), 'oude mappen weg');
  assert.ok(tree().includes('Divine Crappé/2025-09-11 Regiewerken elektriciteit/Keuring & AREI/'));

  // de rest, met een tijdslimiet en een storing halverwege
  failOn = 'Sporthal'; r = await svc.run(); assert.strictEqual(r.errors.length, 1); assert.match(r.errors[0], /Gemeente Zwalm/); assert.strictEqual(r.left, 0, 'mislukte klant even laten rusten');
  failOn = null; svc._failed.clear(); let rounds = 0; do { r = await svc.run({ budgetMs: 3 }); rounds += 1; } while (r.left && rounds < 500); assert.strictEqual(r.left, 0);
  assert.deepStrictEqual(files('Gemeente Zwalm'), ["03 Foto's/IMG_9.jpg", 'Loods/Loods.trik', 'Sporthal/plan.pdf']);
  assert.deepStrictEqual(files('Karel'), ['01 Offerte & bestelling/2023 Zonnepanelen/F1.pdf', "03 Foto's/2023 Zonnepanelen/dak.jpg", "03 Foto's/2026 Airco/dak.jpg", '2023-01-01 Zonnepanelen/Technisch & plannen/plan (NAS).pdf', '2023-01-01 Zonnepanelen/Technisch & plannen/plan.pdf',
    'Batterij (afgewerkt)/00 Van NAS/Project/half.jpg', 'Eigen map/iets.docx']);
  assert.deepStrictEqual(files('_EPC op adres'), ['EPC Type A - Dorp 1/plan.pdf']);
  assert.deepStrictEqual([...new Set(sortedIds)].sort(), [1, 2, 4]);

  // later gekopieerde archiefmap: enkel die klant komt terug aan de beurt
  await new Promise((ok) => setTimeout(ok, 5)); nas[2].copied_at = new Date(); r = await svc.run(); assert.deepStrictEqual([r.folders, r.left], [1, 0]);
  assert.ok(files('Karel').includes("03 Foto's/Batterij (afgewerkt)/half.jpg")); assert.ok(!tree().some((x) => x.includes('00 Van NAS')));
  // klantnaam nog niet vergeleken met Teamleader: wacht
  { const d0 = done.get(items.get([...items.values()].find((x) => x.name === 'Gemeente Zwalm').id).id); d0.version = 0; nas[1].name_checked_at = null; r = await svc.run(); assert.deepStrictEqual([r.folders, r.left], [0, 0]); nas[1].name_checked_at = new Date(); d0.version = 1; }
  // twee klantmappen voor dezelfde Teamleader-klant ("Curando" en "CURANDO VZW"): elk zijn eigen mappen
  { const old = nas.length; nas.push(row(8, 'Curando', 'PV (afgewerkt)', { target_customer: 'Curando', name_tl: 'CURANDO VZW' }), row(9, 'CURANDO VZW', 'ZB (afgewerkt)', { target_customer: 'CURANDO VZW' }), row(10, 'Elders', 'X', { target_customer: 'Karel', name_tl: 'KAREL TL' }));
    const ctx = await svc._context(); assert.deepStrictEqual(['curando', 'curando vzw'].map((k) => ctx.nas.get(k).map((r) => r.id)), [[8], [9]]);
    proj.push(['ktl', 'Y', 'KAREL TL', '2026-01-01']); assert.ok((await svc._context()).projects.get('karel').some((p) => p.projectId === 'ktl')); proj.pop(); nas.length = old; }
  // opnieuw: niets meer te doen, en geen enkel bestand verdwenen
  done.clear(); const snap = tree(); const del = deletes; r = await svc.run(); assert.deepStrictEqual([r.moved, r.left, deletes], [0, 0, del]); assert.deepStrictEqual(tree(), snap);
  assert.strictEqual(tree().filter((x) => !x.endsWith('/')).length, before);
  console.log('DOSSIER LAYOUT OK');
})().catch((e) => { console.error(e); process.exit(1); });
