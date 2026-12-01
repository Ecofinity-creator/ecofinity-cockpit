const { PHASES, COCKPIT_PHASES } = require('../phases/phaseModel');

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
      this.pool.query(`SELECT deal_id, quotation_id, total_excl, purchase_price FROM deal_financials`).catch(() => ({ rows: [] })),
    ]);
    // verkoop/kost uit de aanvaarde offerte (null = nog niet opgehaald; noQuote = geen aanvaarde offerte)
    this._finByDeal = new Map(finRes.rows.map((f) => [f.deal_id, f.quotation_id
      ? { totalExcl: f.total_excl != null ? Number(f.total_excl) : null, purchasePrice: f.purchase_price != null ? Number(f.purchase_price) : null }
      : { noQuote: true }]));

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
      if (projectByDeal.has(deal.deal_id)) return true; // heeft (lopend of afgewerkt) project
      // geen project: enkel recent gewonnen deals zijn een echt actiepunt
      return deal.deal_closed_at && new Date(deal.deal_closed_at).getTime() >= cutoff;
    });

    return relevant.map((deal) => {
      try {
        return this._buildView(deal, projectByDeal, phasesByProject, installByProject);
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

    let phasesByProject = new Map();
    let installByProject = new Map();
    if (project) {
      const [phaseRes, installRes] = await Promise.all([
        this.pool.query(`SELECT * FROM project_phase_history WHERE project_id = $1 ORDER BY phase_code ASC`, [project.project_id]),
        this.pool.query(`SELECT * FROM project_installations WHERE project_id = $1`, [project.project_id]),
      ]);
      phasesByProject = new Map([[project.project_id, phaseRes.rows]]);
      installByProject = new Map(installRes.rows.map((i) => [i.project_id, i]));
    }

    return this._buildView(deal, projectByDeal, phasesByProject, installByProject);
  }

  /** Bouwt één ProjectView op uit reeds opgehaalde (in-memory) tabeldata — geen eigen queries meer. */
  _buildView(deal, projectByDeal, phasesByProject, installByProject) {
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

    // Cockpit-fase (enkel in de cockpit; Teamleader blijft op de basisfase): 03b, 06a, 06b.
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
      dealClosedAt: toDateStr(deal.deal_closed_at),
      dealWebUrl: deal.web_url || null,
      financials: this._financialsFor(deal),
      delivery: project.delivery_date || project.delivery_note
        ? { date: toDateStr(project.delivery_date), note: project.delivery_note || null, by: project.followup_by || null, at: project.followup_at || null } : null,
      waiting: project.waiting_for || project.waiting_note
        ? { reason: project.waiting_for || null, note: project.waiting_note || null, by: project.followup_by || null, at: project.followup_at || null } : null,
      phaseEnteredDate,
      history,
      deadlines,
      workOverview,
      installation: install
        ? { date: toDateStr(install.install_date), start: install.start_time ? String(install.start_time).slice(0, 5) : null, end: install.end_time ? String(install.end_time).slice(0, 5) : null, team: install.team_label, title: install.event_title || null }
        : null,
      hold: project.hold_reason ? { reason: project.hold_reason, note: project.hold_note } : null,
      missingProject: false,
      currentPhaseCode: cockpitOnly ? project.cockpit_phase_code : project.current_phase_code,
      cockpitPhase: cockpitOnly ? { code: project.cockpit_phase_code, base: cp.base, since: toDateStr(project.cockpit_phase_since), by: project.cockpit_phase_by || null } : null,
      closed: project.closed,
      dataIssue: project.data_issue,
      unknownPhaseLabel: project.unknown_phase_label,
    };
  }

  /**
   * Verkoop: aanvaarde offerte, anders de dealwaarde. Kost: aanvaarde offerte (aankoopprijzen).
   * costPending = offerte nog niet opgehaald.
   */
  _financialsFor(deal) {
    const f = this._finByDeal && this._finByDeal.get(deal.deal_id);
    const dealValue = deal.estimated_value != null ? Number(deal.estimated_value) : null;
    if (f && !f.noQuote) return { totalExcl: f.totalExcl != null ? f.totalExcl : dealValue, purchasePrice: f.purchasePrice };
    if (dealValue == null) return f && f.noQuote ? { noQuote: true } : null;
    return { totalExcl: dealValue, purchasePrice: null, costPending: !f, noQuote: !!(f && f.noQuote) };
  }

  /** Sectie 14: gemiddelde/mediaan doorlooptijd per fase, berekend over de historiek. */
  async getDurationStats() {
    const res = await this.pool.query(`
      SELECT
        phase_code,
        AVG(EXTRACT(EPOCH FROM (COALESCE(completed_at, now()) - entered_at)) / 86400.0)
          FILTER (WHERE entered_at IS NOT NULL) AS avg_days,
        PERCENTILE_CONT(0.5) WITHIN GROUP (
          ORDER BY EXTRACT(EPOCH FROM (COALESCE(completed_at, now()) - entered_at)) / 86400.0
        ) FILTER (WHERE entered_at IS NOT NULL) AS median_days,
        COUNT(*) FILTER (WHERE done = FALSE) AS active_count,
        MAX(EXTRACT(EPOCH FROM (now() - entered_at)) / 86400.0) FILTER (WHERE done = FALSE) AS oldest_days
      FROM project_phase_history
      GROUP BY phase_code
    `);

    return PHASES.map((ph) => {
      const row = res.rows.find((r) => r.phase_code === ph.code);
      return {
        code: ph.code,
        avg: row && row.avg_days != null ? Number(row.avg_days) : null,
        median: row && row.median_days != null ? Number(row.median_days) : null,
        active: row ? Number(row.active_count) : 0,
        oldest: row && row.oldest_days != null ? Math.round(Number(row.oldest_days)) : null,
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
