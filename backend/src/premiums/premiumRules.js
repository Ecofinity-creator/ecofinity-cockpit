/** Mijn VerbouwPremie: welke soort toestel, en is er recht op een premie? Pure functies (regels van vlaanderen.be, december 2026). */
const { LABELS } = require('./attest');

const KIND_LABEL = { boiler: 'Warmtepompboiler', ll: 'Lucht-luchtwarmtepomp', lw: 'Lucht-waterwarmtepomp', geo: 'Geothermische warmtepomp', hybride: 'Hybride lucht-waterwarmtepomp', wp: 'Warmtepomp (soort kiezen)' };
// werk aan een bestaand toestel, onderdelen of andere toestellen: geen premie
const NOT = /onderbouw|sturing|regeling?|wifi|interface|herstel|wijziging|omkasting|meerprijs|voorbereiding|zwembad|zonn?e?boiler|zonne|nazicht|update|aanpassing|keukenb|kranen|monobl?ock|elektrische boiler|solar buffer|onderdelen|thermostaat|onderhoud|reinig/i;

/** Soort toestel uit de projecttitel, of null als er geen premie bij hoort. */
function kindOf(title) {
  const t = String(title || '');
  if (NOT.test(t)) return null;
  if (/warmt?e?p?e?omp?\s*boiler/i.test(t)) return 'boiler';
  if (/geotherm|bodem/i.test(t)) return 'geo';
  if (/hybride/i.test(t) && /warmtepomp/i.test(t)) return 'hybride';
  if (/\b(lucht|luhct|l)\s*[-/]?\s*water\b/i.test(t)) return 'lw';
  if (/\b(lucht|l)\s*[-/]?\s*(lucht|l)\b|airco/i.test(t)) return 'll';
  if (/warmtepomp|wamrtepomp/i.test(t)) return 'wp';
  return null;
}

const addYears = (iso, n) => { const d = new Date(`${iso}T12:00:00Z`); d.setUTCFullYear(d.getUTCFullYear() + n); return d.toISOString().slice(0, 10); };
const rank = (l) => LABELS.indexOf(l);

/**
 * @returns {{blocks: string[], missing: string[], warnings: string[]}} blocks = geen recht op premie; missing = nog in te vullen voor het attest
 */
function check({ kind, device, form = {}, answers = {}, totalExcl = null, company = false, siblings = [], today }) {
  const blocks = []; const missing = []; const warnings = [];
  if (!['boiler', 'll', 'lw', 'geo', 'hybride'].includes(kind)) missing.push('soort toestel');
  for (const [k, l] of [['name', 'naam van de klant'], ['street', 'straat en nummer'], ['city', 'postnummer en gemeente'], ['placedOn', 'plaatsingsdatum'], ['invoiceDate', 'datum eindfactuur'], ['invoiceNumber', 'factuurnummer'], ['amountIncl', 'bedrag']]) {
    if (form[k] == null || form[k] === '') missing.push(l);
  }
  if (form.invoiceDate && today && addYears(form.invoiceDate, 2) < today) blocks.push('De eindfactuur is ouder dan 2 jaar.');
  if (form.placedOn && form.invoiceDate && form.placedOn > form.invoiceDate) warnings.push('De plaatsing is later dan de eindfactuur. Klopt dat?');
  if (form.ean && !/^54144\d{13}$/.test(String(form.ean).replace(/\s/g, ''))) warnings.push('De EAN-code begint niet met 54144 of heeft geen 18 cijfers: ze komt niet op het attest.');
  if (!form.ean) warnings.push('EAN-code ontbreekt: de klant vult ze zelf in.');
  if (company) warnings.push('Deze klant is een bedrijf. Enkel woningen en appartementen krijgen nog een premie.');
  if (kind === 'boiler' && totalExcl != null && totalExcl < 1000) blocks.push('Het factuurbedrag is lager dan € 1.000 excl. btw.');
  if (!device) missing.push('toestel');
  else {
    if (device.kind !== kind) missing.push('toestel van de juiste soort');
    if (device.thermalKw == null) missing.push('thermisch vermogen van het toestel');
    if (device.compressorKw == null) missing.push('compressorvermogen van het toestel');
    if (kind !== 'boiler' && !device.refrigerant) missing.push('koelvloeistof van het toestel');
    if (kind === 'hybride') {
      if (device.ns == null) missing.push('energie-efficiëntie (Ns) van het pakketlabel'); else if (device.ns < 110) blocks.push('De energie-efficiëntie van het pakketlabel is lager dan 110%.');
    } else if (!device.label) {
      if (kind === 'll') {
        if (device.ns == null) missing.push('productlabel, of de energie-efficiëntie (Ns)');
        else if (device.ns < (Number(device.thermalKw) > 12 ? 137 : 160)) blocks.push(`De energie-efficiëntie is lager dan ${Number(device.thermalKw) > 12 ? 137 : 160}%.`);
      } else missing.push('productlabel van het toestel');
    } else if (rank(device.label) < rank(kind === 'geo' ? 'A++' : 'A+')) blocks.push('Een geothermische warmtepomp heeft minstens label A++ nodig.');
    if (kind === 'll' && Number(device.thermalKw) > 12 && device.label && device.ns == null) warnings.push('Boven 12 kW vraagt het attest ook de energie-efficiëntie (Ns).');
    if (kind === 'boiler') {
      if (device.smartGrid === false) blocks.push('De boiler kan niet reageren op een extern signaal (Smart Grid).');
      else if (device.smartGrid !== true) missing.push('Smart Grid van het toestel (ja of nee)');
    }
    if (kind === 'll' && device.canCool == null) missing.push('of het toestel kan koelen');
    if (!device.hasLabelFile) warnings.push('Er zit nog geen productlabel (bestand) bij dit toestel: nodig om te mailen.');
  }
  if (kind !== 'boiler') {
    const need = (k, l) => { if (typeof answers[k] !== 'boolean') missing.push(l); };
    need('replacesElectric', 'vervanging van elektrische verwarming'); if (kind !== 'hybride') need('gasAvailable', 'aansluitbaar op aardgas'); need('soleHeating', 'enige centrale verwarming');
    if (kind === 'll') {
      need('fossilFree', 'volledig fossielvrij');
      if (device && device.canCool && (answers.soleHeating === false || answers.fossilFree === false)) blocks.push('Een lucht-luchtwarmtepomp die kan koelen krijgt enkel een premie als ze de enige centrale verwarming is én de woning volledig fossielvrij is.');
    }
    if (kind === 'lw' && answers.soleHeating === false) blocks.push('Een lucht-waterwarmtepomp moet de enige centrale verwarming zijn.');
  }
  const other = siblings.filter((s) => (kind === 'boiler' ? ['lw', 'geo', 'hybride', 'wp'].includes(s.kind) : kind !== 'll' && s.kind === 'boiler'));
  if (other.length) warnings.push(`Deze klant heeft ook: ${other.map((s) => s.title).join(', ')}. Twee premies kan enkel als de boiler eerst geplaatst én eerst gefactureerd is.`);
  return { blocks: [...new Set(blocks)], missing: [...new Set(missing)], warnings };
}

/** Eindfactuur: alles gefactureerd en geboekt -> de laatste factuur. Anders null. */
function finalInvoice(invoices, totalExcl) {
  const booked = (invoices || []).filter((i) => i.status && i.status !== 'draft' && Number(i.totalExcl) > 0);
  const total = Number(totalExcl) || 0;
  if (!booked.length || !total || booked.reduce((s, i) => s + Number(i.totalExcl), 0) < total - Math.max(1, total * 0.02)) return null;
  return booked.sort((a, b) => String(a.date || '').localeCompare(String(b.date || ''))).at(-1);
}

/**
 * Oud project zonder koppeling met de facturen: uit alle facturen van de klant die van dit project halen op bedrag
 * (30/70, 30/30/30/10 of 100% van de offerte). Enkel als het volledige plaatje klopt; anders [] en kiest de gebruiker zelf.
 */
function projectInvoices(invoices, totalExcl) {
  const total = Number(totalExcl) || 0; if (!total) return [];
  const list = (invoices || []).filter((i) => i.status && i.status !== 'draft').sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')));
  for (const parts of [[0.3, 0.7], [0.3, 0.3, 0.3, 0.1], [1]]) {
    const picked = []; let from = 0;
    for (const p of parts) {
      const k = list.findIndex((i, n) => n >= from && Math.abs(Number(i.totalExcl) - total * p) <= Math.max(0.05, total * p * 0.001));
      if (k < 0) break;
      picked.push(list[k]); from = k + 1;
    }
    if (picked.length === parts.length) return picked;
  }
  return [];
}

/** Past dit toestel bij de tekst van de offerte? Elk woord van een zoekterm moet in dezelfde lijn staan. */
function matches(device, lines) {
  const terms = [device.model, ...String(device.matchTerms || '').split(',')].map((t) => String(t || '').trim()).filter((t) => t.length >= 3);
  const esc = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return Math.max(0, ...terms.map((t) => {
    const res = t.split(/\s+/).map((w) => new RegExp(`(?<![A-Za-z0-9])${esc(w)}(?!${/^\d+$/.test(w) ? '\\d' : '[A-Za-z0-9]'})`, 'i'));
    return lines.some((l) => res.every((r) => r.test(l))) ? t.length : 0;
  }));
}
/** Merk en type uit de offerte, als voorzet voor een nieuw toestel. */
function guessDevice(kind, lines) {
  const s = lines.join('\n');
  const brand = (/(mitsubishi electric|mitsubishi|mtisubishi electric|atlantic|vaillant|stiebel eltron|daikin|panasonic|nibe|ariston|bosch|viessmann|lg|samsung)\b/i.exec(s) || [])[1] || '';
  const model = kind === 'boiler' ? (/((?:explorer|calypso|arostor)[^\n|]{0,30}?\d{2,3}\s*L?)\b/i.exec(s) || [])[1]
    : (/\b((?:MXZ|MUZ|SUZ|PUZ|PUHZ|MUFZ|PUD)-[A-Z0-9]+(?:-E\d)?|VW[FL] ?\d+(?:\/\d+)?)/.exec(s) || [])[1];
  return { brand: /mtisubishi|mitsubishi/i.test(brand) ? 'Mitsubishi Electric' : brand.replace(/\b\w/g, (c) => c.toUpperCase()), model: model ? model.replace(/warmt\S*boiler/i, '').replace(/\s+/g, ' ').trim() : '' };
}

module.exports = { KIND_LABEL, kindOf, check, finalInvoice, projectInvoices, matches, guessDevice, addYears };
