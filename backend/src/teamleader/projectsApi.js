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

    const groups = await this.client.listAll('projects-v2/projectGroups', { filter: { project_id: projectId } });

    // LET OP: net als bij de legacy-mapping hierboven — `planned_end_date`, `time_estimated`
    // en `time_tracked` zijn plausibele veldnamen op basis van de projects-v2 changelog
    // (die time_estimated/amount_unbilled op projects-v2/projects.list bevestigt), maar
    // verifieer tegen een echte projectGroups.list-respons voordat dit in productie gaat.
    const phases = groups
      .sort((a, b) => (a.order_number || 0) - (b.order_number || 0))
      .map((g) => ({
        id: g.id,
        title: g.title,
        plannedEndsOn: g.planned_end_date || g.due_on || null,
        timeEstimated: g.time_estimated || null,
        timeRegistered: g.time_tracked || null,
        closed: !!g.closed || g.status === 'closed',
        startedOn: g.planned_start_date || null,
      }));

    return { id: project.id, title: project.title, phases };
  }

  /**
   * Zoekt het Teamleader-project dat aan een gegeven deal gekoppeld is.
   *
   * BELANGRIJKE CORRECTIE: de projects-v2-listing filtert op `deal_ids` (MEERVOUD, een array),
   * niet op `deal_id` (enkelvoud). Teamleader negeert onbekende filtersleutels stilzwijgend en
   * geeft dan de volledige, ongefilterde lijst terug — met een eerdere, foutieve `deal_id`-filter
   * kreeg elke deal dus gewoon het eerste project uit de hele lijst toegewezen, wat op zijn beurt
   * de "has_linked_project=true maar geen projects-rij"-inconsistenties verklaarde (telkens de
   * volgende foutief gekoppelde deal "stal" de rij van de vorige, via de project_id-primary key).
   *
   * Voor legacy-accounts bestaat er GEEN deal_id/deal_ids-filter op projects.list (enkel filters
   * op customer/status/...); tot een betrouwbare koppeling voor die accounts gevonden is, geven
   * we daar bewust null terug in plaats van een gok te wagen die tot verkeerde koppelingen leidt.
   */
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

module.exports = ProjectsApi;
