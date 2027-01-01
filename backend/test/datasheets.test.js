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

// bronnen: elke vaste link is https, uniek en herkenbaar; echte offertelijnen komen bij het juiste document
const S = require('../src/documents/datasheetSources');
assert.ok(S.CATALOG.every((c) => c && /^https:/.test(c.url) && /\.pdf$/.test(c.name) && M.compile(c.terms).length)); assert.equal(new Set(S.CATALOG.map((c) => c.name)).size, S.CATALOG.length);
const pick = (line) => S.CATALOG.filter((c) => M.hits(M.compile(c.terms), M.itemsOf({ groups: [{ items: [{ description: line }] }] })[0].texts[0])).map((c) => c.name.replace(/ (datasheet|productfiche|handleiding)?\.pdf$/, ''));
for (const [line, want] of [['ALPHAG3BAT903: Alpha Ess G3 Bat 9.3kWh', 'BAT-9.3S'], ['AlphaG3S5: AlphaEss G3 S5 Omvormer', 'S3.6 S5'], ['ALPHAG3S3.6: Alpha ESS G3S3.6', 'S3.6 S5'], ['ALPHAG3B5: Alpha ESS G3B5', 'S3.6 S5'], ['AlphaG3T6: AlphaG3T6', 'T4 T5'], ['AlphaG3T10: AlphaEss G3 T10 Omvormer', 'T4 T5'], ['AlphaG3T20: AlphaG3T20', 'T12 T15'],
  ['Osda460: Osda N Pro 460Wp Fullblack', 'Osda'], ['Trina500: Trina 500Wp Dual glass topcon', 'Trina'], ['CIF1008045: Clickfit evo dakhaak', 'ClickFit'], ['EASCHARGEUP: Easee Charge Up 22kW', 'Charge Up'], ['EASEQP1: Easee equalizer voor P1 meter', 'Equalizer'], ['SMASB501AV41: OMVORMER SUNNY BOY 5.0 1AV41', 'Sunny Boy'], ['Atlantic270: Atlantic Explorer warmtepompboiler 270L', 'Atlantic'],
  ['ALPHADTSU3: Alpha ESS DTSU Meter met 3 CT klemmen', 'DTSU666'], ['QTRON440: QCells Q.TRON BLK G12R 440WP', 'QCells'], ['QTRON440: QCells Q.TRON BLK G3R. 12+ /BFG 440WP', 'QCells'], ['Zehnder Comfoair Q600 Quality', 'Zehnder'], ['Hikvision DS-KIS602(B)(O-STD) kit', 'KIS602'], ['Hikvision 8-ch NVR POE Accusense 4K NVR DS-7608NXI-K1/8P', 'K1-8P'],
  ['MXZ-3F68VF', 'MXZ-3F68VF4'], ['MXZ-4F83VFHZ2', 'MXZ-4F83VFHZ2'], ['MFZ-KT25VG', 'MFZ-KT25VG']]) { const p = pick(line); assert.equal(p.length, 1, `${line}: ${p}`); assert.ok(p[0].includes(want), `${line}: ${p}`); }
for (const line of ['Zehnder option box met voedingskabel', 'Mitsubishi electric SUZ-SHWM40VAH Hyper Heating Inverter', 'ALPHAG3VOET: Voetplaat voor G3 batterij', 'QPEAKDUOBLKG9345: QCells Q.Peak DUO G9 - 345Wp Fullblack', 'MXZ-3F68VF5-E1', 'EASEECHARGEMD: Easee Charge MAX', 'MSZ-LN25']) assert.deepEqual(pick(line), [], `geen verkeerde fiche bij ${line}`);
assert.deepEqual(S.modelTerms('MSZ-LN35VG2W').slice(0, 2), ['msz-ln35vg2', 'msz-ln35vg2w']); assert.deepEqual(S.modelTerms('MSZ-AY20VGKP'), ['msz-ay20vgkp']);
// & = twee toestellen in hetzelfde project, elk op zijn eigen offertelijn
const proj = (...d) => M.itemsOf({ groups: [{ items: d.map((description) => ({ description })) }] }); const names = (items) => S.CATALOG.filter((c) => M.matchItems(M.compile(c.terms), items).length).map((c) => c.name);
assert.deepEqual(names(proj('Mitsubishi electric SUZ-SHWM40VAH Hyper Heating Inverter', 'ERST-20D-VM6E Opslagmodule 200L omkeerbaar')), ['Mitsubishi Electric Ecodan SUZ-SHWM40VAH met ERST20D-VM6E (FR).pdf']);
assert.deepEqual(names(proj('Mitsubishi electric SUZ-SHWM40VAH', 'PS200 buffertank')), [], 'andere boiler: geen gokwerk');
assert.equal(M.matchItems(M.compile('suz-shwm40vah & erst20d-vm6e'), proj('SUZ-SHWM40VAH', 'Kabel', 'ERST20D-VM6E')).length, 2, 'beide lijnen zijn gedekt');
const withInfo = (description, details) => M.itemsOf({ groups: [{ items: [{ description, details }] }] });
assert.deepEqual(names(withInfo('ALPHAG3BAT903: Alpha Ess G3 Bat 9.3kWh', 'Compatibel met SMILE G3 S5, G3 T10 en G3 T20')), ['Alpha ESS SMILE-G3-BAT-9.3S datasheet.pdf'], 'compatibiliteit is geen toestel');
assert.deepEqual(names(withInfo('EASCHARGEUP: Easee Charge Up 22kW', 'Load balancing met de Easee Equalizer (optie)')), ['Easee Charge Up productfiche.pdf']);
assert.deepEqual(names(withInfo('MELWP: Mitsubishi Electric warmtepomp', '1x MXZ-3F68VF\n2x MFZ-KT25VG')), ['Mitsubishi Electric MXZ-3F68VF4 productfiche.pdf', 'Mitsubishi Electric MFZ-KT25VG productfiche.pdf']);
const slug = (x) => (S.readPage(`<a href="/assets/${x}-58362.pdf">x</a>`, 'https://www.x.be/', { host: 'www.x.be', prefix: '/nl-be/' }).files[0] || {});
assert.equal(slug('ps-35-msz-lnvg2w-muz-lnvg2').name, 'Mitsubishi Electric MSZ-LN35VG2 productfiche.pdf'); assert.ok(M.hits(M.compile(slug('ps-35-msz-lnvg2w-muz-lnvg2').terms), 'msz-ln35vg2w'));
assert.equal(slug('ps-25-mlz-kpvg-suz-mva').terms, 'mlz-kp25vg'); assert.equal(slug('ps-50-msz-ayvgkp-muz-ayvg').terms, 'msz-ay50vgkp'); assert.equal(slug('ps-mlz-ky20vg').terms, 'mlz-ky20vg'); assert.equal(slug('ps-mfz-kw60vg-mufz-kw60vghz').terms, 'mfz-kw60vg');
assert.equal(slug('ps-2x071-140y-pla-m-puz-m').name, undefined, 'geen duidelijk model: overslaan'); assert.equal(S.unique([slug('ps-25-msz-lnvg2w-muz-lnvg2'), slug('ps-25-msz-lnvg2b-muz-lnvg2')]).length, 1);
const site = { host: 'www.x.be', prefix: '/nl-be/', start: ['https://www.x.be/nl-be/start-100.html'] };
const html = { 'https://www.x.be/nl-be/start-100.html': '<a href="/nl-be/ay-2241.html">AY</a><a href="https://elders.be/ps-msz-ay25vgkp-1.pdf">x</a>',
  'https://www.x.be/nl-be/ay-2241.html': '<a href="/assets/ps-msz-ay25vgkp-muz-ay25vg-777.pdf" title="d">PS</a><a href="/assets/ps-35-mfz-ktvg-suz-m-58381.pdf"><b>PS MFZ-KT35VG SUZ-M35VA.pdf</b></a><a href="/assets/im-x-1.pdf">im</a><a href="/nl-be/start-100.html">t</a>' };

(async () => {
  const cr = await S.crawl(site, async (u) => html[u]);
  assert.deepEqual(cr.files.map((f) => [f.name, f.terms]), [['Mitsubishi Electric MSZ-AY25VGKP productfiche.pdf', 'msz-ay25vgkp'], ['Mitsubishi Electric MFZ-KT35VG productfiche.pdf', 'mfz-kt35vg']]); assert.equal(cr.pages, 2);
  const work = (...d) => ({ groups: [{ items: d.map((description) => ({ description })) }] });
  const db = { settings: null, terms: [], copied: [], src: [], mats: { d1: work('Osda N Pro 460Wp', 'Kabel'), d2: work('Easee Charge Up 22kW', 'Osda N Pro 460Wp'), d3: null }, saved: [] };
  const ps = [['p1', 'd1', 'Janssens'], ['p2', 'd2', 'Peeters'], ['p3', 'd3', 'Zonder'], ['p4', 'd4', 'Nieuw']];
  const pool = { query: async (s, p = []) => {
    if (/FROM settings/.test(s) && p[0] === 'datasheets_index') return { rows: [{ value: { at: new Date().toISOString(), files: [] } }] };
    if (/SELECT DISTINCT m.deal_id/.test(s)) return { rows: Object.values(db.mats).filter(Boolean).map((work) => ({ work })) };
    if (/SELECT url FROM datasheet_sources/.test(s)) return { rows: db.src.map((url) => ({ url })) };
    if (/INTO datasheet_sources/.test(s)) { db.src.push(p[0]); return { rows: [] }; }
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
  const manuals = { drive: async () => ({ driveId: 'D' }), _rootFolder: async () => ({ id: 'root' }), _children: async (d, id) => (id !== 'root' ? [] : [{ id: 'file1', name: 'Osda 460Wp datasheet.pdf', file: {} }, { id: 'file2', name: 'laadpaal.pdf', file: {} }, { id: 'map01', name: 'Warmtepompen', folder: {} }]) };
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

  assert.deepEqual(await s.run({ projectId: 'bestaat-niet' }), { copied: 0, present: 0, errors: [] }, 'proef met één project raakt de andere niet'); assert.equal(posts.length, 0);
  const r = await s.run(); assert.deepEqual(r, { copied: 3, present: 1, errors: [] });
  assert.ok(posts.every(([u]) => /conflictBehavior=fail/.test(u)), 'nooit overschrijven'); assert.equal(posts.filter(([, b]) => b.parentReference.id === 'as-p2').length, 1, 'bestond al: niet opnieuw');
  tree['as-p1'] = []; await s.run(); assert.equal(posts.length, 3, 'bewust verwijderd: komt niet terug'); assert.equal((await s.overview()).toCopy, 0);
  // zelf ophalen: enkel wat nodig is, enkel echte pdf's, en niet opnieuw
  const ups = []; const root = [{ id: 'file1', name: 'Osda 460Wp datasheet.pdf', file: {} }]; manuals._children = async (d, id) => (id === 'root' ? root : []); manuals._ensureChild = async (d, p, n) => ({ id: n });
  manuals.upload = async (id, name, buf) => { ups.push(name); root.push({ id: `up-${ups.length}xx`, name, file: {} }); return { id: `up-${ups.length}xx` }; };
  const got = []; const bodies = { 'https://f/easee': '%PDF-1.7 x', 'https://f/kabel': '<html>weg</html>' };
  const s3 = new DatasheetService({ pool, client, documents, manuals, wait: 1, sites: [], catalog: [{ name: 'Easee.pdf', url: 'https://f/easee', terms: 'easee charge up' }, { name: 'Kabel.pdf', url: 'https://f/kabel', terms: 'kabel' }, { name: 'Zehnder.pdf', url: 'https://f/z', terms: 'zehnder' }],
    fetchImpl: async (u) => { got.push(u); return { ok: true, headers: new Headers(), arrayBuffer: async () => Buffer.from(bodies[u]) }; } });
  const fm = await s3.fetchMissing(); assert.deepEqual(fm.added, ['Easee.pdf']); assert.equal(fm.left, 0); assert.match(fm.errors[0], /Kabel\.pdf: de link geeft geen pdf/);
  assert.deepEqual(got, ['https://f/easee', 'https://f/kabel'], 'Zehnder staat in geen offerte'); assert.equal(db.terms.at(-1).terms, 'easee charge up');
  await s3.fetchMissing(); assert.equal(got.length, 2, 'niet opnieuw ophalen');
  await s.setAuto(true); s.fetchMissing = async () => ({}); assert.deepEqual((await s.tick()).copied >= 0, true);
  { // map per merk: losse bestanden verhuizen, herkenning blijft werken, Machines telt niet mee
    const { brandOf } = require('../src/documents/datasheetService');
    assert.deepEqual(['Alpha ESS SMILE-G3.pdf', 'AlphaESS_SMILE.pdf', 'Mitsubishi Electric MXZ.pdf', 'SMA Sunny Boy.pdf', 'Smappee x.pdf', 'laadpaal.pdf', 'ClickFit Evo.pdf', 'Small pomp.pdf'].map(brandOf), ['Alpha ESS', 'Alpha ESS', 'Mitsubishi Electric', 'SMA', 'Smappee', null, 'ClickFit', null]);
    assert.ok(S.CATALOG.every((c) => brandOf(c.name)), 'elk document van de cockpit heeft een merkmap');
    const F = { root: [{ id: 'aaaaa', name: 'Osda 460Wp datasheet.pdf', file: {} }, { id: 'bbbbb', name: 'laadpaal.pdf', file: {} }, { id: 'ccccc', name: 'SMA x.pdf', file: {} }, { id: 'mach', name: 'Machines', folder: { childCount: 1 } }, { id: 'sma', name: 'SMA', folder: { childCount: 1 } }],
      mach: [{ id: 'ddddd', name: 'Osda boor.pdf', file: {} }], sma: [{ id: 'eeeee', name: 'sma x.pdf', file: {} }] };
    const mm = { drive: async () => ({ driveId: 'D' }), _rootFolder: async () => ({ id: 'root' }), _children: async (d, id) => F[id] || [],
      _ensureChild: async (d, p, n) => { let x = F[p].find((y) => y.name === n); if (!x) { x = { id: n, name: n, folder: { childCount: 1 } }; F[p].push(x); F[n] = []; } return x; },
      graph: { request: async (m, url, b) => { assert.equal(m, 'PATCH'); const id = url.split('/').pop(); const from = Object.values(F).find((l) => l.some((x) => x.id === id)); F[b.parentReference.id].push(...from.splice(from.findIndex((x) => x.id === id), 1)); } } };
    const sv = new DatasheetService({ pool, client, documents, manuals: mm, wait: 0 });
    const before = (await sv.files()).map((f) => f.id).sort(); assert.ok(!before.includes('ddddd'), 'Machines nooit naar een klant');
    const o = await sv.organize(); assert.deepEqual([o.moved, o.left, o.errors.length], [1, ['laadpaal.pdf'], 1]); assert.equal(F.Osda[0].id, 'aaaaa');
    const after = await sv.files(); assert.deepEqual(after.map((f) => f.id).sort(), before); assert.equal(after.find((f) => f.id === 'aaaaa').brand, 'Osda');
    assert.equal(o.folders, 1); assert.deepEqual(F.root.map((x) => x.name).sort(), ['Leveranciers', 'Machines', 'SMA x.pdf', 'laadpaal.pdf']); assert.deepEqual(F.Leveranciers.map((x) => x.name).sort(), ['Osda', 'SMA']);
    const again = await sv.organize(); assert.deepEqual([again.moved, again.folders], [0, 0]);
  }
  console.log('DATASHEETS TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });
