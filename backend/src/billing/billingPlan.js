/**
 * Facturatieschema's en het opbouwen van conceptfactuurlijnen. Pure functies (getest).
 *
 * Schijf = de factuur die hoort bij het op klaar zetten van een projectfase (Kanban):
 *   30/70        : '01' 30% bij bestelling, '06' 70% na afwerking
 *   30/30/30/10  : '01' 30% bij bestelling, '04' 30% levering materialen, '05' 30% na plaatsing,
 *                  '06' 10% na afwerking
 *   100% na plaatsing : '06' alles na afwerking (geen voorschot)
 *   100% bij ophaling : '03' alles zodra het materiaal binnen is en opgehaald kan worden
 * De laatste schijf krijgt altijd de artikels "Documentatie" en "Onderhoud" (uit de artikeldatabase).
 */
const SCHEMES = {
  '30/70': [
    { phase: '01', key: 'bestelling', pct: 0.3, label: 'Voorschot 30% bij bestelling' },
    { phase: '06', key: 'afwerking', pct: 0.7, label: 'Saldo 70% na afwerking', final: true },
  ],
  '30/30/30/10': [
    { phase: '01', key: 'bestelling', pct: 0.3, label: 'Voorschot 30% bij bestelling' },
    { phase: '04', key: 'levering', pct: 0.3, label: '30% bij levering materialen' },
    { phase: '05', key: 'plaatsing', pct: 0.3, label: '30% na plaatsing' },
    { phase: '06', key: 'afwerking', pct: 0.1, label: 'Saldo 10% na afwerking', final: true },
  ],
  '100% na plaatsing': [
    { phase: '06', key: 'afwerking', pct: 1, label: '100% na plaatsing', final: true },
  ],
  '100% bij ophaling': [
    { phase: '03', key: 'ophaling', pct: 1, label: '100% bij ophaling van het materiaal', final: true },
  ],
};

/** Waarde uit een dealveld of offertetekst -> schema-sleutel (spaties/hoofdletters maken niet uit). */
function normalizeScheme(value) {
  const v = String(value == null ? '' : value).toLowerCase().replace(/\s+/g, ' ').trim();
  const compact = v.replace(/\s+/g, '');
  if (compact === '30/70') return '30/70';
  if (compact === '30/30/30/10') return '30/30/30/10';
  if (/^(100 ?% ?)?(betaling )?na (de )?(plaatsing|installatie|uitvoering)( zonder voorschot)?$/.test(v)) return '100% na plaatsing';
  if (/^(100 ?% ?)?(betaling )?(bij|na) (de )?(op|af)haling( van (het )?materiaal)?$/.test(v)) return '100% bij ophaling';
  return null;
}

/**
 * Schema uit de tekst van de aanvaarde offerte (betalingsvoorwaarden). Eén duidelijk schema -> dat
 * schema; geen of meerdere -> null (= te bevestigen in de cockpit).
 */
function detectSchemeFromQuotation(quotation) {
  const parts = [];
  const walk = (x, key) => {
    if (x == null) return;
    if (typeof x === 'string') { if (!/(^|_)id$/.test(key || '') && x.length < 20000) parts.push(x); return; }
    if (Array.isArray(x)) { x.forEach((y) => walk(y, key)); return; }
    if (typeof x === 'object') Object.entries(x).forEach(([k, v]) => walk(v, k));
  };
  walk(quotation);
  const t = parts.join('\n').toLowerCase().replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');
  const found = new Set();
  if (/30 ?\/ ?30 ?\/ ?30 ?\/ ?10\b/.test(t) || /30 ?%.{0,160}30 ?%.{0,160}30 ?%.{0,160}10 ?%/.test(t)) found.add('30/30/30/10');
  else if (/\b30 ?\/ ?70\b/.test(t) || /30 ?%.{0,160}70 ?%/.test(t)) found.add('30/70');
  if (/(bij|na) (de )?(op|af)haling/.test(t)) found.add('100% bij ophaling');
  if (/zonder voorschot/.test(t) || /(100 ?%|volledig|integraal|geheel).{0,60}na (de )?(plaatsing|installatie|uitvoering)/.test(t)) found.add('100% na plaatsing');
  return found.size === 1 ? [...found][0] : null;
}
const DEFAULT_SCHEME = '30/70';
const FINAL_PRODUCTS = ['Documentatie', 'Onderhoud'];

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

/**
 * Schema uit de custom fields van de deal: een veld met waarde "30/30/30/10" (spaties maken niet uit).
 * Geen of andere waarde -> standaard 30/70.
 */
function detectScheme(deal) {
  return detectSchemeStrict(deal) || DEFAULT_SCHEME;
}

/** Zoals detectScheme, maar null als het dealveld geen gekend schema bevat (= te bevestigen). */
function detectSchemeStrict(deal) {
  for (const cf of (deal && deal.custom_fields) || []) {
    const s = normalizeScheme(cf && cf.value);
    if (s) return s;
  }
  return null;
}

/**
 * Schema voor een nieuw cockpit-project: dealveld en offertetekst. Spreken ze elkaar tegen, of is er
 * geen van beide -> null (te bevestigen). Geeft { scheme, source, conflict }.
 */
function resolveProjectScheme(deal, quotation) {
  const fromDeal = detectSchemeStrict(deal);
  const fromQuote = quotation ? detectSchemeFromQuotation(quotation) : null;
  if (fromDeal && fromQuote && fromDeal !== fromQuote) return { scheme: null, source: null, conflict: `dealveld ${fromDeal}, offerte ${fromQuote}` };
  if (fromDeal) return { scheme: fromDeal, source: 'deal', conflict: null };
  if (fromQuote) return { scheme: fromQuote, source: 'offerte', conflict: null };
  return { scheme: null, source: null, conflict: null };
}

function installmentFor(closedPhaseCode, scheme) {
  return (SCHEMES[scheme] || SCHEMES[DEFAULT_SCHEME]).find((i) => i.phase === closedPhaseCode) || null;
}

/** Schijven van het schema die vóór deze schijf komen. */
function earlierInstallments(scheme, key) {
  const list = SCHEMES[scheme] || [];
  return list.slice(0, Math.max(0, list.findIndex((i) => i.key === key)));
}

/**
 * Welke schijven zijn al gedekt door facturen die NIET via de cockpit gemaakt zijn (manueel in Teamleader)?
 * De facturen worden in volgorde van het schema verdeeld over de schijven die de cockpit zelf nog niet factureerde;
 * een schijf telt als gefactureerd zodra het bedrag er is (marge: 2% of 1 euro). Pure functie, getest.
 * @returns {{covered: Map<string, object[]>, unclear: object[]}} per schijf de facturen; unclear = facturen die geen schijf dekken
 */
function coveredInstallments({ scheme, totalExcl, invoices, cockpitInvoices }) {
  const made = new Set((cockpitInvoices || []).map((r) => r.installment));
  const own = new Set((cockpitInvoices || []).map((r) => r.invoice_id).filter(Boolean));
  const list = (invoices || []).filter((i) => !own.has(i.id) && Number(i.totalExcl) > 0)
    .map((i) => ({ ...i, left: Number(i.totalExcl) })).sort((a, b) => String(a.date || '9999').localeCompare(String(b.date || '9999')));
  const covered = new Map();
  const used = new Set();
  const total = Number(totalExcl) || 0;
  for (const inst of total > 0 ? SCHEMES[scheme] || [] : []) {
    if (made.has(inst.key)) continue;
    const need = total * inst.pct;
    const have = list.reduce((s, i) => s + i.left, 0);
    if (have < need - Math.max(1, need * 0.02)) break; // volgende schijven zijn dan zeker nog niet gefactureerd
    let rest = need;
    const by = [];
    for (const i of list) {
      if (rest <= Math.max(1, need * 0.02)) break;
      if (i.left <= 0) continue;
      const take = Math.min(i.left, rest);
      i.left -= take; rest -= take; by.push(i); used.add(i);
    }
    covered.set(inst.key, by.map((i) => ({ id: i.id, number: i.number, date: i.date, status: i.status })));
  }
  return { covered, unclear: list.filter((i) => !used.has(i)).map((i) => ({ id: i.id, number: i.number, date: i.date, status: i.status })) };
}

/** Meest recente aanvaarde offerte. */
function pickAcceptedQuotation(quotations) {
  return (quotations || [])
    .filter((q) => q && q.status === 'accepted')
    .sort((a, b) => String(b.updated_at || b.created_at || '').localeCompare(String(a.updated_at || a.created_at || '')))[0] || null;
}

/** Per btw-tarief: het btw-tarief-ID dat op de offerte het meest gebruikt werd (bv. "BTW 6% verbouwing"). */
function taxIdsByRate(quotation, taxRatesById) {
  const counts = new Map(); // rate -> Map(id -> n)
  for (const g of quotation.grouped_lines || []) {
    for (const l of g.line_items || []) {
      const id = l.tax && l.tax.id;
      const rate = id && taxRatesById.has(id) ? taxRatesById.get(id) : null;
      if (rate == null) continue;
      if (!counts.has(rate)) counts.set(rate, new Map());
      const m = counts.get(rate);
      m.set(id, (m.get(id) || 0) + 1);
    }
  }
  const out = new Map();
  for (const [rate, m] of counts) out.set(rate, [...m.entries()].sort((a, b) => b[1] - a[1])[0][0]);
  return out;
}

/**
 * Factuurlijnen voor een schijf: per btw-tarief van de offerte één lijn (pct x belastbaar bedrag),
 * met hetzelfde btw-tarief als op de offerte. Laatste schijf: + Documentatie + Onderhoud aan € 0.
 */
function buildInvoiceLines({ quotation, installment, taxRates, products = {} }) {
  const taxRatesById = new Map(taxRates.map((t) => [t.id, Number(t.rate)]));
  const preferred = taxIdsByRate(quotation, taxRatesById);
  const fallbackId = (rate) => {
    const t = taxRates.find((x) => Number(x.rate) === Number(rate));
    return t ? t.id : null;
  };
  const buckets = ((quotation.total && quotation.total.taxes) || []).filter((t) => t.taxable && Number(t.taxable.amount) !== 0);
  const warnings = [];
  const lines = buckets.map((t) => {
    const rate = Number(t.rate);
    const taxRateId = preferred.get(rate) || fallbackId(rate);
    if (!taxRateId) warnings.push(`Geen btw-tarief van ${rate * 100}% gevonden in Teamleader.`);
    return {
      description: buckets.length > 1 ? `${installment.label} (btw ${Math.round(rate * 100)}%)` : installment.label,
      quantity: 1,
      amount: round2(Number(t.taxable.amount) * installment.pct),
      rate,
      taxRateId,
    };
  });
  if (!lines.length) warnings.push('De aanvaarde offerte heeft geen bedrag.');
  if (installment.final) {
    const mainRate = lines.length ? [...lines].sort((a, b) => b.amount - a.amount)[0] : null;
    for (const name of FINAL_PRODUCTS) {
      const p = products[name];
      if (!p) { warnings.push(`Artikel "${name}" niet gevonden in de artikeldatabase.`); continue; }
      lines.push({ description: name, quantity: 1, amount: 0, rate: mainRate ? mainRate.rate : null, taxRateId: mainRate ? mainRate.taxRateId : null, productId: p.id, extendedDescription: p.description || null });
    }
  }
  const totalExcl = round2(lines.reduce((s, l) => s + l.amount * l.quantity, 0));
  return { lines, totalExcl, warnings };
}

const FMT_BE_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Brussels' });
const beDate = (iso) => FMT_BE_DATE.format(new Date(iso));

/**
 * Leverdatum voor de factuur: de datum van de laatste afspraak (tot en met vandaag) die in
 * Teamleader aan de deal gekoppeld is; geen afspraak aan de deal -> aan de klant van de deal.
 * Enkel afspraken vanaf de besteldatum. Meerdaagse afspraak: de einddatum (afgekapt op vandaag).
 * Geen afspraak -> null (veld leeg laten, nooit een datum verzinnen). Pure functie (getest).
 */
function pickDeliveryDate(events, { dealId, customerId, closedAt, today }) {
  const valid = (events || []).filter((e) => e && e.starts_at && beDate(e.starts_at) <= today
    && (!closedAt || beDate(e.starts_at) >= closedAt) && !e.cancelled);
  const has = (e, pred) => (e.links || []).some(pred);
  const byDeal = valid.filter((e) => has(e, (l) => l.type === 'deal' && l.id === dealId));
  const pool = byDeal.length ? byDeal
    : (customerId ? valid.filter((e) => has(e, (l) => (l.type === 'contact' || l.type === 'company') && l.id === customerId)) : []);
  if (!pool.length) return null;
  const last = pool.sort((a, b) => b.starts_at.localeCompare(a.starts_at))[0];
  const end = last.ends_at ? beDate(last.ends_at) : beDate(last.starts_at);
  return end > today ? today : end;
}

/** Leverdatum uit de cockpit: een bestaande datum, niet in de toekomst. */
function validDeliveryDate(d, today = FMT_BE_DATE.format(new Date())) {
  return /^20\d\d-\d\d-\d\d$/.test(String(d || '')) && !Number.isNaN(Date.parse(d)) && new Date(`${d}T12:00:00Z`).toISOString().slice(0, 10) === d && d <= today;
}

/** Body voor invoices.draft. */
/**
 * paymentTerm: de betaaltermijn uit de klantgegevens (contacts.info / companies.info -> payment_term).
 * Geen termijn bij de klant -> veld weglaten, dan past Teamleader zijn standaard toe.
 */
/**
 * Grootboekrekening per lijn: Teamleader koppelt die via de productcategorie (productCategories.list ->
 * ledgers[].ledger_account_number per afdeling). Zonder categorie op de lijn faalt de sync naar Yuki.
 * Geeft het id van de categorie met rekening `ledger` voor deze afdeling (of zonder afdeling: de eerste match).
 */
const DEFAULT_LEDGER_ACCOUNT = String(process.env.DEFAULT_LEDGER_ACCOUNT || '700000');
function pickLedgerCategory(categories, departmentId, ledger = DEFAULT_LEDGER_ACCOUNT) {
  const want = String(ledger).trim();
  const list = (categories || []).filter((c) => c && Array.isArray(c.ledgers));
  const hit = (c, dep) => c.ledgers.some((l) => String(l.ledger_account_number || '').trim() === want && (!dep || (l.department && l.department.id === dep)));
  const exact = departmentId ? list.find((c) => hit(c, departmentId)) : null;
  const any = exact || list.find((c) => hit(c, null));
  return any ? any.id : null;
}

/** Opeenvolgende lijnen met dezelfde titel samen; zonder eigen titel: de algemene. */
function groupLines(lines, title) {
  const out = [];
  for (const l of lines) { const t = l.section || title; if (!out.length || out[out.length - 1].title !== t) out.push({ title: t, lines: [] }); out[out.length - 1].lines.push(l); }
  return out.length ? out : [{ title, lines: [] }];
}

function toDraftBody({ customer, departmentId, projectId, sectionTitle, lines, paymentTerm, invoiceDate, deliveryDate, productCategoryId }) {
  return {
    invoicee: { customer: { type: customer.type, id: customer.id } },
    department_id: departmentId,
    ...(paymentTerm && paymentTerm.type ? { payment_term: paymentTerm.days != null ? { type: paymentTerm.type, days: paymentTerm.days } : { type: paymentTerm.type } } : {}),
    invoice_date: invoiceDate,
    ...(deliveryDate ? { delivery_date: deliveryDate } : {}),
    ...(projectId ? { project_id: projectId } : {}),
    grouped_lines: groupLines(lines, sectionTitle).map((g) => ({
      section: { title: g.title },
      line_items: g.lines.map((l) => ({
        quantity: l.quantity,
        description: l.description,
        ...(l.extendedDescription ? { extended_description: l.extendedDescription } : {}),
        unit_price: { amount: l.amount, tax: 'excluding' },
        tax_rate_id: l.taxRateId,
        ...(l.unitId ? { unit_of_measure_id: l.unitId } : {}),
        ...(l.productId ? { product_id: l.productId } : {}),
        ...((l.productCategoryId || productCategoryId) ? { product_category_id: l.productCategoryId || productCategoryId } : {}),
      })),
    })),
  };
}

module.exports = { SCHEMES, DEFAULT_SCHEME, FINAL_PRODUCTS, detectScheme, detectSchemeStrict, normalizeScheme, detectSchemeFromQuotation, resolveProjectScheme, installmentFor, earlierInstallments, coveredInstallments, pickAcceptedQuotation, buildInvoiceLines, toDraftBody, pickDeliveryDate, validDeliveryDate, pickLedgerCategory, DEFAULT_LEDGER_ACCOUNT, round2 };
