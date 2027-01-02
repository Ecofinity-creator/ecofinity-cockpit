/**
 * Financiële opvolging: wat werd er al gefactureerd, per project en per jaar.
 *
 *  - Per lopend project: alle facturen die in Teamleader aan het project hangen (invoices.list
 *    met project_id = ID uit de oude projectmodule), ook manueel gemaakte facturen. In de DB
 *    gecachet (project_invoice_totals) en in kleine porties ververst tijdens de sync.
 *  - Per jaar: alle facturen van het jaar, concepten inbegrepen, en de creditnota's.
 *
 * Bedragen zijn altijd excl. btw.
 */
const PROJECT_MAX_AGE_HOURS = 3;
const YEAR_CACHE_MS = 10 * 60 * 1000;

const amountOf = (doc) => {
  const t = doc && doc.total;
  const v = t && (t.tax_exclusive ? t.tax_exclusive.amount : null);
  return v == null ? 0 : Number(v) || 0;
};
const round2 = (n) => Math.round(n * 100) / 100;

class FinanceService {
  constructor({ client, pool }) {
    this.client = client;
    this.pool = pool;
    this._year = new Map();
  }

  /** Facturen van één project (oude-module-ID) samenvatten. */
  static summarizeProjectInvoices(invoices) {
    let invoiced = 0; let drafts = 0; let paid = 0;
    const list = [];
    for (const i of invoices || []) {
      const amt = amountOf(i);
      if (i.status === 'draft') drafts += amt; else invoiced += amt;
      if (i.status === 'matched' || i.paid === true) paid += amt;
      list.push({ id: i.id, number: i.invoice_number || null, date: i.invoice_date || null, status: i.status || null, totalExcl: round2(amt) });
    }
    return { invoicedExcl: round2(invoiced), draftsExcl: round2(drafts), paidExcl: round2(paid), count: list.length, invoices: list };
  }

  async refreshProject(projectId, legacyProjectId, dealId = null) {
    const all = [];
    // cockpit-project (geen Teamleader-project): facturen van de deal + de conceptfacturen die de cockpit maakte
    // heropend project: facturen van voordien hangen nog aan het Teamleader-project
    const old = legacyProjectId ? null : ((await this.pool.query('SELECT legacy_project_id FROM projects WHERE project_id = $1 AND legacy_project_id IS NOT NULL', [projectId])).rows[0] || {}).legacy_project_id;
    const filters = legacyProjectId ? [{ project_id: legacyProjectId }] : [{ deal_id: dealId }, ...(old ? [{ project_id: old }] : [])]; const seen = new Set();
    for (const filter of filters) for (let page = 1; page <= 5; page += 1) {
      // eslint-disable-next-line no-await-in-loop
      const res = await this.client.call('invoices.list', { filter, page: { size: 100, number: page } });
      const data = res.data || [];
      for (const i of data) if (!i.id || !seen.has(i.id)) { seen.add(i.id); all.push(i); }
      if (data.length < 100) break;
    }
    if (!legacyProjectId) {
      const have = new Set(all.map((i) => i.id));
      const ids = (await this.pool.query('SELECT invoice_id FROM cockpit_invoices WHERE project_id = $1 AND invoice_id IS NOT NULL UNION SELECT invoice_id FROM invoice_project_links WHERE project_id = $1 UNION SELECT invoice_id FROM regie_invoices WHERE project_id = $1', [projectId])).rows.map((r) => r.invoice_id);
      for (const id of ids) {
        if (have.has(id)) continue;
        try {
          // eslint-disable-next-line no-await-in-loop
          const inv = (await this.client.call('invoices.info', { id })).data;
          if (inv) all.push(inv);
        } catch (e) { /* verwijderd in Teamleader */ }
      }
    }
    const s = FinanceService.summarizeProjectInvoices(all);
    await this.pool.query(
      `INSERT INTO project_invoice_totals (project_id, invoiced_excl, drafts_excl, paid_excl, invoice_count, invoices, fetched_at)
       VALUES ($1,$2,$3,$4,$5,$6, now())
       ON CONFLICT (project_id) DO UPDATE SET invoiced_excl = EXCLUDED.invoiced_excl, drafts_excl = EXCLUDED.drafts_excl,
         paid_excl = EXCLUDED.paid_excl, invoice_count = EXCLUDED.invoice_count, invoices = EXCLUDED.invoices, fetched_at = now(), error = NULL`,
      [projectId, s.invoicedExcl, s.draftsExcl, s.paidExcl, s.count, JSON.stringify(s.invoices)]);
    return s;
  }

  /** In porties: lopende projecten zonder (recente) factuurtotalen. */
  async refreshProjectsBatch(max = 40) {
    // vastgelopen ronde (bv. een aanroep die nooit antwoordde) na 15 min vrijgeven
    if (this._running && Date.now() - this._runningSince < 15 * 60 * 1000) return { skipped: true };
    this._running = true; this._runningSince = Date.now();
    let done = 0;
    try {
      const todo = (await this.pool.query(`
        SELECT p.project_id, p.legacy_project_id, p.deal_id, p.local_only FROM projects p
          LEFT JOIN project_invoice_totals t ON t.project_id = p.project_id
         WHERE NOT p.closed AND (p.legacy_project_id IS NOT NULL OR p.local_only)
           AND (t.project_id IS NULL OR t.fetched_at < now() - make_interval(hours => $2::int)
                OR (t.error IS NOT NULL AND t.fetched_at < now() - interval '20 minutes'))
         ORDER BY t.fetched_at ASC NULLS FIRST
         LIMIT $1`, [max, PROJECT_MAX_AGE_HOURS])).rows;
      for (const r of todo) {
        try {
          // eslint-disable-next-line no-await-in-loop
          await this.refreshProject(r.project_id, r.local_only ? null : r.legacy_project_id, r.deal_id);
          done += 1;
        } catch (err) {
          this.lastProjectError = err.message;
          console.warn(`[financieel] facturen project ${r.project_id}: ${err.message}`);
          // fout bewaren (achteraan de rij zetten) zodat één probleemproject de rest niet blokkeert
          // eslint-disable-next-line no-await-in-loop
          await this.pool.query(
            `INSERT INTO project_invoice_totals (project_id, error, fetched_at) VALUES ($1,$2, now())
             ON CONFLICT (project_id) DO UPDATE SET error = EXCLUDED.error, fetched_at = now()`,
            [r.project_id, String(err.message).slice(0, 300)]).catch(() => {});
        }
      }
      this.lastBatch = { at: new Date().toISOString(), done, requested: todo.length, error: null };
      return { done, requested: todo.length };
    } catch (err) {
      // zichtbaar maken in het overzicht i.p.v. enkel in de serverlog
      this.lastBatch = { at: new Date().toISOString(), done, error: err.message };
      throw err;
    } finally {
      this._running = false;
    }
  }

  /** Factuur net gemaakt via de cockpit: dit project bij de volgende ronde opnieuw ophalen. */
  async invalidateProject(projectId) {
    await this.pool.query('DELETE FROM project_invoice_totals WHERE project_id = $1', [projectId]);
  }

  async projectTotals() {
    const rows = (await this.pool.query(`
      SELECT t.project_id, t.invoiced_excl, t.drafts_excl, t.paid_excl, t.invoice_count, t.invoices, t.fetched_at
        FROM project_invoice_totals t JOIN projects p ON p.project_id = t.project_id
       WHERE NOT p.closed AND t.invoices IS NOT NULL`)).rows;
    const cnt = (await this.pool.query(`
      SELECT count(*) FILTER (WHERE t.project_id IS NULL OR t.invoices IS NULL) AS pending,
             count(*) FILTER (WHERE t.error IS NOT NULL AND t.invoices IS NULL) AS failed,
             max(t.error) FILTER (WHERE t.error IS NOT NULL) AS sample_error
        FROM projects p LEFT JOIN project_invoice_totals t ON t.project_id = p.project_id
       WHERE NOT p.closed AND p.legacy_project_id IS NOT NULL`)).rows[0];
    const pending = Number(cnt.pending);
    this.lastFailed = { count: Number(cnt.failed), sample: cnt.sample_error || null };
    const out = {};
    for (const r of rows) {
      out[r.project_id] = {
        invoicedExcl: Number(r.invoiced_excl), draftsExcl: Number(r.drafts_excl), paidExcl: Number(r.paid_excl),
        count: r.invoice_count, invoices: r.invoices || [], fetchedAt: r.fetched_at,
      };
    }
    return { projects: out, pending };
  }

  /**
   * Controle conceptfacturen: waarom hangt een concept niet aan een lopend project?
   * Geeft per concept { linkedProjectId, reason } terug. linkedProjectId = het concept hangt in Teamleader
   * wél aan een lopend project (de factuurlijst van dat project was verouderd; die wordt opnieuw opgehaald).
   */
  async diagnoseDrafts(draftList, openProjects) {
    const linked = new Set();
    for (const pr of Object.values(openProjects || {})) for (const i of (pr.invoices || [])) if (i.status === 'draft') linked.add(i.id);
    const todo = (draftList || []).filter((d) => !linked.has(d.id));
    const out = {};
    if (!todo.length) return out;
    const ids = todo.map((d) => d.id);
    const projRefs = todo.map((d) => d.projectRef).filter(Boolean);
    const dealRefs = todo.map((d) => d.dealRef).filter(Boolean);
    const cache = (await this.pool.query(
      `SELECT elem->>'id' AS invoice_id, p.project_id, p.project_title, p.closed
         FROM project_invoice_totals t JOIN projects p ON p.project_id = t.project_id,
              jsonb_array_elements(COALESCE(t.invoices, '[]'::jsonb)) elem
        WHERE elem->>'id' = ANY($1)`, [ids])).rows;
    const projs = (projRefs.length || dealRefs.length) ? (await this.pool.query(
      `SELECT p.project_id, p.legacy_project_id, p.deal_id, p.project_title, p.closed, p.local_only
         FROM projects p WHERE p.legacy_project_id = ANY($1) OR p.project_id = ANY($1) OR p.deal_id = ANY($2)`,
      [projRefs, dealRefs])).rows : [];
    const own = new Map((await this.pool.query(`SELECT l.invoice_id, p.project_id, p.project_title, p.closed FROM (
        SELECT invoice_id, project_id, 1 AS o FROM invoice_project_links UNION ALL SELECT invoice_id, project_id, 2 FROM cockpit_invoices UNION ALL SELECT invoice_id, project_id, 3 FROM regie_invoices) l
      JOIN projects p ON p.project_id = l.project_id WHERE l.invoice_id = ANY($1) AND (l.o = 1 OR p.local_only) ORDER BY l.o DESC`, [ids])).rows.map((r) => [r.invoice_id, r]));
    const title = (p) => (p.project_title ? `"${p.project_title}"` : 'een project');
    const stale = new Set();
    for (const d of todo) {
      const c = cache.find((x) => x.invoice_id === d.id);
      const byProj = d.projectRef ? projs.find((p) => p.legacy_project_id === d.projectRef || p.project_id === d.projectRef) : null;
      const byDeal = d.dealRef ? projs.filter((p) => p.deal_id === d.dealRef) : [];
      let r = null;
      const mine = own.get(d.id); // cockpitproject: in de cockpit gekoppeld, of het concept is ervoor gemaakt (ook regie)
      if (mine) { r = mine.closed ? { closed: true, reason: `hangt aan ${title(mine)}, dat in de cockpit al afgesloten is` } : { linkedProjectId: mine.project_id }; if (!mine.closed) stale.add(mine.project_id); }
      else if (byProj && !byProj.closed) { r = { linkedProjectId: byProj.project_id }; stale.add(byProj.project_id); }
      else if (c && c.closed) r = { closed: true, reason: `hangt aan ${title(c)}, dat in de cockpit al afgesloten is` };
      else if (byProj && byProj.closed) r = { closed: true, reason: `hangt aan ${title(byProj)}, dat in de cockpit al afgesloten is` };
      else if (d.projectRef && !byProj) r = { reason: 'hangt aan een project in Teamleader dat niet in de cockpit staat (afgesloten of oud project)' };
      else if (byDeal.length) {
        const open = byDeal.find((p) => !p.closed);
        if (open && !open.legacy_project_id && !open.local_only) r = { reason: `hangt aan de deal van ${title(open)}, maar dat project is niet gekoppeld aan de Teamleader-projectmodule` };
        else if (open) r = { reason: `hangt enkel aan de deal, niet aan het project ${title(open)}` };
        else r = { closed: true, reason: 'hangt aan een deal waarvan het project in de cockpit al afgesloten is' };
      }
      if (r) out[d.id] = r;
    }
    // verouderde factuurlijsten opnieuw laten ophalen bij de volgende ronde
    for (const id of stale) await this.invalidateProject(id).catch(() => {});
    return out;
  }

  /**
   * Documenten van een jaar ophalen, nieuwste eerst; stoppen zodra we vóór 1 januari zitten.
   * Werkt ook als Teamleader een filter niet kent (die worden stil genegeerd): we filteren zelf
   * nog eens op datum.
   */
  async _listYear(endpoint, dateField, year, extraBody = {}) {
    const start = `${year}-01-01`; const end = `${year}-12-31`;
    const out = [];
    for (let page = 1; page <= 60; page += 1) {
      // eslint-disable-next-line no-await-in-loop
      const res = await this.client.call(endpoint, { ...extraBody, sort: [{ field: dateField, order: 'desc' }], page: { size: 100, number: page } });
      const data = res.data || [];
      out.push(...data);
      const last = data.length ? data[data.length - 1][dateField] : null;
      if (data.length < 100 || (last && String(last).slice(0, 10) < start)) break;
    }
    return out.filter((d) => {
      const dt = d[dateField] ? String(d[dateField]).slice(0, 10) : null;
      return dt && dt >= start && dt <= end;
    });
  }

  static summarizeYear(year, invoices, drafts, creditNotes) {
    const byId = new Map();
    for (const i of [...invoices, ...drafts]) byId.set(i.id, i);
    const months = Array.from({ length: 12 }, (_, m) => ({ month: m + 1, booked: 0, drafts: 0, credit: 0 }));
    let booked = 0; let draftTotal = 0; let paid = 0; let outstanding = 0; let nBooked = 0; let nDrafts = 0;
    const draftList = [];
    let vEx = 0; let vIn = 0; // gemiddelde btw op de geboekte facturen, om het klantensaldo excl. btw te ramen
    for (const i of byId.values()) {
      const dt = i.invoice_date ? String(i.invoice_date).slice(0, 10) : null;
      if (i.status !== 'draft' && (!dt || !dt.startsWith(String(year)))) continue;
      if (i.status === 'draft' && dt && !dt.startsWith(String(year))) continue;
      const amt = amountOf(i);
      const m = dt && dt.startsWith(String(year)) ? Number(dt.slice(5, 7)) - 1 : new Date().getMonth();
      if (i.status === 'draft') {
        draftTotal += amt; nDrafts += 1; months[m].drafts += amt;
        draftList.push({ id: i.id, date: dt, createdAt: i.created_at ? String(i.created_at).slice(0, 10) : null,
          customer: (i.invoicee && i.invoicee.name) || null, totalExcl: round2(amt), url: i.web_url || null,
          // koppeling zoals Teamleader ze meegeeft (indien aanwezig), voor de controle conceptfacturen
          projectRef: (i.project && i.project.id) || i.project_id || null, dealRef: (i.deal && i.deal.id) || i.deal_id || null });
      } else {
        booked += amt; nBooked += 1; months[m].booked += amt;
        const inc = i.total && i.total.tax_inclusive ? Number(i.total.tax_inclusive.amount) : NaN;
        if (amt > 0 && inc >= amt) { vEx += amt; vIn += inc; }
        if (i.status === 'matched' || i.paid === true) paid += amt; else outstanding += amt;
      }
    }
    let credit = null;
    if (Array.isArray(creditNotes)) {
      credit = { totalExcl: round2(creditNotes.reduce((s, c) => s + amountOf(c), 0)), count: creditNotes.length };
      for (const c of creditNotes) {
        const dt = c.credit_note_date ? String(c.credit_note_date).slice(0, 10) : null;
        if (dt && dt.startsWith(String(year))) months[Number(dt.slice(5, 7)) - 1].credit += amountOf(c);
      }
    }
    const total = booked + draftTotal;
    return {
      year,
      totalExcl: round2(total),
      bookedExcl: round2(booked), bookedCount: nBooked,
      draftsExcl: round2(draftTotal), draftsCount: nDrafts, draftList,
      paidExcl: round2(paid), outstandingExcl: round2(outstanding),
      creditNotes: credit,
      vatFactor: vEx > 0 ? Math.round((vIn / vEx) * 10000) / 10000 : null,
      netExcl: round2(total - (credit ? credit.totalExcl : 0)),
      months: months.map((x) => ({ month: x.month, booked: round2(x.booked), drafts: round2(x.drafts), credit: round2(x.credit), net: round2(x.booked + x.drafts - x.credit) })),
    };
  }

  /** Concept net gekoppeld: de bewaarde jaarlijst meteen juist zetten. */
  setDraftProject(invoiceId, ref) {
    for (const { value } of this._year.values()) for (const d of value.draftList || []) if (d.id === invoiceId) d.projectRef = ref;
  }

  async yearSummary(year, { refresh = false } = {}) {
    const hit = this._year.get(year);
    if (hit && !refresh && Date.now() - hit.at < YEAR_CACHE_MS) return hit.value;
    const invoices = await this._listYear('invoices.list', 'invoice_date', year);
    // concepten apart: die kunnen een lege of oudere datum hebben
    let drafts = [];
    try {
      for (let page = 1; page <= 10; page += 1) {
        // eslint-disable-next-line no-await-in-loop
        const res = await this.client.call('invoices.list', { filter: { status: ['draft'] }, page: { size: 100, number: page } });
        const data = res.data || [];
        drafts.push(...data);
        if (data.length < 100) break;
      }
      drafts = drafts.filter((i) => i.status === 'draft');
    } catch (err) { console.warn('[financieel] concepten:', err.message); }
    let creditNotes = null; let creditError = null;
    try {
      creditNotes = await this._listYear('creditNotes.list', 'credit_note_date', year);
    } catch (err) { creditError = err.message; }
    const value = { ...FinanceService.summarizeYear(year, invoices, drafts, creditNotes), creditNotesError: creditError, fetchedAt: new Date().toISOString() };
    this._year.set(year, { at: Date.now(), value });
    return value;
  }
}

/** Fasegroepen voor de standen (gelijk aan het Financieel-scherm in de cockpit). */
FinanceService.GROUPS = {
  notDelivered: ['01', '02', '03'],
  inStock: ['03b', '04', '05', '05b'],
  executed: ['06', '06a', '06b', '07'],
};

/**
 * Standen op dit moment, uit de projecten (cockpit-data) en de factuurtotalen per project:
 *  - notDelivered: gefactureerd (incl. concepten) op projecten waarvan het materiaal nog niet geleverd is;
 *  - inStockCost/inStockSell: kost/verkoop van projecten met materiaal bij ons, nog niet bij de klant;
 *  - executedOpen: verkoop min gefactureerd (incl. concepten) op uitgevoerde projecten.
 */
FinanceService.balances = (projects, invTotals) => {
  const G = FinanceService.GROUPS;
  const out = { notDelivered: 0, inStockCost: 0, inStockSell: 0, executedOpen: 0, pending: 0 };
  for (const p of projects || []) {
    if (!p || p.closed || p.missingProject || !p.projectId) continue;
    const code = p.currentPhaseCode;
    const f = p.financials || {};
    const i = invTotals[p.projectId];
    const invoiced = i ? Number(i.invoicedExcl || 0) + Number(i.draftsExcl || 0) : null;
    if (G.notDelivered.includes(code)) {
      if (i) out.notDelivered += invoiced; else out.pending += 1;
    } else if (G.inStock.includes(code)) {
      out.inStockCost += Number(f.purchasePrice || 0);
      out.inStockSell += Number(f.totalExcl || 0);
    } else if (G.executed.includes(code)) {
      if (!i) out.pending += 1;
      else if (f.totalExcl != null) out.executedOpen += Math.max(0, Number(f.totalExcl) - invoiced);
    }
  }
  for (const k of ['notDelivered', 'inStockCost', 'inStockSell', 'executedOpen']) out[k] = round2(out[k]);
  return out;
};

/** Hoogstens één keer per uur de stand van vandaag bewaren (laatste stand van de dag telt). */
FinanceService.prototype.snapshotIfDue = async function snapshotIfDue(dataProvider) {
  if (this._lastSnap && Date.now() - this._lastSnap < 60 * 60 * 1000) return null;
  const projects = await dataProvider.listProjects();
  const { projects: inv } = await this.projectTotals();
  const b = FinanceService.balances(projects, inv);
  // onvolledige stand (facturen van veel projecten nog niet opgehaald) niet bewaren
  if (b.pending > 5) return { skipped: true, pending: b.pending };
  await this.pool.query(
    `INSERT INTO finance_snapshots (snap_date, not_delivered, in_stock_cost, in_stock_sell, executed_open, pending, updated_at)
     VALUES ((now() AT TIME ZONE 'Europe/Brussels')::date, $1,$2,$3,$4,$5, now())
     ON CONFLICT (snap_date) DO UPDATE SET not_delivered = EXCLUDED.not_delivered, in_stock_cost = EXCLUDED.in_stock_cost,
       in_stock_sell = EXCLUDED.in_stock_sell, executed_open = EXCLUDED.executed_open, pending = EXCLUDED.pending, updated_at = now()`,
    [b.notDelivered, b.inStockCost, b.inStockSell, b.executedOpen, b.pending]);
  this._lastSnap = Date.now();
  return b;
};

/** Per maand van het jaar: de laatste bewaarde stand van die maand. */
FinanceService.prototype.monthEndBalances = async function monthEndBalances(year) {
  const rows = (await this.pool.query(
    `SELECT DISTINCT ON (date_trunc('month', snap_date)) snap_date, not_delivered, in_stock_cost, in_stock_sell, executed_open
       FROM finance_snapshots WHERE snap_date >= $1::date AND snap_date <= $2::date
      ORDER BY date_trunc('month', snap_date), snap_date DESC`, [`${year}-01-01`, `${year}-12-31`])).rows;
  return rows.map((r) => {
    const d = r.snap_date instanceof Date ? r.snap_date.toISOString().slice(0, 10) : String(r.snap_date).slice(0, 10);
    return {
      month: Number(d.slice(5, 7)), date: d, notDelivered: Number(r.not_delivered), inStockCost: Number(r.in_stock_cost),
      inStockSell: Number(r.in_stock_sell), executedOpen: Number(r.executed_open),
    };
  });
};

module.exports = FinanceService;
