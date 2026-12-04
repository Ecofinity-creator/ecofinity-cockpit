/**
 * Facturatieschema's en het opbouwen van conceptfactuurlijnen. Pure functies (getest).
 *
 * Schijf = de factuur die hoort bij het op klaar zetten van een projectfase (Kanban):
 *   30/70        : '01' 30% bij bestelling, '06' 70% na afwerking
 *   30/30/30/10  : '01' 30% bij bestelling, '04' 30% levering materialen, '05' 30% na plaatsing,
 *                  '06' 10% na afwerking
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
};
const DEFAULT_SCHEME = '30/70';
const FINAL_PRODUCTS = ['Documentatie', 'Onderhoud'];

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

/**
 * Schema uit de custom fields van de deal: een veld met waarde "30/30/30/10" (spaties maken niet uit).
 * Geen of andere waarde -> standaard 30/70.
 */
function detectScheme(deal) {
  for (const cf of (deal && deal.custom_fields) || []) {
    const v = String(cf && cf.value != null ? cf.value : '').replace(/\s+/g, '');
    if (v === '30/30/30/10') return '30/30/30/10';
    if (v === '30/70') return '30/70';
  }
  return DEFAULT_SCHEME;
}

/** Zoals detectScheme, maar null als het dealveld geen gekend schema bevat (= te bevestigen). */
function detectSchemeStrict(deal) {
  for (const cf of (deal && deal.custom_fields) || []) {
    const v = String(cf && cf.value != null ? cf.value : '').replace(/\s+/g, '');
    if (SCHEMES[v]) return v;
  }
  return null;
}

function installmentFor(closedPhaseCode, scheme) {
  return (SCHEMES[scheme] || SCHEMES[DEFAULT_SCHEME]).find((i) => i.phase === closedPhaseCode) || null;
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

/** Body voor invoices.draft. */
/**
 * paymentTerm: de betaaltermijn uit de klantgegevens (contacts.info / companies.info -> payment_term).
 * Geen termijn bij de klant -> veld weglaten, dan past Teamleader zijn standaard toe.
 */
function toDraftBody({ customer, departmentId, projectId, sectionTitle, lines, paymentTerm, invoiceDate }) {
  return {
    invoicee: { customer: { type: customer.type, id: customer.id } },
    department_id: departmentId,
    ...(paymentTerm && paymentTerm.type ? { payment_term: paymentTerm.days != null ? { type: paymentTerm.type, days: paymentTerm.days } : { type: paymentTerm.type } } : {}),
    invoice_date: invoiceDate,
    ...(projectId ? { project_id: projectId } : {}),
    grouped_lines: [{
      section: { title: sectionTitle },
      line_items: lines.map((l) => ({
        quantity: l.quantity,
        description: l.description,
        ...(l.extendedDescription ? { extended_description: l.extendedDescription } : {}),
        unit_price: { amount: l.amount, tax: 'excluding' },
        tax_rate_id: l.taxRateId,
        ...(l.productId ? { product_id: l.productId } : {}),
      })),
    }],
  };
}

module.exports = { SCHEMES, DEFAULT_SCHEME, FINAL_PRODUCTS, detectScheme, detectSchemeStrict, installmentFor, pickAcceptedQuotation, buildInvoiceLines, toDraftBody, round2 };
