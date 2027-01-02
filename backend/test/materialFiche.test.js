const assert = require('assert');
const { MaterialFicheService, cityOf, appLink } = require('../src/projects/materialFicheService');

assert.strictEqual(cityOf({ addresses: [{ type: 'invoicing', address: { city: 'Gent' } }, { type: 'primary', address: { city: 'Brakel' } }] }), 'Brakel');
assert.strictEqual(cityOf({ primary_address: { city: ' Zottegem ' } }), 'Zottegem');
assert.strictEqual(cityOf({ addresses: [{ type: 'delivery', address: { city: 'Ronse' } }] }), 'Ronse');
assert.strictEqual(cityOf(null), null);
const origins = ['https://ecofinity-creator.github.io'];
assert.strictEqual(appLink('https://ecofinity-creator.github.io/ecofinity-cockpit/app/', 'p-1', origins), 'https://ecofinity-creator.github.io/ecofinity-cockpit/app/#/project/p-1');
assert.throws(() => appLink('https://evil.example/app/', 'p-1', origins), /hoort niet/);
assert.throws(() => appLink('https://ecofinity-creator.github.io/x/', 'p-1', origins), /hoort niet/);

(async () => {
  const logged = [];
  const pool = { query: async (sql, params) => {
    if (/FROM projects p JOIN deals/.test(sql)) return { rows: params[0] === 'p-1' ? [{ project_id: 'p-1', project_title: 'L/W warmtepomp', current_phase_code: '04', cockpit_phase_code: '03b', closed: false,
      deal_id: 'd-1', customer: 'Familie De Smet', deal_title: 'Offerte WP', priority_rank: 14, customer_tl_id: 'c-1', install_date: null, start_time: null }] : [] };
    if (/FROM material_fiche_prints/.test(sql)) return { rows: [{ n: logged.length, last: null }] };
    if (/INSERT INTO material_fiche_prints/.test(sql)) { logged.push(params); return { rows: [] }; }
    return { rows: [] };
  } };
  let calls = 0;
  const client = { call: async (ep, body) => {
    calls += 1;
    if (ep === 'deals.info') return { data: { reference: '2026/417', lead: { customer: { type: 'contact', id: 'c-1' } }, estimated_value: { amount: 9999 } } };
    if (ep === 'contacts.info') return { data: { addresses: [{ type: 'primary', address: { city: 'Brakel' } }] } };
    throw new Error('?');
  } };
  const qrcode = { toString: async (link) => `<svg data-link="${link}"></svg>` };
  const svc = new MaterialFicheService({ pool, client, qrcode, allowedOrigins: origins });
  const f = await svc.get('p-1', { appBase: 'https://ecofinity-creator.github.io/ecofinity-cockpit/app/' });
  assert.strictEqual(f.customer, 'Familie De Smet');
  assert.strictEqual(f.city, 'Brakel');
  assert.strictEqual(f.dealRef, '2026/417');
  assert.strictEqual(f.priority, 14);
  assert.strictEqual(f.phase, 'Geleverd, wachten op OK');
  assert.ok(f.qr.includes('#/project/p-1'));
  assert.ok(!JSON.stringify(f).includes('9999')); // geen bedragen
  await svc.get('p-1');
  assert.strictEqual(calls, 2); // Teamleader-gegevens onthouden
  await assert.rejects(svc.get('nope'), /niet gevonden/);
  await assert.rejects(svc.get('bad id!'), /Ongeldig/);
  await svc.logPrint('p-1', 'Steven');
  assert.deepStrictEqual(logged[0], ['p-1', 'Steven']);
  console.log('materialFiche OK');
})().catch((e) => { console.error(e); process.exit(1); });
{
  const { workLines } = require('../src/projects/materialFicheService');
  const w = workLines({ name: 'Offerte WP De Smet', grouped_lines: [
    { section: { title: 'Warmtepomp' }, line_items: [{ quantity: 1, description: '**Mitsubishi Ecodan 8 kW**', extended_description: 'Buitenunit + hydrobox\n[datasheet](https://x)', unit_price: { amount: 6500 }, purchase_price: { amount: 4000 } }, { quantity: 2, unit: { name: 'm' }, description: 'Koelleiding', unit_price: { amount: 30 } }] },
    { section: { title: 'Leeg' }, line_items: [] },
  ] });
  assert.strictEqual(w.quotation, 'Offerte WP De Smet');
  assert.strictEqual(w.groups.length, 1);
  assert.deepStrictEqual(w.groups[0].items[0], { quantity: 1, unit: null, description: 'Mitsubishi Ecodan 8 kW', details: 'Buitenunit + hydrobox\ndatasheet' });
  assert.strictEqual(w.groups[0].items.length, 1, 'koelleiding zonder aankoopprijs valt weg (offerte heeft aankoopprijzen)');
  const w2 = workLines({ grouped_lines: [{ line_items: [{ quantity: 2, unit: { name: 'm' }, description: 'Koelleiding' }, { quantity: 1, description: 'Aansluiten en vacuümtrekken' }] }] });
  assert.deepStrictEqual(w2.groups[0].items.map((x) => x.description), ['Koelleiding', 'Aansluiten en vacuümtrekken'], 'zonder aankoopprijzen: enkel de woordenlijst');
  assert.ok(!JSON.stringify(w).match(/6500|4000|amount/), 'geen prijzen');
  assert.strictEqual(workLines(null), null);
  // samengestelde artikelen: onderdelen bij de lijn en opgeteld; ook als ze in de sectie Werk staan of "geplaatst" in de naam hebben
  const sets = new Map([['S1', { hours: 1, items: [{ name: 'Stopcontact', code: 'ST', unit: 'stuk', quantity: 2 }, { name: 'Kabel', code: 'K', unit: 'meter', quantity: 7.5 }] }], ['S2', { hours: 0, items: [{ name: 'Kabel', code: 'K', unit: 'meter', quantity: 0.1 }] }]]);
  const S = (id, quantity, description, extra = {}) => ({ quantity, description, product: { id }, purchase_price: { amount: 9 }, ...extra });
  const q3 = { grouped_lines: [{ section: { title: 'Elek' }, line_items: [S('S1', 4, 'Dubbel stopcontact, plaatsing inbegrepen'), { quantity: 1, description: 'Klem' }] }, { section: { title: 'Werk' }, line_items: [S('S2', 3, 'Lichtpunt'), { quantity: 8, description: 'Monteren' }] }] };
  const w3 = workLines(q3, sets); assert.deepStrictEqual(w3.groups.map((g) => g.items.map((i) => [i.quantity, i.description])), [[[4, 'Dubbel stopcontact, plaatsing inbegrepen'], [1, 'Klem']], [[3, 'Lichtpunt']], [[8, 'Stopcontact'], [30.3, 'Kabel']]]);
  assert.strictEqual(w3.groups[0].items[0].details, 'Onderdelen voor 4 x:\n8 stuk Stopcontact\n30 meter Kabel'); assert.ok(!JSON.stringify(w3).match(/amount/)); assert.strictEqual(workLines(q3).groups.length, 0, 'zonder samenstellingen: zoals voorheen (plaatsing en lijn zonder aankoopprijs vallen weg)');
  console.log('workLines OK');
}
{
  const { workLines, isMaterial } = require('../src/projects/materialFicheService');
  const L = (description, extra = {}) => ({ quantity: 1, description, ...extra });
  assert.ok(isMaterial(L('Mitsubishi Ecodan 8 kW', { purchase_price: { amount: 4000 } })));
  assert.ok(isMaterial(L('Koelleiding 1/4-3/8', { unit: { name: 'm' } })));
  assert.ok(isMaterial(L('Installatiemateriaal (bevestiging, kabels)')));
  assert.ok(!isMaterial(L('Werkuren technieker', { unit: { name: 'uur' }, purchase_price: { amount: 30 } })));
  assert.ok(!isMaterial(L('Plaatsing en indienststelling')));
  assert.ok(!isMaterial(L('Verplaatsingskosten')));
  assert.ok(!isMaterial(L('Documentatie')));
  assert.ok(!isMaterial(L('Onderhoud', { purchase_price: { amount: 0 } })));
  assert.ok(!isMaterial(L('Installatie warmtepomp')));
  assert.ok(!isMaterial(L('Premie Mijn VerbouwPremie')));
  assert.ok(!isMaterial(L('Plaatsing buitenunit', { purchase_price: { amount: 150 } })), 'werk blijft werk, ook met een aankoopprijs');
  assert.ok(!isMaterial(L('Aansluiten binnenunit'), true), 'strikt: zonder aankoopprijs geen materiaal');
  assert.ok(!isMaterial(L('Werk plaatsen kabel', { purchase_price: { amount: 20 } })), '"Werk ..." is werk');
  assert.ok(!isMaterial(L('KEURINGELEK: Keuring elektriciteit')));
  assert.ok(isMaterial(L('Werkbank', { purchase_price: { amount: 20 } })), 'woord met werk erin blijft materiaal');
  { const ws = workLines({ grouped_lines: [
    { section: { title: 'Laadpunt' }, line_items: [L('Laadkabel 32A 22kW 7.5m', { purchase_price: { amount: 90 } })] },
    { section: { title: 'WERK' }, line_items: [L('Plaatsen, aansluiten + configureren', { purchase_price: { amount: 10 } })] },
    { section: { title: 'Opmerkingen' }, line_items: [L('OpmerkingAlg: Opmerking', { extended_description: 'Equalizer aan P1-poort' })] }] });
    assert.deepStrictEqual(ws.groups.map((g) => g.section), ['Laadpunt', 'Opmerkingen'], 'sectie Werk weg, opmerkingen blijven'); }
  assert.ok(isMaterial(L('Aansluiten binnenunit'), false), 'oude offerte zonder aankoopprijzen: wel');
  const w = workLines({ grouped_lines: [{ section: { title: 'Plaatsing' }, line_items: [L('Werkuren', { unit: { name: 'u' } })] }, { section: { title: 'WP' }, line_items: [L('Ecodan', { purchase_price: { amount: 1 } }), L('Montage'), L('Leidingen leggen')] }] });
  assert.deepStrictEqual(w.groups.map((g) => [g.section, g.items.map((i) => i.description)]), [['WP', ['Ecodan']]], 'sectie zonder materiaal valt weg');
  console.log('enkel materiaal OK');
}
(async () => {
  const { MaterialFicheService } = require('../src/projects/materialFicheService');
  let sheets = false;
  const subs = ['01 Offerte & bestelling', '02 Technisch & plannen', "03 Foto's", '05 Facturen'];
  const kids = { DOSSIER: [{ id: 'F01', name: subs[0], folder: {} }, { id: 'F02', name: subs[1], folder: {} }, { id: 'F03', name: subs[2], folder: {} }, { id: 'F05', name: subs[3], folder: {} }],
    F02: [{ id: 'PDF02', name: 'Ontwerp.pdf', size: 5, file: { mimeType: 'application/pdf' } }], F03: [{ id: 'IMG03', name: 'luchtfoto.jpg', size: 3, file: { mimeType: 'image/jpeg' } }] };
  const graph = { downloadUrl: async (d, i, it) => it['@microsoft.graph.downloadUrl'], request: async (m, url) => {
    const c = /items\/([^/?]+)\/children/.exec(url); if (c) return { value: kids[c[1]] || [] };
    const i = /items\/([^/?]+)\?/.exec(url)[1];
    const parent = { sheet1: 'ASB', premie: 'ASB', PDF02: 'F02', IMG03: 'F03', OFFERTE01: 'F01', FACT05: 'F05' }[i];
    return { id: i, name: i, file: {}, parentReference: { id: parent }, '@microsoft.graph.downloadUrl': `https://dl/${i}` };
  } };
  kids.ASB = [{ id: 'sheet1', name: 'sheet1', file: {} }, { id: 'premie', name: 'premie', file: {} }];
  const pool = { query: async (sql, p) => (/FROM project_datasheets/.test(sql) ? { rows: p[0] === 'p-1' && sheets ? [{ name: 'Sheet1', folder_id: 'ASB' }] : [] } : /FROM document_folders/.test(sql) ? { rows: p[0] === 'p-1' ? [{ folder_id: 'DOSSIER' }] : [] } : { rows: [] }) };
  const svc = new MaterialFicheService({ pool, documents: { configured: true, graph, drive: async () => ({ driveId: 'd' }), getSettings: async () => ({ subfolders: subs }) } });
  const d = await svc.werfDocs('p-1');
  assert.deepStrictEqual(d.folders.map((f) => [f.name, f.files.map((x) => x.name)]), [['02 Technisch & plannen', ['Ontwerp.pdf']], ["03 Foto's", ['luchtfoto.jpg']]]);
  assert.strictEqual((await svc.werfDocUrl('p-1', 'PDF02')).url, 'https://dl/PDF02');
  await assert.rejects(svc.werfDocUrl('p-1', 'OFFERTE01'), /hoort niet/, 'offerte niet zichtbaar');
  await assert.rejects(svc.werfDocUrl('p-1', 'FACT05'), /hoort niet/, 'factuur niet zichtbaar');
  assert.deepStrictEqual(await svc.werfDocs('p-zonder-dossier'), { folders: [] });
  sheets = true; // datasheets die de cockpit in de as-builtmap zette wel, het premieattest ernaast niet
  assert.deepStrictEqual((await svc.werfDocs('p-1')).folders.at(-1).files.map((x) => x.name), ['sheet1']);
  assert.strictEqual((await svc.werfDocUrl('p-1', 'sheet1')).url, 'https://dl/sheet1'); await assert.rejects(svc.werfDocUrl('p-1', 'premie'), /hoort niet/);
  console.log('werfdocumenten OK');
})().catch((e) => { console.error(e); process.exit(1); });
