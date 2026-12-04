// één keer aanmaken (Intl-objecten zijn duur in geheugen)
const FMT_BE_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Brussels', year: 'numeric', month: '2-digit', day: '2-digit' });
/**
 * Teamleader heeft TWEE projectmodules naast elkaar (sinds juli 2023):
 *   - Legacy Projects: `projects`, `milestones`
 *   - Nieuwe Projects (v2): `projects-v2/projects`, `projects-v2/projectGroups`
 * Een account gebruikt het één of het ander; welke, is per account op te vragen via
 * `accounts/projects-v2-status` (bevestigd endpoint, toegevoegd augustus 2024).
 *
 * Ecofinity's "Werkoverzicht" (fase + geregistreerde/geschatte tijd + opleverdatum) komt
 * overeen met hoe fasen/groepen in beide modules gemodelleerd worden; deze wrapper
 * normaliseert het verschil zodat de rest van het systeem er niets van hoeft te weten.
 */
class ProjectsApi {
  constructor(client) {
    this.client = client;
    this._moduleVersion = null; // 'legacy' | 'v2', gecached na eerste check
  }

  /**
   * Bepaalt of het account de nieuwe (v2) of de legacy projectmodule gebruikt.
   *
   * BELANGRIJK (incident 28/11/2026): vroeger viel een MISLUKTE controle (tijdelijke fout, rate
   * limit, ontbrekend recht na opnieuw koppelen, ...) stilzwijgend terug op 'legacy' — en die
   * keuze bleef in het geheugen tot de volgende herstart. In legacy-modus vindt de sync nooit een
   * project, waardoor bij elke gesyncte deal de projectkoppeling GEWIST werd. Daarom nu:
   *  - 'legacy' enkel als Teamleader dat expliciet zegt (enabled === false);
   *  - lukt de statuscontrole niet, dan proberen we projects-v2 rechtstreeks;
   *  - lukt ook dat niet, dan GOOIEN we een fout (en cachen niets) — de deal-sync faalt dan en
   *    wordt gelogd, maar er wordt niets gewist.
   */
  async detectModuleVersion() {
    if (this._moduleVersion) return this._moduleVersion;
    try {
      const res = await this.client.call('accounts.projects-v2-status', {});
      if (res.data && typeof res.data.enabled === 'boolean') {
        this._moduleVersion = res.data.enabled ? 'v2' : 'legacy';
        return this._moduleVersion;
      }
    } catch (err) {
      console.warn('[projects] accounts.projects-v2-status mislukt, probeer projects-v2 rechtstreeks:', err.message);
    }
    try {
      await this.client.call('projects-v2/projects.list', { page: { size: 1, number: 1 } });
      this._moduleVersion = 'v2';
      return this._moduleVersion;
    } catch (err) {
      throw new Error(`Kon de Teamleader-projectmodule niet bepalen (${err.message}) — sync overgeslagen, niets gewist.`);
    }
  }

  /**
   * Haalt één project op met zijn fasen (milestones of projectGroups), genormaliseerd naar:
   * { id, title, phases: [{ id, title, plannedEndsOn, timeEstimated, timeRegistered, closed, startedOn }] }
   */
  async getProjectWithPhases(projectId) {
    const version = await this.detectModuleVersion();
    if (version === 'v2') return this._getProjectV2(projectId);
    return this._getProjectLegacy(projectId);
  }

  async _getProjectLegacy(projectId) {
    const projectRes = await this.client.call('projects.info', { id: projectId });
    const project = projectRes.data;

    const milestones = await this.client.listAll('milestones', { filter: { project_id: projectId } });

    // LET OP: `budget`/`actuals` zijn bevestigd aanwezig op milestones.info/.list (Teamleader
    // changelog maart 2020: "We added actuals and budget to projects.list, projects.info,
    // milestones.list, and milestones.info"), maar de exacte veldnamen hieronder zijn een
    // best-effort mapping. Verifieer bij de eerste live call het echte JSON-schema
    // (bv. via een test-call met Postman) en pas deze mapping zo nodig aan.
    const phases = milestones
      .sort((a, b) => new Date(a.starts_on || 0) - new Date(b.starts_on || 0))
      .map((m) => ({
        id: m.id,
        title: m.name || m.title,
        plannedEndsOn: m.due_on || null,
        timeEstimated: (m.budget && m.budget.time_estimated) || null,
        timeRegistered: (m.actuals && m.actuals.time_tracked) || null,
        closed: m.status === 'closed',
        startedOn: m.starts_on || null,
      }));

    return { id: project.id, title: project.title, phases };
  }

  async _getProjectV2(projectId) {
    const projectRes = await this.client.call('projects-v2/projects.info', { id: projectId });
    const project = projectRes.data;
    const groups = await this.listGroupsV2(projectId);
    return { id: project.id, title: project.title, phases: mapV2Groups(groups) };
  }

  /**
   * Oude projectmodule (waarin Ecofinity in de Teamleader-UI werkt): index deal-id -> projecten.
   * Bevestigd via live data: projects.list geeft `source: {type:'deal', id}` en `status`.
   * Geen statusfilter: alle pagina's (enkele calls), zodat we niets missen.
   */
  async listLegacyProjectsByDeal() {
    const projects = await this.client.listAll('projects');
    const byDeal = new Map();
    for (const p of projects) {
      const dealId = p.source && p.source.type === 'deal' ? p.source.id : null;
      if (!dealId) continue;
      if (!byDeal.has(dealId)) byDeal.set(dealId, []);
      byDeal.get(dealId).push({ id: p.id, title: p.title || '', status: p.status || null });
    }
    return byDeal;
  }

  /** Fase (milestone) in de oude projectmodule op klaar zetten. */
  async closeLegacyMilestone(milestoneId) {
    await this.client.call('milestones.close', { id: milestoneId });
  }

  /** Oud project waartoe een milestone (fase) behoort — voor milestone-webhooks. */
  async getLegacyProjectIdForMilestone(milestoneId) {
    const res = await this.client.call('milestones.info', { id: milestoneId });
    return res.data && res.data.project ? res.data.project.id : null;
  }

  /** Fasen (milestones) van een oud project, met de echte status: 'closed' = in Teamleader op klaar gezet. */
  async listLegacyPhases(legacyProjectId) {
    const milestones = await this.client.listAll('milestones', { filter: { project_id: legacyProjectId } });
    return mapLegacyMilestones(milestones);
  }

  /** Alle LOPENDE projects-v2-projecten (status-filter 'open'), met deal-koppeling. */
  async listOpenProjectsV2() {
    const projects = await this.client.listAll('projects-v2/projects', { filter: { status: 'open' } });
    return projects.map((p) => ({
      id: p.id,
      title: p.title,
      status: p.status,
      dealIds: (p.deals || []).map((d) => d.id).filter(Boolean),
      updatedAt: p.updated_at || null,
    }));
  }

  async listGroupsV2(projectId) {
    return this.client.listAll('projects-v2/projectGroups', { filter: { project_id: projectId } });
  }

  /**
   * Alle projects-v2-projecten in een paar gepagineerde calls (100 per pagina), met per project
   * zijn status ('open' | 'closed') en de gekoppelde deals (`deals: [{type:'deal', id}]`).
   * Enkel voor v2-accounts; voor legacy geven we null terug (daar bestaat geen deal-koppeling).
   */
  async listAllProjectsWithDeals() {
    const version = await this.detectModuleVersion();
    if (version !== 'v2') return null;
    const projects = await this.client.listAll('projects-v2/projects');
    return projects.map((p) => ({
      id: p.id,
      title: p.title,
      status: p.status,
      dealIds: (p.deals || []).map((d) => d.id).filter(Boolean),
    }));
  }

  async findProjectIdByDealId(dealId) {
    const version = await this.detectModuleVersion();
    if (version !== 'v2') {
      return null;
    }
    const results = await this.client.listAll('projects-v2/projects', { filter: { deal_ids: [dealId] }, pageSize: 1 });
    return results[0] ? results[0].id : null;
  }
}

/**
 * Teamleader geeft tijden in projects-v2 als object: { value: 3600, unit: 'seconds' }.
 * Omzetten naar een geheel aantal seconden (de database verwacht een integer).
 */
function toSeconds(t) {
  if (t == null) return null;
  if (typeof t === 'number') return Math.round(t);
  if (typeof t !== 'object' || typeof t.value !== 'number') return null;
  const factor = { seconds: 1, minutes: 60, hours: 3600, days: 86400 }[t.unit] || 1;
  return Math.round(t.value * factor);
}

/** Vandaag als 'YYYY-MM-DD' in Belgische tijd. */
function todayBrussels(now = new Date()) {
  return FMT_BE_DATE.format(now);
}

/**
 * projects-v2-groepen (= Ecofinity-fasen) -> genormaliseerde fasen.
 * Een groep heeft in Teamleader GEEN status/closed-veld (bevestigd: "a group doesn't have a
 * status"), enkel start_date/end_date. Afgesproken regel: een fase is afgerond zodra haar
 * einddatum voorbij is. Volgorde: zoals Teamleader ze teruggeeft, stabiel gesorteerd op startdatum.
 */
function mapV2Groups(groups, today = todayBrussels()) {
  return groups
    .map((g, i) => ({ g, i }))
    .sort((a, b) => String(a.g.start_date || '').localeCompare(String(b.g.start_date || '')) || a.i - b.i)
    .map(({ g }) => ({
      id: g.id,
      title: g.title,
      plannedEndsOn: g.end_date || null,
      timeEstimated: toSeconds(g.time_estimated),
      timeRegistered: toSeconds(g.time_tracked),
      closed: !!g.end_date && g.end_date < today,
      startedOn: g.start_date || null,
    }));
}

/** Oude milestones -> genormaliseerde fasen. Afgerond = status 'closed' (NIET op basis van datums). */
function mapLegacyMilestones(milestones) {
  return milestones
    .map((m, i) => ({ m, i }))
    .sort((a, b) => String(a.m.starts_on || '').localeCompare(String(b.m.starts_on || '')) || a.i - b.i)
    .map(({ m }) => ({
      id: m.id,
      title: m.name || m.title,
      plannedEndsOn: m.due_on || null,
      timeEstimated: m.allocated_time ? toSeconds({ value: m.allocated_time.value, unit: m.allocated_time.unit === 's' ? 'seconds' : m.allocated_time.unit }) : null,
      timeRegistered: null,
      closed: m.status === 'closed',
      startedOn: m.starts_on || null,
    }));
}

/**
 * Kiest bij een v2-project het bijhorende oude project (zelfde deal). Meerdere oude projecten
 * op één deal: eerst op gelijke titel, anders het enige lopende. Geen eenduidige match -> null
 * (dan niet gokken).
 */
function pickLegacyProject(candidates, title) {
  if (!candidates || !candidates.length) return null;
  if (candidates.length === 1) return candidates[0];
  const norm = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
  const sameTitle = candidates.filter((c) => norm(c.title) === norm(title));
  if (sameTitle.length === 1) return sameTitle[0];
  const pool = sameTitle.length ? sameTitle : candidates;
  const active = pool.filter((c) => c.status !== 'done' && c.status !== 'cancelled');
  return active.length === 1 ? active[0] : null;
}

module.exports = ProjectsApi;
module.exports.mapLegacyMilestones = mapLegacyMilestones;
module.exports.pickLegacyProject = pickLegacyProject;
module.exports.mapV2Groups = mapV2Groups;
module.exports.todayBrussels = todayBrussels;
module.exports.toSeconds = toSeconds;
