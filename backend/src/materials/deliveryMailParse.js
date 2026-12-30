/**
 * Leveringsmails van leveranciers lezen (pure functies, getest):
 *  - is het een leveringsmail? (geladen / verzonden / geleverd / leveringsbon)
 *  - status, leverdatum, zendingsnummer, track & trace-link
 *  - referenties (meestal de klantnaam die wij bij het bestellen opgaven)
 *  - welk project past erbij?
 */
const { nextWorkday } = require('../planning/outOfOfficeService');

const MONTHS = { jan: 1, januari: 1, january: 1, feb: 2, februari: 2, february: 2, maa: 3, mrt: 3, maart: 3, march: 3, mar: 3, apr: 4, april: 4,
  mei: 5, may: 5, jun: 6, juni: 6, june: 6, jul: 7, juli: 7, july: 7, aug: 8, augustus: 8, august: 8, sep: 9, sept: 9, september: 9,
  okt: 10, oct: 10, oktober: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12 };

const DELIVERY_WORDS = /\b(orderbevestiging|bestelbevestiging|opdrachtbevestiging|order\s*confirmation|auftragsbest\w*|confirmation\s+de\s+commande|geladen|verzonden|verstuurd|onderweg|geleverd|afgeleverd|levering|leveringsbon|leverbon|leverdatum|leveringsdatum|pakbon|zending|track\s*(&|and)?\s*trace|delivery|delivered|shipped|dispatched|shipment|packing\s*slip|lieferschein|livraison|bon de livraison)\b/i;
const STATUS_DELIVERED = /\b(is\s+(af)?geleverd|werd\s+(af)?geleverd|(af)?geleverd\s+op|delivered|livré)\b/i;
const STATUS_SHIPPED = /\b(geladen|verzonden|verstuurd|onderweg|vertrokken|shipped|dispatched|on its way|expédié)\b/i;
const STATUS_CONFIRMED = /\b(orderbevestiging|bestelbevestiging|opdrachtbevestiging|bevestiging\s+van\s+(uw|je|jouw)\s+(bestelling|order)|order\s*confirmation|auftragsbest\w*|confirmation\s+de\s+commande)\b/i;
const STATUS_READY = /\b(staat klaar|ligt klaar|klaar voor afhaling|kan afgehaald|ready for pick-?up)\b/i;

const pad = (n) => String(n).padStart(2, '0');
const iso = (y, m, d) => {
  const yy = y < 100 ? 2000 + y : y;
  if (m < 1 || m > 12 || d < 1 || d > 31 || yy < 2020 || yy > 2100) return null;
  const dt = new Date(Date.UTC(yy, m - 1, d));
  return dt.getUTCMonth() === m - 1 ? `${yy}-${pad(m)}-${pad(d)}` : null;
};
/** Maandag van ISO-week w in jaar y. */
function isoWeekMonday(y, w) {
  if (!(w >= 1 && w <= 53)) return null;
  const jan4 = new Date(Date.UTC(y, 0, 4));
  const mon = new Date(jan4); mon.setUTCDate(jan4.getUTCDate() - ((jan4.getUTCDay() + 6) % 7) + (w - 1) * 7);
  return mon.toISOString().slice(0, 10);
}
/** Eerste datum in een stuk tekst (dd/mm/jjjj, dd-mm-jj, 16 december 2026, 2026-12-16). */
function firstDate(t) {
  const s = String(t || '');
  let m = /\b(20\d\d)-(\d{1,2})-(\d{1,2})\b/.exec(s);
  if (m) return iso(+m[1], +m[2], +m[3]);
  m = /\b(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})\b/.exec(s);
  if (m) return iso(+m[3], +m[2], +m[1]);
  m = /\b(\d{1,2})\s+([a-zé]{3,10})\.?\s+(20\d\d)\b/i.exec(s);
  if (m && MONTHS[m[2].toLowerCase()]) return iso(+m[3], MONTHS[m[2].toLowerCase()], +m[1]);
  return null;
}

/** Sterker signaal, enkel op het onderwerp: voor afzenders die (nog) geen gekende leverancier zijn. */
const STRONG_SUBJECT = /(orderbevestiging|bestelbevestiging|opdrachtbevestiging|order\s*confirmation|auftragsbest|leveringsbon|leverbon|pakbon|delivery\s*(note|order)|packing\s*slip|\bis\s+(geladen|verzonden|verstuurd|onderweg)|(bestelling|order|levering|zending)\b.{0,40}\b(verzonden|geladen|onderweg|klaar|geleverd|shipped|dispatched))/i;
function looksLikeSupplierMail(subject) {
  const s = String(subject || '');
  return !/^\s*(re|antw|aw|fw|fwd|tr|wg)\s*:/i.test(s) && STRONG_SUBJECT.test(s);
}
const NO_DELIVERY = /\b(factuur|facturen|invoice|creditnota|credit\s*note|aanmaning|herinnering|rekeninguittreksel|offerte|prijsaanvraag)\b/i;
/** Ziet dit eruit als een leveringsmail? De pdf telt enkel mee als de mail geen factuur, offerte, … is (daar staat ook "levering" in). */
function looksLikeDelivery({ subject = '', text = '', pdfText = '' } = {}) {
  if (DELIVERY_WORDS.test(`${subject}\n${text}`)) return true;
  return !NO_DELIVERY.test(`${subject}\n${text}\n${String(pdfText).slice(0, 600)}`) && DELIVERY_WORDS.test(pdfText);
}
/** Link in een mail die geen track & trace is: leesbevestiging (onzichtbaar beeldje), afbeelding, "bekijk online". */
const NOT_TRACKING = /\/mail\/(tracking\/open|view|unsubscribe)|\.(gif|png|jpe?g|svg|webp)(\?|$)|unsubscribe|uitschrijven/i;

const DATE_LABEL = /(verwachte\s+lever(ings)?datum|voorziene\s+lever(ings)?datum|lever(ings)?datum|leverdag|levering\s+(op|voorzien|gepland)|verwachte\s+levering|wordt\s+geleverd\s+op|geleverd\s+op|afgeleverd\s+op|delivery\s+date|expected\s+delivery|date\s+de\s+livraison|liefertermin|lieferdatum)\s*[:\-]?\s*([^\n]{0,40})/ig;

/** Status, datum, zending en link uit onderwerp + tekst + PDF-tekst. */
function extract({ subject = '', body = '', pdfText = '', receivedAt = null } = {}) {
  const all = `${subject}\n${body}\n${pdfText}`;
  const head = `${subject}\n${body}`;
  let status = 'onbekend';
  if (STATUS_DELIVERED.test(head)) status = 'geleverd';
  else if (STATUS_SHIPPED.test(head)) status = 'verzonden';
  else if (STATUS_READY.test(head)) status = 'klaar';
  else if (STATUS_CONFIRMED.test(head) || STATUS_CONFIRMED.test(pdfText)) status = 'bevestigd';
  else if (STATUS_SHIPPED.test(pdfText)) status = 'verzonden';

  let date = null; let dateSource = null;
  for (const m of all.matchAll(DATE_LABEL)) { const d = firstDate(m[m.length - 1]); if (d) { date = d; dateSource = 'mail'; break; } }
  if (!date) {
    // "Leverweek 51" / "levering week 51/2026" -> maandag van die week
    const w = /\b(?:lever(?:ings)?week|leverweek|levering\s+(?:in\s+)?week|delivery\s+week|week\s+van\s+levering|kw)\s*[:.]?\s*(\d{1,2})(?:\s*[/-]\s*(20\d\d))?/i.exec(all);
    if (w) { const d = isoWeekMonday(+(w[2] || new Date(receivedAt || Date.now()).getUTCFullYear()), +w[1]); if (d) { date = d; dateSource = 'week'; } }
  }
  const received = receivedAt ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Brussels' }).format(new Date(receivedAt)) : null;
  if (!date && received) {
    if (status === 'geleverd') { date = received; dateSource = 'ontvangen'; }
    else if (status === 'verzonden') { date = nextWorkday(received); dateSource = 'geschat'; }
  }
  const urls = [...all.matchAll(/https?:\/\/[^\s<>"')\]]+/gi)].map((m) => m[0].replace(/[.,;:]+$/, ''));
  const tracking = urls.find((u) => !NOT_TRACKING.test(u) && /track|trace|zending|shipment|sendung|colis|parcel|order\b/i.test(u)) || null;
  const ship = /\b(zending|zendingsnummer|shipment|tracking(?:\s*number)?|trackid|vrachtbrief|colli\s*nr)\s*[:#]?\s*([A-Z0-9-]{5,})/i.exec(all);
  const order = /\b(bestel(ling)?(nummer|nr)?|order(nummer|nr| number| no)?|ordernr|uw\s+order|leveringsbon|leverbon|delivery\s*note)\s*[:#]?\s*([0-9][0-9A-Z-]{4,})/i.exec(all);
  // nummers zoals Odoo ze maakt (bv. Project Zero / Ecostal): SO143641 en P0WH/SHIP/51138
  const so = /\bSO\d{5,}\b/.exec(all);
  const odooShip = /\b[A-Z0-9]{2,8}\/(?:SHIP|OUT)\/\d{3,}\b/.exec(all);
  return { status, date, dateSource, trackingUrl: tracking, shipmentNo: ship ? ship[2] : odooShip ? odooShip[0] : null, orderNo: order ? order[5] : so ? so[0] : null };
}

/** Referenties die wij opgaven (klantnaam, werfreferentie). */
function references({ subject = '', body = '', pdfText = '' } = {}) {
  const out = [];
  const add = (v) => { const t = String(v || '').replace(/\s+/g, ' ').trim().replace(/^[:\-–\s]+|[,.;\s]+$/g, ''); if (t && t.length >= 3 && t.length <= 80 && !out.includes(t)) out.push(t); };
  let m = /\b(?:uw|je|jouw)\s+bestelling\s+(.{3,60}?)\s+(?:is|werd|wordt|staat|ligt)\b/i.exec(subject);
  if (m) add(m[1]);
  const text = `${subject}\n${body}\n${pdfText}`;
  const re = /\b(?:uw\s+ref(?:erentie)?|jouw\s+ref(?:erentie)?|klantreferentie|referentie\s+klant|ref(?:erentie)?\s+klant|your\s+ref(?:erence)?|customer\s+ref(?:erence)?|werf|project|ref)\s*\.?\s*[:#]\s*([^\n]{3,80})/ig;
  for (const x of text.matchAll(re)) add(x[1].split(/\s{3,}|\t|\s\|\s/)[0]);
  return out;
}

const STOP = new Set(['familie', 'fam', 'fam.', 'gezin', 'bv', 'nv', 'bvba', 'vof', 'comm.v', 'cv', 'de', 'van', 'der', 'den', 'het', 'en', '&', 'mr', 'mevr', 'dhr', 'mevrouw', 'meneer']);
const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const words = (s) => norm(s).split(/[^a-z0-9]+/).filter((w) => w.length >= 2);
/** Kenmerkende woorden van een klantnaam (zonder "familie", "bv", tussenvoegsels). */
const nameKeys = (name) => words(name).filter((w) => !STOP.has(w) && w.length >= 3);

/**
 * Welk project? Enkel projecten die op materiaal wachten. Score per project:
 *  - besteldnummer van het project staat in de mail: 100
 *  - alle kenmerkende woorden van de klantnaam in een referentie: 80
 *  - alle woorden in de volledige tekst: 50 (minder zeker)
 *  - zelfde leverancier als bij het project ingesteld: +10
 * Automatisch koppelen: één project met >= 80 en geen tweede kandidaat (>= 30).
 */
function matchProjects({ refs = [], fullText = '', supplierId = null, orderNo = null } = {}, projects = []) {
  const refWords = refs.map((r) => new Set(words(r)));
  const textWords = new Set(words(fullText));
  const fullNorm = norm(fullText);
  const scored = projects.map((p) => {
    const keys = nameKeys(p.customer);
    let score = 0; const why = [];
    if (p.orderRef && String(p.orderRef).length >= 4 && fullNorm.includes(norm(p.orderRef))) { score = 100; why.push('bestelreferentie'); }
    if (keys.length && refWords.some((set) => keys.every((k) => set.has(k)))) { if (score < 80) score = 80; why.push('klantnaam in referentie'); }
    else if (keys.length && keys.every((k) => textWords.has(k))) { if (score < 50) score = 50; why.push('klantnaam in de tekst'); }
    else if (keys.length >= 2 && refWords.some((set) => keys.filter((k) => set.has(k)).length >= Math.ceil(keys.length / 2))) { if (score < 30) score = 30; why.push('deel van de naam'); }
    if (score && supplierId && p.supplierId === supplierId) { score += 10; why.push('zelfde leverancier'); }
    if (score && orderNo && p.orderRef && norm(p.orderRef) === norm(orderNo)) score = Math.max(score, 100);
    return { projectId: p.projectId, customer: p.customer, title: p.title || null, phase: p.phase || null, score, why };
  }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score);
  const top = scored[0];
  const auto = !!(top && top.score >= 80 && !(scored[1] && scored[1].score >= 30));
  return { auto, best: top || null, candidates: scored.slice(0, 6) };
}

/** Domein van een e-mailadres of URL; leverancier herkennen aan het afzenderdomein. */
const domainOf = (s) => {
  const t = String(s || '').trim().toLowerCase();
  if (t.includes('@')) return t.split('@').pop().replace(/[>\s]+$/, '');
  try { return new URL(/^https?:\/\//.test(t) ? t : `https://${t}`).hostname.replace(/^www\./, ''); } catch (e) { return null; }
};
function supplierDomains(s) {
  const list = String(s.mail_domains || '').split(/[\s,;]+/).map((d) => d.trim().toLowerCase().replace(/^@/, '')).filter(Boolean);
  for (const v of [s.email, s.reminder_email]) { const d = domainOf(v); if (d) list.push(d); }
  return [...new Set(list.filter((d) => /\./.test(d)))];
}
function supplierFor(fromAddress, suppliers) {
  const d = domainOf(fromAddress);
  if (!d) return null;
  let best = null; let len = 0;
  for (const s of suppliers) {
    for (const dom of supplierDomains(s)) {
      if ((d === dom || d.endsWith(`.${dom}`)) && dom.length > len) { best = s; len = dom.length; }
    }
  }
  return best;
}

module.exports = { isoWeekMonday, looksLikeSupplierMail, looksLikeDelivery, extract, references, matchProjects, supplierFor, supplierDomains, domainOf, firstDate, nameKeys };
