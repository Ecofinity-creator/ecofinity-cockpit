/**
 * Een fase of een project terugzetten.
 *  - backToExecution: "Uitvoering afgewerkt" -> "Uitvoering ingepland" (daarna zet de route "In uitvoering"). Beheert Teamleader de
 *    fasen, dan gaat enkel de fase "Uitvoering ingepland" daar terug open.
 *  - reopen: afgesloten project terug op het bord, vanaf een gekozen fase. Het loopt verder als cockpit-project: ook als het in
 *    Teamleader gesloten of verwijderd is, blijft het op het bord. In Teamleader verandert er niets, ook niet aan de deal.
 */
const { PHASES, phaseByCode, resolvePhaseCode } = require('./phaseModel');
const { resolveProjectScheme, pickAcceptedQuotation, detectScheme } = require('../billing/billingPlan');
const { isRegieDeal } = require('../regie/regieDeal');

const MAIN = PHASES.filter((ph) => !ph.optional).map((ph) => ph.code);
const fail = (status, message) => Object.assign(new Error(message), { status });

class ProjectReopener {
  constructor({ client, dealsApi, projectsApi, projectsRepo, settingsRepo, syncEngine, pool, ledger = null }) {
    Object.assign(this, { client, dealsApi, projectsApi, projectsRepo, settingsRepo, syncEngine, pool, ledger });
    this._busy = new Set();
  }

  async _log(projectId, kind, code, author) {
    await this.pool.query('INSERT INTO phase_writes (project_id, legacy_milestone_id, phase_code, author) VALUES ($1,$2,$3,$4)', [projectId, `cockpit:${kind}`, code, author]);
  }

  async backToExecution(row, author) {
    if (row.closed || row.current_phase_code !== '06') throw fail(409, 'Terugzetten kan enkel vanuit "Uitvoering afgewerkt".');
    if (row.cockpit_phase_code) throw fail(409, 'Zet het project eerst van de keuring terug naar "Uitvoering afgewerkt".');
    if (row.cockpit_managed || row.local_only) await this.pool.query("DELETE FROM local_phase_done WHERE project_id = $1 AND phase_code IN ('05','06','07')", [row.project_id]);
    else {
      if (!row.legacy_project_id) throw fail(409, 'Dit project is niet gekoppeld aan de projectmodule van Teamleader.');
      const aliases = await this.settingsRepo.getPhaseAliases();
      const ph = (await this.projectsApi.listLegacyPhases(row.legacy_project_id)).find((x) => resolvePhaseCode(x.title, aliases) === '05');
      if (!ph) throw fail(409, 'De fase "Uitvoering ingepland" bestaat niet in het Teamleader-project.');
      if (ph.closed) await this.client.call('milestones.open', { id: ph.id });
    }
    await this._log(row.project_id, 'reopen', '05', author);
    if (row.legacy_project_id) await this.syncEngine.syncByLegacyProjectId(row.legacy_project_id); else await this.syncEngine.syncOneDeal(row.deal_id);
    const after = await this.projectsRepo.getProjectRow(row.project_id);
    if (!after || after.current_phase_code !== '05') throw fail(409, `Terugzetten lukte niet: het project staat nu op "${((after && phaseByCode(after.current_phase_code)) || {}).label || '?'}".`);
    return after;
  }

  /**
   * Het project is in Teamleader afgesloten of verwijderd, maar loopt hier nog: verder als cockpit-project, op dezelfde fase.
   * Zelfde facturatieschema als de cockpit tot dan gebruikte. In Teamleader verandert er niets.
   */
  async takeOver(row, author) {
    const idx = MAIN.indexOf(row.current_phase_code); if (idx < 0) throw fail(409, 'Dit project staat niet in een gewone fase.');
    let scheme = row.billing_scheme || null;
    if (!scheme && !isRegieDeal(row.deal_id)) { try { scheme = detectScheme(await this.dealsApi.getDeal(row.deal_id)); } catch (e) { scheme = null; } }
    await this.projectsRepo.reopenLocal(row.project_id, MAIN.slice(0, idx), scheme, author);
    await this.syncEngine.saveProjectSnapshot(row.deal_id, { id: row.project_id, title: row.project_title, phases: [] }, null, { localOnly: true, legacyProjectId: row.legacy_project_id });
    await this._log(row.project_id, 'takeover', row.current_phase_code, author);
    console.log(`[fase] ${row.project_id}: in Teamleader afgesloten, loopt verder als cockpit-project (${author || 'onbekend'})`);
    return this.projectsRepo.getProjectRow(row.project_id);
  }

  async _row(projectId) {
    const row = await this.projectsRepo.getProjectRow(projectId);
    if (!row) throw fail(404, 'Project niet gevonden.');
    if (!row.closed) throw fail(409, 'Dit project staat al open.');
    const deal = (await this.pool.query('SELECT reopened_at FROM deals WHERE deal_id = $1', [row.deal_id])).rows[0];
    if (deal && deal.reopened_at) throw fail(409, 'De deal staat in Teamleader niet meer op gewonnen.');
    return row;
  }

  /** Voorgestelde fase: waar het project stond toen het verdween. Nog niets gefactureerd -> vooraan, zodat het voorschot niet vergeten wordt. */
  async preview(projectId) {
    const row = await this._row(projectId);
    const done = new Set((await this.pool.query('SELECT phase_code FROM project_phase_history WHERE project_id = $1 AND done', [projectId])).rows.map((r) => r.phase_code));
    const reached = MAIN.find((c) => !done.has(c)) || '07';
    let billing = null; try { billing = this.ledger ? await this.ledger.dealStatus(row.deal_id) : null; } catch (e) { console.warn('[heropenen] facturatie nakijken:', e.message); }
    const none = !!(billing && billing.state === 'niets');
    return { reached, suggested: none && !isRegieDeal(row.deal_id) && ['01', '02', '03'].includes(reached) ? '01' : reached, billing, closedInCockpit: (await this.pool.query("SELECT author, created_at FROM phase_writes WHERE project_id = $1 AND legacy_milestone_id = 'cockpit:close' AND phase_code = '07' ORDER BY id DESC LIMIT 1", [projectId])).rows[0] || null };
  }

  async _scheme(dealId) {
    if (isRegieDeal(dealId)) return null;
    try {
      const deal = await this.dealsApi.getDeal(dealId); const quotations = [];
      for (const ref of deal.quotations || []) quotations.push((await this.client.call('quotations.info', { id: ref.id })).data); // eslint-disable-line no-await-in-loop
      return resolveProjectScheme(deal, pickAcceptedQuotation(quotations)).scheme;
    } catch (e) { return null; } // onbekend: te bevestigen op de projectpagina
  }

  async reopen(projectId, { phaseCode, author = null } = {}) {
    const idx = MAIN.indexOf(String(phaseCode || '')); if (idx < 0) throw fail(400, 'Kies een fase.');
    if (this._busy.has(projectId)) throw fail(409, 'Dit project wordt al heropend.');
    this._busy.add(projectId);
    try {
      const row = await this._row(projectId); const scheme = row.billing_scheme || await this._scheme(row.deal_id);
      await this.projectsRepo.reopenLocal(projectId, MAIN.slice(0, idx), scheme, author);
      const derived = await this.syncEngine.saveProjectSnapshot(row.deal_id, { id: projectId, title: row.project_title, phases: [] }, null, { localOnly: true, legacyProjectId: row.legacy_project_id });
      await this._log(projectId, 'reopen', MAIN[idx], author);
      console.log(`[heropenen] ${projectId}: terug op "${phaseByCode(MAIN[idx]).label}" door ${author || 'onbekend'}`);
      return { ok: true, currentPhaseCode: derived.currentPhaseCode, billingScheme: scheme };
    } finally { this._busy.delete(projectId); }
  }
}

module.exports = { ProjectReopener };
