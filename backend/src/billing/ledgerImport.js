/**
 * De facturatie-Excel van Isabel inlezen en vergelijken met de cockpit (pure functies, getest).
 * Zolang Excel en cockpit naast elkaar lopen, is het laatst ingelezen bestand een laag onder de eigen aanpassingen in de cockpit:
 * omschrijvingen van schijven, opmerkingen en rode klantnota's komen eruit; bedragen en facturen blijven uit Teamleader.
 */
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const HEAD = { 2: 'klant', 4: 'offertenummer', 6: 'omschrijving', 7: 'bedrag', 9: 'gefactureerd', 12: 'factuurnummer', 13: 'factuurdatum' };
const FILL = { FFFFC000: 'oranje', FF00B0F0: 'blauw' };
const NOTE_RE = /^\(|^aangifte|^verklaring|^bestelbon|^1Y1-|^btw\b|^\d{1,2}\s?%\s*btw|^\d{1,2}\/\d{1,2}\/\d{4}/i;
const squash = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();

/** Waarde van een exceljs-cel: formule -> resultaat, opgemaakte tekst -> tekst. */
function plain(v) {
  if (v == null || v instanceof Date || typeof v !== 'object') return v == null ? null : v;
  if (v.richText) return v.richText.map((t) => t.text).join('');
  if ('result' in v || 'formula' in v || 'sharedFormula' in v) return v.result == null || (typeof v.result === 'object' && !(v.result instanceof Date)) ? null : v.result;
  return v.text == null ? null : plain(v.text);
}
const fillOf = (c) => { const f = c.fill; return (f && f.type === 'pattern' && f.pattern === 'solid' && f.fgColor && FILL[f.fgColor.argb]) || null; };
const isRed = (c) => !!(c.font && c.font.color && c.font.color.argb === 'FFFF0000');
const isStruck = (c) => !!(c.font && c.font.strike);
const isoDay = (v) => (v instanceof Date && !Number.isNaN(v.getTime()) ? v.toISOString().slice(0, 10) : null);
/** Offertenummer om te koppelen: "Offerte 2026/4113", "2026/4113" en "4113" (zo staat het in Teamleader) -> "4113"; het oude nummer 20210212 blijft zoals het is. */
const offerNo = (v) => { const t = squash(v); const m = /20\d\d\s*\/\s*(\d{1,6})\b/.exec(t) || /^(\d{1,6}|20\d{6})$/.exec(t); return m ? m[1] : null; };
/** Hetzelfde nummer zoals het in de Excel staat, om te tonen. */
const offerText = (v) => { const m = /(20\d\d)\s*\/\s*(\d{1,6})\b/.exec(squash(v)); return m ? `${m[1]}/${m[2]}` : squash(v) || null; };

/**
 * ws: werkblad van exceljs -> { items, invoices, notes, lastDate, lastNumber, rows }
 * items: [{ row, customer, offer, title, amount, state: oranje|blauw|null, openAmount, cancelled, notes }]
 * invoices: { "2026/800": { excl, labels, offers, customer, row, date } }; creditnota's hebben "C" voor het nummer (rood in de Excel).
 */
function parseSheet(ws) {
  let head = 0;
  for (let y = 1; y <= Math.min(ws.rowCount, 10) && !head; y += 1) if (Object.entries(HEAD).every(([x, t]) => squash(plain(ws.getCell(y, Number(x)).value)).toLowerCase().startsWith(t))) head = y;
  if (!head) throw Object.assign(new Error('Dit lijkt niet de facturatie-Excel van Isabel: de kolommen Klant, Offertenummer, … Factuurdatum staan niet op hun plaats.'), { status: 400 });
  const items = []; const invoices = {}; const notes = []; let cust = null; let item = null; let gap = true; let wait = []; // rijen met een bedrag maar zonder nummer: horen bij het factuurnummer eronder, in hetzelfde blok
  for (let y = head + 1; y <= ws.rowCount; y += 1) {
    const row = ws.getRow(y); const cell = (x) => row.getCell(x); const val = (x) => plain(cell(x).value); const num = (x) => (typeof val(x) === 'number' ? val(x) : null);
    const [b, d, f, h, l] = [2, 4, 6, 8, 12].map((x) => squash(val(x))); const g = num(7); const excl = num(9);
    const paint = [8, 9].map((x) => fillOf(cell(x))).filter(Boolean);
    if (!b && !d && !f && !h && !l && g == null && excl == null && !paint.length) { gap = true; wait = []; continue; }
    if (b) {
      const c = cell(2); const start = (offerNo(d) || g != null) && !NOTE_RE.test(b) && !isRed(c);
      if (start || !cust) { wait = wait.filter(() => !gap); cust = { name: b, row: y }; item = null; }
      else if (/^bestelbon/i.test(b) && item) item.notes.push(b); // hoort bij dat ene werk, niet bij de klant
      else if (!isStruck(c)) notes.push({ customer: cust.name, customerRow: cust.row, row: y, text: b });
    }
    const offer = offerNo(d);
    if (cust && (offer || (g > 0 && f) || (!item && (l || paint.length || g != null)))) {
      item = { row: y, customer: cust.name, customerRow: cust.row, offer, offerText: offer ? offerText(d) : null, title: f, amount: g == null ? null : r2(g), state: null, openAmount: 0, invoiced: 0, cancelled: !!offer && isStruck(cell(4)), notes: [] }; items.push(item);
    } else if (item && f && !gap && !isStruck(cell(6)) && !(g < 0)) item.notes.push(f);
    gap = false;
    if (!item) continue;
    if (paint.length && !l) { item.state = paint.includes('oranje') || item.state === 'oranje' ? 'oranje' : 'blauw'; if (excl != null) item.openAmount = r2(item.openAmount + excl); }
    if (l) {
      const nr = l.replace(/\s+/g, ''); const key = (isRed(cell(12)) ? 'C' : '') + nr; const i = invoices[key] || (invoices[key] = { excl: 0, labels: [], offers: [], customer: item.customer, customerRow: item.customerRow, row: y, date: null });
      for (const part of [...wait, { item, excl: excl || 0, h }]) {
        i.excl = r2(i.excl + part.excl); part.item.invoiced = r2(part.item.invoiced + part.excl); if (part.h && !i.labels.includes(part.h)) i.labels.push(part.h);
        if (part.item.offer && !i.offers.includes(part.item.offer) && !(part.excl < 0 && part.item !== item)) i.offers.push(part.item.offer); if (!part.item.offer) i.mixed = true;
      }
      wait = []; i.date = isoDay(val(13)) || i.date;
    } else if (excl != null && !paint.length && !isStruck(cell(9))) wait.push({ item, excl, h });
  }
  if (!Object.keys(invoices).length) throw Object.assign(new Error('Geen enkele factuur gevonden in dit bestand.'), { status: 400 });
  const last = Object.entries(invoices).filter(([k, i]) => i.date && k[0] !== 'C').sort((a, c) => c[1].date.localeCompare(a[1].date) || c[0].localeCompare(a[0], 'nl', { numeric: true }))[0];
  return { items, invoices, notes, lastDate: last ? last[1].date : null, lastNumber: last ? last[0] : null };
}

async function parseExcel(buffer) {
  const ExcelJS = require('exceljs'); const wb = new ExcelJS.Workbook(); // enkel laden als er ingelezen wordt
  try { await wb.xlsx.load(buffer); } catch (e) { throw Object.assign(new Error('Dit bestand is geen leesbare Excel (.xlsx).'), { status: 400 }); }
  if (!wb.worksheets.length) throw Object.assign(new Error('Dit bestand bevat geen werkblad.'), { status: 400 });
  return { ...parseSheet(wb.worksheets[0]), savedAt: wb.modified instanceof Date ? wb.modified.toISOString() : null, savedBy: wb.lastModifiedBy || null };
}

/** Laag voor buildLedger: tekst per factuur, per offerte en per klant (klant gevonden via zijn factuurnummers). */
function excelLayer(x, tlInvoices, cleanNumber) {
  if (!x) return null;
  const byNo = new Map(); for (const i of tlInvoices) { const n = cleanNumber(i.number); if (n) byNo.set((i.kind === 'creditnota' ? 'C' : '') + n, i); }
  const invoices = new Map(); const votes = new Map();
  for (const [k, i] of Object.entries(x.invoices)) {
    const t = byNo.get(k); if (!t) continue;
    if (t.customer_id) { const v = votes.get(i.customerRow) || new Map(); v.set(t.customer_id, (v.get(t.customer_id) || 0) + 1); votes.set(i.customerRow, v); }
    // enkel overnemen als het om hetzelfde bedrag gaat: anders is er in de Excel een nummer of rij verschoven
    if (Math.abs(Math.abs(Number(t.excl)) - Math.abs(i.excl)) <= 1) invoices.set(t.id, { label: i.labels.join(' + ').slice(0, 200) || null, offer: i.offers.length === 1 && !i.mixed ? i.offers[0] : null });
  }
  const offers = new Map(); for (const i of x.items) if (i.offer && i.notes.length) offers.set(i.offer, [...new Set([...(offers.get(i.offer) || []), ...i.notes])]);
  const customers = new Map();
  for (const n of x.notes) { const v = votes.get(n.customerRow); if (v && v.size === 1) { const id = [...v.keys()][0]; customers.set(id, [...new Set([...(customers.get(id) || []), n.text])]); } }
  return { invoices, offers: new Map([...offers].map(([k, v]) => [k, v.join(' · ').slice(0, 1000)])), customers: new Map([...customers].map(([k, v]) => [k, v.join('\n').slice(0, 1000)])) };
}

/**
 * Verschillen tussen de Excel en de cockpit. x: ingelezen Excel; customers: uit buildLedger; tl: rijen van tl_invoices.
 * from: facturen van voor die dag stonden niet volledig in de Excel en tellen niet als ontbrekend. since: vanaf dan kent de cockpit facturen.
 */
function compareExcel(x, { customers, tl, cleanNumber, from = '2026-01-01', since = '2023-01-01' }) {
  const out = { newer: [], missing: [], unknown: [], amount: [], openExcel: [], openCockpit: [], old: [] }; const last = x.lastDate || '0'; const known = new Map();
  for (const i of tl) {
    const n = cleanNumber(i.number); if (!n || i.status === 'draft') continue; const credit = i.kind === 'creditnota'; const k = (credit ? 'C' : '') + n; const excl = r2(credit ? -Math.abs(i.excl) : i.excl); known.set(k, i);
    const e = x.invoices[k]; const line = { number: n, credit, customer: i.customer_name, date: i.invoice_date, cockpit: excl };
    if (e) { if (Math.abs(e.excl - excl) > 0.1) out.amount.push({ ...line, excel: e.excl, row: e.row }); } else if (i.invoice_date > last) out.newer.push(line); else if (i.invoice_date >= from) out.missing.push(line);
  }
  for (const [k, e] of Object.entries(x.invoices)) if (!known.has(k) && (e.date ? e.date >= since : Number(k.replace('C', '').slice(0, 4)) >= Number(since.slice(0, 4)))) out.unknown.push({ number: k.replace('C', ''), credit: k[0] === 'C', customer: e.customer, date: e.date, excel: e.excl, row: e.row });
  const works = new Map(); for (const c of customers) for (const w of c.items) if (w.offer && offerNo(w.offer)) { const k = offerNo(w.offer); works.set(k, [...(works.get(k) || []), { w, c }]); }
  const sheet = new Map(); for (const i of x.items) if (i.offer) sheet.set(i.offer, [...(sheet.get(i.offer) || []), i]);
  const isOpen = (w) => w.lines.some((l) => l.color); const sum = (w) => r2(w.lines.filter((l) => l.color).reduce((s, l) => s + (l.excl || 0), 0));
  for (const i of x.items) {
    if (!i.state || i.cancelled) continue; const rest = i.amount == null ? i.openAmount || null : r2(i.amount - i.invoiced); if (rest != null && Math.abs(rest) <= 1) continue; const base = { offer: i.offerText || i.offer, customer: i.customer, title: i.title, excel: rest, row: i.row };
    const hit = i.offer ? works.get(i.offer) : null;
    if (!hit) { (!i.offer || (i.offerText || '').slice(0, 4) < since.slice(0, 4) ? out.old : out.openExcel).push({ ...base, why: i.offer ? 'offerte niet gevonden in de cockpit' : 'geen offertenummer' }); continue; }
    if (hit.some(({ w }) => isOpen(w))) continue;
    if (hit.some(({ w }) => w.lines.some((l) => l.date > last))) continue; // ondertussen gefactureerd: de Excel loopt gewoon achter
    out.openExcel.push({ ...base, why: hit.some(({ w }) => w.done) ? 'in de cockpit op "niets meer te factureren"' : hit.every(({ w }) => w.amount == null) ? 'offertebedrag onbekend in de cockpit' : hit.some(({ w }) => w.settled || w.adjust < 0) ? 'verrekend op een factuur' : 'volledig gefactureerd volgens Teamleader' });
  }
  for (const [offer, hit] of works) for (const { w, c } of hit) {
    if (!isOpen(w) || !(w.ok && w.ok <= last)) continue; const rows = sheet.get(offer); if (rows && rows.some((i) => i.state && !i.cancelled)) continue;
    out.openCockpit.push({ offer: rows ? rows[0].offerText : offer, customer: c.customer, title: w.title, cockpit: sum(w), row: rows ? rows[0].row : null, why: !rows ? 'staat niet in de Excel' : rows.every((i) => i.cancelled) ? 'geschrapt in de Excel' : 'niet gekleurd in de Excel' });
  }
  for (const k of ['newer', 'missing', 'unknown', 'amount']) out[k].sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')) || a.number.localeCompare(b.number, 'nl', { numeric: true }));
  for (const k of ['openExcel', 'openCockpit', 'old']) out[k].sort((a, b) => a.customer.localeCompare(b.customer, 'nl'));
  return out;
}

module.exports = { parseExcel, parseSheet, excelLayer, compareExcel, offerNo };
