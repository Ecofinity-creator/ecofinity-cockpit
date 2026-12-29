const { PHASES, deriveCurrentProjectPhase, resolvePhaseCode, isBillingGroup, billingPhaseCode } = require('../phases/phaseModel');


function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Aantal deals per portie. Render's gratis laag lijkt achtergrondwerk niet onbeperkt lang
// te garanderen als er geen actief HTTP-verzoek meer loopt; door in kleine porties te werken
// (in plaats van in één keer alle 100+ deals te verwerken) blijft elke aanroep kort genoeg
// om altijd volledig af te ronden, en bouwt de voortgang betrouwbaar op over meerdere
// aanroepen heen — via herhaalde handmatige triggers, of gewoon via de periodieke poll.
const BATCH_SIZE = 15;

/**
 * Orkestreert de volledige sync-stroom, exact volgens sectie 17 van de spec:
 *
 *   Teamleader deal gewonnen
 *        -> besteldatum (deal.closed_at, NOOIT project.created_at)
 *        -> gekoppeld Teamleader-project
 *        -> bestaande Ecofinity-projectfase (via deriveCurrentProjectPhase)
 *        -> deadline/status
 *        -> Order & Project Cockpit (REST API -> frontend)
 */
class SyncEngine {
  constructor({ dealsApi, projectsApi, dealsRepo, projectsRepo, settingsRepo }) {
    this.dealsApi = dealsApi;
    this.projectsApi = projectsApi;
    this.dealsRepo = dealsRepo;
    this.projectsRepo = projectsRepo;
    this.settingsRepo = settingsRepo;
    this._syncing = false; // vergrendeling: voorkomt overlappende syncAll()-aanroepen (poll + handmatige trigger)
    this._dealLocks = new Set(); // vergrendeling per deal: voorkomt races tussen webhook-triggers en de bulk-wachtrij
  }

  /**
   * Verwerkt één portie (BATCH_SIZE) van de openstaande wachtrij deals. Bij een nieuwe of
   * volledige sync wordt de wachtrij eerst (opnieuw) opgebouwd; bij een lopende sync wordt
   * gewoon verdergegaan waar de vorige aanroep stopte. `lastSyncAt` wordt pas gezet zodra de
   * wachtrij volledig leeg is — zo blijft altijd zichtbaar of een sync écht compleet is.
   */
  async syncAll({ incremental = true } = {}) {
    if (this._syncing) {
      console.log('[sync] overgeslagen: er loopt al een synchronisatie (voorkomt dubbele API-belasting/rate limits).');
      return { skipped: true, reason: 'sync already in progress' };
    }
    this._syncing = true;
    try {
      let queue = await this.settingsRepo.getPendingSyncQueue();

      if (!incremental || queue.length === 0) {
        // Enkel een nieuwe lijst ophalen als er niets meer in de wachtrij staat (of bij een
        // expliciet volledige sync) — anders bouwen we gewoon verder op het vorige werk.
        // De lijst zelf (deals.list) is goedkoop (1-2 snelle, gepagineerde calls, geen rate-limit-
        // probleem); enkel het per-deal ophalen van projectdata is duur. Daarom filteren we
        // hier zelf op 'updated_at' i.p.v. te vertrouwen op een server-side filter die niet
        // bleek te werken zoals verwacht (zie dealsApi.js).
        const allWonDeals = await this.dealsApi.listWonDeals();
        let dealsToQueue = allWonDeals;

        if (incremental) {
          const lastSync = await this.settingsRepo.getLastSyncTimestamp();
          if (lastSync) {
            const lastSyncMs = new Date(lastSync).getTime();
            dealsToQueue = allWonDeals.filter((d) => !d.updated_at || new Date(d.updated_at).getTime() > lastSyncMs);
          }
        }

        queue = dealsToQueue.map((d) => d.id);
        await this.settingsRepo.setPendingSyncQueue(queue);
      }

      const batch = queue.slice(0, BATCH_SIZE);
      const rest = queue.slice(BATCH_SIZE);

      let ok = 0;
      let failed = 0;
      for (const dealId of batch) {
        try {
          await this.syncOneDeal(dealId);
          ok += 1;
        } catch (err) {
          failed += 1;
          console.error(`[sync] deal ${dealId} mislukt:`, err.message);
          await this.settingsRepo.logSyncIssue(dealId, err.message);
        }
        await sleep(500); // extra kleine marge boven op de globale doorvoerbeperking in de client
      }

      await this.settingsRepo.setPendingSyncQueue(rest);
      const queueComplete = rest.length === 0;
      if (queueComplete) {
        await this.settingsRepo.setLastSyncTimestamp(new Date().toISOString());
      }

      return { batchSize: batch.length, ok, failed, remainingInQueue: rest.length, queueComplete };
    } finally {
      this._syncing = false;
    }
  }

  /**
   * Blijft porties verwerken tot de wachtrij volledig leeg is, met een korte pauze ertussen.
   * Draait volledig verder op de achtergrond in dit Node-proces — er hoeft geen HTTP-verzoek
   * open te blijven staan. Bij een grote initiële wachtrij (honderden/duizenden historische
   * deals) kan dit een tijd duren; dat is de bedoeling, in plaats van in één keer te veel te
   * willen doen en halverwege vast te lopen.
   */
  /**
   * Hersync van de projectkoppelingen, beperkt tot wat nodig is:
   *  1. alle projecten in een paar gepagineerde calls ophalen (met status + gekoppelde deals);
   *  2. gewonnen deals met een LOPEND project (status 'open') -> volledige sync (fasen ophalen),
   *     nieuwste bestelling eerst;
   *  3. gewonnen deals met enkel AFGESLOTEN projecten -> meteen als afgewerkt opslaan, zonder
   *     extra Teamleader-calls (verschijnen niet meer in de actieve wachtrijen);
   *  4. gewonnen deals zonder project -> niets doen (blijven "project ontbreekt").
   */
  async resyncAllNewestFirst() {
    const wonIds = await this.dealsApi.listWonDealIdsNewestFirst();
    const projects = await this.projectsApi.listAllProjectsWithDeals();
    if (projects && projects.length && !projects.some((p) => p.dealIds.length)) {
      // projects.list gaf geen deal-koppelingen mee -> niet gokken, alles per deal syncen
      console.warn('[sync] projects.list bevat geen deals-koppeling; val terug op sync per deal');
      await this.settingsRepo.setPendingSyncQueue(wonIds);
      this._runInBackground();
      return { total: wonIds.length, toSync: wonIds.length, closed: 0, withoutProject: 0 };
    }
    if (!projects) {
      // legacy-account: geen deal-koppeling via de lijst mogelijk -> alles per deal
      await this.settingsRepo.setPendingSyncQueue(wonIds);
      this._runInBackground();
      return { total: wonIds.length, toSync: wonIds.length, closed: 0, withoutProject: 0 };
    }
    const byDeal = new Map();
    for (const p of projects) for (const id of p.dealIds) {
      if (!byDeal.has(id)) byDeal.set(id, []);
      byDeal.get(id).push(p);
    }
    const toSync = [];
    let closed = 0;
    let withoutProject = 0;
    for (const dealId of wonIds) {
      const linked = byDeal.get(dealId) || [];
      if (!linked.length) { withoutProject += 1; continue; }
      if (linked.some((p) => p.status !== 'closed')) { toSync.push(dealId); continue; }
      const p = linked[0];
      // eslint-disable-next-line no-await-in-loop
      await this.projectsRepo.upsertProjectSnapshot({
        dealId, projectId: p.id, projectTitle: p.title, phaseHistory: {},
        unknownPhaseLabel: null, currentPhaseCode: '07', closed: true, dataIssue: null,
      });
      closed += 1;
    }
    await this.settingsRepo.setPendingSyncQueue(toSync);
    if (closed) await this._recomputePriorityRanking();
    console.log(`[sync] hersync: ${toSync.length} lopende projecten te syncen, ${closed} afgesloten meteen afgewerkt, ${withoutProject} deals zonder project`);
    this._runInBackground();
    return { total: wonIds.length, toSync: toSync.length, closed, withoutProject };
  }

  _runInBackground() {
    this.runUntilQueueEmpty({ incremental: true })
      .then(() => console.log('[sync] hersync klaar'))
      .catch((err) => console.error('[sync] hersync mislukt:', err.message));
  }

  async runUntilQueueEmpty({ incremental = true } = {}) {
    let first = true;
    let result;
    do {
      // eslint-disable-next-line no-await-in-loop
      result = await this.syncAll({ incremental: first ? incremental : true });
      first = false;
      console.log('[sync] portie verwerkt:', result);
      if (result.skipped) break; // een andere sync (bv. de periodieke poll) is al bezig
      if (!result.queueComplete) {
        // eslint-disable-next-line no-await-in-loop
        await sleep(3000);
      }
    } while (!result.queueComplete);
    return result;
  }

  /** Sync van precies één deal — gebruikt zowel door de volledige poll als door webhook-triggers. */
  async syncOneDeal(dealId) {
    // Voorkomt een race waarbij een live webhook-event (bv. deal.updated, die op elk moment
    // kan binnenkomen) en de bulk-wachtrij toevallig dezelfde deal tegelijk verwerken, met als
    // risico dat het ene traject "geen project" schrijft net nadat het andere "wel een project"
    // had gecommit — precies het soort inconsistentie dat hierboven in de cockpit-data opdook.
    if (this._dealLocks.has(dealId)) {
      console.log(`[sync] deal ${dealId} wordt al elders verwerkt, deze aanroep overgeslagen.`);
      return;
    }
    this._dealLocks.add(dealId);
    try {
      await this._syncOneDealUnlocked(dealId);
    } finally {
      this._dealLocks.delete(dealId);
    }
  }

  async _syncOneDealUnlocked(dealId) {
    const deal = await this.dealsApi.getDeal(dealId);

    // Deal in Teamleader niet (meer) gewonnen (bv. terug naar "offerte verzonden" voor een nieuwe
    // offerte): uit de actieve lijsten halen, project bewaren. Opnieuw gewonnen -> komt terug.
    if (deal.status && deal.status !== 'won') {
      if (this.dealsRepo.markReopened) {
        const changed = await this.dealsRepo.markReopened(deal.id, deal.status);
        if (changed) console.log(`[sync] deal ${deal.id} (${deal.title || ''}) staat in Teamleader op '${deal.status}' -> uit de actieve lijsten`);
        await this._recomputePriorityRanking();
      }
      return;
    }

    const dealRecord = {
      dealId: deal.id,
      customer: deal._resolvedCustomerName || deal.title,
      title: deal.title,
      webUrl: deal.web_url || null,
      estimatedValue: deal.estimated_value ? deal.estimated_value.amount : null,
      dealClosedAt: deal.closed_at, // BESTELDATUM — uitsluitend dit veld, nooit project.created_at
      priorityRank: null, // ingevuld hieronder t.o.v. andere open orders (sectie 6)
    };
    await this.dealsRepo.upsertDeal(dealRecord);

    // Cockpit-project (enkel in de cockpit): Teamleader-projecten voor deze deal worden genegeerd.
    const local = this.projectsRepo.getLocalProjectByDeal ? await this.projectsRepo.getLocalProjectByDeal(deal.id) : null;
    if (local) {
      await this.saveProjectSnapshot(deal.id, { id: local.project_id, title: local.project_title, phases: [] }, null, { localOnly: true });
      await this._recomputePriorityRanking();
      return;
    }

    // Een deal heeft in Teamleader niet noodzakelijk een directe "project"-relatie in de
    // .info-respons; sommige accounts koppelen dit via een custom field, andere via
    // `projects-v2/projects.list` gefilterd op deal_id. We proberen dat laatste eerst.
    const linkedProjectId = await this._resolveLinkedProjectId(deal);

    if (!linkedProjectId) {
      await this.projectsRepo.markDealWithoutProject(deal.id);
      await this._recomputePriorityRanking();
      return;
    }

    const project = await this.projectsApi.getProjectWithPhases(linkedProjectId);
    // Fasestatus uit de oude module (daar zet Ecofinity fasen op klaar), zodra we het oude
    // project kennen. Anders zou een webhook de fase tijdelijk weer op de datumregel zetten.
    const legacyId = await this.projectsRepo.getLegacyProjectId(linkedProjectId);
    if (legacyId) {
      const phases = await this.projectsApi.listLegacyPhases(legacyId);
      await this.saveProjectSnapshot(deal.id, { ...project, phases }, null,
        { projectOpen: true, statusSource: 'legacy', legacyProjectId: legacyId });
    } else {
      await this.saveProjectSnapshot(deal.id, project);
    }
    await this._recomputePriorityRanking();
  }

  /** Eén project opnieuw berekenen op basis van het oude project (milestone-/project-webhook). */
  async syncByLegacyProjectId(legacyId) {
    const row = await this.projectsRepo.findByLegacyProjectId(legacyId);
    if (!row) return false;
    if (row.local_only) { // heropend in de cockpit: het Teamleader-project telt niet meer mee
      const d = await this.saveProjectSnapshot(row.deal_id, { id: row.project_id, title: row.project_title, phases: [] }, null, { localOnly: true, legacyProjectId: legacyId });
      await this._recomputePriorityRanking(); return d || true;
    }
    const phases = await this.projectsApi.listLegacyPhases(legacyId);
    const derived = await this.saveProjectSnapshot(row.deal_id, { id: row.project_id, title: row.project_title, phases }, null,
      { projectOpen: true, statusSource: 'legacy', legacyProjectId: legacyId });
    await this._recomputePriorityRanking();
    return derived || true;
  }

  /**
   * Leidt de huidige Ecofinity-fase af uit een genormaliseerd project ({id,title,phases}) en
   * slaat het op. Gedeeld door de per-deal-sync (webhooks) en de live projectsync.
   */
  async saveProjectSnapshot(dealId, project, aliases = null, { projectOpen = false, statusSource = null, legacyProjectId = null, localOnly = false } = {}) {
    if (!aliases) aliases = await this.settingsRepo.getPhaseAliases();

    const phaseHistory = {};
    let unknownPhase = null;
    let explicitActiveCode = null;
    let ignoredGroups = 0;
    const billingGroups = [];

    for (const phase of project.phases) {
      const code = resolvePhaseCode(phase.title, aliases);
      if (!code) {
        // Facturatieschijven in het project (bv. "70% na plaatsing en opstart", "10% na oplevering")
        // zijn geen fasen: niet als onbekende fase melden.
        if (isBillingGroup(phase.title)) { ignoredGroups += 1; billingGroups.push(phase); continue; }
        unknownPhase = { label: phase.title };
        continue;
      }
      // twee groepen op dezelfde fase (bv. door een koppeling): de eerste telt, niet overschrijven
      if (phaseHistory[code]) continue;
      phaseHistory[code] = {
        done: phase.closed,
        // Oude module: geen afsluitdatum beschikbaar -> geen (geplande) datum als 'afgewerkt op' tonen.
        completedAt: phase.closed && statusSource !== 'legacy' ? phase.plannedEndsOn : null, // best-effort; zie noot hieronder
        plannedEndsOn: phase.plannedEndsOn,
        startedOn: phase.startedOn || null,
        timeEstimated: phase.timeEstimated,
        timeRegistered: phase.timeRegistered,
      };
      if (!phase.closed && explicitActiveCode === null) {
        explicitActiveCode = code; // eerste niet-gesloten groep/milestone = wat Teamleader als actief toont
      }
    }

    // Een extra, niet-gekende groep (bv. "10% na oplevering") mag de fase niet wegvegen als het
    // project de gekende fasen wél heeft: fase gewoon bepalen, onbekende groep apart tonen.
    const hasKnownPhases = Object.keys(phaseHistory).length > 0;
    let derived = deriveCurrentProjectPhase({
      hasLinkedProject: true,
      hasUnknownPhase: hasKnownPhases ? null : unknownPhase,
      phaseHistory,
      teamleaderActivePhaseCode: explicitActiveCode,
    });
    if (unknownPhase && hasKnownPhases) {
      derived = { ...derived, unknown: true, unknownLabel: unknownPhase.label };
    }
    // Project met ENKEL facturatieschijven (bv. "30% bij bestelling" + "70% na plaatsing") en geen
    // Ecofinity-fasen: niet in de fasestroom plaatsen (anders belandt het onterecht in "Bij bestelling").
    // Wel als de schijven herkenbaar zijn ("bij bestelling" / "na uitvoering"): dan gelden ze als
    // Bij bestelling en Uitvoering afgewerkt, en volgt het project de gewone doorloop.
    const billingHistory = {};
    if (!hasKnownPhases && !unknownPhase) {
      for (const phase of billingGroups) {
        const code = billingPhaseCode(phase.title);
        if (!code || billingHistory[code]) continue;
        billingHistory[code] = {
          done: phase.closed,
          completedAt: phase.closed && statusSource !== 'legacy' ? phase.plannedEndsOn : null,
          plannedEndsOn: phase.plannedEndsOn,
          startedOn: phase.startedOn || null,
          timeEstimated: phase.timeEstimated,
          timeRegistered: phase.timeRegistered,
          rawTitle: phase.title,
        };
      }
    }
    let cockpitManaged = false;
    const placed = !localOnly && this.projectsRepo.isPlaced ? await this.projectsRepo.isPlaced(project.id) : false;
    if (Object.keys(billingHistory).length || localOnly || placed) {
      // De fasen worden in de cockpit beheerd: alle 7 fasen, tussenliggende fasen worden in de cockpit
      // op klaar gezet. Een later afgewerkte fase (schijf in Teamleader of in de cockpit) betekent dat
      // alle vorige fasen ook klaar zijn.
      cockpitManaged = true;
      const local = (this.projectsRepo.getLocalPhasesDone && await this.projectsRepo.getLocalPhasesDone(project.id)) || {};
      const main = PHASES.filter((ph) => !ph.optional);
      let lastDone = -1;
      main.forEach((ph, i) => {
        if ((billingHistory[ph.code] && billingHistory[ph.code].done) || local[ph.code]) lastDone = i;
      });
      main.forEach((ph, i) => {
        const b = billingHistory[ph.code] || {};
        const done = i <= lastDone;
        phaseHistory[ph.code] = {
          done,
          completedAt: done ? (local[ph.code] || b.completedAt || null) : null,
          plannedEndsOn: b.plannedEndsOn || null,
          startedOn: b.startedOn || null,
          timeEstimated: b.timeEstimated,
          timeRegistered: b.timeRegistered,
        };
      });
      derived = deriveCurrentProjectPhase({ hasLinkedProject: true, phaseHistory, teamleaderActivePhaseCode: null });
    } else if (!hasKnownPhases && !unknownPhase && ignoredGroups > 0) {
      derived = {
        currentPhaseCode: null, closed: false, inconsistent: false, unknown: false,
        dataIssue: 'Dit project heeft in Teamleader enkel facturatieschijven, geen Ecofinity-fasen.',
      };
    }
    if (!cockpitManaged && statusSource === 'dates' && !derived.closed && derived.currentPhaseCode) {
      derived = {
        ...derived,
        dataIssue: derived.dataIssue || 'Fasestatus niet gevonden in Teamleader (oude projectmodule) — fase geschat op basis van de fasedatums.',
      };
    }
    // Uit de oude module: alle fasen op klaar = project echt afgewerkt (Administratie afgewerkt is klaar).
    if (projectOpen && derived.closed && statusSource !== 'legacy') {
      // Alle fase-einddatums verstreken, maar Teamleader zegt dat het project nog loopt:
      // niet als afgewerkt behandelen (dan verdwijnt het uit de wachtrijen), wel signaleren.
      derived = {
        ...derived,
        currentPhaseCode: '07',
        closed: false,
        dataIssue: 'Alle fase-einddatums zijn verstreken, maar het project staat in Teamleader nog open.',
      };
    }

    await this.projectsRepo.upsertProjectSnapshot({
      dealId,
      projectId: project.id,
      projectTitle: project.title,
      phaseHistory,
      unknownPhaseLabel: derived.unknown ? derived.unknownLabel : null,
      currentPhaseCode: derived.currentPhaseCode,
      closed: derived.closed,
      dataIssue: derived.dataIssue,
      legacyProjectId,
      cockpitManaged,
      syncedAt: new Date().toISOString(),
    });
    return derived;
  }

  async _resolveLinkedProjectId(deal) {
    if (deal.project_id) return deal.project_id; // sommige accounts exposeren dit rechtstreeks

    try {
      return await this.projectsApi.findProjectIdByDealId(deal.id);
    } catch (err) {
      // Als de deal_id-filter voor dit account/deze module onverwacht faalt, geen koppeling
      // verzinnen: het record verschijnt dan terecht onder "Project ontbreekt".
      console.error(`[sync] kon project voor deal ${deal.id} niet opzoeken via deal_id-filter:`, err.message);
      return null;
    }
  }

  /** Herberekent de bestelprioriteit (sectie 6/12: volgorde = datum deal gewonnen). */
  async _recomputePriorityRanking() {
    await this.projectsRepo.recomputePriorityByDealClosedAt();
  }

  /** Verwerkt één webhook-event: bepaalt welke deal erdoor geraakt is en synct die gericht. */
  async handleWebhookEvent(event) {
    this.recentWebhooks = [{ type: event && event.type, at: new Date().toISOString() }, ...(this.recentWebhooks || [])].slice(0, 30);
    const type = String((event && event.type) || '');
    const detailId = event && event.details && event.details.id;
    // Oude projectmodule: een fase (milestone) op klaar zetten -> meteen dat project herberekenen.
    if (detailId && type.startsWith('milestone.')) {
      const legacyId = await this.projectsApi.getLegacyProjectIdForMilestone(detailId).catch(() => null);
      if (legacyId) await this.syncByLegacyProjectId(legacyId);
      return;
    }
    if (detailId && type.startsWith('project.') && await this.syncByLegacyProjectId(detailId)) return;

    const dealId =
      (event.details && event.details.id && event.type && event.type.startsWith('deal.') && event.details.id) ||
      (event.details && event.details.deal_id) ||
      null;

    if (dealId) {
      await this.syncOneDeal(dealId);
      return;
    }

    // Project/milestone/timeTracking-events dragen doorgaans geen deal-id rechtstreeks.
    // In dat geval zoeken we de deal op via de projectsRepo-koppeling die we eerder opgeslagen hebben.
    const projectId = event.details && (event.details.project_id || event.details.id);
    if (projectId) {
      const linkedDealId = await this.projectsRepo.findDealIdByProjectId(projectId);
      if (linkedDealId) await this.syncOneDeal(linkedDealId);
    }
  }
}

module.exports = SyncEngine;
module.exports.isBillingGroup = isBillingGroup;
