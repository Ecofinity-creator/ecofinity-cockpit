/**
 * Facturatieoverzicht samenstellen (pure functies, getest): per klant de projecten met hun schijven, zoals in de Excel van Isabel.
 *   blauw  = conceptfactuur in Teamleader; oranje = nog te factureren; geen kleur = geboekt (factuurnummer).
 */
const { offerNo } = require('./ledgerImport');

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const num = (v) => (v == null || v === '' ? null : Number(v));
/** "2025 / 303" -> "2025/303" */
const cleanNumber = (n) => (n ? String(n).replace(/\s+/g, '') : null);
/** Zoektekst: zonder accenten en hoofdletters */
const fold = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/** Offertenummer uit de tekst van een factuur: "Onze referentie: 3058", "volgens offerte 2025/3058" -> "3058". */
function offerRef(text) {
  const m = /(?:onze\s+referentie|offerte(?:\s*(?:nr|nummer))?)\s*[.:]?\s*(?:20\d\d\s*\/\s*)?(\d{3,6})\b(?!\s*\/)/i.exec(String(text || '')); return m ? m[1] : null;
}
const refNo = (v) => { const m = /(\d{3,6})\s*$/.exec(String(v || '')); return m ? m[1] : null; };

/** Factuurregels -> { step: "30% na plaatsing", stepTotal: bedrag van die schijf zelf, settled: verrekend in min } (excl. btw). Afgetrokken voorschotten zijn geen verrekening. */
function invoiceLines(grouped) {
  const items = (grouped || []).flatMap((g) => g.line_items || []); let step = ''; let stepTotal = 0; let settled = 0;
  for (const l of items) {
    const d = String(l.description || '').split('\n')[0].trim(); const t = l.total && l.total.tax_exclusive ? Number(l.total.tax_exclusive.amount) : Number(l.quantity) * Number((l.unit_price || {}).amount);
    if (t < 0) { if (!/voorschot|reeds|gefactureerd|betaald|^\d{1,3}\s?%/i.test(d)) settled -= t; } else if (t > 0 && /^\d{1,3}\s?%\s+\S/.test(d)) { if (!step) step = d.slice(0, 60); stepTotal += t; }
  }
  return { step, stepTotal: r2(stepTotal), settled: r2(settled) };
}

const STEPS = [10, 30, 40, 60, 70, 90, 100];
/** Omschrijving van een schijf op basis van het aandeel in de offerte. rest = laatste, nog te factureren deel. */
function stepLabel(excl, total, { first = false, rest = false } = {}) {
  if (!(total > 0)) return rest ? 'nog te factureren' : '100% na uitvoering';
  const raw = (excl / total) * 100; const pct = STEPS.find((s) => Math.abs(s - raw) <= 0.6);
  if (pct == null) return rest ? 'saldo nog te factureren' : `${Math.round(raw)}% tussentijds`;
  if (pct === 100) return '100% na uitvoering';
  if (pct === 30) return first ? '30% bij bestelling' : '30% tussentijds';
  if (pct === 70 || pct === 10) return `${pct}% na opstart`;
  return `${pct}% ${rest ? 'na opstart' : 'na plaatsing'}`;
}

/** Gemiddeld btw-tarief van de offerte (taxes: [{ rate, taxable }]). */
function vatRate(taxes) {
  const l = (Array.isArray(taxes) ? taxes : []).filter((t) => Number(t.taxable) > 0); const base = l.reduce((s, t) => s + Number(t.taxable), 0);
  return base > 0 ? l.reduce((s, t) => s + Number(t.rate) * Number(t.taxable), 0) / base : null;
}

/**
 * deals: [{ dealId, projectId, customerId, customer, title, orderedOn, reference, total, taxes, closed, regie, refs: [ids van project] }]
 * invoices: rijen van tl_invoices; owners: Map factuur-id -> dealId (facturen die de cockpit zelf maakte); titles: Map factuur-id -> titel
 * projects: Map Teamleader-project -> { dealId, title }: facturen van een project zonder deal in de cockpit blijven samen onder die titel
 * excel: laag uit de ingelezen Excel (ledgerImport.excelLayer); eigen aanpassingen in de cockpit gaan altijd voor
 * edits: Map key -> data; items/lines: eigen werken en regels. since: enkel voor bestellingen vanaf die dag klopt het saldo.
 */
function buildLedger({ deals = [], invoices = [], projects = new Map(), owners = new Map(), titles = new Map(), edits = new Map(), items = [], lines = [], excel = null, since = '2023-01-01' }) {
  const byDeal = new Map(); const byRef = new Map(); const work = new Map(); const customers = new Map();
  const ed = (k) => edits.get(k) || {};
  const cust = (id, name) => {
    const k = id || `naam:${fold(name)}`;
    if (!customers.has(k)) { const e = ed(`c:${k}`); customers.set(k, { customerId: k, customer: e.name || name || '(onbekende klant)', note: e.note || (excel && excel.customers.get(k)) || null, items: [] }); }
    return customers.get(k);
  };
  const add = (key, c, base) => {
    const e = ed(key); const w = { key, ...base, lines: [] };
    for (const f of ['title', 'offer', 'ok', 'note']) if (e[f] != null) w[f] = e[f] || null;
    if (e.amount != null && e.amount !== '') { w.amount = r2(e.amount); w.amountEdited = true; }
    if (!w.note && excel && w.dealId && w.offer) w.note = excel.offers.get(offerNo(w.offer)) || null;
    w.done = !!e.done; work.set(key, w); c.items.push(w); return w;
  };
  for (const d of deals) {
    const w = add(`d:${d.dealId}`, cust(d.customerId, d.customer), { title: d.title, offer: d.reference || null, ok: d.orderedOn || null, date: d.orderedOn || null, amount: d.total == null ? null : r2(d.total), note: null,
      dealId: d.dealId, projectId: d.projectId || null, closed: !!d.closed, regie: !!d.regie, rate: vatRate(d.taxes) });
    byDeal.set(d.dealId, w); for (const r of d.refs || []) if (r) byRef.set(r, w);
  }
  for (const m of items) add(`m:${m.id}`, cust(m.customer_id, m.customer_name), { title: 'Nieuw werk', offer: null, ok: null, date: String(m.created_at instanceof Date ? m.created_at.toISOString() : m.created_at || '').slice(0, 10), amount: null, note: null, manual: true, rate: null });

  for (const [ref, p] of projects) if (p.dealId && byDeal.has(p.dealId) && !byRef.has(ref)) byRef.set(ref, byDeal.get(p.dealId));

  const own = new Map(); // eigen regel met een factuurnummer: enkel de omschrijving telt nog zodra Teamleader de factuur kent
  for (const l of lines) if (l.number) own.set(cleanNumber(l.number), l);
  const home = new Map(); const used = new Set();
  const sorted = [...invoices].sort((a, b) => (a.kind === 'creditnota') - (b.kind === 'creditnota') || String(a.invoice_date || '9').localeCompare(String(b.invoice_date || '9')));
  for (const i of sorted) {
    const e = ed(`i:${i.id}`); const xl = excel ? excel.invoices.get(i.id) : null; const number = cleanNumber(i.number); const mine = number ? own.get(number) : null; if (mine) used.add(mine.id);
    let w = (e.item && work.get(e.item)) || (mine && work.get(mine.item_key)) || (owners.has(i.id) && byDeal.get(owners.get(i.id))) || byRef.get(i.project_ref) || byDeal.get(i.deal_ref) || (i.invoice_ref && home.get(i.invoice_ref)) || null;
    const credit = i.kind === 'creditnota';
    if (!w && i.project_ref && projects.has(i.project_ref)) {
      const p = projects.get(i.project_ref); w = work.get(`p:${i.project_ref}`) || add(`p:${i.project_ref}`, cust(i.customer_id, i.customer_name), { title: p.title || 'Project', offer: null, ok: null, date: i.invoice_date || null, amount: null, note: null, rate: null });
      byRef.set(i.project_ref, w);
    }
    if (!w && !credit) { // offertenummer op de factuur, enkel binnen dezelfde klant en als het maar bij één project past
      const c = customers.get(i.customer_id); const ref = i.offer_ref || offerRef(i.title);
      let to = c && ref ? c.items.filter((x) => x.dealId && refNo(x.offer) === ref) : [];
      if (!to.length && c && xl && xl.offer) to = c.items.filter((x) => x.dealId && offerNo(x.offer) === xl.offer); // Isabel zette de factuur bij die offerte
      if (to.length === 1) [w] = to;
    }
    if (!w) {
      w = add(`i:${i.id}`, cust(i.customer_id, i.customer_name), { title: titles.get(i.id) || i.title || (credit ? 'Creditnota' : 'Losse factuur'), offer: null, ok: null, date: i.invoice_date || null, amount: credit ? null : r2(i.excl), note: null, loose: true, rate: null });
    }
    home.set(i.id, w);
    const excl = r2(credit ? -Math.abs(i.excl) : i.excl); const incl = i.incl == null ? null : r2(credit ? -Math.abs(i.incl) : i.incl);
    w.lines.push({ key: `i:${i.id}`, excl, vat: incl == null ? null : r2(incl - excl), incl, number, date: i.invoice_date || null, color: i.status === 'draft' ? 'blauw' : null, paid: i.status === 'matched', credit, url: i.web_url || null,
      label: e.label || (mine && mine.label) || (xl && xl.label) || null, step: i.step || null, stepTotal: Number(i.step_total) || 0, settled: Number(i.settled) || 0 });
  }
  matchByAmount(customers, work);
  for (const l of lines) {
    const w = work.get(l.item_key); if (!w || used.has(l.id)) continue;
    const excl = num(l.excl); const rate = num(l.vat_rate) == null ? w.rate : num(l.vat_rate); const vat = excl == null || rate == null ? null : r2(excl * rate);
    w.lines.push({ key: `l:${l.id}`, own: true, excl, vat, incl: vat == null ? null : r2(excl + vat), number: cleanNumber(l.number), date: l.line_date || null, color: l.color || null, label: l.label || '', rate: num(l.vat_rate) });
  }
  let drafts = 0; let open = 0; let check = 0; let checkCount = 0;
  for (const w of work.values()) {
    w.lines.sort((a, b) => (a.color === 'oranje') - (b.color === 'oranje') || String(a.date || '9').localeCompare(String(b.date || '9')));
    const first = w.lines.find((l) => !l.credit && l.excl > 0);
    for (const l of w.lines) if (!l.label && !l.own) { l.label = l.credit ? 'creditering' : l.step ? `${l.step}${l.settled ? ' (met verrekening)' : ''}` : l.settled && w.amount > 0 && STEPS.some((s) => Math.abs(s - ((l.excl + l.settled) / w.amount) * 100) <= 0.6) ? `${stepLabel(r2(l.excl + l.settled), w.amount, { first: l === first })} (met verrekening)` : w.regie ? 'regie' : !(w.amount > 0) && w.lines.length > 1 ? 'factuur' : stepLabel(l.excl, w.amount, { first: l === first }); l.auto = true; }
    w.invoiced = r2(w.lines.reduce((s, l) => s + (l.excl || 0), 0));
    // saldo: enkel als de offerte gekend is en alle facturen in de periode vallen
    if (!w.done && !w.loose && w.amount > 0 && (w.manual || (w.ok || w.date || '') >= since || w.amountEdited)) {
      // meer- en minwerken op een factuur met een gewone schijf ("70% na opstart" + regels in min) veranderen het totaal, niet het saldo
      w.adjust = r2(w.lines.reduce((s, l) => s + (l.stepTotal > 0 && STEPS.some((p) => Math.abs(p - (l.stepTotal / w.amount) * 100) <= 0.6) ? l.excl - l.stepTotal : 0), 0));
      // korting achteraf via een creditnota (niet: een factuur die helemaal gecrediteerd is): als dat precies het saldo is, valt er niets meer te factureren
      const discount = r2(w.lines.filter((l) => l.credit && !w.lines.some((x) => !x.credit && Math.abs(x.excl + l.excl) <= 0.05)).reduce((s, l) => s - l.excl, 0));
      let rest = r2(w.amount + w.adjust - w.invoiced); if (discount > 0 && Math.abs(rest - discount) <= 1) { w.settled = discount; rest = 0; } const tol = Math.max(1, w.amount * 0.002);
      // verrekening op een factuur (bv. minder panelen geplaatst) die precies het saldo is: niets meer te factureren
      const settled = r2(w.lines.reduce((s, l) => s + (l.settled || 0), 0)); if (settled > 0 && Math.abs(rest - settled) <= 1) w.settled = settled;
      else if (rest > tol) { const vat = w.rate == null ? null : r2(rest * w.rate); w.lines.push({ key: null, rest: true, excl: rest, vat, incl: vat == null ? null : r2(rest + vat), number: null, date: null, color: 'oranje', check: !!w.closed, label: stepLabel(rest, w.amount, { rest: true, first: !w.lines.length }) }); }
      else if (rest < -tol) w.over = r2(-rest);
    }
    // project afgewerkt in de cockpit maar saldo over: vergeten factuur of een koppeling die ontbreekt -> na te kijken, niet "open"
    w.check = w.lines.some((l) => l.check); w.open = w.lines.some((l) => l.color && !l.check); if (w.check) checkCount += 1;
    for (const l of w.lines) { if (l.color === 'blauw') drafts += l.excl || 0; if (l.color === 'oranje') { if (l.check) check += l.excl || 0; else open += l.excl || 0; } }
  }
  const list = [...customers.values()].map((c) => {
    // werken zonder factuur en zonder offertebedrag zeggen niets (bv. regie die nog moet beginnen); eigen werken blijven altijd staan
    const its = c.items.filter((w) => w.lines.length || w.amount > 0 || w.manual || w.note || w.regie);
    its.sort((a, b) => String(a.date || '9').localeCompare(String(b.date || '9')) || String(a.title || '').localeCompare(String(b.title || '')));
    return { ...c, items: its, open: its.some((w) => w.open), check: its.some((w) => w.check) };
  }).filter((c) => c.items.length).sort((a, b) => a.customer.localeCompare(b.customer, 'nl'));
  return { customers: list, totals: { drafts: r2(drafts), open: r2(open), check: r2(check), checkCount, customers: list.length, openCustomers: list.filter((c) => c.open).length } };
}

/**
 * Losse facturen zonder project koppelen aan een bestelling van dezelfde klant als het bedrag exact een gekende schijf is
 * (100, 30, 60, 70 of 10%). Enkel bij een bestelling zonder facturen, en enkel als er maar één mogelijkheid is langs beide kanten.
 */
function matchByAmount(customers, work) {
  for (const c of customers.values()) {
    const loose = c.items.filter((w) => w.loose && w.lines.length === 1 && w.lines[0].excl > 0 && !w.linked); const todo = c.items.filter((w) => w.dealId && !w.lines.length && w.amount > 0);
    if (!loose.length) continue;
    const fits = (w, l) => (!l.lines[0].date || !w.ok || l.lines[0].date >= w.ok) && [1, 0.7, 0.6, 0.3, 0.1].find((p) => Math.abs(l.lines[0].excl - w.amount * p) <= 0.02);
    for (const l of loose) {
      const to = todo.filter((w) => fits(w, l)); if (to.length !== 1) continue; const p = fits(to[0], l);
      if (loose.filter((x) => fits(to[0], x) === p).length !== 1) continue;
      l.linked = to[0]; l.lines[0].guess = true;
    }
    // factuur die precies het saldo is van één project dat al facturen heeft
    const left = (w) => r2(w.amount - w.lines.reduce((s, x) => s + (x.excl || 0), 0));
    const rest = loose.filter((l) => !l.linked); const part = c.items.filter((w) => w.dealId && w.lines.length && w.amount > 0 && !w.done && left(w) > 50);
    for (const l of rest) {
      const fit = (w, x) => (!x.lines[0].date || !w.ok || x.lines[0].date >= w.ok) && Math.abs(x.lines[0].excl - left(w)) <= 0.05;
      const to = part.filter((w) => fit(w, l)); if (to.length === 1 && rest.filter((x) => fit(to[0], x)).length === 1) { l.linked = to[0]; l.lines[0].guess = true; }
    }
    for (const l of loose) if (l.linked) { l.linked.lines.push(l.lines[0]); work.delete(l.key); c.items.splice(c.items.indexOf(l), 1); }
  }
}

module.exports = { offerRef, invoiceLines, buildLedger, stepLabel, vatRate, cleanNumber, fold, r2 };
