/**
 * Project definitief afsluiten (kaart in "Administratie afgewerkt"), na bevestiging in de cockpit:
 *  1. het Teamleader-project sluiten (oude projectmodule: ook alle fasen en taken; nieuwe module);
 *  2. de deal naar de dealfase "Afgewerkt" verzetten (enkel vooruit);
 *  3. de kaart van het bord halen.
 * Mislukt stap 1, dan verandert er verder niets. Mislukt stap 2, dan wordt dat teruggemeld.
 */
const { PHASES, phaseByCode } = require('./phaseModel');
const { isRegieDeal } = require('../regie/regieDeal');

const DEAL_PHASE = 'Afgewerkt'; // naam zoals in Teamleader
const norm = (v) => String(v || '').trim().toLowerCase();
const fail = (status, message) => Object.assign(new Error(message), { status });

class ProjectCloser {
  constructor({ client, dealsApi, projectsRepo, pool, ledger = null }) {
    Object.assign(this, { client, dealsApi, projectsRepo, pool, ledger });
    this._busy = new Set();
  }

  async _row(projectId) {
    const row = await this.projectsRepo.getProjectRow(projectId);
    if (!row) throw fail(404, 'Project niet gevonden.');
    if (row.closed) throw fail(409, 'Dit project is al afgesloten.');
    // zonder herkende fase (oud sjabloon) staat het project niet op het bord: ook dan mag het dicht
    if (row.current_phase_code && row.current_phase_code !== '07') throw fail(409, `Enkel projecten op "${phaseByCode('07').label}" kunnen afgesloten worden.`);
    return row;
  }

  /** Waar staat de deal en kan hij naar "Afgewerkt"? targetId = null -> niet verzetten (reason zegt waarom). */
  async _dealTarget(dealId) {
    if (isRegieDeal(dealId)) return { current: null, targetId: null, reason: 'regieproject zonder deal in Teamleader', problem: false };
    const deal = await this.dealsApi.getDeal(dealId);
    const pipelineId = (deal.pipeline && deal.pipeline.id) || null;
    // Teamleader negeert onbekende filters stil: daarom ook zelf op pijplijn filteren als dat veld er is
    const all = (await this.client.listAll('dealPhases', pipelineId ? { filter: { deal_pipeline_id: pipelineId } } : {}))
      .filter((ph) => !pipelineId || !ph.pipeline || ph.pipeline.id === pipelineId);
    const cur = all.findIndex((ph) => deal.current_phase && ph.id === deal.current_phase.id);
    const current = cur >= 0 ? all[cur].name : null;
    const idx = all.findIndex((ph) => norm(ph.name) === norm(DEAL_PHASE));
    if (idx < 0) return { current, targetId: null, reason: `dealfase "${DEAL_PHASE}" niet gevonden in de pijplijn van deze deal`, problem: true };
    if (cur >= idx) return { current, targetId: null, reason: `staat al op "${current}"`, problem: false };
    return { current, targetId: all[idx].id, reason: null, problem: false };
  }

  /** Facturatie nakijken. Lukt dat niet, dan houdt dat het afsluiten niet tegen (billingError). */
  async _billing(row) {
    if (!this.ledger) return { billing: null };
    try { return { billing: await this.ledger.dealStatus(row.deal_id) }; } catch (err) { return { billing: null, billingError: err.message }; }
  }

  async preview(projectId) {
    const row = await this._row(projectId);
    const out = { localOnly: !!row.local_only, deal: null, dealError: null, ...(await this._billing(row)) };
    try {
      const { targetId, ...d } = await this._dealTarget(row.deal_id);
      out.deal = { ...d, target: DEAL_PHASE, willMove: !!targetId };
    } catch (err) { out.dealError = err.message; }
    return out;
  }

  /** Teamleader-project sluiten. Geeft terug wat er gebeurde: 'closed' | 'already' | 'none'. */
  async _closeTeamleader(row) {
    if (row.local_only) {
      // cockpit-project: hoort er toch een (genegeerd) Teamleader-project bij deze deal, dan mag dat ook dicht
      const linked = (await this.client.listAll('projects-v2/projects', { filter: { deal_ids: [row.deal_id] }, maxPages: 1 }))
        .filter((p) => (p.deals || []).some((d) => d.id === row.deal_id)); // zelf nakijken: onbekende filters worden genegeerd
      const open = linked.filter((p) => p.status === 'open');
      // een project dat aan meerdere deals hangt, niet sluiten voor één ervan
      for (const p of open.filter((x) => x.deals.length === 1)) {
        // eslint-disable-next-line no-await-in-loop
        await this._closeV2(p.id);
      }
      return open.some((x) => x.deals.length === 1) ? 'closed' : linked.length && !open.length ? 'already' : 'none';
    }
    let closed = false;
    if (row.legacy_project_id) {
      const p = (await this.client.call('projects.info', { id: row.legacy_project_id })).data || {};
      if (!['done', 'cancelled'].includes(p.status)) {
        await this.client.call('projects.close', { id: row.legacy_project_id });
        closed = true;
      }
    }
    try {
      const v2 = (await this.client.call('projects-v2/projects.info', { id: row.project_id })).data || {};
      if (v2.status === 'open') { await this._closeV2(row.project_id); closed = true; }
    } catch (err) {
      // het project staat in de oude module al dicht: in de nieuwe module volgt het normaal vanzelf
      if (!row.legacy_project_id) throw err;
      console.warn(`[afsluiten] ${row.project_id}: nieuwe projectmodule niet gesloten:`, err.message);
    }
    return closed ? 'closed' : 'already';
  }

  _closeV2(id) { return this.client.call('projects-v2/projects.close', { id, closing_strategy: 'none' }); }

  async close(projectId, { author = null, ackBilling = false } = {}) {
    if (this._busy.has(projectId)) throw fail(409, 'Dit project wordt al afgesloten.');
    this._busy.add(projectId);
    try {
      const row = await this._row(projectId);
      const { billing } = ackBilling ? {} : await this._billing(row);
      if (billing && billing.state !== 'ok') throw Object.assign(fail(409, billing.state === 'niets' ? 'Voor dit project is nog niets gefactureerd.' : 'Dit project is nog niet volledig gefactureerd.'), { billing });
      const teamleader = await this._closeTeamleader(row);

      // cockpit-beheerde fasen: ook daar op klaar, anders zet de volgende sync de kaart terug op het bord
      if (row.cockpit_managed || row.local_only) for (const ph of PHASES.filter((x) => !x.optional)) {
        // eslint-disable-next-line no-await-in-loop
        await this.projectsRepo.setLocalPhaseDone(projectId, ph.code, author);
      }
      await this.pool.query("UPDATE projects SET closed = TRUE, current_phase_code = '07', data_issue = NULL, synced_at = now() WHERE project_id = $1", [projectId]);
      await this.pool.query("INSERT INTO phase_writes (project_id, legacy_milestone_id, phase_code, author) VALUES ($1,'cockpit:close','07',$2)", [projectId, author]);
      console.log(`[afsluiten] ${projectId}: afgesloten (Teamleader-project: ${teamleader}) door ${author || 'onbekend'}`);

      const deal = await this._moveDeal(row.deal_id);
      return { ok: true, teamleader, deal };
    } finally { this._busy.delete(projectId); }
  }

  async _moveDeal(dealId) {
    try {
      const t = await this._dealTarget(dealId);
      if (!t.targetId) return { moved: false, ...(t.problem ? { error: t.reason } : { reason: t.reason }) };
      await this.client.call('deals.move', { id: dealId, phase_id: t.targetId });
      return { moved: true, to: DEAL_PHASE };
    } catch (err) {
      console.error('[afsluiten] deal verzetten mislukt:', err.message);
      return { moved: false, error: err.message };
    }
  }
}

module.exports = { ProjectCloser };
