/**
 * Gegevens uit een AREI-keuringsverslag (tekst van de pdf) halen, voor het klantdossier en de aanmelding bij Fluvius.
 * Getest op verslagen van E-Ctrl; bij andere keuringsorganismen blijven niet-herkende velden leeg (zelf aanvullen).
 */
const { validEan } = require('./inspectionService');

const isoDate = (s) => { const m = /(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})/.exec(String(s || '')); return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : null; };
const clean = (s) => { const v = String(s || '').replace(/\s+/g, ' ').trim(); return v || null; };

function kindOf(text) {
  const t = String(text || '').toLowerCase();
  if (/laadpa|laadpunt|laadstation/.test(t)) return 'laad';
  if (/bat+[eo]?rij|opslag/.test(t)) return 'bat';
  if (/zonnepane|fotovolt|photovolt|\bpv\b|productie-?installatie/.test(t)) return 'pv';
  return null;
}

/** Bladzijden uit "-- 3 of 8 --" (pdf-parse). */
function pagesOf(text) {
  const out = []; let last = 0;
  for (const m of String(text || '').matchAll(/-- (\d+) of (\d+) --/g)) { out.push(text.slice(last, m.index)); last = m.index + m[0].length; }
  return out.length ? out : [String(text || '')];
}

/**
 * Toestellen uit "GEGEVENS VAN DE THUISBATTERIJ" en "GEGEVENS VAN DE FOTOVOLTAISCHE INSTALLATIE":
 * [{ role: 'batterij'|'omvormer'|'panelen', brand, model, serial, kva, kwh, wp, count }].
 */
function parseDevices(raw) {
  const out = []; let inside = false; let cur = null; let serialOpen = false;
  const num = (s) => { const m = /\d+(?:[.,]\d+)?/.exec(s || ''); return m ? Number(m[0].replace(',', '.')) : null; };
  const start = (role) => { cur = { role, brand: null, model: null, serial: null, kva: null, kwh: null, wp: null, count: null }; out.push(cur); };
  for (const l0 of String(raw || '').split('\n')) {
    const l = l0.replace(/\s+/g, ' ').trim(); let m;
    if (/^GEGEVENS VAN/i.test(l)) { inside = /THUISBATTERIJ|BATTERIJ|FOTOVOLT|ZONNEPANE/i.test(l); cur = null; serialOpen = false; continue; }
    if (/^SCHEMA.?S,? PLANNEN/i.test(l)) { inside = false; cur = null; serialOpen = false; }
    if (!inside || !l) continue;
    if (/^E-?Ctrl\b|^-- \d+ of|^Administratie\b|^BTW\b|^BELAC\b|^Verslagnummer|^Pagina\b|^R-E-CTRL|^datum:/i.test(l)) { serialOpen = false; continue; }
    if (/^(?:(?:batterij|pv|hybride)[ -]*)?omvormer\b/i.test(l)) { start('omvormer'); serialOpen = false; continue; }
    if (/^batterij(?:en)?\s*\d*$/i.test(l)) { start('batterij'); serialOpen = false; continue; }
    if (/^(?:zonne)?panelen\b/i.test(l)) { start('panelen'); serialOpen = false; continue; }
    if (!cur) continue;
    if ((m = /^(Merk|Type|Serienummer|Totaal vermogen|Vermogen|Aantal)\b\s*(.*)$/i.exec(l))) {
      const [, key, v] = m; const k = key.toLowerCase(); serialOpen = k === 'serienummer';
      if (k === 'merk') { if (cur.brand) start(cur.role); cur.brand = clean(v); } else if (k === 'type') cur.model = clean(v); else if (k === 'serienummer') cur.serial = clean(v);
      else if (k === 'aantal') cur.count = num(v);
      else if (k === 'vermogen') {
        const val = num(v.replace(/^.*?\)/, ''));
        if (/kwh/i.test(v)) cur.kwh = val; else if (/wp/i.test(v)) cur.wp = val; else if (/kva|smax/i.test(v)) cur.kva = val;
      }
    } else if (serialOpen) cur.serial = clean(`${cur.serial || ''}, ${l}`); // tweede serienummer op de volgende regel
  }
  for (const d of out) {
    if (!d.serial) continue;
    // "Bat 1 : ABC 12, Bat 2 : …" en spaties midden in een nummer
    d.serial = d.serial.replace(/\b(?:bat(?:terij)?|omv(?:ormer)?)\.?\s*\d+\s*:\s*/gi, '').split(/\s*[,;]\s*/).map((x) => x.replace(/\s+/g, '')).filter(Boolean).join(', ') || null;
  }
  return out.filter((d) => d.brand || d.model || d.serial || d.kva || d.kwh || d.wp);
}

/** Vaste opbouw van serienummers per merk (vastgesteld op kenplaatjes en verslagen). Onbekend merk: niet te beoordelen. */
const SERIAL_RULES = [
  { brand: /alpha\s*-?ess/i, role: 'omvormer', re: /^ALD\d{12}$/, len: 15 },
  { brand: /alpha\s*-?ess/i, role: 'batterij', re: /^ALP\d{14}$/, len: 17 },
  { brand: /marstek/i, start: /^HVE/, re: /^HVE\d{12}$/, len: 15 },
  { brand: /easee/i, role: 'laadpaal', re: /^E[A-Z0-9]{7}$/, len: 8 },
];
const ROLE_NL = { omvormer: 'omvormer', batterij: 'batterij', laadpaal: 'laadpaal' };

/** Serienummers op het verslag nakijken: { ok, issues: [{ role, brand, model, serial, text }] }; ok = minstens één nummer met bekende opbouw klopt. */
function checkSerials({ kind, brand, model, serial, devices } = {}) {
  const list = (Array.isArray(devices) ? devices : []).filter((d) => d.role !== 'panelen');
  if (kind === 'laad' && !list.length) list.push({ role: 'laadpaal', brand, model, serial, count: 1 });
  const issues = []; let good = 0;
  for (const d of list) {
    const what = `${ROLE_NL[d.role] || 'toestel'}${d.brand || d.model ? ` (${[d.brand, d.model].filter(Boolean).join(' ')})` : ''}`;
    const add = (sn, text) => issues.push({ role: d.role, brand: d.brand || null, model: d.model || null, serial: sn, text });
    const sns = String(d.serial || '').split(/\s*,\s*/).filter(Boolean);
    if (!sns.length) { add(null, `Serienummer van de ${what} ontbreekt.`); continue; }
    if (d.count > 1 && sns.length !== d.count) add(d.serial, `Bij de ${what} staan ${sns.length} serienummer(s) voor ${d.count} toestellen.`);
    for (const sn of sns) {
      const rule = SERIAL_RULES.find((r) => r.brand.test(d.brand || '') && (!r.role || r.role === d.role) && (!r.start || r.start.test(sn)));
      if (!rule) continue;
      if (rule.re.test(sn)) { good += 1; continue; }
      add(sn, sn.length !== rule.len ? `Serienummer ${sn} van de ${what} telt ${sn.length} tekens in plaats van ${rule.len}.` : `Serienummer ${sn} van de ${what} heeft niet de gewone opbouw van dit merk.`);
    }
  }
  return { ok: !issues.length && good > 0, issues };
}

/** Totaal vermogen van de omvormers (kVA); een hybride omvormer die bij batterij én panelen staat telt één keer. */
function inverterKva(devices) {
  const seen = new Set(); let sum = 0;
  for (const d of devices || []) {
    if (d.role !== 'omvormer') continue;
    if (!d.kva) return null; // onvolledig: niet gokken
    if (d.serial) { if (seen.has(d.serial)) continue; seen.add(d.serial); }
    sum += d.kva * (d.count || 1);
  }
  return sum ? Math.round(sum * 100) / 100 : null;
}

function parseReport(raw) {
  const text = String(raw || '').replace(/\r/g, '');
  const line = (re) => { const m = re.exec(text); return m ? clean(m[1]) : null; };
  const lines = text.split('\n').map((l) => l.trim());
  const reportNumber = line(/(?:Verslagnummer|Verslag\s*n(?:r|°)\.?|Attestnummer)\s*:?\s*([A-Z0-9][A-Z0-9./-]{3,40})/i);
  // eigenaar + adres: de regels na "Eigenaar"
  const oi = lines.findIndex((l) => /^eigenaar\s*:?$/i.test(l));
  const ownerRaw = oi >= 0 ? clean(lines[oi + 1]) : null;
  const owner = ownerRaw && !/:$/.test(ownerRaw) ? ownerRaw : null; // een volgend label is geen naam
  const ai = lines.findIndex((l) => /^adres keuring\s*:?$/i.test(l));
  const address = ai >= 0 && /\d/.test(lines[ai + 1] || '') ? clean(`${lines[ai + 1]}, ${lines[ai + 2] || ''}`) : null;
  // organisme: bovenste gegevens; btw-nummer van de keurder (niet dat van de installateur op het schema)
  const vat = /BTW\s*\|?\s*:?\s*(BE\s?[01]\d{3}[. ]?\d{3}[. ]?\d{3})/i.exec(text);
  const org = /^([^|\n]{2,60}?)\s*\|[^\n]*\b\d{4}\b/m.exec(text);
  const eanRaw = /EAN(?:-?\s?code)?[^\d\n]{0,20}((?:\d[ .]?){18})/i.exec(text);
  // "voldoet niet" gaat altijd voor op "voldoet"
  const notOk = /voldoet\s+niet|niet[- ]conform|\bis niet conform/i.test(text);
  const ok = /installatie\s+voldoet\s+aan/i.test(text) || /^conform$/im.test(text);
  // datum: laatste volledige datum vóór "GEGEVENS VAN DE CONTROLE" (blad 1), niet de datum van de wetgeving of het formulier
  const page1 = pagesOf(text)[0].replace(/KB van[^)\n]*/gi, '');
  const labelled = /datum (?:onderzoek|van (?:het onderzoek|de controle)|keuring)\s*:?\s*(\d{1,2}[/.-]\d{1,2}[/.-]\d{4})/i.exec(text);
  const p1 = page1.match(/\b\d{1,2}[/.-]\d{1,2}[/.-]\d{4}\b/g) || [];
  const typeLine = line(/^Type controle\s*:?\s*(.+)$/im);
  const kind = kindOf(typeLine) || kindOf(page1);
  const block = (/GEGEVENS VAN DE LAADPAAL([\s\S]{0,400})/i.exec(text) || [])[1] || '';
  const model = clean((/^Type\s+(.+)$/im.exec(block) || [])[1]);
  const kw = /(\d+(?:[.,]\d+)?)\s*k(?:W|VA)\b/i.exec(model || '');
  const devices = parseDevices(text);
  return {
    reportNumber,
    inspectionDate: isoDate(labelled ? labelled[1] : p1[0]),
    validUntil: isoDate((/uiterlijk\s+v[óo]+r\s+(\d{1,2}[/.-]\d{1,2}[/.-]\d{4})/i.exec(text) || [])[1]),
    result: notOk ? 'niet-conform' : ok ? 'conform' : null,
    organism: org ? clean(org[1]) : null,
    organismVat: vat ? vat[1].replace(/\D/g, '') : null,
    owner, address,
    ean: eanRaw ? validEan(eanRaw[1]) : null,
    eanOnReport: eanRaw ? eanRaw[1].replace(/\D/g, '') : null, // zoals het er staat, ook als het fout is
    eanInvalid: !!(eanRaw && !validEan(eanRaw[1])), // staat er wel, maar het controlecijfer klopt niet
    kind,
    brand: clean((/^Merk\s+(.+)$/im.exec(block) || [])[1]),
    model,
    serial: clean((/^Serienummer\s+(.+)$/im.exec(block) || [])[1]),
    plateKw: kw ? Number(kw[1].replace(',', '.')) : null, // typeplaatje: NIET zomaar het aan te melden vermogen
    devices, inverterKva: inverterKva(devices),
  };
}

/** Bladen met schema's: alles na het laatste blad van het verslag zelf (herkenbaar aan het verslagnummer of "Pagina x van y"). */
function schemaPages(raw, reportNumber) {
  const pages = pagesOf(raw);
  let last = -1;
  pages.forEach((p, i) => { if (/pagina\s+\d+\s+van\s+\d+/i.test(p) || (reportNumber && p.includes(reportNumber))) last = i; });
  if (last < 0 || last >= pages.length - 1) return [];
  return pages.map((_, i) => i).slice(last + 1);
}

async function pdfText(buffer) {
  const { PDFParse } = require('pdf-parse');
  const parser = new PDFParse({ data: new Uint8Array(buffer) });
  try { const r = await parser.getText(); return String(r.text || '').slice(0, 200000); } finally { try { await parser.destroy(); } catch (e) { /* */ } }
}

/** Nieuwe pdf met enkel de opgegeven bladen (0-gebaseerd). */
async function extractPages(buffer, idx) {
  const { PDFDocument } = require('pdf-lib');
  const src = await PDFDocument.load(buffer, { ignoreEncryption: true });
  const out = await PDFDocument.create();
  (await out.copyPages(src, idx.filter((i) => i < src.getPageCount()))).forEach((p) => out.addPage(p));
  return Buffer.from(await out.save());
}

/* ---------- bij welk project hoort het verslag? ---------- */
const STOP = new Set(['en', 'de', 'van', 'der', 'den', 'het', 'familie', 'fam', 'bv', 'nv', 'vzw', 'mr', 'mevr']);
const words = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !STOP.has(w));

/** Score per kandidaat; `sure` enkel als de volledige naam past en er één duidelijke eerste is. */
function matchProjects(parsed, candidates, kindForTitle = kindOf) {
  const own = words(parsed.owner);
  // op het verslag staat de voornaam achteraan; de keurder schrijft die soms fout
  const family = own.length > 1 ? own.slice(0, -1) : [];
  const list = candidates.map((c) => {
    const cw = new Set(words(c.customer));
    const hit = own.filter((w) => cw.has(w)).length;
    const nameFull = own.length > 0 && hit === own.length;
    const sameFamily = !nameFull && family.length > 0 && family.every((w) => cw.has(w));
    let score = hit * 3 + (nameFull ? 3 : sameFamily ? 2 : 0);
    if (hit) {
      if (parsed.kind && kindForTitle(c.title) === parsed.kind) score += 4;
      if (['06a', '06b'].includes(c.phase) || c.standalone) score += 2;
      if (c.day && parsed.inspectionDate && Math.abs(Date.parse(c.day) - Date.parse(parsed.inspectionDate)) <= 4 * 864e5) score += 2;
    }
    if (c.closed) score -= 2; // afgesloten project: enkel als er geen lopend past
    return { ...c, score, nameFull, sameFamily };
  }).sort((a, b) => b.score - a.score || String(a.customer).localeCompare(String(b.customer), 'nl'));
  const [a, b] = list;
  const sure = !!(a && a.nameFull && (!b || a.score - b.score >= 2));
  return { sure, candidates: list };
}

/** Straat + huisnummer + postcode uit "Kerkstraat 57 A, 9270 Laarne"; null als er iets ontbreekt. */
function addressKey(s) {
  const t = String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const m = /^\s*(\D+?)\s*(\d+)\s*([a-z]?)(?![a-z])[^,]*,?.*?\b([1-9]\d{3})\b(?!.*\b[1-9]\d{3}\b)/.exec(t);
  return m ? { street: m[1].replace(/[^a-z]/g, ''), nr: m[2] + m[3], zip: m[4] } : null;
}
function sameAddress(a, b) {
  const x = addressKey(a); const y = addressKey(b);
  return !!(x && y && x.zip === y.zip && x.nr === y.nr && x.street === y.street);
}

/** Alle woorden van de zoekterm moeten (als begin van een woord) in de klantnaam of projecttitel staan. */
function searchProjects(q, all, max = 30) {
  const want = words(q); if (!want.length) return [];
  return all.filter((c) => { const have = words(`${c.customer} ${c.title}`); return want.every((w) => have.some((h) => h.startsWith(w))); })
    .sort((a, b) => Number(a.closed) - Number(b.closed) || String(a.customer).localeCompare(String(b.customer), 'nl')).slice(0, max);
}

/** Zoeken zonder de voornaam (laatste of eerste woord), voor als die op het verslag fout staat. */
function searchFamily(q, all, max = 15) {
  const w = words(q); if (w.length < 2) return [];
  const last = searchProjects(w.slice(0, -1).join(' '), all, max);
  return last.length ? last : searchProjects(w.slice(1).join(' '), all, max);
}
module.exports = { checkSerials, parseDevices, inverterKva, searchFamily, addressKey, sameAddress, searchProjects, parseReport, schemaPages, pdfText, extractPages, matchProjects, kindOf };
