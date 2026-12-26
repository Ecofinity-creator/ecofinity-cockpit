/**
 * Officiële aannemersattesten van Mijn VerbouwPremie invullen (pdf). Pure functies: geen database, geen Teamleader.
 *
 * forms/attest-*.pdf  = het lege formulier, zonder invulvelden (de pdf is dus niet meer aan te passen door de klant)
 * forms/attest-*.json = plaats van elk veld: naam -> [pagina, x, y, breedte, hoogte]
 * Nieuwe versie van de overheid? Beide bestanden vervangen en de veldnamen hieronder nakijken.
 */
const fs = require('fs');
const path = require('path');
const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');

const FORMS = { boiler: { file: 'attest-boiler', version: 'MVP-01-220523' }, warmtepomp: { file: 'attest-warmtepomp', version: 'MVP-03-260501' } };
const LABELS = ['A+', 'A++', 'A+++'];
const REFRIGERANTS = ['R32', 'R134a', 'R407C', 'R404A', 'R410A', 'R290', 'R600a', 'R717', 'R744'];
const cache = new Map();
function form(key) {
  if (!cache.has(key)) {
    const base = path.join(__dirname, 'forms', FORMS[key].file);
    cache.set(key, { pdf: fs.readFileSync(`${base}.pdf`), pos: JSON.parse(fs.readFileSync(`${base}.json`, 'utf8')) });
  }
  return cache.get(key);
}

/** 12.9 -> ['12', '90']: gehelen en twee cijfers na de komma. */
function split2(n) {
  if (n == null || n === '' || !Number.isFinite(Number(n))) return ['', ''];
  const [a, b] = Number(n).toFixed(2).split('.');
  return [a, b];
}
const ymd = (iso) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || '')); return m ? [m[3], m[2], m[1]] : ['', '', '']; };
/** Het formulier drukt "54144" al voor. */
const eanRest = (ean) => { const e = String(ean || '').replace(/\D/g, ''); return e.length === 18 && e.startsWith('54144') ? e.slice(5) : ''; };
const amount = (n) => (n == null ? '' : Number(n).toFixed(2).replace('.', ','));

/** Veldwaarden en vinkjes voor het formulier (getest zonder pdf). */
function values(kind, d) {
  const dev = d.device; const [v1, v2, v3] = ymd(d.placedOn); const [e1, e2, e3] = ymd(d.invoiceDate); const [s1, s2, s3] = ymd(d.signedOn);
  const vat = String(d.contractor.vat || '').replace(/\D/g, '').padStart(10, '0');
  const kbo = [vat.slice(0, 4), vat.slice(4, 7), vat.slice(7, 10)];
  if (kind === 'boiler') {
    const [c1, c2] = split2(dev.compressorKw); const [t1, t2] = split2(dev.thermalKw);
    return { form: 'boiler', checks: LABELS.includes(dev.label) ? [dev.label] : [], text: {
      'naam onderneming': d.contractor.company, 'KBO-nr1': kbo[0], 'KBO-nr2': kbo[1], 'KBO-nr3': kbo[2], 'voor- en achternaam1': d.contractor.name,
      'voor- en achternaam2': d.name, 'straat en en nummer': d.street, 'postnummer en gemeente': d.city, telefoonnummer: d.phone, 'gsm-nummer': d.mobile, 'e-mailadres': d.email, 'EAN-code': eanRest(d.ean),
      dag1: v1, maand1: v2, jaar1: v3, dag2: e1, maand2: e2, jaar2: e3, factuurnummer: d.invoiceNumber, bedrag: amount(d.amountIncl),
      'merk warmtepompboiler': dev.brand, 'type warmtepompboiler': dev.model, kW1: c1, kW2: c2, kW3: t1, kW4: t2, dag3: s1, maand3: s2, jaar: s3 } };
  }
  const B = { geo: { n: 'geothermische warmtepomp', kw: 1, label: ['A+', 'A++_1', 'A+++_1'], ns: 1 }, lw: { n: 'lucht-waterwarmtepomp', kw: 7, label: ['A+_2', 'A++_2', 'A+++_3'], ns: null },
    ll: { n: 'lucht-luchtwarmtepomp', kw: 13, label: ['A+_3', 'A++_3', 'A+++_3#1'], ns: 5 }, hybride: { n: 'hybride lucht-waterwarmtepomp', kw: 19, label: null, ns: 7 } }[kind];
  if (!B) throw new Error(`Onbekende soort toestel: ${kind}`);
  const [t1, t2] = split2(dev.thermalKw); const [c1, c2] = split2(dev.compressorKw);
  const text = {
    'Naam onderneming': d.contractor.company, 'KBO-nummer_1': kbo[0], 'KBO-nummer_2': kbo[1], 'KBO-nummer_3': kbo[2], 'voor- en achternaam_1': d.contractor.name,
    'voor- en achternaam_2': d.name, 'straat en nummer': d.street, 'postnummer en gemeente': d.city, telefoonnummer: d.phone, 'gsm-nummer': d.mobile, 'e-mailadres': d.email, 'EAN-code': eanRest(d.ean),
    dag_1: v1, maand_1: v2, jaar_1: v3, dag_2: e1, maand_2: e2, jaar_2: e3, factuurnummer: d.invoiceNumber, bedrag: amount(d.amountIncl),
    [`merk ${B.n}`]: dev.brand, [`type ${B.n}`]: dev.model, [`kW_${B.kw}`]: t1, [`kW_${B.kw + 1}`]: t2, [`kW_${B.kw + 2}`]: c1, [`kW_${B.kw + 3}`]: c2,
    'RESCERT certificeringsnummer': d.contractor.rescert, 'voor- en achternaam aannemer validatie': d.contractor.name, dag_4: s1, maand_4: s2, jaar_4: s3 };
  if (B.ns && dev.ns != null) { const [n1, n2] = split2(dev.ns); text[`Minimale energie-efficiëntie (Ns)_${B.ns}`] = n1; text[`Minimale energie-efficiëntie (Ns)_${B.ns + 1}`] = n2; }
  const checks = [];
  if (B.label && LABELS.includes(dev.label)) checks.push(B.label[LABELS.indexOf(dev.label)]);
  if (REFRIGERANTS.includes(dev.refrigerant)) checks.push(dev.refrigerant);
  else if (dev.refrigerant) { checks.push('andere'); text['koelvloeistof in de warmtepomp'] = dev.refrigerant; }
  const yn = (v, suffix) => { if (v === true || v === false) checks.push((v ? 'ja' : 'nee') + suffix); };
  const a = d.answers || {};
  yn(a.replacesElectric, '');
  if (kind !== 'hybride') yn(a.gasAvailable, '_2'); // niet in te vullen bij een hybride toestel
  if (kind === 'll') yn(!!dev.canCool, '_3');
  yn(a.soleHeating, '_4');
  if (kind === 'll') yn(a.fossilFree, '_5');
  return { form: 'warmtepomp', checks, text };
}

/** Attest als pdf. signature = png (Buffer) of null: dan is het een voorbeeld met watermerk. */
async function buildAttest(kind, data, signature = null) {
  const v = values(kind, data); const f = form(v.form);
  const doc = await PDFDocument.load(f.pdf);
  const font = await doc.embedFont(StandardFonts.Helvetica); const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const pages = doc.getPages(); const ink = rgb(0, 0, 0.35);
  // tekens die het lettertype niet kent mogen het attest niet laten mislukken
  const safe = (t) => [...String(t == null ? '' : t).replace(/\s+/g, ' ').trim()].map((c) => { try { font.encodeText(c); return c; } catch (e) { return c.normalize('NFD').replace(/[^\x20-\x7e]/g, ''); } }).join('');
  for (const [name, raw] of Object.entries(v.text)) {
    const t = safe(raw); if (!t) continue;
    const p = f.pos[name]; if (!p) throw new Error(`Veld "${name}" bestaat niet op het attest.`);
    let size = 10; while (size > 6 && font.widthOfTextAtSize(t, size) > p[3] - 4) size -= 0.5;
    pages[p[0]].drawText(t, { x: p[1] + 2, y: p[2] + 5, size, font, color: ink });
  }
  for (const name of v.checks) {
    const p = f.pos[name]; if (!p) throw new Error(`Vakje "${name}" bestaat niet op het attest.`);
    const pg = pages[p[0]]; const o = { thickness: 1.4, color: ink };
    pg.drawRectangle({ x: p[1] + 1, y: p[2] + 1, width: p[3] - 2, height: p[4] - 2, borderColor: rgb(0, 0, 0), borderWidth: 0.8 });
    pg.drawLine({ start: { x: p[1] + 2.5, y: p[2] + 2.5 }, end: { x: p[1] + p[3] - 2.5, y: p[2] + p[4] - 2.5 }, ...o });
    pg.drawLine({ start: { x: p[1] + 2.5, y: p[2] + p[4] - 2.5 }, end: { x: p[1] + p[3] - 2.5, y: p[2] + 2.5 }, ...o });
  }
  const h = f.pos.handtekening; const last = pages[h[0]];
  if (signature) {
    const img = await doc.embedPng(signature); const s = Math.min(150 / img.width, 46 / img.height);
    last.drawImage(img, { x: h[1] + 4, y: h[2] + 2, width: img.width * s, height: img.height * s });
  }
  const stamp = v.form === 'boiler' ? [h[1] + 4, h[2] - 34] : [336, 636];
  const c = data.contractor;
  [c.company, ...(c.stamp || [])].forEach((l, i) => last.drawText(safe(l), { x: stamp[0], y: stamp[1] - i * 13, size: i ? 9 : 11, font: i ? font : bold, color: ink }));
  if (!signature) for (const pg of pages) pg.drawText('VOORBEELD', { x: 120, y: 330, size: 60, font: bold, color: rgb(0.8, 0.2, 0.1), opacity: 0.15, rotate: { type: 'degrees', angle: 40 } });
  doc.setTitle('Attest van de aannemer - Mijn VerbouwPremie'); doc.setAuthor(safe(c.company)); doc.setProducer('Ecofinity cockpit'); doc.setCreator('Ecofinity cockpit');
  return Buffer.from(await doc.save());
}

module.exports = { buildAttest, values, split2, eanRest, FORMS, LABELS, REFRIGERANTS };
