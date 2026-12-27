const { PHASES, COCKPIT_PHASES } = require('../phases/phaseModel');
const { appointmentView } = require('../planning/appointmentService');

const { addCost } = require('../billing/extraCost');
const { kindOf: premiumKindOf } = require('../premiums/premiumRules');

const { MAILS_SQL } = require('../inspections/fluviusMail');
/**
 * Leest exact hetzelfde "ProjectView"-contract als MockDataProvider, maar dan vanuit de
 * Postgres-tabellen die de sync-engine vult (zie src/sync/syncEngine.js + db/schema.sql).
 * De REST-routes in src/api/* weten niet welke van de twee providers actief is.
 */
class LiveDataProvider {
  constructor(pool, settingsRepo) {
    this.pool = pool;
    this.settingsRepo = settingsRepo;
  }

  async listProjects() {
    // Bewust GEEN N+1-lus (één query per deal) meer: bij 1000+ deals liep dat op tot
    // duizenden sequentiële databasecalls en minutenlange responstijden. In plaats daarvan
    // halen we alle betrokken tabellen in vier grote queries op en bouwen we de resultaten
    // in het geheugen samen.
    const [dealsRes, projectsRes, phaseRes, installRes, finRes] = await Promise.all([
      this.pool.query(`SELECT * FROM deals ORDER BY priority_rank ASC NULLS LAST`),
      this.pool.query(`SELECT * FROM projects`),
      this.pool.query(`SELECT * FROM project_phase_history`),
      this.pool.query(`SELECT * FROM project_installations`),
      this.pool.query(`SELECT deal_id, quotation_id, total_excl, purchase_price, error FROM deal_financials`).catch(() => ({ rows: [] })),
    ]);
    const apRes = await this.pool.query(`SELECT * FROM project_appointments`).catch(() => ({ rows: [] }));
    const ctx = {};
    ctx._apByProject = new Map(apRes.rows.map((a) => [a.project_id, a]));
    const lmraRes = await this.pool.query(
      `SELECT DISTINCT ON (project_id) project_id, id, result, performed_at FROM site_assessments ORDER BY project_id, performed_at DESC`).catch(() => ({ rows: [] }));
    ctx._lmraByProject = new Map(lmraRes.rows.map((x) => [x.project_id, { id: x.id, result: x.result, at: x.performed_at }]));
    ctx._opByProject = await this._loadOpenPoints();
    const insRes = await this.pool.query('SELECT * FROM inspection_requests').catch(() => ({ rows: [] }));
    const d10 = (v) => (v ? (v instanceof Date ? v.toISOString() : String(v)).slice(0, 10) : null);
    ctx._insByProject = new Map(insRes.rows.map((x) => [x.project_id, { status: x.status, proposedDay: d10(x.proposed_day), chosenDay: d10(x.chosen_day), rrnOk: x.rrn_ok, eanOk: x.ean_ok, respondedAt: x.responded_at, tlError: x.tl_error, note: x.customer_note,
      plannedTime: x.planned_time || null, plannedOrder: x.planned_order != null ? x.planned_order : null, timeMailed: x.time_mailed || null, pref: x.pref_kind ? { kind: x.pref_kind, time: x.pref_time || null } : null }]));
    const repRes = await this.pool.query(`SELECT id, project_id, result, fluvius_status, fluvius_at, fluvius_ref, report_number, to_char(inspection_date, 'YYYY-MM-DD') AS day, kind, brand, model, serial, power_kva, devices, ean, organism, web_url, ${MAILS_SQL} FROM inspection_reports r ORDER BY project_id, inspection_date DESC NULLS LAST, id DESC`).catch(() => ({ rows: [] }));
    // nieuwste verslag bovenaan; de technische gegevens staan op de projectpagina
    ctx._repByProject = new Map();
    for (const x of repRes.rows) {
      const one = { id: Number(x.id), reportNumber: x.report_number, inspectionDate: x.day, commissioningDate: x.day, result: x.result, organism: x.organism, kind: x.kind,
        brand: x.brand, model: x.model, serial: x.serial, devices: x.devices || [], powerKva: x.power_kva == null ? null : Number(x.power_kva), ean: x.ean, webUrl: x.web_url || null, fluvius: x.fluvius_status, fluviusAt: x.fluvius_at || null, fluviusRef: x.fluvius_ref || null, fluviusMails: x.fluvius_mails || [] };
      const cur = ctx._repByProject.get(x.project_id);
      if (cur) cur.all.push(one); else ctx._repByProject.set(x.project_id, { result: x.result, fluvius: x.fluvius_status, all: [one] });
    }
    // verkoop/kost uit de aanvaarde offerte (null = nog niet opgehaald; noQuote = geen aanvaarde offerte)
    // rij met enkel een fout (nooit gelukt) = nog niet gekend -> niet opnemen (costPending)
    ctx._finByDeal = new Map(finRes.rows.filter((f) => !(f.error && !f.quotation_id && f.total_excl == null)).map((f) => [f.deal_id, f.quotation_id
      ? { totalExcl: f.total_excl != null ? Number(f.total_excl) : null, purchasePrice: f.purchase_price != null ? Number(f.purchase_price) : null }
      : { noQuote: true }]));

    ctx._noCostDeals = new Set((await this.pool.query('SELECT deal_id FROM deal_no_cost').catch(() => ({ rows: [] }))).rows.map((x) => x.deal_id));
    ctx._noPremium = new Map((await this.pool.query("SELECT project_id, nvt_reason, nvt_by, nvt_at FROM premium_files WHERE state = 'nvt'").catch(() => ({ rows: [] }))).rows.map((x) => [x.project_id, { reason: x.nvt_reason || null, by: x.nvt_by || null, at: x.nvt_at || null }]));
    const xcRes = await this.pool.query('SELECT deal_id, amount FROM deal_extra_cost').catch(() => ({ rows: [] }));
    ctx._extraByDeal = new Map(xcRes.rows.map((x) => [x.deal_id, Number(x.amount)]));

    Object.assign(this, ctx); // laatste volledige stand, als terugval voor getProject
    const projectByDeal = new Map(projectsRes.rows.map((p) => [p.deal_id, p]));
    const phasesByProject = new Map();
    for (const row of phaseRes.rows) {
      if (!phasesByProject.has(row.project_id)) phasesByProject.set(row.project_id, []);
      phasesByProject.get(row.project_id).push(row);
    }
    const installByProject = new Map(installRes.rows.map((i) => [i.project_id, i]));

    const config = require('../config');
    const cutoff = Date.now() - config.missingProjectWindowDays * 86400000;
    const relevant = dealsRes.rows.filter((deal) => {
      // heropend (in Teamleader terug op open/verloren, bv. nieuwe offerte): niet in de actieve lijsten
      if (deal.reopened_at) return false;
      if (projectByDeal.has(deal.deal_id)) return true; // heeft (lopend of afgewerkt) project
      // geen project: enkel recent gewonnen deals zijn een echt actiepunt
      return deal.deal_closed_at && new Date(deal.deal_closed_at).getTime() >= cutoff;
    });

    return relevant.map((deal) => {
      try {
        return this._buildView(deal, projectByDeal, phasesByProject, installByProject, ctx);
      } catch (err) {
        // Eén onvolledige/inconsistente rij (bv. een deal die halverwege een mislukte sync
        // zit) mag nooit de volledige cockpit voor alle andere, wél correcte deals platleggen.
        console.error(`[cockpit-data] kon deal ${deal.deal_id} niet opbouwen, sla over:`, err.message);
        return {
          dealId: deal.deal_id,
          projectId: null,
          dealTitle: deal.title || null,
          projectTitle: null,
          priority: deal.priority_rank,
          customer: deal.customer,
          type: deal.title,
          dealClosedAt: toDateStr(deal.deal_closed_at),
          dealWebUrl: deal.web_url || null,
          phaseEnteredDate: null,
          history: {},
          deadlines: {},
          workOverview: {},
          installation: null,
          hold: null,
          missingProject: false,
          currentPhaseCode: null,
          closed: false,
          dataIssue: `Kon dit record niet volledig laden: ${err.message}`,
          unknownPhaseLabel: null,
        };
      }
    });
  }

  /** Enkelvoudige lookup (projectdetailpagina) — hier is de N+1-kost verwaarloosbaar. */
  async getProject(dealId) {
    const dealRes = await this.pool.query(`SELECT * FROM deals WHERE deal_id = $1`, [dealId]);
    const deal = dealRes.rows[0];
    if (!deal) return null;

    const projRes = await this.pool.query(`SELECT * FROM projects WHERE deal_id = $1`, [dealId]);
    const project = projRes.rows[0];
    const projectByDeal = new Map(project ? [[dealId, project]] : []);
    const ctx = { _apByProject: new Map(), _lmraByProject: this._lmraByProject, _insByProject: this._insByProject, _finByDeal: this._finByDeal, _opByProject: this._opByProject };

    let phasesByProject = new Map();
    let installByProject = new Map();
    if (project) {
      const [phaseRes, installRes, apRes] = await Promise.all([
        this.pool.query(`SELECT * FROM project_phase_history WHERE project_id = $1 ORDER BY phase_code ASC`, [project.project_id]),
        this.pool.query(`SELECT * FROM project_installations WHERE project_id = $1`, [project.project_id]),
        this.pool.query(`SELECT * FROM project_appointments WHERE project_id = $1`, [project.project_id]).catch(() => ({ rows: [] })),
      ]);
      ctx._apByProject = new Map(apRes.rows.map((a) => [a.project_id, a]));
      ctx._opByProject = await this._loadOpenPoints();
      phasesByProject = new Map([[project.project_id, phaseRes.rows]]);
      installByProject = new Map(installRes.rows.map((i) => [i.project_id, i]));
    }

    return this._buildView(deal, projectByDeal, phasesByProject, installByProject, ctx);
  }

  /** Open punten per project: eigen punten + alle open punten van dezelfde klant. */
  async _loadOpenPoints() {
    const { KEY_SQL } = require('../planning/openPointsService');
    const r = await this.pool.query(`
      WITH k AS (SELECT customer_key, count(*)::int AS n FROM open_points WHERE status = 'open' GROUP BY customer_key),
           pp AS (SELECT project_id, count(*)::int AS n FROM open_points WHERE status = 'open' GROUP BY project_id)
      SELECT p.project_id, COALESCE(pp.n, 0) AS own, k.n AS customer
        FROM projects p JOIN deals d ON d.deal_id = p.deal_id JOIN k ON k.customer_key = ${KEY_SQL}
        LEFT JOIN pp ON pp.project_id = p.project_id`).catch(() => ({ rows: [] }));
    this._opByProject = new Map(r.rows.map((x) => [x.project_id, { own: x.own, customer: x.customer }]));
    return this._opByProject;
  }

  /** Bouwt één ProjectView op uit reeds opgehaalde (in-memory) tabeldata — geen eigen queries meer. */
  _buildView(deal, projectByDeal, phasesByProject, installByProject, ctx = this) {
    if (!deal.has_linked_project && !projectByDeal.get(deal.deal_id)) {
      return {
        dealId: deal.deal_id,
        projectId: null,
        dealTitle: deal.title || null,
        projectTitle: null,
        priority: deal.priority_rank,
        customer: deal.customer,
        type: deal.title,
        dealClosedAt: toDateStr(deal.deal_closed_at),
        dealWebUrl: deal.web_url || null,
        phaseEnteredDate: null,
        history: {},
        deadlines: {},
        workOverview: {},
        installation: null,
        hold: null,
        missingProject: true,
        currentPhaseCode: null,
        closed: false,
        dataIssue: null,
        unknownPhaseLabel: null,
      };
    }

    const project = projectByDeal.get(deal.deal_id);
    if (!project) {
      // has_linked_project staat op TRUE, maar de bijhorende projects-rij ontbreekt —
      // een inconsistentie die niet zou mogen voorkomen (upsertProjectSnapshot zet beide
      // atomisch samen; de vergrendeling per deal in syncEngine.js voorkomt de race die dit
      // vroeger veroorzaakte), maar we crashen hier niet blindelings op als het toch gebeurt.
      throw new Error(`deal.has_linked_project=true maar geen projects-rij gevonden voor deal ${deal.deal_id}`);
    }

    const phaseRows = phasesByProject.get(project.project_id) || [];
    const history = {};
    const deadlines = {};
    const workOverview = {};
    let phaseEnteredDate = null;

    for (const row of phaseRows) {
      history[row.phase_code] = { done: row.done, date: toDateStr(row.completed_at) };
      if (row.planned_ends_on) deadlines[row.phase_code] = toDateStr(row.planned_ends_on);
      workOverview[row.phase_code] = {
        reg: formatDuration(row.time_registered_seconds),
        est: formatDuration(row.time_estimated_seconds),
      };
      if (row.phase_code === project.current_phase_code) {
        phaseEnteredDate = toDateStr(row.entered_at);
      }
    }

    const install = installByProject.get(project.project_id);

    // Cockpit-fase (enkel in de cockpit; Teamleader blijft op de basisfase): 03b, 05b, 06a, 06b.
    const cp = COCKPIT_PHASES[project.cockpit_phase_code];
    const cockpitOnly = !!cp && project.current_phase_code === cp.base && !project.closed;
    if (cockpitOnly) {
      history[project.cockpit_phase_code] = { done: false, date: null, cockpitOnly: true };
      // 06b na 06a: 06a telt als doorlopen in de tijdlijn
      if (project.cockpit_phase_code === '06b') history['06a'] = { done: true, date: null, cockpitOnly: true };
      phaseEnteredDate = toDateStr(project.cockpit_phase_since) || phaseEnteredDate;
    }

    return {
      dealId: deal.deal_id,
      projectId: project.project_id,
      dealTitle: deal.title || null,
      projectTitle: project.project_title || null,
      projectWebUrl: project.legacy_project_id
        ? `https://focus.teamleader.eu/web/projects/${encodeURIComponent(project.legacy_project_id)}/work-breakdown`
        : null,
      priority: deal.priority_rank,
      customer: deal.customer,
      type: project.project_title || deal.title,
      premiumKind: premiumKindOf(project.project_title || ''),
      noPremium: (ctx._noPremium || this._noPremium || new Map()).get(project.project_id) || null,
      dealClosedAt: toDateStr(deal.deal_closed_at),
      dealWebUrl: deal.web_url || null,
      financials: this._financialsFor(deal, ctx),
      costIgnored: !!(ctx._noCostDeals || this._noCostDeals || new Set()).has(deal.deal_id),
      delivery: project.delivery_date || project.delivery_note || project.delivery_supplier_id || project.delivery_status
        ? { date: toDateStr(project.delivery_date), note: project.delivery_note || null, by: project.followup_by || null, at: project.followup_at || null,
          supplierId: project.delivery_supplier_id || null, ref: project.delivery_order_ref || null,
          reminders: Number(project.delivery_reminder_count) || 0, lastReminderAt: project.delivery_last_reminder_at || null,
          status: project.delivery_status || null, trackingUrl: project.delivery_tracking_url || null } : null,
      waiting: project.waiting_for || project.waiting_note
        ? { reason: project.waiting_for || null, note: project.waiting_note || null, by: project.followup_by || null, at: project.followup_at || null } : null,
      phaseEnteredDate,
      history,
      deadlines,
      workOverview,
      installation: install
        ? { date: toDateStr(install.install_date), endDate: install.end_date ? toDateStr(install.end_date) : null, start: install.start_time ? String(install.start_time).slice(0, 5) : null, end: install.end_time ? String(install.end_time).slice(0, 5) : null, team: install.team_label, title: install.event_title || null }
        : null,
      appointment: appointmentView(ctx._apByProject ? ctx._apByProject.get(project.project_id) : null),
      lmra: ctx._lmraByProject ? ctx._lmraByProject.get(project.project_id) || null : null,
      openPoints: ctx._opByProject ? ctx._opByProject.get(project.project_id) || null : null,
      inspection: ctx._insByProject ? ctx._insByProject.get(project.project_id) || null : null,
      inspectionReport: ctx._repByProject ? ctx._repByProject.get(project.project_id) || null : null,
      hold: project.hold_reason ? { reason: project.hold_reason, note: project.hold_note } : null,
      invoiceHold: project.invoice_hold_until ? (() => { const until = toDateStr(project.invoice_hold_until);
        return { until, reason: project.invoice_hold_reason, by: project.invoice_hold_by || null,
          expired: until <= new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Brussels' }).format(new Date()) }; })() : null,
      missingProject: false,
      currentPhaseCode: cockpitOnly ? project.cockpit_phase_code : project.current_phase_code,
      cockpitPhase: cockpitOnly ? { code: project.cockpit_phase_code, base: cp.base, since: toDateStr(project.cockpit_phase_since), by: project.cockpit_phase_by || null, noFollowUp: !!project.cockpit_no_followup } : null,
      closed: project.closed,
      cockpitManaged: !!project.cockpit_managed,
      localOnly: !!project.local_only,
      billingScheme: project.local_only ? (project.billing_scheme || null) : null,
      orderConfirmation: project.local_only ? { done: !!project.order_confirmation_at, at: project.order_confirmation_at || null, by: project.order_confirmation_by || null } : null,
      dataIssue: project.data_issue,
      unknownPhaseLabel: project.unknown_phase_label,
    };
  }

  /**
   * Verkoop: aanvaarde offerte, anders de dealwaarde. Kost: aanvaarde offerte (aankoopprijzen).
   * costPending = offerte nog niet opgehaald.
   */
  _financialsFor(deal, ctx = this) {
    const base = this._quoteFinancials(deal, ctx);
    const extra = ctx._extraByDeal && ctx._extraByDeal.get(deal.deal_id); // in de cockpit ingegeven kostprijs
    if (!extra) return base;
    const b = base || { totalExcl: null, costPending: true };
    return { ...b, purchasePrice: addCost(b.purchasePrice, extra) };
  }

  _quoteFinancials(deal, ctx) {
    const f = ctx._finByDeal && ctx._finByDeal.get(deal.deal_id);
    const dealValue = deal.estimated_value != null ? Number(deal.estimated_value) : null;
    // source: 'quote' = aanvaarde offerte (total.tax_exclusive), 'deal' = dealwaarde uit Teamleader
    if (f && !f.noQuote) return { totalExcl: f.totalExcl != null ? f.totalExcl : dealValue, purchasePrice: f.purchasePrice, source: f.totalExcl != null ? 'quote' : 'deal' };
    if (dealValue == null) return f && f.noQuote ? { noQuote: true } : null;
    return { totalExcl: dealValue, purchasePrice: null, costPending: !f, noQuote: !!(f && f.noQuote), source: 'deal' };
  }

  /**
   * Doorlooptijd per fase.
   *  - Gemiddelde/mediaan: enkel AFGEWERKTE verblijven (begin én einde gekend). Voor Teamleader-fasen
   *    komt het einde uit de sync (moment waarop de cockpit de fase als klaar zag); voor de cockpitfasen
   *    (03b, 06a, 06b) uit het logboek van de Kanban-verschuivingen (phase_writes).
   *    Zijn er nog geen 3 afgewerkte verblijven, dan tonen we de lopende verblijven (basis 'lopend').
   *  - Actief/oudste: projecten die NU in die fase staan (incl. cockpitfasen).
   */
  async getDurationStats() {
    const [done, cockpitDone, current] = await Promise.all([
      this.pool.query(`
        SELECT phase_code, EXTRACT(EPOCH FROM (completed_at - entered_at)) / 86400.0 AS d
          FROM project_phase_history
         WHERE done AND entered_at IS NOT NULL AND completed_at IS NOT NULL AND completed_at >= entered_at`),
      this.pool.query(`
        SELECT phase_code, EXTRACT(EPOCH FROM (next_at - created_at)) / 86400.0 AS d FROM (
          SELECT phase_code, legacy_milestone_id, created_at,
                 LEAD(created_at) OVER (PARTITION BY project_id ORDER BY created_at) AS next_at
            FROM phase_writes) w
         WHERE legacy_milestone_id = 'cockpit:set' AND next_at IS NOT NULL`),
      this.pool.query(`
        SELECT p.current_phase_code, p.cockpit_phase_code, p.cockpit_phase_since, h.entered_at
          FROM projects p
          LEFT JOIN project_phase_history h ON h.project_id = p.project_id AND h.phase_code = p.current_phase_code
         WHERE NOT p.closed AND p.current_phase_code IS NOT NULL`),
    ]);
    const now = Date.now();
    const completed = new Map(); const active = new Map();
    const push = (m, k, v) => { if (!m.has(k)) m.set(k, []); m.get(k).push(v); };
    for (const r of [...done.rows, ...cockpitDone.rows]) if (r.d != null && Number(r.d) >= 0) push(completed, r.phase_code, Number(r.d));
    for (const r of current.rows) {
      const cp = COCKPIT_PHASES[r.cockpit_phase_code];
      const overlay = cp && cp.base === r.current_phase_code;
      const code = overlay ? r.cockpit_phase_code : r.current_phase_code;
      const since = overlay ? r.cockpit_phase_since : r.entered_at;
      push(active, code, since ? Math.max(0, (now - new Date(since).getTime()) / 86400000) : null);
    }
    const avg = (a) => (a.length ? a.reduce((t, x) => t + x, 0) / a.length : null);
    const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
    const r1 = (x) => (x == null ? null : Math.round(x * 10) / 10);
    // volgorde: Teamleader-fasen met de cockpitfasen op hun plaats
    const order = [];
    for (const ph of PHASES) {
      order.push({ code: ph.code, label: ph.label });
      if (ph.code === '05') order.push({ code: '05b', label: COCKPIT_PHASES['05b'].label });
      if (ph.code === '06') for (const c of ['06a', '06b']) order.push({ code: c, label: COCKPIT_PHASES[c].label });
    }
    return order.map(({ code, label }) => {
      const c = completed.get(code) || [];
      const a = (active.get(code) || []);
      const aKnown = a.filter((x) => x != null);
      const useDone = c.length >= 3;
      const basis = useDone ? c : aKnown;
      return {
        code, label,
        avg: r1(avg(basis)), median: r1(median(basis)),
        basis: basis.length ? (useDone ? 'afgewerkt' : 'lopend') : null,
        completedCount: c.length,
        active: a.length,
        oldest: aKnown.length ? Math.round(Math.max(...aKnown)) : null,
      };
    });
  }

  async getAttentionThresholdDays() {
    return this.settingsRepo.getAttentionThresholdDays();
  }

  async setAttentionThresholdDays(days) {
    return this.settingsRepo.setAttentionThresholdDays(days);
  }

  async getPhaseAliases() {
    return this.settingsRepo.getPhaseAliases();
  }

  async addPhaseAlias(alias, code) {
    return this.settingsRepo.addPhaseAlias(alias, code);
  }
}

function toDateStr(d) {
  if (!d) return null;
  const date = new Date(d);
  return date.toISOString().slice(0, 10);
}

function formatDuration(seconds) {
  if (seconds == null) return '-';
  const h = Math.floor(seconds / 3600);
  const m = Math.round((seconds % 3600) / 60);
  return `${h}u${String(m).padStart(2, '0')}`;
}

module.exports = LiveDataProvider;
