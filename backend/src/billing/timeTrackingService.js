const { isRegieDeal } = require('../regie/regieDeal');
const { addCost } = require('./extraCost');
const { suggestHours } = require('./hourSuggest');

/**
 * Geregistreerde uren (Teamleader-app -> timeTracking.list) per project, voor de marge per project.
 *
 * - Elk uur (planner) worden de tijdsregistraties van de laatste WINDOW_DAYS opgehaald en bewaard
 *   (time_entries); wat in Teamleader verwijderd werd, verdwijnt ook hier.
 * - Koppeling aan een project, in volgorde:
 *     1. manueel toegewezen in de cockpit;
 *     2. gekoppeld aan de deal (subject/relates_to type 'deal');
 *     3. gekoppeld aan een (oud of nieuw) Teamleader-project of een fase (milestone) daarvan;
 *     4. enkel de klant: het project van die klant dat op de werkdatum liep (deal gewonnen vóór of op
 *        die dag en nog niet afgewerkt, of afgewerkt na die dag). Precies één -> dat project;
 *        meerdere -> "toe te wijzen" (de cockpit vraagt het). Van de meeste afgewerkte projecten kent
 *        Teamleader geen afwerkdatum: die tellen mee tot CLOSED_DAYS na de bestelling.
 */
const WINDOW_DAYS = 550;
const CLOSED_DAYS = 180; // afgewerkt zonder datum, geen ander lopend project
const CLOSED_DAYS_DOUBT = 90; // idem, maar de klant heeft ook een lopend project: dan vragen
const MAX_PAGES = 120;
const RUN_EVERY_MS = 60 * 60 * 1000;

const refsOf = (e) => [e.subject, ...(Array.isArray(e.relates_to) ? e.relates_to : [])].filter((r) => r && r.id && r.type);

/** Tijdstip uit Teamleader, enkel als het echt een tijdstip is. */
const when = (v) => (typeof v === 'string' && v.includes('T') && !Number.isNaN(Date.parse(v)) ? v : null);

class TimeTrackingService {
  constructor({ client, pool, projectsApi }) {
    this.client = client;
    this.pool = pool;
    this.projectsApi = projectsApi;
    this._running = false;
    this._lastRunAt = 0;
    this.lastRun = null;
  }

  async run({ force = false } = {}) {
    if (this._running) return { skipped: true };
    if (!force && Date.now() - this._lastRunAt < RUN_EVERY_MS) return { skipped: true };
    this._running = true;
    this._lastRunAt = Date.now();
    const stats = { at: new Date().toISOString(), entries: 0, assigned: 0, unassigned: 0, error: null };
    try {
      await this._fillCustomerIds();
      const since = new Date(Date.now() - WINDOW_DAYS * 86400000).toISOString().slice(0, 10);
      const seen = [];
      let complete = false;
      for (let page = 1; page <= MAX_PAGES; page += 1) {
        // eslint-disable-next-line no-await-in-loop
        const res = await this.client.call('timeTracking.list', {
          filter: { started_after: `${since}T00:00:00+00:00` },
          sort: [{ field: 'starts_on', order: 'desc' }],
          page: { size: 100, number: page },
          includes: 'relates_to',
        });
        const data = res.data || [];
        for (const e of data) {
          // eslint-disable-next-line no-await-in-loop
          await this.pool.query(
            `INSERT INTO time_entries (id, user_id, started_on, duration_seconds, description, refs, started_at, ended_at, invoiceable, work_type, fetched_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now())
             ON CONFLICT (id) DO UPDATE SET user_id = EXCLUDED.user_id, started_on = EXCLUDED.started_on,
               duration_seconds = EXCLUDED.duration_seconds, description = EXCLUDED.description, refs = EXCLUDED.refs,
               started_at = EXCLUDED.started_at, ended_at = EXCLUDED.ended_at, invoiceable = EXCLUDED.invoiceable, work_type = EXCLUDED.work_type, fetched_at = now()`,
            [e.id, e.user && e.user.id, String(e.started_on || e.started_at || '').slice(0, 10) || null, Number(e.duration) || 0,
              e.description ? String(e.description).slice(0, 5000) : null, JSON.stringify(refsOf(e)),
              when(e.started_at), when(e.ended_at), typeof e.invoiceable === 'boolean' ? e.invoiceable : null, (e.work_type && e.work_type.id) || null]);
          seen.push(e.id);
        }
        if (data.length < 100) { complete = true; break; }
      }
      // verwijderd in Teamleader (enkel als de volledige periode binnenkwam)
      if (complete) {
        await this.pool.query('DELETE FROM time_entries WHERE started_on >= $1 AND NOT (id = ANY($2::text[]))', [since, seen]);
      }
      stats.entries = seen.length;
      const r = await this.resolveAll();
      Object.assign(stats, r);
      if (!complete) stats.error = `meer dan ${MAX_PAGES * 100} registraties: enkel de recentste verwerkt`;
    } catch (err) {
      stats.error = err.message;
      console.warn('[uren] ophalen mislukt:', err.message);
    } finally {
      this._running = false;
      this.lastRun = stats;
    }
    if (stats.entries) console.log(`[uren] ${stats.entries} registraties · ${stats.assigned} aan een project · ${stats.unassigned} toe te wijzen`);
    return stats;
  }

  /** Klant-ID van de deals van alle projecten, en van recente gewonnen deals zonder project (deals.list met ids, 100 per call). */
  async _fillCustomerIds() {
    const ids = (await this.pool.query(
      `SELECT d.deal_id FROM deals d WHERE d.customer_id IS NULL
        AND (d.deal_closed_at >= (now() - interval '24 months')::date OR EXISTS (SELECT 1 FROM projects p WHERE p.deal_id = d.deal_id))`)).rows.map((r) => r.deal_id);
    for (let i = 0; i < ids.length; i += 100) {
      const chunk = ids.slice(i, i + 100);
      const wanted = new Set(chunk);
      // eslint-disable-next-line no-await-in-loop
      const res = await this.client.call('deals.list', { filter: { ids: chunk }, page: { size: 100, number: 1 } });
      for (const d of res.data || []) {
        const c = d.lead && d.lead.customer;
        if (!wanted.has(d.id) || !c || !c.id) continue;
        // eslint-disable-next-line no-await-in-loop
        await this.pool.query('UPDATE deals SET customer_id = $2 WHERE deal_id = $1', [d.id, c.id]);
      }
    }
  }

  /** Project voor elke registratie bepalen (zonder manuele toewijzing). */
  async resolveAll() {
    const projects = (await this.pool.query(`
      SELECT p.project_id, p.deal_id, p.legacy_project_id, p.closed, d.customer_id, d.deal_closed_at, p.created_in_cockpit_at,
             (SELECT max(h.completed_at) FROM project_phase_history h WHERE h.project_id = p.project_id) AS last_done
        FROM projects p JOIN deals d ON d.deal_id = p.deal_id`)).rows;
    const byDeal = new Map(projects.map((p) => [p.deal_id, p.project_id]));
    const byProjectId = new Map();
    for (const p of projects) {
      byProjectId.set(p.project_id, p.project_id);
      if (p.legacy_project_id) byProjectId.set(p.legacy_project_id, p.project_id);
    }
    const byCustomer = new Map();
    for (const p of projects) {
      if (!p.customer_id) continue;
      if (!byCustomer.has(p.customer_id)) byCustomer.set(p.customer_id, []);
      byCustomer.get(p.customer_id).push(p);
    }
    const milestoneCache = new Map((await this.pool.query('SELECT milestone_id, legacy_project_id FROM time_milestone_projects')).rows
      .map((r) => [r.milestone_id, r.legacy_project_id]));
    const entries = (await this.pool.query('SELECT id, started_on, refs, project_id AS cur_project, customer_id AS cur_customer, ambiguous AS cur_amb FROM time_entries WHERE manual_project_id IS NULL')).rows;
    let assigned = 0; let unassigned = 0; let lookups = 0;
    // diagnose: waaraan hangen de registraties, en waarom vonden we (geen) project
    const types = {}; const why = { deal: 0, project: 0, fase: 0, klant: 0, twijfel: 0, 'klant zonder lopend project': 0, 'klant onbekend': 0, 'geen koppeling': 0 };
    for (const e of entries) {
      const refs = typeof e.refs === 'string' ? JSON.parse(e.refs) : (e.refs || []);
      refs.forEach((x) => { types[x.type] = (types[x.type] || 0) + 1; });
      let projectId = null; let customerId = null; let candidates = null; let via = null;
      for (const r of refs) {
        const t = String(r.type).toLowerCase();
        if (t === 'deal' && byDeal.has(r.id)) { projectId = byDeal.get(r.id); via = 'deal'; break; }
        if (t.includes('project') && byProjectId.has(r.id)) { projectId = byProjectId.get(r.id); via = 'project'; break; }
        if (t === 'milestone') {
          let legacy = milestoneCache.get(r.id);
          if (legacy === undefined && this.projectsApi && lookups < 200) {
            lookups += 1;
            // eslint-disable-next-line no-await-in-loop
            legacy = await this.projectsApi.getLegacyProjectIdForMilestone(r.id).catch(() => null);
            milestoneCache.set(r.id, legacy || null);
            // eslint-disable-next-line no-await-in-loop
            await this.pool.query('INSERT INTO time_milestone_projects (milestone_id, legacy_project_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [r.id, legacy || null]);
          }
          if (legacy && byProjectId.has(legacy)) { projectId = byProjectId.get(legacy); via = 'fase'; break; }
        }
        if ((t === 'contact' || t === 'company') && !customerId) customerId = r.id;
      }
      if (!projectId && customerId) {
        const day = e.started_on ? new Date(e.started_on) : null;
        const mine = byCustomer.get(customerId) || [];
        candidates = mine.filter((p) => {
          if (!day || !p.deal_closed_at) return false;
          if (new Date(p.deal_closed_at) > day) return false; // uren vóór de bestelling = verkoop, geen project
          if (!p.closed) return true;
          return p.last_done && new Date(p.last_done) >= day;
        // regieproject uit de urenlijst: enkel kandidaat voor uren van na het aanmaken, zodat wat eerder
        // automatisch juist gekoppeld werd zo blijft
        }).filter((p) => !isRegieDeal(p.deal_id) || !p.created_in_cockpit_at || day >= new Date(p.created_in_cockpit_at));
        if (day) {
          const max = candidates.length ? CLOSED_DAYS_DOUBT : CLOSED_DAYS;
          candidates = candidates.concat(mine.filter((p) => { const age = p.deal_closed_at ? (day - new Date(p.deal_closed_at)) / 86400000 : -1; return p.closed && !p.last_done && !isRegieDeal(p.deal_id) && age >= 0 && age <= max; }));
        }
        if (candidates.length === 1) { projectId = candidates[0].project_id; via = 'klant'; }
      }
      // twijfel: meerdere projecten van de klant liepen op die dag -> in de cockpit laten kiezen
      const ambiguous = !projectId && !!candidates && candidates.length > 1;
      if (e.cur_project !== projectId || e.cur_customer !== customerId || !!e.cur_amb !== ambiguous) {
        // eslint-disable-next-line no-await-in-loop
        await this.pool.query('UPDATE time_entries SET project_id = $2, customer_id = $3, ambiguous = $4 WHERE id = $1', [e.id, projectId, customerId, ambiguous]);
      }
      if (projectId) assigned += 1; else if (ambiguous) unassigned += 1;
      why[via || (ambiguous ? 'twijfel' : customerId ? ((byCustomer.get(customerId) || []).length ? 'klant zonder lopend project' : 'klant onbekend') : 'geen koppeling')] += 1;
    }
    this.diag = { types, why };
    return { assigned, unassigned, types, why };
  }
}

/**
 * Marge per project: verkoop (aanvaarde offerte) − materiaal (kostprijs offerte) − arbeid
 * (geregistreerde uren x interne uurkost). status: 'open' | 'closed' | 'all'.
 */
TimeTrackingService.prototype.margins = async function margins({ status = 'all', laborCostPerHour = 30, excludedUsers = [] } = {}) {
  const rows = (await this.pool.query(`
    SELECT p.project_id, p.deal_id, p.project_title, p.current_phase_code, p.closed, p.local_only,
           d.customer, d.customer_id, d.title AS deal_title, d.deal_closed_at::text AS deal_closed_at, d.web_url AS deal_web_url,
           f.total_excl, f.purchase_price, f.quotation_id, f.planned_hours, f.planned_unclear, f.planned_at, x.amount AS extra_cost,
           t.invoiced_excl, t.drafts_excl,
           h.last_done, COALESCE(e.seconds, 0) AS seconds, h.est_seconds
      FROM projects p JOIN deals d ON d.deal_id = p.deal_id
      LEFT JOIN deal_financials f ON f.deal_id = p.deal_id
      LEFT JOIN deal_extra_cost x ON x.deal_id = p.deal_id
      LEFT JOIN project_invoice_totals t ON t.project_id = p.project_id
      -- één keer optellen per project; per project apart opzoeken duurde een halve minuut
      LEFT JOIN (SELECT project_id, max(completed_at) AS last_done, sum(time_estimated_seconds) AS est_seconds FROM project_phase_history GROUP BY project_id) h ON h.project_id = p.project_id
      LEFT JOIN (SELECT COALESCE(manual_project_id, project_id) AS project_id, sum(duration_seconds) AS seconds FROM time_entries
                  WHERE NOT (COALESCE(user_id, '') = ANY($2::text[])) GROUP BY 1) e ON e.project_id = p.project_id
     WHERE ($1::text = 'all' OR ($1::text = 'open' AND NOT p.closed) OR ($1::text = 'closed' AND p.closed))
     ORDER BY d.deal_closed_at DESC`, [status, excludedUsers])).rows;
  const num = (x) => (x == null ? null : Number(x));
  // voorraadvoordeel: stukken uit voorraad goedkoper gekocht dan de kostprijs in de offerte
  const gains = this.stock ? await this.stock.gainsByDeal().catch(() => new Map()) : new Map();
  const projects = rows.map((r) => {
    const sale = num(r.total_excl);
    const extraCost = num(r.extra_cost) || 0; // in de cockpit ingegeven, bovenop de offerte
    const stockGain = gains.get(r.deal_id) || 0;
    const material0 = addCost(num(r.purchase_price), extraCost);
    const material = material0 != null && stockGain ? Math.round((material0 - stockGain) * 100) / 100 : material0;
    const hours = Math.round((Number(r.seconds) / 3600) * 100) / 100;
    const labor = Math.round(hours * laborCostPerHour * 100) / 100;
    const cost = material != null ? material + labor : null;
    const margin = sale != null && cost != null ? sale - cost : null;
    const quoteMargin = sale != null && material != null ? sale - material : null;
    return {
      projectId: r.project_id, dealId: r.deal_id, customer: r.customer, customerId: r.customer_id || null, title: r.project_title || r.deal_title,
      phaseCode: r.current_phase_code, closed: r.closed, localOnly: r.local_only,
      orderedOn: r.deal_closed_at, finishedOn: r.closed && r.last_done ? r.last_done : null, dealWebUrl: r.deal_web_url,
      sale, material, extraCost, stockGain, hours, estHours: num(r.planned_hours) || (Number(r.est_seconds) > 0 ? Math.round((Number(r.est_seconds) / 3600) * 10) / 10 : null),
      estUnclear: r.planned_unclear || null, estPending: !!r.quotation_id && !r.planned_at,
      labor, cost, margin, marginPct: margin != null && sale ? margin / sale : null,
      quoteMargin, quoteMarginPct: quoteMargin != null && sale ? quoteMargin / sale : null,
      invoiced: r.invoiced_excl != null ? Number(r.invoiced_excl) + Number(r.drafts_excl || 0) : null,
      noQuote: !r.quotation_id && r.total_excl == null,
    };
  });
  // uren bij een klant met meerdere (of geen lopende) projecten: toe te wijzen
  const un = (await this.pool.query(`
    SELECT e.customer_id, min(e.started_on)::text AS first_on, max(e.started_on)::text AS last_on, sum(e.duration_seconds) AS seconds, count(*) AS n,
           array_agg(e.id) AS ids
      FROM time_entries e
     WHERE e.project_id IS NULL AND e.manual_project_id IS NULL AND e.ambiguous AND NOT (COALESCE(e.user_id, '') = ANY($1::text[]))
     GROUP BY e.customer_id ORDER BY max(e.started_on) DESC LIMIT 400`, [excludedUsers])).rows;
  const custProjects = (await this.pool.query(`
    SELECT d.customer_id, d.customer, p.project_id, COALESCE(p.project_title, d.title) AS title, d.deal_closed_at::text AS deal_closed_at, p.closed
      FROM deals d JOIN projects p ON p.deal_id = d.deal_id WHERE d.customer_id = ANY($1::text[])
     ORDER BY d.deal_closed_at DESC`, [un.map((u) => u.customer_id)])).rows;
  // gewonnen deals waarvoor nooit een project gemaakt werd: ook te kiezen, het project wordt dan aangemaakt
  const custDeals = (await this.pool.query(`
    SELECT d.customer_id, d.customer, d.deal_id, d.title, d.deal_closed_at::text AS deal_closed_at FROM deals d
     WHERE d.customer_id = ANY($1::text[]) AND d.reopened_at IS NULL AND NOT EXISTS (SELECT 1 FROM projects p WHERE p.deal_id = d.deal_id)
     ORDER BY d.deal_closed_at DESC`, [un.map((u) => u.customer_id)])).rows;
  const unassigned = un.map((u) => {
    const options = custProjects.filter((c) => c.customer_id === u.customer_id);
    return {
      customerId: u.customer_id, customer: options[0] ? options[0].customer : '?', entries: Number(u.n),
      hours: Math.round((Number(u.seconds) / 3600) * 100) / 100, firstOn: u.first_on, lastOn: u.last_on,
      projects: options.map((o) => ({ projectId: o.project_id, title: o.title, orderedOn: o.deal_closed_at, closed: o.closed })),
      deals: custDeals.filter((c) => c.customer_id === u.customer_id).map((o) => ({ dealId: o.deal_id, title: o.title, orderedOn: o.deal_closed_at })),
    };
  });
  return { laborCostPerHour, excludedUsers, users: await this.userList(), projects, unassigned, lastRun: this.lastRun };
};

/** Uren van een klant (nog niet toegewezen) manueel aan een project hangen. */
TimeTrackingService.prototype.assignCustomer = async function assignCustomer(customerId, projectId) {
  const ok = (await this.pool.query(
    `SELECT 1 FROM projects p JOIN deals d ON d.deal_id = p.deal_id WHERE p.project_id = $1 AND d.customer_id = $2`, [projectId, customerId])).rows.length;
  if (!ok) throw Object.assign(new Error('Dit project hoort niet bij die klant.'), { status: 400 });
  const r = await this.pool.query(
    `UPDATE time_entries SET manual_project_id = $2 WHERE customer_id = $1 AND project_id IS NULL AND manual_project_id IS NULL AND ambiguous`, [customerId, projectId]);
  await this._regieDate(projectId);
  return { assigned: r.rowCount };
};

/** Deals van een klant rechtstreeks uit Teamleader, met waarom ze (niet) in de keuzelijst staan. Schrijft niets. */
TimeTrackingService.prototype.customerDeals = async function customerDeals(customerId) {
  const ref = (await this.pool.query('SELECT refs FROM time_entries WHERE customer_id = $1 AND refs IS NOT NULL LIMIT 1', [customerId])).rows[0];
  const refs = ref ? (typeof ref.refs === 'string' ? JSON.parse(ref.refs) : ref.refs) : [];
  const type = (refs.find((x) => x.id === customerId) || {}).type === 'company' ? 'company' : 'contact';
  const all = await this.client.listAll('deals', { filter: { customer: { type, id: customerId } }, maxPages: 5 });
  // Teamleader negeert onbekende filters stil: zelf nakijken
  const deals = all.filter((d) => d.lead && [d.lead.customer, d.lead.contact_person].some((c) => c && c.id === customerId));
  const rows = (await this.pool.query(`SELECT d.deal_id, d.customer_id, d.reopened_at, p.project_id, n.deal_id AS skipped FROM deals d
    LEFT JOIN projects p ON p.deal_id = d.deal_id LEFT JOIN deal_no_project n ON n.deal_id = d.deal_id WHERE d.deal_id = ANY($1::text[])`, [deals.map((d) => d.id)])).rows;
  const own = new Map(rows.map((r) => [r.deal_id, r]));
  return deals.map((d) => {
    const r = own.get(d.id);
    const reason = d.status !== 'won' ? `deal staat op "${d.status}"` : !r ? 'gewonnen deal is niet gekend in de cockpit' : r.project_id ? (r.customer_id === customerId ? null : 'project hangt aan een andere klant')
      : r.skipped ? 'gemarkeerd als "geen project nodig"' : 'gewonnen deal zonder project';
    return { dealId: d.id, title: d.title || '', reference: d.reference || null, status: d.status || null, closedOn: d.closed_at ? String(d.closed_at).slice(0, 10) : null, projectId: (r && r.project_id) || null, reason };
  });
};

/** Detail van de toe te wijzen registraties van één klant (datum, medewerker, omschrijving, koppelingen). */
TimeTrackingService.prototype.entriesFor = async function entriesFor(customerId, excludedUsers = []) {
  const rows = (await this.pool.query(
    `SELECT id, user_id, started_on::text AS started_on, duration_seconds, description, refs
       FROM time_entries WHERE customer_id = $1 AND project_id IS NULL AND manual_project_id IS NULL AND ambiguous
        AND NOT (COALESCE(user_id, '') = ANY($2::text[]))
      ORDER BY started_on DESC LIMIT 300`, [customerId, excludedUsers])).rows;
  await this.userList();
  const dealIds = [...new Set(rows.flatMap((r) => (r.refs || []).filter((x) => x.type === 'deal').map((x) => x.id)))];
  const deals = new Map((await this.pool.query('SELECT deal_id, title FROM deals WHERE deal_id = ANY($1::text[])', [dealIds])).rows.map((d) => [d.deal_id, d.title]));
  const label = { contact: 'klant', company: 'bedrijf', deal: 'deal', milestone: 'fase (oud project)', nextgenProject: 'project', project: 'project', event: 'afspraak', todo: 'taak', ticket: 'ticket', call: 'telefoon', meeting: 'vergadering' };
  return rows.map((r) => ({
    id: r.id, date: r.started_on, hours: Math.round((r.duration_seconds / 3600) * 100) / 100,
    user: this._users.map.get(r.user_id) || null, description: r.description || '',
    links: (r.refs || []).filter((x) => x.type !== 'contact' && x.type !== 'company')
      .map((x) => `${label[x.type] || x.type}${x.type === 'deal' ? `: ${deals.get(x.id) || 'onbekende deal (niet gewonnen of zonder project)'}` : ''}`),
  }));
};

/** Medewerkers (users.list), 1 uur gecachet: [{ id, name }]. */
TimeTrackingService.prototype.userList = async function userList() {
  if (!this._users || Date.now() - this._users.at > 3600000) {
    const map = new Map();
    try {
      const users = await this.client.listAll('users', { maxPages: 5 });
      for (const u of users) map.set(u.id, [u.first_name, u.last_name].filter(Boolean).join(' ') || u.email || u.id);
    } catch (e) { /* namen zijn een extraatje */ }
    this._users = { at: Date.now(), map };
  }
  return [...this._users.map].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
};

/** Regieproject zonder deal: de datum is de dag van de eerste uren. */
TimeTrackingService.prototype._regieDate = async function regieDate(projectId) {
  await this.pool.query(`UPDATE deals d SET deal_closed_at = x.day FROM (SELECT min(started_on) AS day FROM time_entries WHERE COALESCE(manual_project_id, project_id) = $1) x, projects p
    WHERE p.project_id = $1 AND d.deal_id = p.deal_id AND d.deal_id LIKE 'regie-%' AND x.day IS NOT NULL`, [projectId]);
};

/** Eén registratie manueel aan een project hangen. */
TimeTrackingService.prototype.assignEntry = async function assignEntry(entryId, projectId) {
  const r = await this.pool.query(
    `UPDATE time_entries e SET manual_project_id = $2
      WHERE e.id = $1 AND EXISTS (SELECT 1 FROM projects p JOIN deals d ON d.deal_id = p.deal_id WHERE p.project_id = $2 AND d.customer_id = e.customer_id)`,
    [entryId, projectId]);
  if (!r.rowCount) throw Object.assign(new Error('Dit project hoort niet bij die klant.'), { status: 400 });
  await this._regieDate(projectId);
  return { assigned: 1 };
};

/** Per nog toe te wijzen registratie een projectvoorstel; titles komt van EntryTitles. Schrijft niets. */
TimeTrackingService.prototype.suggest = async function suggest(customerId, titles, excludedUsers = []) {
  const entries = await this.entriesFor(customerId, excludedUsers); if (!entries.length) return {};
  const projects = (await this.pool.query(`SELECT p.project_id AS "projectId", p.deal_id AS "dealId", COALESCE(p.project_title, d.title) AS title, d.deal_closed_at::text AS "orderedOn", f.planned_hours::float8 AS "estHours",
      COALESCE((SELECT sum(e.duration_seconds) FROM time_entries e WHERE e.customer_id = $1 AND COALESCE(e.manual_project_id, e.project_id) = p.project_id), 0)::float8 / 3600 AS hours
    FROM projects p JOIN deals d ON d.deal_id = p.deal_id LEFT JOIN deal_financials f ON f.deal_id = p.deal_id WHERE d.customer_id = $1`, [customerId])).rows;
  return suggestHours(entries, titles, projects);
};

/** Meerdere registraties in één keer toewijzen; wat niet klopt wordt overgeslagen. items: [{ entryId, projectId }]. anyCustomer: bewust op een project van een andere klant (verkeerd geboekt in Teamleader). */
TimeTrackingService.prototype.assignEntries = async function assignEntries(items, { anyCustomer = false } = {}) {
  const r = await this.pool.query(`UPDATE time_entries e SET manual_project_id = x.project_id
      FROM unnest($1::text[], $2::text[]) AS x(entry_id, project_id)
     WHERE e.id = x.entry_id AND e.project_id IS NULL AND e.manual_project_id IS NULL
       AND EXISTS (SELECT 1 FROM projects p JOIN deals d ON d.deal_id = p.deal_id WHERE p.project_id = x.project_id AND ($3::boolean OR d.customer_id = e.customer_id)) RETURNING e.id`, [items.map((i) => i.entryId), items.map((i) => i.projectId), anyCustomer === true]);
  for (const id of new Set(items.map((i) => i.projectId))) await this._regieDate(id); // eslint-disable-line no-await-in-loop
  return { assigned: r.rows.map((x) => x.id) };
};

/** Toewijzing ongedaan maken: de registraties komen terug in "Uren toe te wijzen". */
TimeTrackingService.prototype.unassignEntries = async function unassignEntries(ids) {
  const r = await this.pool.query('UPDATE time_entries SET manual_project_id = NULL WHERE id = ANY($1::text[]) AND manual_project_id IS NOT NULL AND project_id IS NULL AND ambiguous', [ids]);
  return { undone: r.rowCount };
};

/** Medewerkers wier uren niet meetellen (Instellingen); nog niets ingesteld: Steven en Isabel. */
TimeTrackingService.prototype.excludedUsers = async function excludedUsers() {
  const v = ((await this.pool.query("SELECT value FROM settings WHERE key = 'finance_settings'")).rows[0] || {}).value || {};
  return Array.isArray(v.excludedUsers) ? v.excludedUsers : (await this.userList()).filter((u) => /^(steven|isabel)\b/i.test(u.name)).map((u) => u.id);
};

module.exports = { TimeTrackingService, refsOf };
