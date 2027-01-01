const assert = require('assert');
const { matcher, NasNameService, niceName } = require('../src/documents/nasNames');

const TL = ['Hubert De Guchteneire', 'Wouter Dernau', 'Wouter Vandenabeele', 'Pascal Bogaert', 'Jurgen Bogaert', 'Sarah Daenekynt', 'Hans Van Wynendaele', 'Ann De Mulder', 'Filip De Witte', 'Jan De Witte', 'Frank Raes', 'Frank Maes',
  'Brecht & Ulrike Claeys - Van Caeneghem', 'Eric De Sloover', 'Wouter'].map((name) => ({ type: 'contact', name })).concat([{ type: 'company', name: 'Woodpack BV' }, { type: 'company', name: 'De Schommel' }]);
const m = matcher(TL); const sure = (n) => m(n).sure; const first = (n) => (m(n).candidates[0] || {}).name;
assert.deepStrictEqual(['ANN DE MULDER', 'Bogaert, Pascal', 'Daenekynt Sarah', 'Hans Vanwynendaele', 'Brecht en Ulrike Claeys - Van Caeneghem', 'Woodpack', 'De Schommel'].map(sure),
  ['Ann De Mulder', 'Pascal Bogaert', 'Sarah Daenekynt', 'Hans Van Wynendaele', 'Brecht & Ulrike Claeys - Van Caeneghem', 'Woodpack', 'De Schommel']);
assert.deepStrictEqual(['Va', 'Wouter', 'Frank Raas', 'De Witte', 'Eric De SLoover Uitbreiding', 'De Schommel Leuven'].map(sure), [null, null, null, null, null, null], 'twijfel: nooit zelf kiezen');
assert.strictEqual(first('Eric De SLoover Uitbreiding'), 'Eric De Sloover'); assert.strictEqual(first('Daenekindt Sarah'), 'Sarah Daenekynt'); assert.strictEqual(first('Claeys Ulrike'), 'Brecht & Ulrike Claeys - Van Caeneghem');
assert.deepStrictEqual(m('Va').candidates, []); assert.ok(m('Wouter').candidates.some((x) => x.name === 'Wouter Dernau'));

{ // schrijfwijze: voornaam eerst, geen hoofdletters, geen rechtsvorm
  const given = (w) => ['patrick', 'veronique', 'arthur', 'clara', 'jan'].includes(w.toLowerCase()); const nice = (name, type = 'contact') => niceName({ type, name }, given);
  assert.deepStrictEqual(['DE MEULENEIRE PATRICK', 'VELDEMAN VERONIQUE', 'Hubert DE GUCHTENEIRE', 'PASCAL VAN DE VELDE', "GLENN D'HAENENS", 'MEVR. VAN HERPE CLARA', 'PAVOL -', 'Philippe auquier', 'Patrick Jan', "GLENN D'HONDT- SHANA DE VYLDER", 'Jan Van de Maele', 'ARNE DU-TRANOIX'].map((n) => nice(n)),
    ['Patrick De Meuleneire', 'Veronique Veldeman', 'Hubert De Guchteneire', 'Pascal Van de Velde', "Glenn D'Haenens", 'Clara Van Herpe', 'Pavol', 'Philippe Auquier', 'Patrick Jan', "Glenn D'Hondt- Shana De Vylder", 'Jan Van de Maele', 'Arne Du-Tranoix']);
  assert.strictEqual(nice('BVBA DEMAC', 'company'), 'DEMAC'); assert.strictEqual(nice('NV', 'company'), 'NV');
  const k = matcher([{ type: 'contact', name: 'PATRICK DE SMET' }, { type: 'contact', name: 'PATRICK MAES' }, { type: 'contact', name: 'DE MEULENEIRE PATRICK' }, { type: 'company', name: 'BV DE STOASIE' }]);
  assert.deepStrictEqual([k('Patrick De Meuleneire').sure, k('Patrick De Meuleneire').tl, k('De Stoasie').sure, k.tl('Patrick De Meuleneire')], ['Patrick De Meuleneire', 'DE MEULENEIRE PATRICK', 'De Stoasie', 'DE MEULENEIRE PATRICK']);
  const o = matcher(['ROELS ARTHUR', 'DE PAEPE YOLANDE', 'DE SMET JAN', 'DE WILDE PIET'].map((name) => ({ type: 'contact', name })));
  assert.deepStrictEqual(['Arthur Roels', 'Yolande De Paepe', 'Roels, Arthur'].map((n) => o(n).sure), ['Arthur Roels', 'Yolande De Paepe', 'Arthur Roels'], 'onbekende voornaam: volgorde van de NAS');
  assert.strictEqual(matcher([{ type: 'contact', name: 'PATRICK DE SMET' }, { type: 'contact', name: 'PATRICK MAES' }, { type: 'contact', name: 'DE MEULENEIRE PATRICK' }], new Set(['de meuleneire patrick']))('Patrick De Meuleneire').sure, 'DE MEULENEIRE PATRICK', 'bestaande projectmap telt');
}

(async () => {
  if (!process.env.TEST_DATABASE_URL) { console.log('NAS NAMES OK (zonder databank)'); return; }
  const { Pool } = require('pg'); const fs = require('fs'); const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  await admin.query('DROP SCHEMA IF EXISTS nasnames CASCADE; CREATE SCHEMA nasnames'); const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: '-c search_path=nasnames' });
  await pool.query(fs.readFileSync(`${__dirname}/../src/db/schema.sql`, 'utf8'));
  // nep-SharePoint
  const items = new Map(); let seq = 0; const mk = (name, parent, file) => { seq += 1; const it = { id: `i${seq}`, name, parent, file }; items.set(it.id, it); return it; };
  const kids = (id) => [...items.values()].filter((x) => x.parent === id); const clash = (p, n, self) => kids(p).some((x) => x !== self && x.name.toLowerCase() === n.toLowerCase());
  const graph = { request: async (me, url, body) => {
    const id = /items\/([^/?]+)/.exec(url)[1]; const it = items.get(id); assert.ok(it, `404 ${id}`); const view = (x) => ({ id: x.id, name: x.name, webUrl: `u/${x.name}`, ...(x.file ? { file: {} } : { folder: { childCount: kids(x.id).length } }) });
    if (me === 'GET') return { value: kids(id).map(view) };
    if (me === 'POST') { assert.ok(!clash(id, body.name)); return view(mk(body.name, id)); }
    if (me === 'PATCH') { const p = body.parentReference ? body.parentReference.id : it.parent; const n = body.name || it.name; assert.ok(!clash(p, n, it), `naamconflict ${n}`); it.parent = p; it.name = n; return view(it); }
    assert.strictEqual(me, 'DELETE'); assert.ok(!it.file); assert.strictEqual(kids(id).length, 0); items.delete(id); return null;
  } };
  const root = mk('Klanten', null); const put = (p) => p.split('/').reduce((c, s) => kids(c.id).find((x) => x.name === s) || mk(s, c.id, /\.\w{3}$/.test(s)), root);
  const tree = (id = root.id, p = '') => kids(id).flatMap((x) => (x.file ? [p + x.name] : [`${p}${x.name}/`, ...tree(x.id, `${p}${x.name}/`)])).sort(); const files = () => tree().filter((x) => !x.endsWith('/'));
  const Z = 'Zonneboiler (afgewerkt)'; const R = [['Va', Z], ['Hubert De Guchteneire', Z], ['Wouter', Z], ['Daenekynt Sarah', Z], ['ANN DE MULDER', Z], ['Meter', 'Algemeen (afgewerkt)'], ['Meter', 'Keuring (afgewerkt)'], ['Klus', Z], ['Nieuw', Z]]; const id = [];
  for (const [i, [c, t]] of R.entries()) {
    put(`${c}/${t}/00 Van NAS/Project/f${i}.pdf`);
    id.push((await pool.query(`INSERT INTO nas_folders (source, path, name, auto_customer, auto_new, finished, target_name, copied_at) VALUES ('projecten', $1, $2, $3, TRUE, TRUE, $4, $5) RETURNING id`, [`x\\ZB - ${c} ${i}`, `ZB - ${c}`, c, t, c === 'Nieuw' ? null : new Date()])).rows[0].id);
  }
  put('Hubert De Guchteneire/eigen.pdf'); put('Wouter/los.txt');
  await pool.query(`INSERT INTO deals (deal_id, title, customer, deal_closed_at) VALUES ('d1', 'x', 'Wouter Dernau', now())`); await pool.query(`INSERT INTO projects (project_id, deal_id, project_title) VALUES ('p1', 'd1', 'Airco')`); put('Wouter Dernau/2026 Airco/plan.pdf');
  const calls = []; const client = { call: async (ep, b) => { calls.push(ep); return { data: ep === 'contacts.list' && b.page.number === 1 ? TL.slice(0, 15).map((x, i) => ({ id: `c${i}`, first_name: x.name.split(' ')[0], last_name: x.name.split(' ').slice(1).join(' ') || null, primary_address: { city: 'Brakel' } })) : [] }; } };
  const svc = new NasNameService({ pool, client, documents: { configured: true, graph, drive: async () => ({ driveId: 'd' }), _rootFolder: async () => root } });
  let l = await svc.list(); assert.strictEqual(l.ready, false); while (svc._sync.running) await new Promise((ok) => setTimeout(ok, 5));
  l = await svc.list({ names: true }); assert.ok(l.ready && l.names.length === 15); const st = (n) => (l.items.find((x) => x.name === n) || {}).status;
  assert.deepStrictEqual(['Va', 'Hubert De Guchteneire', 'Wouter', 'Daenekynt Sarah', 'ANN DE MULDER', 'Meter', 'Nieuw'].map(st), ['doubt', 'sure', 'doubt', 'sure', 'sure', 'doubt', 'copying']); assert.strictEqual(l.items.length, 8);
  const n = files().length; let r = await svc.applySure(); assert.deepStrictEqual([r.done, r.left, r.errors], [3, 0, []]);
  await svc.assign([id[0]], { customer: 'Hubert De Guchteneire' }, 'Steven'); await svc.assign([id[2]], { customer: 'Wouter Dernau' }); await svc.assign([id[5]], { none: true }); await svc.assign([id[7]], { keep: true });
  await assert.rejects(svc.assign([id[8]], { customer: 'X' }), /nog gekopieerd/); await assert.rejects(svc.assign([id[6]], { customer: ' ' }), /Kies/);
  assert.deepStrictEqual(files(), ['ZB - Meter/00 Van NAS/Project/f5.pdf'].map((x) => `_Zonder klant (NAS)/${x}`).concat([`Ann De Mulder/${Z}/00 Van NAS/Project/f4.pdf`, `Hubert De Guchteneire/${Z}/00 Van NAS/Project/f1.pdf`, 'Hubert De Guchteneire/Zonneboiler - Va (afgewerkt)/00 Van NAS/Project/f0.pdf', 'Hubert De Guchteneire/eigen.pdf',
    `Klus/${Z}/00 Van NAS/Project/f7.pdf`, 'Meter/Keuring (afgewerkt)/00 Van NAS/Project/f6.pdf', `Nieuw/${Z}/00 Van NAS/Project/f8.pdf`, `Sarah Daenekynt/${Z}/00 Van NAS/Project/f3.pdf`, 'Wouter Dernau/2026 Airco/plan.pdf', `Wouter Dernau/${Z}/00 Van NAS/Project/f2.pdf`, 'Wouter Dernau/los.txt']).sort());
  assert.strictEqual(files().length, n); assert.ok(!tree().includes('Va/') && !tree().includes('Wouter/'));
  // vergissing rechtzetten: enkel de eigen projectmap verhuist terug
  await svc.assign([id[0]], { customer: 'Jan De Witte' }); assert.ok(files().includes('Jan De Witte/Zonneboiler - Va (afgewerkt)/00 Van NAS/Project/f0.pdf') && files().includes('Hubert De Guchteneire/eigen.pdf'));
  // verzamelklant: de naam van de eindklant blijft in de projectmap, ook als er al toegewezen was zonder die naam
  const reb = []; for (const [c, t, nm] of [['REBOTEC', 'Zonnepanelen (afgewerkt)', 'Wim Gezels'], ['REBOTEC', 'Zonnepanelen 2 (afgewerkt)', 'Walter Criel'], ['Rebotec - Holvoet', 'Zonnepanelen (afgewerkt)', 'Holvoet']]) {
    put(`${c}/${t}/00 Van NAS/Project/${nm}.pdf`);
    reb.push((await pool.query(`INSERT INTO nas_folders (source, path, name, auto_customer, finished, target_name, copied_at) VALUES ('projecten', $1, $1, $2, TRUE, $3, now()) RETURNING id`, [`PV - Rebotec - ${nm}`, c, t])).rows[0].id);
  }
  await svc.assign([reb[0], reb[1]], { customer: 'REBOTEC' }); await svc.assign([reb[2]], { customer: 'REBOTEC' });
  assert.deepStrictEqual(files().filter((x) => /rebotec/i.test(x)), ['Holvoet', 'Walter Criel', 'Wim Gezels'].map((x) => `REBOTEC/Zonnepanelen - ${x} (afgewerkt)/00 Van NAS/Project/${x}.pdf`).sort());
  // al verdeeld: gedeeld dossier niet meer uit elkaar trekken
  const hub = kids(root.id).find((x) => x.name === 'Wouter Dernau'); await pool.query(`INSERT INTO document_dossiers (folder_id, version) VALUES ($1, 1)`, [hub.id]); await assert.rejects(svc.assign([id[2]], { customer: 'Wouter Vandenabeele' }), /al verdeeld/);
  l = await svc.list(); assert.strictEqual(st('Klus'), 'done'); assert.deepStrictEqual(l.items.find((x) => x.name === 'Jan De Witte').before, ['Va']); assert.strictEqual(st('Meter'), 'doubt');
  await pool.end(); await admin.query('DROP SCHEMA nasnames CASCADE'); await admin.end(); console.log('NAS NAMES OK');
})().catch((e) => { console.error(e); process.exit(1); });
