const assert = require('assert');
const M = require('../src/documents/datasheetMatch');
const { DatasheetService } = require('../src/documents/datasheetService');

assert.equal(M.defaultTerms('Easee Charge Up datasheet NL.pdf'), 'easee charge up');
assert.equal(M.defaultTerms('Osda_460Wp_2024-05 (1).pdf'), 'osda 460wp');
assert.equal(M.defaultTerms('Handleiding.pdf'), '', 'zegt niets over het toestel');
const ok = (terms, text) => M.hits(M.compile(terms), M.itemsOf({ groups: [{ items: [{ description: text }] }] }).flatMap((i) => i.texts).join(''));
assert.ok(ok('easee charge up', 'EASCHARGEUP: Easee Charge Up 22kW')); assert.ok(!ok('easee charge up', 'Easee Charge MAX'));
assert.ok(ok('G3 T10', 'AlphaEss G3 T10 Omvormer')); assert.ok(!ok('G3 T1', 'AlphaEss G3 T10 Omvormer'));
assert.ok(ok('qcells 440', 'QCells Q.TRON 440WP')); assert.ok(ok('MSZ-AY*', 'MSZ-AY25VGKP2-E1')); assert.ok(!ok('MSZ-AY25', 'MSZ-AY25VGKP') === false);
assert.ok(!M.hits(M.compile('ab, , *'), 'ab x'), 'te kort telt niet');
const its = M.itemsOf({ groups: [{ items: [{ description: 'OpmerkingSolar', details: 'Osda 460Wp' }, { description: 'MELWP: Warmtepomp', details: '1x MXZ-3F68VF\n2x MSZ-LN25' }] }] });
assert.equal(its.length, 1, 'opmerkingen tellen niet'); assert.ok(its[0].texts.some((t) => M.hits(M.compile('MXZ-3F68VF'), t)), 'model uit de details');
assert.ok(!its[0].texts.some((t) => M.hits(M.compile('MXZ-3F68VF MSZ-LN25'), t)), 'alle woorden op één lijn');

(async () => {
  const work = (...d) => ({ groups: [{ items: d.map((description) => ({ description })) }] });
  const db = { settings: null, terms: [], copied: [], mats: { d1: work('Osda N Pro 460Wp', 'Kabel'), d2: work('Easee Charge Up 22kW', 'Osda N Pro 460Wp'), d3: null }, saved: [] };
  const ps = [['p1', 'd1', 'Janssens'], ['p2', 'd2', 'Peeters'], ['p3', 'd3', 'Zonder'], ['p4', 'd4', 'Nieuw']];
  const pool = { query: async (s, p = []) => {
    if (/FROM settings/.test(s)) return { rows: db.settings ? [{ value: db.settings }] : [] };
    if (/INTO settings/.test(s)) { db.settings = JSON.parse(p[1]); return { rows: [] }; }
    if (/SELECT file_id, terms/.test(s)) return { rows: db.terms };
    if (/INTO datasheet_terms/.test(s)) { db.terms.push({ file_id: p[0], terms: p[1] }); return { rows: [] }; }
    if (/SELECT DISTINCT p.deal_id/.test(s)) return { rows: db.mats.d4 === undefined ? [{ deal_id: 'd4' }] : [] };
    if (/INTO deal_materials/.test(s)) { db.mats[p[0]] = p[1] ? JSON.parse(p[1]) : null; return { rows: [] }; }
    if (/FROM projects p JOIN deals/.test(s)) return { rows: ps.map(([id, d, c]) => ({ project_id: id, title: 'T', customer: c, work: db.mats[d], known: db.mats[d] !== undefined, folder: true })) };
    if (/SELECT project_id, file_id/.test(s)) return { rows: db.copied };
    if (/INTO project_datasheets/.test(s)) { db.copied.push({ project_id: p[0], file_id: p[1], name: p[2] }); return { rows: [] }; }
    throw new Error(s);
  } };
  const tree = { 'as-p1': [], 'as-p2': [{ id: 'x', name: 'osda 460wp datasheet.pdf', file: {} }] }; const posts = [];
  const manuals = { drive: async () => ({ driveId: 'D' }), _rootFolder: async () => ({ id: 'root' }), _children: async () => [{ id: 'file1', name: 'Osda 460Wp datasheet.pdf', file: {} }, { id: 'file2', name: 'laadpaal.pdf', file: {} }, { id: 'map01', name: 'Warmtepompen', folder: {} }] };
  const documents = { configured: true, drive: async () => ({ driveId: 'D' }), sharedFolder: async (id, k) => { assert.equal(k, 'asbuilt'); return { id: `as-${id}` }; }, _children: async (d, id) => tree[id],
    graph: { request: async (m, url, body) => { posts.push([url, body]); tree[body.parentReference.id].push({ name: body.name, file: {} }); return null; } } };
  const client = { call: async (n) => (n === 'deals.info' ? { data: { quotations: [{ id: 'q' }] } } : { data: { status: 'accepted', grouped_lines: [{ line_items: [{ description: 'Osda N Pro 460Wp', purchase_price: { amount: 50 } }] }] } }) };
  const s = new DatasheetService({ pool, client, documents, manuals, wait: 1 });

  let o = await s.overview();
  assert.deepEqual([o.auto, o.total, o.unread, o.noMaterial, o.toCopy], [false, 4, 1, 1, 2]); assert.equal(posts.length, 0, 'proeflijst schrijft niets');
  assert.deepEqual(o.files.map((f) => [f.name, f.projects]), [['laadpaal.pdf', 0], ['Osda 460Wp datasheet.pdf', 2]], 'enkel bestanden in de hoofdmap');
  assert.ok(o.missing.some((m) => /Easee/.test(m.name)));
  assert.equal(await s.tick(), null, 'automatisch staat standaard uit'); assert.equal(posts.length, 0);
  await assert.rejects(s.setTerms('file2', 'ab'), /minstens 3/); await s.setTerms('file2', 'easee charge', 'Steven');
  assert.deepEqual(await s.fill(), { done: 1, left: 0 }); tree['as-p4'] = [];
  o = await s.overview(); assert.equal(o.toCopy, 4);

  const r = await s.run(); assert.deepEqual(r, { copied: 3, present: 1, errors: [] });
  assert.ok(posts.every(([u]) => /conflictBehavior=fail/.test(u)), 'nooit overschrijven'); assert.equal(posts.filter(([, b]) => b.parentReference.id === 'as-p2').length, 1, 'bestond al: niet opnieuw');
  tree['as-p1'] = []; await s.run(); assert.equal(posts.length, 3, 'bewust verwijderd: komt niet terug'); assert.equal((await s.overview()).toCopy, 0);
  await s.setAuto(true); assert.deepEqual((await s.tick()).copied, 0);
  console.log('DATASHEETS TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });
