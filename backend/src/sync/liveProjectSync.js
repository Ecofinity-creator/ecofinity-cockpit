/**
 * Live projectsync — zelfde principe als de offerte-opvolging: enkel wat LOOPT ophalen.
 *
 * Per ronde (elke paar minuten):
 *  1. alle lopende projecten (projects-v2/projects.list, filter status 'open') — enkele calls;
 *  2. per lopend project zijn fasegroepen (1 call/project) -> huidige fase afleiden en opslaan;
 *  3. deals die we nog niet kennen (nieuw project) -> deals.info voor besteldatum + klant;
 *  4. projecten die vorige ronde nog liepen maar nu niet meer in de lijst staan -> afgewerkt;
 *  5. recent gewonnen deals (eerste pagina's van deals.list) -> zodat "project ontbreekt" klopt.
 * Geen wachtrij, geen hersync: elke ronde is op zichzelf volledig en herstelt zichzelf.
 */
const RECENT_DEALS_PAGES = 3; // 3 x 100 meest recent aangemaakte gewonnen deals
// Controle "staat elke actieve deal nog op gewonnen?" — volledige lijst gewonnen deals (enkele
// gepagineerde calls), niet elke ronde maar om de zoveel minuten. Webhooks (deal.updated) zijn sneller.
const REOPEN_CHECK_MINUTES = 10;

class LiveProjectSync {
  constructor({ client, projectsApi, dealsApi, dealsRepo, syncEngine, pool, settingsRepo }) {
    Object.assign(this, { client, projectsApi, dealsApi, dealsRepo, syncEngine, pool, settingsRepo });
    this.projectsRepo = syncEngine ? syncEngine.projectsRepo : null;
    this._running = false;
    this.lastRun = null; // { startedAt, finishedAt, openProjects, synced, newDeals, closedNow, errors, error }
  }

  async run() {
    if (this._running) return { skipped: true, reason: 'ronde loopt al' };
    this._running = true;
    require('../memlog').memlog('live-sync start');
    const doneTrack = require('../memlog').track('live-sync');
    const started = Date.now();
    const stats = { startedAt: new Date(started).toISOString(), openProjects: 0, synced: 0, newDeals: 0, closedNow: 0, withoutDeal: 0, errors: [] };
    try {
      const version = await this.projectsApi.detectModuleVersion();
      if (version !== 'v2') throw new Error('Live projectsync vereist de nieuwe Teamleader-projectmodule (projects-v2).');

      const open = await this.projectsApi.listOpenProjectsV2();
      stats.openProjects = open.length;
      const aliases = await this.settingsRepo.getPhaseAliases();
      // heropende deals tellen niet als gekend: worden ze opnieuw gewonnen, dan komen ze zo terug
      const known = new Set((await this.pool.query('SELECT deal_id FROM deals WHERE reopened_at IS NULL')).rows.map((r) => r.deal_id));
      const reopened = new Set((await this.pool.query('SELECT d.deal_id FROM deals d WHERE d.reopened_at IS NOT NULL')).rows.map((r) => r.deal_id));

      // Fasestatus komt uit de OUDE projectmodule: daar zet Ecofinity fasen op "klaar". De nieuwe
      // module heeft geen status per fase (enkel sjabloondatums). Lukt het ophalen niet, dan
      // vallen we terug op de datumregel en melden dat per project.
      let legacyByDeal = null;
      try {
        // lijst van alle (~1600) oude projecten: 30 min bewaren, scheelt veel Teamleader-calls en CPU per ronde
        if (!this._legacyCache || Date.now() - this._legacyCache.at > 30 * 60 * 1000) {
          this._legacyCache = { at: Date.now(), map: await this.projectsApi.listLegacyProjectsByDeal() };
        }
        legacyByDeal = this._legacyCache.map;
        require('../memlog').memlog('live-sync na lijst oude projecten');
        stats.legacyProjects = [...legacyByDeal.values()].reduce((n, a) => n + a.length, 0);
      } catch (err) {
        stats.errors.push(`oude projectmodule: ${err.message}`);
      }
      stats.phaseFromLegacy = 0;
      stats.phaseFromDates = 0;
      const { pickLegacyProject, mapV2Groups } = require('../teamleader/projectsApi');
      const seenProjectIds = [];
      // deals met een cockpit-project: hun Teamleader-project wordt genegeerd (nooit twee kaarten)
      const localDeals = this.projectsRepo && this.projectsRepo.listLocalDealIds ? await this.projectsRepo.listLocalDealIds() : new Set();

      for (const p of open) {
        const dealId = p.dealIds[0];
        if (!dealId) { stats.withoutDeal += 1; continue; }
        if (localDeals.has(dealId)) continue;
        if (reopened.has(dealId)) { seenProjectIds.push(p.id); continue; } // deal niet meer gewonnen: project laten zoals het is
        try {
          if (!known.has(dealId)) {
            // eslint-disable-next-line no-await-in-loop
            const deal = await this.dealsApi.getDeal(dealId);
            if (deal.status && deal.status !== 'won') { seenProjectIds.push(p.id); continue; }
            // eslint-disable-next-line no-await-in-loop
            await this.dealsRepo.upsertDeal({ dealId, customer: deal._resolvedCustomerName || deal.title, title: deal.title, dealClosedAt: deal.closed_at, webUrl: deal.web_url || null, estimatedValue: deal.estimated_value ? deal.estimated_value.amount : null });
            known.add(dealId);
            stats.newDeals += 1;
          }
          const legacy = legacyByDeal ? pickLegacyProject(legacyByDeal.get(dealId), p.title) : null;
          let phases;
          let statusSource;
          if (legacy) {
            // eslint-disable-next-line no-await-in-loop
            phases = await this.projectsApi.listLegacyPhases(legacy.id);
            statusSource = 'legacy';
            stats.phaseFromLegacy += 1;
          } else {
            // eslint-disable-next-line no-await-in-loop
            phases = mapV2Groups(await this.projectsApi.listGroupsV2(p.id));
            statusSource = 'dates';
            stats.phaseFromDates += 1;
          }
          // eslint-disable-next-line no-await-in-loop
          await this.syncEngine.saveProjectSnapshot(dealId, { id: p.id, title: p.title, phases }, aliases, { projectOpen: true, statusSource, legacyProjectId: legacy ? legacy.id : null });
          seenProjectIds.push(p.id);
          stats.synced += 1;
        } catch (err) {
          stats.errors.push(`${p.title || p.id}: ${err.message}`);
          seenProjectIds.push(p.id); // bij een fout NIET als afgewerkt markeren
        }
      }

      // 4. niet meer lopend -> afgewerkt (enkel als de lijst volledig binnenkwam, wat hier zo is)
      const closedRes = await this.pool.query(
        `UPDATE projects SET closed = TRUE, current_phase_code = '07', synced_at = now()
          WHERE closed = FALSE AND NOT local_only AND NOT (project_id = ANY($1::text[]))
          RETURNING project_id`,
        [seenProjectIds]
      );
      stats.closedNow = closedRes.rowCount;

      // 5. recent gewonnen deals bijhouden (voor "project ontbreekt")
      try {
        stats.newDeals += await this._upsertRecentWonDeals(known);
      } catch (err) {
        stats.errors.push(`recente deals: ${err.message}`);
      }

      // 5b. deals die in Teamleader niet meer gewonnen zijn -> uit de actieve lijsten (en terug bij opnieuw winnen)
      try {
        const r = await this.reconcileDealStatus();
        if (r) Object.assign(stats, r);
      } catch (err) {
        stats.errors.push(`dealstatus controleren: ${err.message}`);
      }

      // 6. gewonnen deals zonder project -> automatisch een cockpit-project
      try {
        stats.createdProjects = await this.createMissingProjects();
      } catch (err) {
        stats.errors.push(`projecten aanmaken: ${err.message}`);
      }

      await this.syncEngine._recomputePriorityRanking();
      await this.settingsRepo.setLastSyncTimestamp(new Date().toISOString());
      stats.error = null;
    } catch (err) {
      stats.error = err.message;
      console.error('[live-sync] ronde mislukt:', err.message);
    } finally {
      doneTrack();
      require('../memlog').memlog('live-sync einde');
      stats.finishedAt = new Date().toISOString();
      stats.durationSeconds = Math.round((Date.now() - started) / 1000);
      this.lastRun = stats;
      this._running = false;
      console.log('[live-sync] ronde:', JSON.stringify({ ...stats, errors: stats.errors.length }));
    }
    return stats;
  }

  /**
   * Gewonnen deals (binnen het venster van "project ontbreekt") zonder project en niet als
   * "geen project nodig" gemarkeerd -> cockpit-project in fase "Bij bestelling". Het
   * facturatieschema komt uit het dealveld (30/70 of 30/30/30/10); onbekend = te bevestigen.
   */
  async createMissingProjects({ max = 20 } = {}) {
    if (!this.projectsRepo || !this.projectsRepo.createLocalProject) return 0;
    const config = require('../config');
    const { resolveProjectScheme, pickAcceptedQuotation } = require('../billing/billingPlan');
    const todo = (await this.pool.query(
      `SELECT d.deal_id, d.title FROM deals d
        WHERE NOT d.has_linked_project
          AND NOT EXISTS (SELECT 1 FROM projects p WHERE p.deal_id = d.deal_id)
          AND NOT EXISTS (SELECT 1 FROM deal_no_project n WHERE n.deal_id = d.deal_id)
          AND d.reopened_at IS NULL
          AND d.deal_closed_at >= (now() - make_interval(days => $1::int))::date
        ORDER BY d.deal_closed_at ASC LIMIT $2`, [config.missingProjectWindowDays, max])).rows;
    let created = 0;
    for (const r of todo) {
      // eslint-disable-next-line no-await-in-loop
      const deal = await this.dealsApi.getDeal(r.deal_id);
      if (deal.status && deal.status !== 'won') continue;
      // facturatieschema: dealveld + tekst van de aanvaarde offerte; twijfel -> null (te bevestigen)
      let quotation = null;
      try {
        const quotations = [];
        for (const ref of deal.quotations || []) {
          // eslint-disable-next-line no-await-in-loop
          quotations.push((await this.client.call('quotations.info', { id: ref.id })).data);
        }
        quotation = pickAcceptedQuotation(quotations);
      } catch (e) { /* offerte onleesbaar -> enkel dealveld */ }
      const { scheme, source, conflict } = resolveProjectScheme(deal, quotation);
      // eslint-disable-next-line no-await-in-loop
      const projectId = await this.projectsRepo.createLocalProject({ dealId: r.deal_id, title: deal.title || r.title || 'Project', scheme });
      // eslint-disable-next-line no-await-in-loop
      await this.syncEngine.saveProjectSnapshot(r.deal_id, { id: projectId, title: deal.title || r.title, phases: [] }, null, { localOnly: true });
      console.log(`[projecten] cockpit-project aangemaakt voor deal ${r.deal_id} (${deal.title || ''}) · schema ${scheme ? `${scheme} (${source})` : `te bevestigen${conflict ? ` — ${conflict}` : ''}`}`);
      created += 1;
    }
    return created;
  }

  /**
   * Vergelijkt de actieve deals in de cockpit met de lijst gewonnen deals in Teamleader.
   *  - actief in de cockpit, niet meer gewonnen in Teamleader (deals.info bevestigt) -> heropend;
   *  - heropend in de cockpit, weer gewonnen in Teamleader -> opnieuw syncen (komt terug op zijn plaats).
   * Draait hoogstens om de REOPEN_CHECK_MINUTES (tenzij force).
   */
  async reconcileDealStatus({ force = false } = {}) {
    if (!this.dealsRepo || !this.dealsRepo.markReopened || !this.dealsApi.listWonDeals) return null;
    if (!force && this._lastReopenCheck && Date.now() - this._lastReopenCheck < REOPEN_CHECK_MINUTES * 60000) return null;
    const won = await this.dealsApi.listWonDeals();
    if (!won || !won.length) return null; // lege lijst = waarschijnlijk een fout: niets heropenen
    this._lastReopenCheck = Date.now();
    const wonIds = new Set(won.map((d) => d.id));
    let reopenedNow = 0;
    let rewon = 0;
    for (const dealId of await this.dealsRepo.listActiveDealIds()) {
      if (wonIds.has(dealId)) continue;
      // eslint-disable-next-line no-await-in-loop
      const deal = await this.dealsApi.getDeal(dealId).catch(() => null);
      if (!deal || !deal.status || deal.status === 'won') continue; // twijfel -> niets doen
      // eslint-disable-next-line no-await-in-loop
      if (await this.dealsRepo.markReopened(dealId, deal.status)) {
        reopenedNow += 1;
        console.log(`[live-sync] deal ${dealId} (${deal.title || ''}) staat in Teamleader op '${deal.status}' -> uit de actieve lijsten`);
      }
    }
    const reopenedIds = (await this.pool.query('SELECT deal_id FROM deals WHERE reopened_at IS NOT NULL')).rows.map((r) => r.deal_id);
    for (const dealId of reopenedIds) {
      if (!wonIds.has(dealId)) continue;
      // eslint-disable-next-line no-await-in-loop
      await this.syncEngine.syncOneDeal(dealId);
      rewon += 1;
    }
    return { reopenedNow, rewon };
  }

  async _upsertRecentWonDeals(known) {
    let added = 0;
    for (let page = 1; page <= RECENT_DEALS_PAGES; page += 1) {
      // eslint-disable-next-line no-await-in-loop
      const res = await this.client.call('deals.list', {
        filter: { status: ['won'] },
        page: { size: 100, number: page },
        sort: [{ field: 'created_at', order: 'desc' }],
      });
      const items = res.data || [];
      for (const d of items) {
        if (known.has(d.id)) continue;
        // eslint-disable-next-line no-await-in-loop
        const deal = await this.dealsApi.getDeal(d.id);
        // eslint-disable-next-line no-await-in-loop
        await this.dealsRepo.upsertDeal({ dealId: d.id, customer: deal._resolvedCustomerName || deal.title, title: deal.title, dealClosedAt: deal.closed_at, webUrl: deal.web_url || null, estimatedValue: deal.estimated_value ? deal.estimated_value.amount : null });
        known.add(d.id);
        added += 1;
      }
      if (items.length < 100) break;
    }
    return added;
  }
}

module.exports = LiveProjectSync;
