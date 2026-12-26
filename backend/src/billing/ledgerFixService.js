/**
 * Ontbrekende grootboekrekening op facturen aanvullen (de sync Teamleader -> Yuki loopt erop vast).
 *
 * Een factuurlijn krijgt haar rekening via de productcategorie. De eerste conceptfacturen van de cockpit hadden die niet.
 *  - nakijken: enkel lezen; alle facturen sinds de eerste cockpitfactuur;
 *  - aanvullen: enkel de productcategorie van lijnen ZONDER categorie; al de rest wordt ongewijzigd teruggestuurd
 *    (Teamleader vervangt de lijnen in hun geheel). Concept: invoices.update, geboekt: invoices.updateBooked.
 *  - na elke factuur opnieuw ophalen en vergelijken. Wijkt er iets af, dan stopt alles. De oude toestand blijft bewaard.
 */
const plan = require('./billingPlan');

const fail = (status, message) => Object.assign(new Error(message), { status });
const ID_RE = /^[0-9a-f-]{36}$/i;
const money = (m) => (m && m.amount != null ? Math.round(Number(m.amount) * 100) : null);
const linesOf = (inv) => (inv.grouped_lines || []).flatMap((g) => g.line_items || []);
const missingCount = (inv) => linesOf(inv).filter((l) => !(l.product_category && l.product_category.id)).length;

/** Reden waarom we deze factuur niet automatisch durven aanpassen, of null (pure functie, getest). */
function unsafe(inv) {
  if ((inv.discounts || []).length) return 'factuur met een algemene korting';
  for (const l of linesOf(inv)) {
    if (l.withheld_tax) return 'factuur met een inhouding';
    if (!l.tax || !l.tax.id) return 'lijn zonder btw-tarief';
    if (!l.unit_price || l.unit_price.amount == null || (l.unit_price.tax && l.unit_price.tax !== 'excluding')) return 'lijn zonder gewone eenheidsprijs';
    if (l.discount && l.discount.type !== 'percentage') return 'lijn met een onbekende korting';
    if (!l.description) return 'lijn zonder omschrijving';
  }
  return null;
}

/** Alle lijnen zoals ze zijn, met de categorie enkel waar ze ontbreekt (pure functie, getest). */
function withCategory(inv, categoryId) {
  return (inv.grouped_lines || []).map((g) => ({
    ...(g.section && g.section.title ? { section: { title: g.section.title } } : {}),
    line_items: (g.line_items || []).map((l) => ({
      quantity: l.quantity,
      description: l.description,
      ...(l.extended_description ? { extended_description: l.extended_description } : {}),
      ...(l.unit && l.unit.id ? { unit_of_measure_id: l.unit.id } : {}),
      unit_price: { amount: l.unit_price.amount, tax: 'excluding' },
      tax_rate_id: l.tax.id,
      ...(l.discount ? { discount: { type: l.discount.type, value: l.discount.value } } : {}),
      ...(l.product && l.product.id ? { product_id: l.product.id } : {}),
      product_category_id: (l.product_category && l.product_category.id) || categoryId,
    })),
  }));
}

/** Wat moet na het aanvullen exact gelijk gebleven zijn (alles behalve de categorie). */
function fingerprint(inv) {
  const t = inv.total || {};
  return JSON.stringify({
    number: inv.invoice_number || null, date: inv.invoice_date || null, due: inv.due_on || null, status: inv.status, paid: !!inv.paid,
    customer: inv.invoicee && inv.invoicee.customer ? inv.invoicee.customer.id : null, project: inv.project ? inv.project.id : null, deal: inv.deal ? inv.deal.id : null,
    ref: inv.payment_reference || null, note: inv.note || null, excl: money(t.tax_exclusive), incl: money(t.tax_inclusive), payable: money(t.payable), toPay: money(t.due),
    groups: (inv.grouped_lines || []).map((g) => [(g.section && g.section.title) || null, (g.line_items || []).map((l) => [Number(l.quantity), l.description, l.extended_description || null,
      l.unit_price && Number(l.unit_price.amount), l.tax && l.tax.id, l.unit ? l.unit.id : null, l.discount ? Number(l.discount.value) : null, l.product ? l.product.id : null])]),
  });
}

class LedgerFixService {
  constructor({ client, pool, billing }) { this.client = client; this.pool = pool; this.billing = billing; this.state = null; this._busy = false; }

  async _cockpitIds() {
    const r = await this.pool.query(`SELECT invoice_id, created_at AS at FROM cockpit_invoices WHERE invoice_id IS NOT NULL
      UNION SELECT invoice_id, COALESCE(invoiced_at, now()) FROM loose_orders WHERE invoice_id IS NOT NULL
      UNION SELECT invoice_id, now() FROM interventions WHERE invoice_id IS NOT NULL`);
    return r.rows.filter((x) => ID_RE.test(x.invoice_id));
  }

  async _info(id) { return (await this.client.call('invoices.info', { id })).data; }

  _view(inv, cockpit) {
    return { id: inv.id, number: inv.invoice_number || null, date: inv.invoice_date || null, status: inv.status, customer: (inv.invoicee && inv.invoicee.name) || null,
      missing: missingCount(inv), lineCount: linesOf(inv).length, cockpit, unsafe: unsafe(inv), url: inv.web_url || null };
  }

  /** Nakijken op de achtergrond; de cockpit vraagt de voortgang op met status(). */
  startScan() {
    if (this._busy) throw fail(409, 'Er loopt al een controle.');
    this._busy = true;
    this.state = { phase: 'nakijken', total: 0, done: 0, items: [], errors: 0, startedAt: new Date().toISOString(), error: null };
    this._scan().catch((e) => { this.state.error = e.message; console.warn('[rekeningnummers]', e.message); })
      .finally(() => { this._busy = false; this.state.phase = 'klaar'; });
    return this.status();
  }

  async _scan() {
    const s = this.state;
    const own = await this._cockpitIds();
    const ids = new Map(own.map((x) => [x.invoice_id, true]));
    const first = own.map((x) => new Date(x.at)).sort((a, b) => a - b)[0];
    if (first) {
      const from = new Date(first.getTime() - 2 * 864e5).toISOString().slice(0, 10);
      s.since = from;
      for (let page = 1; page <= 30; page += 1) {
        // eslint-disable-next-line no-await-in-loop
        const data = (await this.client.call('invoices.list', { filter: { invoice_date_after: from }, page: { size: 100, number: page } })).data || [];
        for (const i of data) if (!ids.has(i.id)) ids.set(i.id, false);
        if (data.length < 100) break;
      }
    }
    s.total = ids.size;
    for (const [id, cockpit] of ids) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const inv = await this._info(id);
        if (inv && missingCount(inv)) s.items.push(this._view(inv, cockpit));
      } catch (e) { if (e.status !== 404) s.errors += 1; } // 404: intussen verwijderd in Teamleader
      s.done += 1;
    }
    s.items.sort((a, b) => String(b.date || '9999').localeCompare(String(a.date || '9999')));
  }

  async status() {
    const log = (await this.pool.query('SELECT invoice_id, number, ok, error, author, created_at AS at FROM invoice_ledger_fixes ORDER BY id DESC LIMIT 200')).rows;
    return { running: this._busy, account: plan.DEFAULT_LEDGER_ACCOUNT, scan: this.state, log };
  }

  /** Eén factuur aanvullen en controleren. */
  async fixOne(id, author) {
    const before = await this._info(id);
    if (!before) throw fail(404, 'Factuur niet gevonden.');
    if (!missingCount(before)) return { id, number: before.invoice_number || null, already: true };
    const why = unsafe(before);
    if (why) throw fail(409, `Niet automatisch aangepast: ${why}.`);
    const cat = await this.billing._ledgerCategoryId(before.department && before.department.id);
    if (!cat) throw fail(409, `Geen productcategorie met rekening ${plan.DEFAULT_LEDGER_ACCOUNT} gevonden in Teamleader.`);
    // eerst de oude toestand bewaren
    const row = (await this.pool.query('INSERT INTO invoice_ledger_fixes (invoice_id, number, before, author) VALUES ($1,$2,$3,$4) RETURNING id',
      [id, before.invoice_number || null, JSON.stringify(before), author || null])).rows[0];
    const done = (ok, error) => this.pool.query('UPDATE invoice_ledger_fixes SET ok = $2, error = $3 WHERE id = $1', [row.id, ok, error ? String(error).slice(0, 500) : null]);
    try {
      await this.client.call(before.status === 'draft' ? 'invoices.update' : 'invoices.updateBooked', { id, grouped_lines: withCategory(before, cat) });
    } catch (e) { await done(false, e.message); throw fail(e.status && e.status < 500 ? 409 : 502, `Teamleader weigert de aanpassing: ${e.message}`); }
    const after = await this._info(id).catch(() => null);
    const problem = !after ? 'kon niet opnieuw nagekeken worden' : missingCount(after) ? 'de rekening is nog niet ingevuld' : fingerprint(after) !== fingerprint(before) ? 'er is iets anders gewijzigd dan de rekening' : null;
    await done(!problem, problem);
    if (problem) throw Object.assign(fail(409, `Factuur ${before.invoice_number || 'concept'}: ${problem}. Kijk ze na in Teamleader.`), { stop: true });
    if (this.state) this.state.items = this.state.items.filter((x) => x.id !== id);
    return { id, number: before.invoice_number || null, ok: true };
  }

  /** Gekozen facturen na elkaar; stopt zodra er één fout loopt. */
  async fix(ids, author) {
    const list = [...new Set((Array.isArray(ids) ? ids : []).map(String))].filter((x) => ID_RE.test(x)).slice(0, 10);
    if (!list.length) throw fail(400, 'Geen facturen gekozen.');
    if (this._busy) throw fail(409, 'Er loopt al een controle of aanpassing.');
    this._busy = true;
    const results = [];
    try {
      for (const id of list) {
        try {
          // eslint-disable-next-line no-await-in-loop
          results.push(await this.fixOne(id, author));
        } catch (e) { results.push({ id, ok: false, error: e.message }); break; }
      }
    } finally { this._busy = false; }
    return { results, stopped: results.some((r) => r.error) };
  }
}

module.exports = { LedgerFixService, unsafe, withCategory, fingerprint, missingCount };
