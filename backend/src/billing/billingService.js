const { addCost, getExtraCost } = require('./extraCost');
const { DeliveryAddressService, parseChoice } = require('./deliveryAddress');
const { plannedHours } = require('./plannedHours');
const { assembliesOn } = require('../products/assemblyContent');
const plan = require('./billingPlan');

const CACHE_MS = 60 * 60 * 1000;
const FIN_MAX_AGE_MS = 6 * 60 * 60 * 1000;

/**
 * Conceptfacturen vanuit de cockpit + financiële gegevens per deal (aanvaarde offerte).
 * Maakt ENKEL concepten (invoices.draft); boeken/versturen gebeurt door de boekhouding in Teamleader.
 * Dubbele schijven worden geblokkeerd via cockpit_invoices (UNIQUE project + schijf).
 */
class BillingService {
  constructor({ client, projectsRepo, pool, financeService = null }) {
    this.client = client;
    this.financeService = financeService;
    this.projectsRepo = projectsRepo;
    this.pool = pool;
    this._cache = {};
    this.delivery = new DeliveryAddressService({ client, pool });
  }

  /** Leveradres voor het invulblok (popup faseovergang, projectpagina). Een fout blokkeert niets. */
  async deliveryInfo(projectId) {
    try {
      const row = await this.projectsRepo.getProjectRow(projectId);
      if (!row || !row.deal_id) return { error: 'Deal niet gevonden.' };
      const deal = (await this.client.call('deals.info', { id: row.deal_id })).data;
      return await this.delivery.info(projectId, deal && deal.lead && deal.lead.customer);
    } catch (err) { return { error: err.message }; }
  }

  /** Keuze uit de cockpit bewaren (ongeldig -> 400, niets bewaard). */
  async saveDeliveryChoice(projectId, input, author) {
    const choice = parseChoice(input);
    if (choice) await this.delivery.save(projectId, choice, author);
    return choice;
  }

  async _cached(key, fn) {
    const c = this._cache[key];
    if (c && Date.now() - c.at < CACHE_MS) return c.value;
    const value = await fn();
    this._cache[key] = { value, at: Date.now() };
    return value;
  }

  _taxRates() {
    return this._cached('taxRates', async () => (await this.client.listAll('taxRates')).map((t) => ({ id: t.id, rate: Number(t.rate), department: t.department })));
  }

  /**
   * Productcategorie met de standaard grootboekrekening (700000 Omzet) voor deze afdeling; null als die niet bestaat.
   * Wordt op elke lijn van een conceptfactuur gezet, anders faalt de sync naar Yuki.
   */
  async _ledgerCategoryId(departmentId) {
    try {
      const cats = await this._cached('productCategories', async () => {
        const r = await this.client.call('productCategories.list', {});
        return (r && r.data) || [];
      });
      const id = plan.pickLedgerCategory(cats, departmentId);
      if (!id) console.warn(`[facturatie] geen productcategorie met grootboekrekening ${plan.DEFAULT_LEDGER_ACCOUNT} gevonden in Teamleader`);
      return id;
    } catch (err) {
      console.warn('[facturatie] productcategorieën niet opgehaald:', err.message);
      return null;
    }
  }

  _products() {
    return this._cached('products', async () => {
      const out = {};
      for (const name of plan.FINAL_PRODUCTS) {
        // eslint-disable-next-line no-await-in-loop
        const res = await this.client.call('products.list', { filter: { term: name }, page: { size: 20, number: 1 } });
        const exact = (res.data || []).find((p) => String(p.name || '').trim().toLowerCase() === name.toLowerCase());
        if (exact) {
          // De extra omschrijving staat enkel volledig in products.info.
          let description = exact.description || null;
          try {
            // eslint-disable-next-line no-await-in-loop
            const info = (await this.client.call('products.info', { id: exact.id })).data || {};
            description = info.description || description;
          } catch (e) { /* zonder omschrijving verder */ }
          out[name] = { id: exact.id, name: exact.name, description: description ? String(description) : null };
        }
      }
      return out;
    });
  }

  async _dealWithAcceptedQuotation(dealId) {
    const deal = (await this.client.call('deals.info', { id: dealId })).data;
    const quotations = [];
    for (const ref of deal.quotations || []) {
      // eslint-disable-next-line no-await-in-loop
      quotations.push((await this.client.call('quotations.info', { id: ref.id })).data);
    }
    return { deal, quotation: plan.pickAcceptedQuotation(quotations) };
  }

  /** Totaal / kostprijs / marge uit de aanvaarde offerte (in de DB gecachet, max. 6 uur oud). */
  async getFinancials(dealId, { refresh = false } = {}) {
    const extra = await getExtraCost(this.pool, dealId);
    const cached = (await this.pool.query('SELECT * FROM deal_financials WHERE deal_id = $1', [dealId])).rows[0];
    if (cached && !cached.error && !refresh && Date.now() - new Date(cached.fetched_at).getTime() < FIN_MAX_AGE_MS) return this._finOut(cached, extra);
    const { deal, quotation } = await this._dealWithAcceptedQuotation(dealId);
    const row = {
      deal_id: dealId,
      quotation_id: quotation ? quotation.id : null,
      quotation_name: quotation ? quotation.name || null : null,
      total_excl: quotation && quotation.total ? Number(quotation.total.tax_exclusive.amount) : null,
      purchase_price: quotation && quotation.total && quotation.total.purchase_price ? Number(quotation.total.purchase_price.amount) : null,
      taxes: quotation && quotation.total ? JSON.stringify((quotation.total.taxes || []).map((t) => ({ rate: Number(t.rate), taxable: Number(t.taxable.amount) }))) : '[]',
      scheme: plan.detectScheme(deal),
    };
    const ph = plannedHours(quotation, await assembliesOn(this.pool, quotation));
    await this.pool.query(
      `INSERT INTO deal_financials (deal_id, quotation_id, quotation_name, total_excl, purchase_price, taxes, scheme, fetched_at, planned_hours, planned_unclear, planned_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7, now(), $8, $9, now())
       ON CONFLICT (deal_id) DO UPDATE SET quotation_id = EXCLUDED.quotation_id, quotation_name = EXCLUDED.quotation_name,
         total_excl = EXCLUDED.total_excl, purchase_price = EXCLUDED.purchase_price, taxes = EXCLUDED.taxes, error = NULL,
         scheme = EXCLUDED.scheme, fetched_at = now(), planned_hours = EXCLUDED.planned_hours, planned_unclear = EXCLUDED.planned_unclear, planned_at = now()`,
      [row.deal_id, row.quotation_id, row.quotation_name, row.total_excl, row.purchase_price, row.taxes, row.scheme, ph.hours, ph.unclear.join('; ') || null]);
    return this._finOut({ ...row, taxes: JSON.parse(row.taxes), fetched_at: new Date() }, extra);
  }

  /**
   * Vult deal_financials aan voor lopende projecten (Kanban-totalen per fase). Per aanroep max.
   * `max` deals, zodat de Teamleader-calls verspreid worden over de 5-min-rondes.
   * Aanvaarde offerte: 7 dagen geldig; nog geen aanvaarde offerte: na 12 uur opnieuw kijken.
   */
  /**
   * Dealwaarde (verkoopprijs) in bulk: deals.list met ids, 100 per call. Lopende projecten bij elke ronde;
   * alle andere gewonnen deals (ook oude, voor de evolutie in het bedrijfsprofiel) één keer per dag.
   * Teamleader negeert onbekende filters stil, dus enkel de gevraagde ids worden bijgewerkt.
   */
  async fillDealValues() {
    const all = !this._allValuesAt || Date.now() - this._allValuesAt > 24 * 36e5;
    const ids = (await this.pool.query(`
      SELECT d.deal_id FROM deals d
       WHERE d.estimated_value IS NULL
         AND ($1::boolean OR EXISTS (SELECT 1 FROM projects p WHERE p.deal_id = d.deal_id AND NOT p.closed))`, [all])).rows.map((r) => r.deal_id);
    let updated = 0;
    for (let i = 0; i < ids.length; i += 100) {
      const chunk = ids.slice(i, i + 100);
      const wanted = new Set(chunk);
      // eslint-disable-next-line no-await-in-loop
      const res = await this.client.call('deals.list', { filter: { ids: chunk }, page: { size: 100, number: 1 } });
      for (const d of res.data || []) {
        if (!wanted.has(d.id) || !d.estimated_value) continue;
        // eslint-disable-next-line no-await-in-loop
        await this.pool.query('UPDATE deals SET estimated_value = $2 WHERE deal_id = $1', [d.id, d.estimated_value.amount]);
        updated += 1;
      }
    }
    if (all) this._allValuesAt = Date.now(); // pas als alles gelukt is: na een fout volgende ronde opnieuw
    return { requested: ids.length, updated };
  }

  async refreshFinancialsBatch(max = 50) {
    if (this._finRunning && Date.now() - this._finRunningSince < 15 * 60 * 1000) return { skipped: true };
    this._finRunning = true; this._finRunningSince = Date.now();
    let done = 0;
    try {
      const todo = (await this.pool.query(`
        SELECT p.deal_id FROM projects p
          LEFT JOIN deal_financials f ON f.deal_id = p.deal_id
          JOIN deals d ON d.deal_id = p.deal_id
         -- lopende projecten; afgewerkte (besteld < 18 maanden) één keer, voor de marge per project
         WHERE (NOT p.closed OR (f.deal_id IS NULL AND d.deal_closed_at >= (now() - interval '18 months')::date))
           AND (f.deal_id IS NULL
                OR (f.quotation_id IS NOT NULL AND f.fetched_at < now() - interval '7 days')
                OR (f.error IS NULL AND f.quotation_id IS NULL AND f.fetched_at < now() - interval '12 hours')
                OR (f.error IS NOT NULL AND f.fetched_at < now() - interval '20 minutes'))
         ORDER BY f.fetched_at ASC NULLS FIRST
         LIMIT $1`, [max])).rows;
      for (const { deal_id: dealId } of todo) {
        try {
          // eslint-disable-next-line no-await-in-loop
          await this.getFinancials(dealId, { refresh: true });
          done += 1;
        } catch (err) {
          console.warn(`[financieel] deal ${dealId}: ${err.message}`);
          // fout bewaren en achteraan zetten: anders probeert elke ronde opnieuw dezelfde deals
          // eslint-disable-next-line no-await-in-loop
          await this.pool.query(
            `INSERT INTO deal_financials (deal_id, error, fetched_at) VALUES ($1, $2, now())
             ON CONFLICT (deal_id) DO UPDATE SET error = EXCLUDED.error, fetched_at = now()`,
            [dealId, String(err.message).slice(0, 300)]).catch(() => {});
        }
      }
      return { done, remaining: Math.max(0, todo.length - done) };
    } finally {
      this._finRunning = false;
    }
  }

  /** Alles inhalen, los van de rondes (die lopen in het weekend maar om de 30 min): telkens 60 offertes, dan een minuut pauze voor Teamleader. */
  async catchUpPlannedHours({ pauseMs = 60000 } = {}) {
    if (this._plannedRunning) return { skipped: true };
    this._plannedRunning = true; let total = 0;
    try {
      for (;;) {
        const r = await this.fillPlannedHours(); total += r.done; // eslint-disable-line no-await-in-loop
        if (!r.more) return { done: total };
        await new Promise((ok) => { const t = setTimeout(ok, pauseMs); if (t.unref) t.unref(); }); // eslint-disable-line no-await-in-loop
      }
    } finally { this._plannedRunning = false; }
  }

  /** Voorziene uren aanvullen voor offertes die al bekend waren (ook afgewerkte projecten); de andere cijfers blijven ongemoeid. */
  async fillPlannedHours(max = 60) {
    const rows = (await this.pool.query(`SELECT f.deal_id FROM deal_financials f JOIN deals d ON d.deal_id = f.deal_id
       WHERE f.quotation_id IS NOT NULL AND f.planned_at IS NULL AND EXISTS (SELECT 1 FROM projects p WHERE p.deal_id = f.deal_id)
       ORDER BY d.deal_closed_at DESC NULLS LAST LIMIT $1`, [max])).rows;
    let done = 0;
    for (const { deal_id: id } of rows) {
      let ph = { hours: null, unclear: [] };
      try {
        const { quotation } = await this._dealWithAcceptedQuotation(id); ph = plannedHours(quotation, await assembliesOn(this.pool, quotation)); done += 1; // eslint-disable-line no-await-in-loop
      } catch (e) { if (e.status === 429) break; console.warn(`[voorziene uren] deal ${id}: ${e.message}`); }
      await this.pool.query('UPDATE deal_financials SET planned_hours = $2, planned_unclear = $3, planned_at = now() WHERE deal_id = $1', [id, ph.hours, ph.unclear.join('; ') || null]); // eslint-disable-line no-await-in-loop
    }
    return { done, more: rows.length === max };
  }

  _finOut(r, extra = null) {
    const total = r.total_excl != null ? Number(r.total_excl) : null;
    const quoteCost = r.purchase_price != null ? Number(r.purchase_price) : null;
    const cost = addCost(quoteCost, extra && extra.amount);
    const margin = total != null && cost != null ? plan.round2(total - cost) : null;
    return {
      quotationName: r.quotation_name, totalExcl: total, purchasePrice: cost, quoteCost, extraCost: extra, margin,
      marginPct: margin != null && total ? Math.round((margin / total) * 1000) / 10 : null,
      taxes: typeof r.taxes === 'string' ? JSON.parse(r.taxes) : r.taxes || [], scheme: r.scheme || plan.DEFAULT_SCHEME,
      hasAcceptedQuotation: !!r.quotation_id, fetchedAt: r.fetched_at,
    };
  }

  async listCockpitInvoices(projectId) {
    return (await this.pool.query(
      `SELECT installment, label, amount_excl, invoice_id, author, created_at FROM cockpit_invoices WHERE project_id = $1 ORDER BY created_at`, [projectId])).rows;
  }

  /** Alle facturen die in Teamleader aan het project hangen, ook manueel gemaakte (cockpit-project: facturen van de deal). */
  async teamleaderInvoices(row) {
    if (!row.legacy_project_id && !row.local_only) return [];
    // heropend project: facturen van voordien hangen aan het Teamleader-project, nieuwe aan de deal
    const filters = [...(row.local_only ? [{ deal_id: row.deal_id }] : []), ...(row.legacy_project_id ? [{ project_id: row.legacy_project_id }] : [])]; const all = new Map();
    for (const filter of filters) for (let page = 1; page <= 5; page += 1) {
      // eslint-disable-next-line no-await-in-loop
      const inv = await this.client.call('invoices.list', { filter, page: { size: 100, number: page } });
      const data = (inv && inv.data) || [];
      data.forEach((i, n) => all.set(i.id || `${page}-${n}`, i));
      if (data.length < 100) break;
    }
    // in de cockpit gekoppelde facturen: ook meetellen, anders zou dezelfde schijf nog eens gefactureerd worden
    if (row.local_only && row.project_id) {
      const ids = (await this.pool.query('SELECT invoice_id FROM invoice_project_links WHERE project_id = $1', [row.project_id])).rows.map((r) => r.invoice_id).filter((id) => !all.has(id));
      if (ids.length) for (const i of ((await this.client.call('invoices.list', { filter: { ids }, page: { size: 100, number: 1 } })) || {}).data || []) if (ids.includes(i.id)) all.set(i.id, i);
    }
    return [...all.values()].map(BillingService.invoiceView);
  }

  /** Alle facturen van een klant sinds een datum (voor projecten waarvan de koppeling niet gekend is). */
  async customerInvoices(customer, from) {
    const filter = { customer: { type: customer.type === 'company' ? 'company' : 'contact', id: customer.id }, ...(from ? { invoice_date_after: from } : {}) };
    const all = [];
    for (let page = 1; page <= 3; page += 1) {
      // eslint-disable-next-line no-await-in-loop
      const data = ((await this.client.call('invoices.list', { filter, page: { size: 100, number: page } })) || {}).data || [];
      all.push(...data);
      if (data.length < 100) break;
    }
    // Teamleader negeert onbekende filters stil: nooit facturen van een andere klant doorlaten
    return all.filter((i) => i.invoicee && i.invoicee.customer && i.invoicee.customer.id === customer.id).map(BillingService.invoiceView);
  }

  static invoiceView(i) {
    return {
      id: i.id || null, number: i.invoice_number || null, status: i.status,
      totalExcl: i.total && i.total.tax_exclusive ? Number(i.total.tax_exclusive.amount) : null,
      totalIncl: i.total && i.total.tax_inclusive ? Number(i.total.tax_inclusive.amount) : null,
      date: i.invoice_date || null,
    };
  }

  async _covered(projectId, scheme, totalExcl, invoices) {
    return plan.coveredInstallments({ scheme, totalExcl, invoices, cockpitInvoices: await this.listCockpitInvoices(projectId) });
  }

  /** Schijven die al (manueel) in Teamleader gefactureerd zijn, voor de projectpagina. */
  async coverage(row, scheme) {
    const [invoices, fin] = await Promise.all([this.teamleaderInvoices(row), this.getFinancials(row.deal_id)]);
    return this._covered(row.project_id, scheme, fin && fin.totalExcl, invoices);
  }

  /**
   * Wat zou er gefactureerd worden als `closedPhaseCode` op klaar gaat? Schrijft niets.
   * @returns {null | {installment, lines, totalExcl, warnings, blocked, existingInvoices, scheme}}
   */
  async preview(projectId, closedPhaseCode, { ticket = false } = {}) {
    const row = await this.projectsRepo.getProjectRow(projectId);
    if (!row) return null;
    const { deal, quotation } = await this._dealWithAcceptedQuotation(row.deal_id);
    // cockpit-project: schema staat op het project; nog niet bevestigd -> eerst vragen
    if (row.local_only && !row.billing_scheme) {
      return { scheme: null, installment: { key: 'onbekend', label: 'Facturatieschema nog te bevestigen', pct: 0, final: false },
        lines: [], totalExcl: 0, warnings: [], blocked: 'Bevestig eerst het facturatieschema van dit project (projectpagina).' };
    }
    const scheme = row.local_only ? row.billing_scheme : plan.detectScheme(deal);
    const installment = plan.installmentFor(closedPhaseCode, scheme);
    if (!installment) return null;
    const base = { scheme, installment: { key: installment.key, label: installment.label, pct: installment.pct, final: !!installment.final } };
    const before = plan.earlierInstallments(scheme, installment.key);
    for (const i of [installment, ...before]) await this._releaseIfDeletedInTeamleader(projectId, i.key); // eslint-disable-line no-await-in-loop
    const done = (await this.pool.query('SELECT 1 FROM cockpit_invoices WHERE project_id = $1 AND installment = $2', [projectId, installment.key])).rows.length > 0;
    if (done) return { ...base, lines: [], totalExcl: 0, warnings: [], blocked: 'Deze schijf werd al gefactureerd via de cockpit.' };
    // hangt aan een ticket: alles van dat ticket op één factuur, vanuit het ticket (tickets/ticketBilling.js)
    if (row.ticket_id && !ticket) {
      const tk = (await this.pool.query('SELECT number FROM tickets WHERE id = $1', [row.ticket_id])).rows[0];
      if (tk) return { ...base, lines: [], totalExcl: 0, warnings: [], blocked: `Wordt samen gefactureerd met ticket ${tk.number}: maak de factuur in het ticket.` };
    }
    // project in regie: de slotfactuur komt uit de gepresteerde uren
    const rg = installment.final && this.regie ? await this.regie.part(projectId) : null;
    if (rg && rg.mode === 'volledig') return this._regiePreview({ base, before, row, deal, quotation, rg });
    if (!quotation) return { ...base, lines: [], totalExcl: 0, warnings: [], blocked: 'Geen aanvaarde offerte gevonden bij de deal.' };
    if (!row.legacy_project_id && !row.local_only) return { ...base, lines: [], totalExcl: 0, warnings: [], blocked: 'Project niet gevonden in de projectmodule van Teamleader.' };
    const [taxRates, products] = await Promise.all([this._taxRates(), installment.final ? this._products() : Promise.resolve({})]);
    const built = plan.buildInvoiceLines({ quotation, installment, taxRates, products });
    let existingInvoices = [];
    let alreadyInvoiced = null;
    let earlier = []; // vorige schijven die nog niet gefactureerd zijn (cockpit noch Teamleader)
    let unclear = [];
    try {
      existingInvoices = await this.teamleaderInvoices(row);
      const cov = await this._covered(projectId, scheme, quotation.total && quotation.total.tax_exclusive ? quotation.total.tax_exclusive.amount : null, existingInvoices);
      alreadyInvoiced = cov.covered.get(installment.key) || null;
      if (before.length) {
        const made = new Set((await this.listCockpitInvoices(projectId)).map((r) => r.installment));
        earlier = before.filter((i) => !made.has(i.key) && !cov.covered.has(i.key)).map((i) => {
          const b = plan.buildInvoiceLines({ quotation, installment: i, taxRates });
          return { key: i.key, phase: i.phase, label: i.label, pct: i.pct, lines: b.lines, totalExcl: b.totalExcl };
        });
        if (earlier.length) unclear = cov.unclear;
      }
    } catch (err) { built.warnings.push(`Bestaande facturen konden niet opgehaald worden: ${err.message}`); }
    const blocked = built.lines.some((l) => !l.taxRateId) ? 'Btw-tarief kon niet bepaald worden.' : (built.totalExcl <= 0 ? 'Bedrag is 0.' : null);
    // leverdatum enkel op de laatste factuur van het project; voorschotten laten ze leeg
    let deliveryDate = null; let deliverySource = null; let deliveryUnsure = false;
    if (installment.final) {
      try {
        const dd = await this.deliveryGuess(projectId, deal);
        deliveryDate = dd.date; deliverySource = dd.source; deliveryUnsure = !!dd.unsure;
      } catch (err) { built.warnings.push(`Leverdatum kon niet bepaald worden (${err.message}): veld blijft leeg.`); }
    }
    // regie bovenop de offerte: aanbieden om mee op deze factuur te zetten
    let regieExtra = null; let regieDraft = null;
    if (rg && (rg.lines.length || rg.blocked)) {
      const t = rg.lines.length ? await this._regieTax(rg, quotation, taxRates) : { lines: [] };
      const stop = rg.blocked || (t.error || null);
      regieDraft = { ...rg, lines: t.lines }; if (rg.lines.length) regieExtra = { hours: rg.hours, trips: rg.trips, km: rg.km, travel: rg.travel, totalExcl: rg.total, blocked: stop, warnings: rg.warnings };
    }
    return { ...base, ...built, deliveryDate, deliverySource, deliveryUnsure, quotationName: quotation.name || null, existingInvoices, alreadyInvoiced, earlier, unclear, regieExtra, blocked, _ctx: { deal, quotation, row, regie: regieDraft } };
  }

  /** Eenheden uit Teamleader: { uur, km } -> id (ontbreekt de eenheid, dan komt ze in de omschrijving). */
  async _units() {
    const list = await this._cached('units', async () => ((await this.client.call('unitsOfMeasure.list', {})) || {}).data || []).catch((err) => { console.warn('[facturatie] eenheden niet opgehaald:', err.message); return []; });
    const find = (re) => { const u = list.find((x) => re.test(String(x.name || '').trim())); return u ? u.id : null; };
    return { uur: find(/^(uur|uren|u|u\.|hour|hours|heure|heures|h)$/i), km: find(/^(km|kilometers?|kilomètres?)$/i) };
  }

  /** Btw-tarief op de regielijnen: gekozen bij het project, anders het hoofdtarief van de offerte. */
  async _regieTax(rg, quotation, taxRates, products = null) {
    const units = await this._units();
    const main = [...((quotation && quotation.total && quotation.total.taxes) || [])].filter((t) => t.taxable && Number(t.taxable.amount) > 0).sort((a, b) => Number(b.taxable.amount) - Number(a.taxable.amount))[0];
    const rate = rg.vat != null ? rg.vat : main ? Number(main.rate) : null;
    if (rate == null) return { lines: rg.lines, error: 'Kies het btw-tarief bij het regie-overzicht op de projectpagina.' };
    const b = plan.buildInvoiceLines({ quotation: { ...(quotation || {}), total: { taxes: [{ rate, taxable: { amount: 1 } }] } }, installment: { pct: 1, label: 'Regie', final: !!products }, taxRates, products: products || {} });
    const id = b.lines[0].taxRateId;
    return { rate, taxRateId: id, extra: b.lines.slice(1), warnings: b.warnings, lines: rg.lines.map((l) => ({ ...l, rate, taxRateId: id, ...(l.unit ? (units[l.unit] ? { unitId: units[l.unit] } : { description: `${l.description} (${l.unit})` }) : {}) })), error: id ? null : 'Btw-tarief kon niet bepaald worden.' };
  }

  /** Slotfactuur van een project dat volledig in regie is: uren, ritten en rijtijd per dag, min wat al gefactureerd is. */
  async _regiePreview({ base, before, row, deal, quotation, rg }) {
    const out = { ...base, installment: { ...base.installment, label: 'Regiewerken: eindfactuur' }, regie: { hours: rg.hours, trips: rg.trips, km: rg.km, travel: rg.travel }, earlier: [], unclear: [], alreadyInvoiced: null, existingInvoices: [] };
    const stop = (blocked) => ({ ...out, lines: [], totalExcl: 0, warnings: rg.warnings, blocked });
    if (rg.blocked) return stop(rg.blocked);
    if (!row.legacy_project_id && !row.local_only) return stop('Project niet gevonden in de projectmodule van Teamleader.');
    const [taxRates, products] = await Promise.all([this._taxRates(), this._products()]);
    const t = await this._regieTax(rg, quotation, taxRates, products); if (t.error) return stop(t.error);
    let existing;
    try { existing = await this.teamleaderInvoices(row); } catch (err) { return stop(`Bestaande facturen konden niet opgehaald worden (${err.message}). Zonder die controle maken we geen factuur.`); }
    const minus = existing.filter((i) => !rg.billedIds.includes(i.id) && i.totalExcl).map((i) => ({ section: 'Reeds gefactureerd', description: `Reeds gefactureerd: ${i.number || 'concept'}${i.date ? ` van ${i.date.split('-').reverse().join('/')}` : ''}`, quantity: 1, amount: plan.round2(-i.totalExcl), rate: t.rate, taxRateId: t.taxRateId }));
    const lines = [...t.lines, ...minus, ...t.extra]; const totalExcl = plan.round2(lines.reduce((s, l) => s + plan.round2(l.amount * l.quantity), 0));
    const made = new Set((await this.listCockpitInvoices(row.project_id)).map((r) => r.installment));
    return { ...out, lines, totalExcl, warnings: [...rg.warnings, ...t.warnings], existingInvoices: existing, deliveryDate: rg.lastDay, deliverySource: 'laatste werkdag in het regie-overzicht', deliveryUnsure: false,
      quotationName: (quotation && quotation.name) || null, blocked: totalExcl <= 0 ? 'Er is al evenveel of meer gefactureerd dan de regie.' : null,
      _ctx: { deal, quotation, row, absorbed: before.filter((i) => !made.has(i.key)), regie: rg } };
  }

  /** Aparte conceptfactuur voor regie bovenop de offerte. */
  async draftRegie(projectId, rg) {
    const row = await this.projectsRepo.getProjectRow(projectId); if (!row) throw Object.assign(new Error('Project niet gevonden.'), { status: 404 });
    const { deal, quotation } = await this._dealWithAcceptedQuotation(row.deal_id); const customer = deal.lead && deal.lead.customer;
    if (!customer) throw Object.assign(new Error('Deal heeft geen klant.'), { status: 409 });
    const taxRates = await this._taxRates(); const t = await this._regieTax(rg, quotation, taxRates); if (t.error) throw Object.assign(new Error(t.error), { status: 409 });
    const { departmentId, paymentTerm, productCategoryId } = await this._draftBasics(deal, customer, taxRates);
    const body = plan.toDraftBody({ customer, departmentId, projectId: row.local_only ? undefined : row.legacy_project_id, sectionTitle: `Regiewerken ${deal.title || ''}`.trim(), lines: t.lines, paymentTerm, productCategoryId, deliveryDate: rg.lastDay,
      invoiceDate: new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Brussels' }).format(new Date()) });
    const d = await this.delivery.draftWith({ customer, projectId }, () => this.client.call('invoices.draft', body));
    if (this.financeService) this.financeService.refreshProject(projectId, row.legacy_project_id, row.local_only ? row.deal_id : null).catch(() => {});
    return { invoiceId: d.result.data && d.result.data.id, warnings: d.warnings || [] };
  }

  async _draftBasics(deal, customer, taxRates) {
    let paymentTerm = null;
    try { const c = (await this.client.call(customer.type === 'company' ? 'companies.info' : 'contacts.info', { id: customer.id })).data; paymentTerm = (c && c.payment_term) || null; } catch (err) { /* Teamleader-standaard */ }
    const departmentId = (deal.department && deal.department.id) || (taxRates[0] && taxRates[0].department && taxRates[0].department.id);
    return { departmentId, paymentTerm, productCategoryId: await this._ledgerCategoryId(departmentId) };
  }

  /**
   * Werd de factuur van deze schijf intussen in Teamleader verwijderd? Dan geven we de schijf
   * automatisch vrij, zodat ze opnieuw gefactureerd kan worden. Enkel bij een duidelijke 404;
   * bij elke andere fout blijft de schijf geblokkeerd (veilig: nooit dubbel factureren).
   */
  async _releaseIfDeletedInTeamleader(projectId, installmentKey) {
    const rows = (await this.pool.query(
      'SELECT id, invoice_id FROM cockpit_invoices WHERE project_id = $1 AND installment = $2', [projectId, installmentKey])).rows;
    for (const r of rows) {
      if (!r.invoice_id) continue;
      try {
        // eslint-disable-next-line no-await-in-loop
        await this.client.call('invoices.info', { id: r.invoice_id });
      } catch (err) {
        if (err && err.status === 404) {
          // eslint-disable-next-line no-await-in-loop
          await this.pool.query('DELETE FROM cockpit_invoices WHERE id = $1', [r.id]);
        }
      }
    }
  }

  /**
   * Leverdatum met de bron erbij, zodat het veld nooit leeg blijft. Volgorde: laatste afspraak in de
   * Planning, de dag van doorschuiven op de Kanban naar "Uitvoering afgewerkt", vandaag.
   */
  async deliveryGuess(projectId, deal) {
    let failed = null;
    try { const d = await this._deliveryDate(deal); if (d) return { date: d, source: 'laatste afspraak' }; } catch (err) { failed = err; }
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Brussels' }).format(new Date());
    const r = await this.pool.query("SELECT to_char(max(created_at) AT TIME ZONE 'Europe/Brussels', 'YYYY-MM-DD') AS d FROM phase_writes WHERE project_id = $1 AND phase_code = '05'", [projectId])
      .catch((err) => { console.warn('[facturatie] leverdatum:', err.message); return null; });
    const d = r && r.rows && r.rows[0] && r.rows[0].d;
    if (d) return { date: d, source: `dag van doorschuiven naar "Uitvoering afgewerkt"${failed ? ' (de agenda was niet bereikbaar)' : ''}`, unsure: true };
    return { date: today, source: 'vandaag, de dag van doorschuiven', unsure: true };
  }

  /** Voorstel voor de leverdatum op de projectpagina (slotfactuur nog te maken). */
  async deliveryGuessFor(row) {
    const deal = (await this.client.call('deals.info', { id: row.deal_id })).data;
    return this.deliveryGuess(row.project_id, deal);
  }

  /**
   * Leverdatum = datum van de laatste afspraak op de deal (of de klant) sinds de bestelling.
   * events.list: nieuwste eerst, stoppen zodra we vóór de besteldatum zitten. De link-filter
   * beperkt het aantal pagina's als Teamleader hem kent; zo niet, filteren we zelf (pickDeliveryDate).
   */
  async _deliveryDate(deal) {
    const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Brussels' });
    const today = fmt.format(new Date());
    // vaste besteldatum uit de cockpit; de windatum in Teamleader kan wijzigen als de deal verzet wordt
    const own = await this.pool.query('SELECT deal_closed_at::text AS deal_closed_at FROM deals WHERE deal_id = $1', [deal.id]).catch(() => null);
    const ordered = (own && own.rows && own.rows[0] && own.rows[0].deal_closed_at) || deal.closed_at;
    const closedAt = ordered ? fmt.format(new Date(ordered)) : null;
    const customer = deal.lead && deal.lead.customer;
    const fetchAll = async (filter) => {
      const all = [];
      for (let page = 1; page <= 30; page += 1) {
        const body = { page: { size: 100, number: page }, sort: [{ field: 'starts_at', order: 'desc' }] };
        if (filter) body.filter = filter;
        // eslint-disable-next-line no-await-in-loop
        const items = ((await this.client.call('events.list', body)) || {}).data || [];
        all.push(...items);
        const last = items[items.length - 1];
        if (items.length < 100 || !last || !last.starts_at || (closedAt && fmt.format(new Date(last.starts_at)) < closedAt)) break;
      }
      return all;
    };
    const opts = { dealId: deal.id, customerId: customer && customer.id, closedAt, today };
    let events = [];
    try { events = await fetchAll({ link: { id: deal.id, type: 'deal' } }); } catch (err) { /* filter onbekend -> zonder */ }
    let date = plan.pickDeliveryDate(events, opts);
    if (!date) date = plan.pickDeliveryDate(await fetchAll(null), opts);
    return date;
  }

  /**
   * Conceptfactuur aanmaken voor de schijf van `closedPhaseCode`.
   * include: sleutels van vorige, nog openstaande schijven die mee op dezelfde factuur moeten.
   */
  async createDraft(projectId, closedPhaseCode, author, { include = [], deliveryDate = null } = {}) {
    const pv = await this.preview(projectId, closedPhaseCode);
    if (!pv) return null; // geen schijf bij deze fase
    if (pv.blocked) return { created: false, reason: pv.blocked, installment: pv.installment };
    const { deal, row } = pv._ctx;
    // datum die in de cockpit nagekeken of aangepast werd, gaat voor
    if (pv.installment.final && plan.validDeliveryDate(deliveryDate)) pv.deliveryDate = deliveryDate;
    const asked = [...new Set(Array.isArray(include) ? include.map(String) : [])]; const wanted = asked.filter((k) => k !== 'regie');
    // regie: volledig (al in de lijnen) of bovenop de offerte (enkel als het gevraagd is)
    const rg = pv.regie ? pv._ctx.regie : asked.includes('regie') ? pv._ctx.regie : null;
    if (asked.includes('regie') && !pv.regie && (!rg || !pv.regieExtra || pv.regieExtra.blocked)) return { created: false, reason: `Regie niet mee te factureren: ${(pv.regieExtra && pv.regieExtra.blocked) || 'geen openstaande uren'}`, installment: pv.installment };
    const onTop = rg && !pv.regie ? rg : null;
    const extra = (pv.earlier || []).filter((i) => wanted.includes(i.key));
    // intussen toch gefactureerd, of niet na te kijken: liever niets maken dan een foute factuur
    if (extra.length !== wanted.length) return { created: false, reason: 'Een vorige schijf staat niet (meer) open of kon niet nagekeken worden. Maak de factuur vanop de projectpagina.', installment: pv.installment };
    const parts = [...extra, { ...pv.installment, totalExcl: pv.totalExcl }];
    const label = [...parts.map((i) => i.label), ...(onTop ? ['regiewerken'] : [])].join(' + ');
    const totalExcl = plan.round2(parts.reduce((s, i) => s + i.totalExcl, 0) + (onTop ? onTop.total : 0));
    for (const i of pv._ctx.absorbed || []) parts.unshift({ ...i, totalExcl: 0 }); // vorige schijven zitten in de eindafrekening
    const customer = deal.lead && deal.lead.customer;
    if (!customer) return { created: false, reason: 'Deal heeft geen klant.', installment: pv.installment };
    const taxRates = await this._taxRates();
    // betaaltermijn zoals ingesteld bij de klant in Teamleader
    let paymentTerm = null;
    try {
      const cust = (await this.client.call(customer.type === 'company' ? 'companies.info' : 'contacts.info', { id: customer.id })).data;
      paymentTerm = cust && cust.payment_term ? cust.payment_term : null;
    } catch (err) { /* geen termijn -> Teamleader-standaard */ }
    const departmentId = (deal.department && deal.department.id) || (taxRates[0] && taxRates[0].department && taxRates[0].department.id);
    // eerst reserveren (UNIQUE): zo kan een dubbelklik nooit twee facturen maken
    const reserved = [];
    const release = async () => { for (const id of reserved) await this.pool.query('DELETE FROM cockpit_invoices WHERE id = $1', [id]); }; // eslint-disable-line no-await-in-loop
    for (const i of parts) {
      let ins;
      try {
        // eslint-disable-next-line no-await-in-loop
        ins = await this.pool.query(
          `INSERT INTO cockpit_invoices (project_id, deal_id, installment, label, pct, amount_excl, author)
           VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (project_id, installment) DO NOTHING RETURNING id`,
          [projectId, row.deal_id, i.key, i.label, i.pct, i.totalExcl, author]);
      } catch (err) { await release(); throw err; } // eslint-disable-line no-await-in-loop
      if (!ins.rows.length) { await release(); return { created: false, reason: 'Deze schijf werd al gefactureerd via de cockpit.', installment: pv.installment }; } // eslint-disable-line no-await-in-loop
      reserved.push(ins.rows[0].id);
    }
    try {
      const productCategoryId = await this._ledgerCategoryId(departmentId);
      if (!productCategoryId) pv.warnings = [...(pv.warnings || []), `Geen productcategorie met grootboekrekening ${plan.DEFAULT_LEDGER_ACCOUNT} gevonden in Teamleader: vul de rekening manueel in op het concept.`];
      const body = plan.toDraftBody({
        customer, departmentId, projectId: row.local_only ? undefined : row.legacy_project_id, sectionTitle: deal.title || 'Project',
        lines: [...extra.flatMap((i) => i.lines), ...pv.lines, ...(onTop ? onTop.lines : [])], paymentTerm, deliveryDate: pv.deliveryDate, productCategoryId,
        invoiceDate: new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Brussels' }).format(new Date()),
      });
      const drafted = await this.delivery.draftWith({ customer, projectId }, async () => {
        let res;
        try {
          res = await this.client.call('invoices.draft', body);
        } catch (err) {
          // leverdatum geweigerd door Teamleader? dan toch het concept maken, zonder leverdatum
          if (!body.delivery_date || !(err && err.status >= 400 && err.status < 500)) throw err;
          delete body.delivery_date;
          res = await this.client.call('invoices.draft', body);
          pv.warnings = [...(pv.warnings || []), `Teamleader weigerde de leverdatum (${err.message}): vul ze manueel in op het concept.`];
        }
        return res;
      });
      const deliveryWarnings = drafted.warnings;
      const invoiceId = drafted.result.data && drafted.result.data.id;
      for (const id of reserved) await this.pool.query('UPDATE cockpit_invoices SET invoice_id = $2 WHERE id = $1', [id, invoiceId]); // eslint-disable-line no-await-in-loop
      if (rg) await this.regie.mark(projectId, invoiceId, rg.keys, rg.total, author).catch((err) => { pv.warnings = [...(pv.warnings || []), `Regie-uren konden niet als gefactureerd gemarkeerd worden: ${err.message}`]; });
      // financieel overzicht: facturen van dit project opnieuw ophalen
      if (this.financeService) {
        this.financeService.refreshProject(projectId, row.legacy_project_id, row.local_only ? row.deal_id : null)
          .catch(() => this.financeService.invalidateProject(projectId).catch(() => {}));
      }
      return { created: true, invoiceId, installment: { ...pv.installment, label }, included: extra.map((i) => i.key), totalExcl, warnings: [...(pv.warnings || []), ...deliveryWarnings], deliveryAddress: drafted.deliveryAddress, deliveryWarnings };
    } catch (err) {
      await release(); // reservering vrijgeven
      throw err;
    }
  }
}

module.exports = BillingService;
