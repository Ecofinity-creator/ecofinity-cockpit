const assert = require('assert');
const { PDFDocument } = require('pdf-lib');
const { buildAttest, values, strikes, split2, eanRest } = require('../src/premiums/attest');
const R = require('../src/premiums/premiumRules');
const T = require('../src/mail/mailTemplates');
const { PremiumService } = require('../src/premiums/premiumService');

// soort uit de titel
for (const [t, k] of [['Warmtepompboiler 200L', 'boiler'], ['Warmtpeompboiler', 'boiler'], ['Lucht/lucht warmtepomp leefruimte', 'll'], ['Airco leefruimte', 'll'], ['Lucht-water warmtepomp', 'lw'], ['Geothermische warmtepomp', 'geo'], ['Hybride warmtepomp', 'hybride'],
  ['Warmtepomp', 'wp'], ['Zonneboiler', null], ['Wifi interface warmtepomp', null], ['Zwembad warmtepomp', null], ['Monoblock airco', null], ['Zonnepanelen', null]]) assert.strictEqual(R.kindOf(t), k, t);
assert.deepStrictEqual(split2(12.9), ['12', '90']); assert.deepStrictEqual(split2(0.35), ['0', '35']); assert.deepStrictEqual(split2(null), ['', '']);
assert.strictEqual(eanRest('541448820000000001'), '8820000000001'); assert.strictEqual(eanRest('123'), '');

const form = { name: 'Jan Voorbeeld', street: 'Dorpsstraat 1', city: '9660 Brakel', email: 'jan@example.com', ean: '541448820000000001', placedOn: '2026-12-01', invoiceDate: '2026-12-10', invoiceNumber: '2026 / 999', amountIncl: 1420.93 };
const boiler = { id: 1, kind: 'boiler', brand: 'Atlantic', model: 'Calypso VM150', matchTerms: 'Calypso 150', thermalKw: 2.15, compressorKw: 0.35, label: 'A+', smartGrid: true, hasLabelFile: true };
const ll = { id: 2, kind: 'll', brand: 'Mitsubishi Electric', model: 'MXZ-4F83VF', thermalKw: 9, compressorKw: 1.7, label: 'A++', refrigerant: 'R32', canCool: true, hasLabelFile: true };
const chk = (o) => R.check({ kind: 'boiler', device: boiler, form, totalExcl: 1915, today: '2026-12-26', ...o });
assert.deepStrictEqual(chk({}), { blocks: [], missing: [], warnings: [] });
assert.match(chk({ totalExcl: 900 }).blocks[0], /1\.000/); assert.match(chk({ today: '2028-12-11' }).blocks[0], /2 jaar/); assert.deepStrictEqual(chk({ today: '2028-12-10' }).blocks, []);
assert.match(chk({ device: { ...boiler, smartGrid: false } }).blocks[0], /Smart Grid/); assert.match(chk({ siblings: [{ kind: 'lw', title: 'Lucht-water warmtepomp' }] }).warnings[0], /boiler eerst/);
assert.deepStrictEqual(chk({ siblings: [{ kind: 'll', title: 'x' }] }).warnings, [], 'lucht-lucht mag altijd samen');
const yes = { replacesElectric: false, gasAvailable: true, soleHeating: true, fossilFree: true };
assert.deepStrictEqual(chk({ kind: 'll', device: ll, answers: yes }).blocks, []);
assert.match(chk({ kind: 'll', device: ll, answers: { ...yes, fossilFree: false } }).blocks[0], /fossielvrij/);
assert.deepStrictEqual(chk({ kind: 'll', device: { ...ll, canCool: false }, answers: { ...yes, fossilFree: false, soleHeating: false } }).blocks, []);
assert.match(chk({ kind: 'lw', device: { ...ll, kind: 'lw' }, answers: { ...yes, soleHeating: false } }).blocks[0], /enige centrale/);
assert.match(chk({ kind: 'geo', device: { ...ll, kind: 'geo', label: 'A+' }, answers: yes }).blocks[0], /A\+\+/); assert.ok(chk({ kind: 'll', device: ll, answers: {} }).missing.includes('volledig fossielvrij'));
// eindfactuur: pas als alles geboekt is
const inv = [{ number: '1', date: '2026-11-01', status: 'matched', totalExcl: 574.5 }, { number: '2', date: '2026-12-10', status: 'outstanding', totalExcl: 1340.5, totalIncl: 1420.93 }];
assert.strictEqual(R.finalInvoice(inv, 1915).number, '2'); assert.strictEqual(R.finalInvoice([inv[0]], 1915), null); assert.strictEqual(R.finalInvoice([inv[0], { ...inv[1], status: 'draft' }], 1915), null);
// oud project zonder koppeling: facturen van de klant op bedrag herkennen, enkel als alles klopt
const cust = [{ number: 'x', date: '2026-03-01', status: 'matched', totalExcl: 99 }, ...inv, { number: 'y', date: '2026-12-20', status: 'matched', totalExcl: 3143.65 }];
assert.deepStrictEqual(R.projectInvoices(cust, 1915).map((i) => i.number), ['1', '2']); assert.deepStrictEqual(R.projectInvoices(cust, 3143.65).map((i) => i.number), ['y']);
assert.deepStrictEqual(R.projectInvoices([cust[0], inv[0]], 1915), []); assert.deepStrictEqual(R.projectInvoices(cust, null), []);
// toestel herkennen in de offerte
assert.ok(R.matches(boiler, ['Atlantic Calypso warmtepompboiler 150L'])); assert.ok(!R.matches(boiler, ['Atlantic Calypso warmtepompboiler 1500L']));
assert.ok(R.matches(ll, ['Buitenunit :MXZ-4F83VF Binnenunits'])); assert.ok(!R.matches(ll, ['Buitenunit :MXZ-4F83VF2']), 'ander model');
assert.deepStrictEqual(R.guessDevice('ll', ['Mtisubishi Electric warmtepomp Buitenunit :SUZ-M50VA']), { brand: 'Mitsubishi Electric', model: 'SUZ-M50VA' });
// vakjes op het attest
const c = { company: 'Ecofinity BV', vat: 'BE1025223583', name: 'Jan Tekenaar', rescert: '1234', stamp: ['x'] };
const v = values('ll', { contractor: c, ...form, device: ll, answers: { ...yes }, signedOn: '2026-12-26' });
assert.deepStrictEqual(v.checks, ['A++_3', 'R32', 'nee', 'ja_2', 'ja_3', 'ja_4', 'ja_5']); assert.strictEqual(v.text.kW_13, '9'); assert.strictEqual(v.text.kW_16, '70'); assert.strictEqual(v.text['EAN-code'], '8820000000001');
assert.deepStrictEqual(values('lw', { contractor: c, ...form, device: { ...ll, kind: 'lw' }, answers: yes }).checks, ['A++_2', 'R32', 'nee', 'ja_2', 'ja_4'], 'koelen en fossielvrij enkel bij lucht-lucht');

// niet van toepassing = doorstreept; wat ingevuld is nooit
const st = (k, dev) => strikes(k, values(k, { contractor: c, ...form, device: dev, answers: yes, signedOn: '2026-12-26' }));
assert.deepStrictEqual(st('geo', ll), { blocks: ['lw', 'll', 'hybride'], rows: [['kW_5', 'kW_6'], ['Minimale energie-efficiëntie (Ns)_1', 'Minimale energie-efficiëntie (Ns)_2'], ['andere', 'koelvloeistof in de warmtepomp'], ['ja_3', 'nee_3'], ['ja_5', 'nee_5']] });
assert.deepStrictEqual(st('hybride', { ...ll, ns: 120, refrigerant: 'R454B' }), { blocks: ['geo', 'lw', 'll'], rows: [['kW_23', 'kW_24'], ['ja_2', 'nee_2'], ['ja_3', 'nee_3'], ['ja_5', 'nee_5']] });
assert.ok(!st('ll', ll).rows.flat().some((n) => /^ja/.test(n))); assert.deepStrictEqual(st('boiler', boiler), { blocks: [], rows: [] });

(async () => {
  for (const [k, d] of [['boiler', boiler], ['ll', ll], ['lw', ll], ['geo', ll], ['hybride', { ...ll, ns: 120, refrigerant: 'R454B' }]]) {
    // eslint-disable-next-line no-await-in-loop
    const pdf = await PDFDocument.load(await buildAttest(k, { contractor: c, ...form, name: 'Zoë Škoda 日', device: d, answers: yes, signedOn: '2026-12-26' }));
    assert.strictEqual(pdf.getPageCount(), k === 'boiler' ? 2 : 4); assert.strictEqual(pdf.getForm().getFields().length, 0);
  }
  // enkel de eigenaar van de handtekening tekent; zonder label geen mail
  const signer = { user_id: '7', name: 'Jan', rescert: '1', signature: null };
  let file = { state: 'klaar', pdf: Buffer.from('%PDF-'), device_id: 1, kind: 'boiler', invoice_date: '2026-12-10', form }; let label = null;
  const s = new PremiumService({ client: {}, billing: { teamleaderInvoices: async () => inv, getFinancials: async () => ({ totalExcl: 1915 }) }, pool: { query: async (q) => ({ rows: /FROM premium_signer/.test(q) ? [signer] : /FROM premium_files/.test(q) ? [file] : /label_file/.test(q) ? (label ? [label] : []) : /FROM projects/.test(q) ? [{ project_id: 'p', legacy_project_id: 'L' }] : [] }) } });
  await assert.rejects(() => s.sign('p', { id: 8, name: 'Piet' }), /Enkel Jan/); await assert.rejects(() => s.sign('p', null), /Enkel Jan/);
  await assert.rejects(() => s.saveSigner({ id: 8, role: 'supervisor' }, {}), /Enkel de persoon/); await assert.rejects(() => s.saveSigner(null, {}), /Meld je/);
  await assert.rejects(() => s.mailAttachments('p'), /productlabel/); label = { label_file: Buffer.from('x'), label_name: 'l.png', label_type: 'image/png' };
  assert.deepStrictEqual((await s.mailAttachments('p')).map((a) => a.name), ['Attest aannemer Mijn VerbouwPremie.pdf', 'Europees productlabel.png']);
  const x = await s.mailExtra('p'); assert.strictEqual(x.uiterstedatum, '10 december 2028'); assert.strictEqual(x.facturenlijst, '- factuur 1 van 01/11/2026\n- factuur 2 van 10/12/2026');
  const body = T.render(T.DEFAULT_TEMPLATES.pa.body, { aanspreking: 'Beste Jan', ...x }); assert.deepStrictEqual(T.missingFields(body), []); assert.ok(!/fossiel/.test(body));
  file = { ...file, state: 'todo', pdf: null }; await assert.rejects(() => s.mailExtra('p'), /Teken eerst/);
  await assert.rejects(() => s.saveLabel(1, Buffer.from('<html>evil</html>'), 'x.html'), /pdf, png of jpg/);
  console.log('premiums.test.js OK');
})().catch((e) => { console.error(e); process.exit(1); });

{ // leeg bewaard factuurveld wordt aangevuld, eigen invoer blijft
  const { mergeForm } = require('../src/premiums/premiumService');
  const m = mergeForm({ name: 'A', invoiceNumber: '2026 / 1', amountIncl: 5 }, { name: '', invoiceNumber: '', amountIncl: 7 });
  require('assert').deepStrictEqual(m, { name: '', invoiceNumber: '2026 / 1', amountIncl: 7, placedOn: undefined, invoiceDate: undefined });
}
