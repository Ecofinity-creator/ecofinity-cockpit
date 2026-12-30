const { holdOf, holdBlocks } = require('../billing/invoiceHoldService');
const express = require('express');
const { canSeeFinance } = require('../auth/roles');
const cors = require('cors');
const { PHASES, COCKPIT_PHASES, phaseByCode, resolvePhaseCode } = require('../phases/phaseModel');

// De deal wordt bij faseovergangen NIET meer verzet (dec 2026): deals dienen enkel nog voor de offertefase,
// de projectopvolging zit in de cockpit. Enkel bij het afsluiten gaat de deal naar "Afgewerkt" (projectCloser.js).

/**
 * Kanban -> Teamleader: de huidige fase van een project op "klaar" zetten, zodat het naar de
 * volgende fase schuift. Werkt op de OUDE projectmodule (milestones), want daar zet Ecofinity
 * fasen op klaar.
 *
 * Veiligheid:
 *  - enkel na expliciete bevestiging in de cockpit (body.confirm === true);
 *  - enkel vanaf de toegelaten cockpit-origins (zelfde regel als de offerte-opvolging);
 *  - enkel EEN fase vooruit: de server controleert dat `fromPhaseCode` nog steeds de huidige
 *    fase is in Teamleader (anders 409, niets gewijzigd);
 *  - elke wijziging wordt gelogd in phase_writes.
 */
function buildPhaseAdvanceRouter({ syncEngine, projectsApi, projectsRepo, settingsRepo, pool, allowedOrigins, billing, mailService, appointments = null, inspections = null, closer = null, reopener = null }) {
  const router = express.Router();
  const isAllowed = (origin) => !origin || allowedOrigins.includes(origin);
  const writeCors = cors({ origin: (origin, cb) => cb(null, isAllowed(origin)) });
  const fail = (status, message) => Object.assign(new Error(message), { status });

  const idOk = (id) => /^[A-Za-z0-9-]{1,64}$/.test(id);
  /**
   * Klantmail na een geslaagde faseovergang (enkel als het vinkje aan stond: body.mail.send === true).
   * Een fout hier draait de fasewijziging NIET terug; ze wordt teruggemeld in de popup.
   */
  const sendCustomerMail = async (projectId, mail, author) => {
    if (!mail || mail.send !== true) return null;
    if (!mailService) return { sent: false, error: 'Mailen is niet beschikbaar.' };
    try {
      const r = await mailService.send(projectId, { phaseCode: String(mail.phaseCode || ''), to: mail.to, subject: mail.subject, body: mail.body, author });
      console.log(`[mail] ${projectId}: klantmail fase ${mail.phaseCode} verstuurd`);
      return r;
    } catch (err) {
      console.error('[mail] versturen mislukt:', err.message);
      return { sent: false, error: err.message };
    }
  };

  /**
   * "Uitvoering ingepland" op klaar met "Keuring noodzakelijk": in dezelfde stap door naar de cockpitfase
   * "Keuring in te plannen" (Teamleader blijft op "Uitvoering afgewerkt"). Zo krijgt de klant enkel de
   * keuringsmail, niet eerst nog "uw installatie is afgewerkt". Fout hier draait de fasewijziging niet terug.
   */
  const keuringAfterClose = async (projectId, closedCode, body, author) => {
    if (closedCode !== '05' || body.keuring !== true) return null;
    try {
      await projectsRepo.setCockpitPhase(projectId, '06a', author);
      await pool.query(`INSERT INTO phase_writes (project_id, legacy_milestone_id, phase_code, author) VALUES ($1,$2,$3,$4)`,
        [projectId, 'cockpit:set', '06a', author]);
      console.log(`[fase] ${projectId}: meteen door naar keuring in te plannen (${author || 'onbekend'})`);
      return { ok: true };
    } catch (err) {
      console.error('[keuring] doorschuiven mislukt:', err.message);
      return { ok: false, error: err.message };
    }
  };
  const markKeuringSent = async (projectId, keuring, mail) => {
    if (keuring && keuring.ok && inspections && mail && mail.sent) await inspections.markSent(projectId).catch((e) => console.warn('[keuring]', e.message));
  };

  /**
   * "Uitvoering in te plannen" op klaar met een voorgestelde datum: afspraak in de Teamleader-agenda
   * + status "wacht op bevestiging klant". Fout hier draait de fasewijziging niet terug.
   */
  const proposeAfterClose = async (projectId, closedCode, appointment, author) => {
    if (closedCode !== '04' || !appointment || !appointments) return null;
    try {
      return await appointments.propose(projectId, { ...appointment, author });
    } catch (err) {
      console.error('[planning] voorstel mislukt:', err.message);
      return { ok: false, error: err.message };
    }
  };

  const sendErr = (res, err) => {
    const status = err.status && err.status < 500 ? err.status : 502;
    res.status(status).json({ error: status === 502 ? `Teamleader-fout: ${err.message}` : err.message });
  };

  /** Welke conceptfactuur hoort bij het op klaar zetten van deze fase? (schrijft niets) */
  router.get('/:projectId/invoice-preview', writeCors, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      if (!isAllowed(req.get('origin'))) throw fail(403, 'Enkel vanuit de cockpit.');
      if (!billing) return res.json({ installment: null });
      const { projectId } = req.params;
      const from = String(req.query.fromPhaseCode || '');
      if (!idOk(projectId) || !PHASES.some((p) => p.code === from)) throw fail(400, 'Ongeldige aanvraag.');
      const pv = await billing.preview(projectId, from);
      if (!pv) return res.json({ installment: null });
      const { _ctx, ...out } = pv;
      out.deliveryAddress = await billing.deliveryInfo(projectId);
      // actuele stand uit de database: de lijst in de browser kan verouderd zijn
      out.invoiceHold = holdOf(await projectsRepo.getProjectRow(projectId));
      res.json(out);
    } catch (err) { sendErr(res, err); }
  });

  /** Logboek van de faseverschuivingen via de cockpit (datum + wie), voor "afgewerkt op". */
  /** Cockpit-project: facturatieschema bevestigen (30/70 of 30/30/30/10). */
  router.options('/:projectId/scheme', writeCors);
  router.post('/:projectId/scheme', writeCors, express.json(), async (req, res) => {
    try {
      const { projectId } = req.params;
      if (!idOk(projectId)) throw fail(400, 'Ongeldig project-ID.');
      const scheme = String((req.body || {}).scheme || '');
      const { SCHEMES } = require('../billing/billingPlan');
      if (!SCHEMES[scheme]) throw fail(400, 'Onbekend facturatieschema.');
      const row = await projectsRepo.getProjectRow(projectId);
      if (!row || !row.local_only) throw fail(404, 'Enkel voor projecten die in de cockpit aangemaakt werden.');
      const done = (await pool.query('SELECT 1 FROM cockpit_invoices WHERE project_id = $1 LIMIT 1', [projectId])).rows.length > 0;
      if (done && row.billing_scheme && row.billing_scheme !== scheme) throw fail(409, 'Er werd al een factuur gemaakt volgens het huidige schema; het schema kan niet meer gewijzigd worden.');
      await projectsRepo.setBillingScheme(projectId, scheme);
      console.log(`[projecten] ${projectId}: facturatieschema ${scheme} (${(req.body || {}).author || 'onbekend'})`);
      res.json({ ok: true, scheme });
    } catch (err) { sendErr(res, err); }
  });

  /** Cockpit-project: orderbevestiging (gemaakt in Teamleader) afvinken of terug openzetten. */
  router.options('/:projectId/order-confirmation', writeCors);
  router.post('/:projectId/order-confirmation', writeCors, express.json(), async (req, res) => {
    try {
      const { projectId } = req.params;
      if (!idOk(projectId)) throw fail(400, 'Ongeldig project-ID.');
      const done = (req.body || {}).done === true;
      const author = String((req.body || {}).author || '').slice(0, 80) || null;
      const r = await pool.query(
        `UPDATE projects SET order_confirmation_at = CASE WHEN $2 THEN now() END, order_confirmation_by = CASE WHEN $2 THEN $3 END
          WHERE project_id = $1 AND local_only RETURNING order_confirmation_at`, [projectId, done, author]);
      if (!r.rowCount) throw fail(404, 'Enkel voor projecten die in de cockpit aangemaakt werden.');
      res.json({ ok: true, done, at: r.rows[0].order_confirmation_at });
    } catch (err) { sendErr(res, err); }
  });

  /** Cockpit-project verwijderen: voor deze gewonnen deal is geen project nodig (niet opnieuw aanmaken). */
  router.options('/:projectId/no-project', writeCors);
  router.post('/:projectId/no-project', writeCors, express.json(), async (req, res) => {
    try {
      const { projectId } = req.params;
      if (!idOk(projectId)) throw fail(400, 'Ongeldig project-ID.');
      if ((req.body || {}).confirm !== true) throw fail(400, 'Bevestiging ontbreekt.');
      const row = await projectsRepo.getProjectRow(projectId);
      if (!row || !row.local_only) throw fail(404, 'Enkel voor projecten die in de cockpit aangemaakt werden.');
      const invoiced = (await pool.query('SELECT 1 FROM cockpit_invoices WHERE project_id = $1 UNION ALL SELECT 1 FROM regie_invoices WHERE project_id = $1 LIMIT 1', [projectId])).rows.length > 0;
      if (invoiced) throw fail(409, 'Er werd al een factuur gemaakt voor dit project; het kan niet verwijderd worden.');
      await projectsRepo.deleteLocalProject(projectId, (req.body || {}).author || null);
      console.log(`[projecten] ${projectId}: verwijderd, geen project nodig (${(req.body || {}).author || 'onbekend'})`);
      res.json({ ok: true });
    } catch (err) { sendErr(res, err); }
  });

  router.get('/:projectId/log', writeCors, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      if (!isAllowed(req.get('origin'))) throw fail(403, 'Enkel vanuit de cockpit.');
      const { projectId } = req.params;
      if (!idOk(projectId)) throw fail(400, 'Ongeldig project-ID.');
      const r = await pool.query(
        `SELECT phase_code, legacy_milestone_id, author, created_at FROM phase_writes WHERE project_id = $1 ORDER BY created_at, id`, [projectId]);
      res.json({ entries: r.rows.map((x) => ({ code: x.phase_code, kind: /^cockpit:/.test(x.legacy_milestone_id) ? x.legacy_milestone_id.slice(8) : 'close', author: x.author || null, at: x.created_at })) });
    } catch (err) { sendErr(res, err); }
  });

  /** Totaal / kostprijs / marge (aanvaarde offerte) + facturen die de cockpit al maakte. */
  router.get('/:projectId/financials', writeCors, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      if (!isAllowed(req.get('origin'))) throw fail(403, 'Enkel vanuit de cockpit.');
      if (!billing) return res.json({ financials: null, invoices: [] });
      const { projectId } = req.params;
      if (!idOk(projectId)) throw fail(400, 'Ongeldig project-ID.');
      const row = await projectsRepo.getProjectRow(projectId);
      if (!row) throw fail(404, 'Project niet gevonden.');
      const [financials, invoices] = await Promise.all([
        billing.getFinancials(row.deal_id, { refresh: req.query.refresh === '1' }),
        billing.listCockpitInvoices(projectId),
      ]);
      res.json({ financials, invoices });
    } catch (err) { sendErr(res, err); }
  });

  /**
   * Cockpit-fase "Geleverd, wachten op OK" voor lopende projecten zonder die fase in Teamleader.
   * Schrijft NIETS naar Teamleader: het project blijft daar op "Uitvoering in te plannen".
   * body: { action: 'set' | 'clear', confirm: true, author }
   */
  /**
   * Opvolgvelden (enkel in de cockpit, niets naar Teamleader):
   * body: { deliveryDate:'YYYY-MM-DD'|null, deliveryNote, waitingFor:'aannemer'|'klant'|'andere'|null, waitingNote, author }
   */
  const WAITING = ['aannemer', 'klant', 'andere'];
  router.options('/:projectId/followup', writeCors);
  router.post('/:projectId/followup', writeCors, express.json(), async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      if (!isAllowed(req.get('origin'))) throw fail(403, 'Enkel vanuit de cockpit.');
      const { projectId } = req.params;
      if (!idOk(projectId)) throw fail(400, 'Ongeldig project-ID.');
      const b = req.body || {};
      const text = (v) => (v == null ? null : String(v).trim().slice(0, 300) || null);
      const fields = {};
      if ('deliveryDate' in b) {
        if (b.deliveryDate != null && b.deliveryDate !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(String(b.deliveryDate))) throw fail(400, 'Ongeldige datum.');
        fields.deliveryDate = b.deliveryDate || null;
      }
      if ('deliveryNote' in b) fields.deliveryNote = text(b.deliveryNote);
      if ('deliverySupplierId' in b) {
        const sid = b.deliverySupplierId === '' || b.deliverySupplierId == null ? null : Number(b.deliverySupplierId);
        if (sid !== null && !Number.isInteger(sid)) throw fail(400, 'Ongeldige leverancier.');
        fields.deliverySupplierId = sid;
      }
      if ('deliveryRef' in b) fields.deliveryRef = b.deliveryRef == null ? null : String(b.deliveryRef).trim().slice(0, 80) || null;
      if ('waitingFor' in b) {
        if (b.waitingFor != null && b.waitingFor !== '' && !WAITING.includes(b.waitingFor)) throw fail(400, 'Ongeldige keuze.');
        fields.waitingFor = b.waitingFor || null;
      }
      if ('waitingNote' in b) fields.waitingNote = text(b.waitingNote);
      const row = await projectsRepo.getProjectRow(projectId);
      if (!row) throw fail(404, 'Project niet gevonden.');
      const author = typeof b.author === 'string' ? b.author.trim().slice(0, 80) || null : null;
      await projectsRepo.setFollowup(projectId, fields, author);
      res.json({ ok: true });
    } catch (err) { sendErr(res, err); }
  });

  /** Activiteitstypes + medewerkers voor de planningspopup (laatst gebruikte keuze voorgeselecteerd). */
  router.get('/:projectId/appointment-options', writeCors, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      if (!appointments) throw fail(503, 'Plannen is niet beschikbaar.');
      res.json(await appointments.options());
    } catch (err) { sendErr(res, err); }
  });

  /**
   * Uitvoeringsafspraak op een project dat al op "Uitvoering ingepland" staat:
   *  - action 'confirm'   klant akkoord -> bevestigingsmail (fase 05)
   *  - action 'unconfirm' bevestiging intrekken (geen mail)
   *  - action 'propose'   andere datum voorstellen -> afspraak verzetten + voorstelmail (05v)
   */
  router.options('/:projectId/appointment', writeCors);
  router.post('/:projectId/appointment', writeCors, express.json(), async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      if (!isAllowed(req.get('origin'))) throw fail(403, 'Enkel vanuit de cockpit.');
      if (!appointments) throw fail(503, 'Plannen is niet beschikbaar.');
      const { projectId } = req.params;
      if (!idOk(projectId)) throw fail(400, 'Ongeldig project-ID.');
      const b = req.body || {};
      if (b.confirm !== true) throw fail(400, 'Bevestiging ontbreekt.');
      const author = typeof b.author === 'string' ? b.author.trim().slice(0, 80) || null : null;
      const row = await projectsRepo.getProjectRow(projectId);
      if (!row) throw fail(404, 'Project niet gevonden.');
      if (row.current_phase_code !== '05' || row.closed) throw fail(409, 'Dit kan enkel voor projecten op "Uitvoering ingepland".');
      let result;
      let mail = null;
      if (b.action === 'confirm' || b.action === 'unconfirm') {
        result = await appointments.setConfirmed(projectId, { confirmed: b.action === 'confirm', author });
        if (b.action === 'confirm') mail = await sendCustomerMail(projectId, b.mail && { ...b.mail, phaseCode: '05' }, author);
      } else if (b.action === 'reschedule') {
        // klant belde: nieuwe datum, meteen bevestigd (agenda verzetten, geen voorstel)
        await appointments.propose(projectId, { groupId: null, ...(b.appointment || {}), author });
        result = await appointments.setConfirmed(projectId, { confirmed: true, author });
        mail = await sendCustomerMail(projectId, b.mail && { ...b.mail, phaseCode: '05' }, author);
      } else if (b.action === 'team') {
        // enkel het team wijzigen: zelfde datum, status blijft, geen mail
        result = await appointments.changeTeam(projectId, { userIds: (b.appointment || {}).userIds, author });
      } else if (b.action === 'propose') {
        result = await appointments.propose(projectId, { groupId: null, ...(b.appointment || {}), author });
        mail = await sendCustomerMail(projectId, b.mail && { ...b.mail, phaseCode: '05v' }, author);
      } else throw fail(400, 'Ongeldige actie.');
      const ap = await appointments.get(projectId);
      res.json({ ok: true, result, mail, appointment: require('../planning/appointmentService').appointmentView(ap) });
    } catch (err) { sendErr(res, err); }
  });

  router.options('/:projectId/cockpit-phase', writeCors);
  router.post('/:projectId/cockpit-phase', writeCors, express.json(), async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      if (!isAllowed(req.get('origin'))) throw fail(403, 'Fasen wijzigen is enkel toegelaten vanuit de cockpit zelf.');
      const { projectId } = req.params;
      if (!/^[A-Za-z0-9-]{1,64}$/.test(projectId)) throw fail(400, 'Ongeldig project-ID.');
      const body = req.body || {};
      if (body.confirm !== true) throw fail(400, 'Bevestiging ontbreekt.');
      if (!['set', 'clear'].includes(body.action)) throw fail(400, 'Ongeldige actie.');
      const author = typeof body.author === 'string' ? body.author.trim().slice(0, 80) || null : null;
      let row = await projectsRepo.getProjectRow(projectId);
      if (!row) throw fail(404, 'Project niet gevonden.');
      // welke cockpitfase? (oudere cockpit stuurt geen code -> 03b)
      const code = body.action === 'set' ? String(body.code || '03b') : (row.cockpit_phase_code || '03b');
      const cp = COCKPIT_PHASES[code];
      if (!cp) throw fail(400, 'Onbekende cockpitfase.');
      const back = body.action === 'set' && code === '05b' && !row.closed && row.current_phase_code === '06' && !!reopener; // werf toch niet klaar: terug van "Uitvoering afgewerkt"
      if (body.action === 'set' && !back && (row.current_phase_code !== cp.base || row.closed)) {
        const baseLabel = (phaseByCode(cp.base) || {}).label || cp.base;
        throw fail(409, `Dit kan enkel voor projecten die in Teamleader op "${baseLabel}" staan.`);
      }
      // "In uitvoering": vervolgafspraak controleren vóór de fase gezet wordt
      // "geen vervolgafspraak" (bv. doe-het-zelf): fase zetten zonder afspraak in de Planning
      const noFollowUp = body.action === 'set' && code === '05b' && body.noFollowUp === true;
      const followUp = body.action === 'set' && code === '05b' && !noFollowUp && body.followUp ? body.followUp : null;
      if (followUp && !appointments) throw fail(503, 'Plannen is niet beschikbaar.');
      if (followUp && !(Array.isArray(followUp.userIds) && followUp.userIds.length)) throw fail(400, 'Kies wie verder werkt op de werf (technieker of team).');
      if (followUp) await appointments._assertNotClosed(require('../planning/appointmentService').validateSlot(followUp), followUp.allowClosed === true);
      if (back) row = await reopener.backToExecution(row, author);
      await projectsRepo.setCockpitPhase(projectId, body.action === 'set' ? code : null, author, noFollowUp);
      await pool.query(
        `INSERT INTO phase_writes (project_id, legacy_milestone_id, phase_code, author) VALUES ($1,$2,$3,$4)`,
        [projectId, body.action === 'set' ? 'cockpit:set' : 'cockpit:clear', code, author]);
      console.log(`[fase] ${projectId}: cockpitfase ${code} ${body.action === 'set' ? 'gezet' : 'gewist'} (${author || 'onbekend'})`);
      const mail = body.action === 'set' ? await sendCustomerMail(projectId, body.mail, author) : null;
      let followUpRes = null;
      if (followUp) {
        try { followUpRes = await appointments.scheduleFollowUp(projectId, { ...followUp, author }); } catch (err) { followUpRes = { ok: false, error: err.message }; console.error('[planning] vervolgafspraak mislukt:', err.message); }
      }
      // keuringsvoorstel verstuurd -> aanvraag actief (formulier) en kaart "wacht op klant"
      if (body.action === 'set' && code === '06a' && inspections && mail && mail.sent) await inspections.markSent(projectId).catch((e) => console.warn('[keuring]', e.message));
      res.json({ ok: true, currentPhaseCode: body.action === 'set' ? code : row.current_phase_code, mail, followUp: followUpRes });
    } catch (err) {
      const status = err.status && err.status < 500 ? err.status : 502;
      console.error('[fase]', err.message);
      res.status(status).json({ error: err.message });
    }
  });

  /** Gebruikers zonder financiële rechten zien of er iets ontbreekt, maar geen bedragen. */
  const forRole = (req, out) => (out.billing && !canSeeFinance(req.user) ? { ...out, billing: { state: out.billing.state } } : out);
  /** Project definitief afsluiten (laatste kolom): Teamleader-project dicht + deal verzetten. */
  const closeRoute = (fn) => async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      if (!isAllowed(req.get('origin'))) throw fail(403, 'Enkel vanuit de cockpit.');
      if (!closer) throw fail(503, 'Afsluiten is niet beschikbaar.');
      if (!idOk(req.params.projectId)) throw fail(400, 'Ongeldig project-ID.');
      res.json(await fn(req));
    } catch (err) { sendErr(res, err); }
  };
  router.get('/:projectId/close-preview', writeCors, closeRoute(async (req) => forRole(req, await closer.preview(req.params.projectId))));
  router.get('/:projectId/reopen-preview', writeCors, closeRoute(async (req) => { if (!reopener) throw fail(503, 'Heropenen is niet beschikbaar.'); return forRole(req, await reopener.preview(req.params.projectId)); }));
  router.options('/:projectId/reopen', writeCors);
  router.post('/:projectId/reopen', writeCors, express.json(), closeRoute((req) => {
    const b = req.body || {}; if (!reopener) throw fail(503, 'Heropenen is niet beschikbaar.');
    if (b.confirm !== true) throw fail(400, 'Bevestiging ontbreekt.');
    return reopener.reopen(req.params.projectId, { phaseCode: b.phaseCode, author: typeof b.author === 'string' ? b.author.trim().slice(0, 80) || null : null });
  }));
  /** Project zonder herkende fasen (oud sjabloon) in een kolom zetten. Schrijft niets naar Teamleader, geen mail, geen factuur. */
  router.options('/:projectId/place', writeCors);
  router.post('/:projectId/place', writeCors, express.json(), closeRoute(async (req) => {
    const { PHASES } = require('../phases/phaseModel');
    const b = req.body || {}; const id = req.params.projectId;
    if (b.confirm !== true) throw fail(400, 'Bevestiging ontbreekt.');
    const main = PHASES.filter((ph) => !ph.optional).map((ph) => ph.code);
    const idx = main.indexOf(b.phaseCode);
    if (idx < 0) throw fail(400, 'Onbekende fase.');
    const row = await projectsRepo.getProjectRow(id);
    if (!row) throw fail(404, 'Project niet gevonden.');
    if (row.closed) throw fail(409, 'Dit project is al afgesloten.');
    if (row.current_phase_code) throw fail(409, 'Dit project staat al op het bord.');
    const author = typeof b.author === 'string' ? b.author.trim().slice(0, 80) || null : null;
    await projectsRepo.placeOnBoard(id, main.slice(0, idx), author);
    const derived = await syncEngine.saveProjectSnapshot(row.deal_id, { id, title: row.project_title, phases: [] }, null, { projectOpen: true, legacyProjectId: row.legacy_project_id });
    return { ok: true, currentPhaseCode: derived.currentPhaseCode };
  }));
  router.options('/:projectId/close', writeCors);
  router.post('/:projectId/close', writeCors, express.json(), closeRoute((req) => {
    const b = req.body || {};
    if (b.confirm !== true) throw fail(400, 'Bevestiging ontbreekt.');
    return closer.close(req.params.projectId, {
      ackBilling: b.ackBilling === true,
      author: typeof b.author === 'string' ? b.author.trim().slice(0, 80) || null : null,
    });
  }));

  router.options('/:projectId', writeCors);
  /**
   * Materiaal op voorraad: vanuit "Materiaal bestellen" meteen naar "Uitvoering in te plannen".
   * Zet "Materiaal bestellen", "Materialen in afwachting van levering" (en een eventuele fase
   * "Geleverd, wachten op OK" in het Teamleader-sjabloon) op klaar. De deal blijft staan.
   * Enkel na bevestiging en enkel als het project nog in "Materiaal bestellen" staat.
   */
  const STOCK_SKIP = ['02', '03', '03b'];
  router.post('/:projectId/from-stock', writeCors, express.json(), async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      if (!isAllowed(req.get('origin'))) throw fail(403, 'Fasen wijzigen is enkel toegelaten vanuit de cockpit zelf.');
      const { projectId } = req.params;
      if (!idOk(projectId)) throw fail(400, 'Ongeldig project-ID.');
      const body = req.body || {};
      if (body.confirm !== true) throw fail(400, 'Bevestiging ontbreekt.');
      const author = typeof body.author === 'string' ? body.author.trim().slice(0, 80) || null : null;
      const row = await projectsRepo.getProjectRow(projectId);
      if (!row) throw fail(404, 'Project niet gevonden.');
      if (row.closed) throw fail(409, 'Dit project is al afgewerkt.');
      if (row.current_phase_code !== '02') throw fail(409, `Het project staat niet (meer) in "Materiaal bestellen" (nu: "${(phaseByCode(row.current_phase_code) || {}).label || '?'}"). Er werd niets aangepast.`);
      const closed = [];
      if (row.cockpit_managed) {
        for (const code of ['02', '03']) {
          // eslint-disable-next-line no-await-in-loop
          await projectsRepo.setLocalPhaseDone(projectId, code, author);
          // eslint-disable-next-line no-await-in-loop
          await pool.query('INSERT INTO phase_writes (project_id, legacy_milestone_id, phase_code, author) VALUES ($1,$2,$3,$4)', [projectId, 'cockpit:stock', code, author]);
          closed.push(code);
        }
      } else {
        const legacyId = await projectsRepo.getLegacyProjectId(projectId);
        if (!legacyId) throw fail(409, 'Dit project werd (nog) niet teruggevonden in de projectmodule van Teamleader. Zet de fasen in Teamleader zelf op klaar.');
        const aliases = await settingsRepo.getPhaseAliases();
        const byCode = new Map();
        for (const ph of await projectsApi.listLegacyPhases(legacyId)) {
          const code = resolvePhaseCode(ph.title, aliases);
          if (code && !byCode.has(code)) byCode.set(code, ph);
        }
        const current = PHASES.map((p) => ({ code: p.code, ph: byCode.get(p.code) })).find((x) => x.ph && !x.ph.closed);
        if (!current || current.code !== '02') throw fail(409, 'De fase is intussen gewijzigd in Teamleader. De Kanban wordt ververst; er werd niets aangepast.');
        for (const code of STOCK_SKIP) {
          const ph = byCode.get(code);
          if (!ph || ph.closed) continue;
          // eslint-disable-next-line no-await-in-loop
          await projectsApi.closeLegacyMilestone(ph.id);
          // eslint-disable-next-line no-await-in-loop
          await pool.query('INSERT INTO phase_writes (project_id, legacy_milestone_id, phase_code, author) VALUES ($1,$2,$3,$4)', [projectId, ph.id, code, author]);
          closed.push(code);
        }
      }
      console.log(`[fase] ${projectId}: materiaal op voorraad, fasen ${closed.join(', ')} op klaar (${author || 'onbekend'})`);
      try {
        const legacy = await projectsRepo.getLegacyProjectId(projectId);
        if (legacy) await syncEngine.syncByLegacyProjectId(legacy); else await syncEngine.syncOneDeal(row.deal_id);
      } catch (err) { console.error('[fase] herberekenen mislukt:', err.message); }
      const after = await projectsRepo.getProjectRow(projectId);
      return res.json({ ok: true, closed, currentPhaseCode: after ? after.current_phase_code : '04', deal: null });
    } catch (err) {
      const status = err.status && err.status < 500 ? err.status : 502;
      if (status >= 500) console.error('[fase] op voorraad mislukt:', err.message);
      return res.status(status).json({ error: err.message });
    }
  });

  router.post('/:projectId', writeCors, express.json(), async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      if (!isAllowed(req.get('origin'))) throw fail(403, 'Fasen wijzigen is enkel toegelaten vanuit de cockpit zelf.');
      const { projectId } = req.params;
      if (!/^[A-Za-z0-9-]{1,64}$/.test(projectId)) throw fail(400, 'Ongeldig project-ID.');
      const body = req.body || {};
      if (body.confirm !== true) throw fail(400, 'Bevestiging ontbreekt.');
      const from = String(body.fromPhaseCode || '');
      if (!PHASES.some((p) => p.code === from)) throw fail(400, 'Ongeldige fase.');
      const author = typeof body.author === 'string' ? body.author.trim().slice(0, 80) || null : null;
      // voorstel uitvoeringsdatum: controleren VOOR er iets naar Teamleader gaat
      if (from === '04' && body.appointment && body.appointment.createEvent !== false
        && !(Array.isArray(body.appointment.userIds) && body.appointment.userIds.length)) {
        throw fail(400, 'Kies voor wie de uitvoering ingepland wordt (technieker of team).');
      }
      // sluitingsperiode: controleren vóór de fase op klaar gaat (anders staat het project op ingepland zonder voorstel)
      if (from === '04' && body.appointment && appointments && appointments._assertNotClosed) {
        const { validateSlot } = require('../planning/appointmentService');
        await appointments._assertNotClosed(validateSlot(body.appointment), body.appointment.allowClosed === true);
      }

      // leveradres van dit project (bij de facturatie): bewaren vóór de fase op klaar gaat
      if (body.deliveryAddress && billing) await billing.saveDeliveryChoice(projectId, body.deliveryAddress, author);

      // Project met cockpit-beheerde fasen (in Teamleader enkel facturatieschijven): fase in de cockpit
      // op klaar zetten, niets naar de projectmodule van Teamleader.
      let row = await projectsRepo.getProjectRow(projectId);
      const legacyId = row && row.cockpit_managed ? null : await projectsRepo.getLegacyProjectId(projectId);
      const aliases = legacyId ? await settingsRepo.getPhaseAliases() : null;
      const byCode = new Map();
      if (legacyId) for (const ph of await projectsApi.listLegacyPhases(legacyId)) {
        const code = resolvePhaseCode(ph.title, aliases);
        if (code && !byCode.has(code)) byCode.set(code, ph);
      }
      const current = PHASES.map((p) => ({ code: p.code, ph: byCode.get(p.code) })).find((x) => x.ph && !x.ph.closed);
      // in Teamleader (net) afgesloten of verwijderd, hier nog lopend: verder in de cockpit in plaats van vastlopen
      let takenOver = false;
      if (legacyId && !current && row && reopener) {
        if (row.closed) throw fail(409, 'Dit project is intussen afgesloten in Teamleader. Open het project in de cockpit en klik op "Heropenen" om verder te gaan.');
        if (row.current_phase_code === from) { row = await reopener.takeOver(row, author); takenOver = true; }
      }
      if (row && row.cockpit_managed) {
        if (row.closed) throw fail(409, 'Dit project is al afgewerkt.');
        if (row.current_phase_code !== from) throw fail(409, `De fase is intussen gewijzigd (nu: "${(phaseByCode(row.current_phase_code) || {}).label || '?'}"). Er werd niets aangepast.`);
        await projectsRepo.setLocalPhaseDone(projectId, from, author);
        await pool.query(
          `INSERT INTO phase_writes (project_id, legacy_milestone_id, phase_code, author) VALUES ($1,$2,$3,$4)`,
          [projectId, 'cockpit:close', from, author]);
        console.log(`[fase] ${projectId}: fase ${from} op klaar gezet in de cockpit (${author || 'onbekend'})`);
        const held = holdBlocks(row, body.invoiceDespiteHold);
        let invoice = held && body.invoice === true ? { created: false, reason: held } : null;
        if (body.invoice === true && billing && !held) {
          try { invoice = await billing.createDraft(projectId, from, author, { include: body.invoiceInclude, deliveryDate: body.invoiceDeliveryDate }); } catch (err) { invoice = { created: false, error: err.message }; console.error('[factuur] aanmaken mislukt:', err.message); }
        }
        const appointment = await proposeAfterClose(projectId, from, body.appointment, author);
        const keuring = await keuringAfterClose(projectId, from, body, author);
        const mail = await sendCustomerMail(projectId, body.mail, author);
        await markKeuringSent(projectId, keuring, mail);
        try {
          const legacy = await projectsRepo.getLegacyProjectId(projectId);
          if (legacy) await syncEngine.syncByLegacyProjectId(legacy); else await syncEngine.syncOneDeal(row.deal_id);
        } catch (err) { console.error('[fase] herberekenen mislukt:', err.message); }
        const after = await projectsRepo.getProjectRow(projectId);
        return res.json({ ok: true, closedPhaseCode: from, currentPhaseCode: keuring && keuring.ok ? '06a' : (after ? after.current_phase_code : null), closed: after ? after.closed : null, deal: null, invoice, mail, appointment, keuring, takenOver });
      }

      if (!legacyId) throw fail(409, 'Dit project werd (nog) niet teruggevonden in de projectmodule van Teamleader. Zet de fase in Teamleader zelf op klaar.');
      if (!current) throw fail(409, 'Alle fasen staan in Teamleader al op klaar.');
      if (current.code !== from) {
        throw fail(409, `De fase is intussen gewijzigd in Teamleader (nu: "${PHASES.find((p) => p.code === current.code).label}"). De Kanban wordt ververst; er werd niets aangepast.`);
      }

      await projectsApi.closeLegacyMilestone(current.ph.id);
      await pool.query(
        `INSERT INTO phase_writes (project_id, legacy_milestone_id, phase_code, author) VALUES ($1,$2,$3,$4)`,
        [projectId, current.ph.id, current.code, author]);
      console.log(`[fase] ${projectId}: fase ${current.code} op klaar gezet in Teamleader (${author || 'onbekend'})`);

      // Conceptfactuur (enkel als het vinkje aan stond). Een fout hier draait de fasewijziging niet terug.
      const held = holdBlocks(row, body.invoiceDespiteHold);
      let invoice = held && body.invoice === true ? { created: false, reason: held } : null;
      if (body.invoice === true && billing && !held) {
        try {
          invoice = await billing.createDraft(projectId, current.code, author, { include: body.invoiceInclude, deliveryDate: body.invoiceDeliveryDate });
          if (invoice && invoice.created) console.log(`[factuur] ${projectId}: concept ${invoice.invoiceId} (${invoice.installment.label}, € ${invoice.totalExcl})`);
        } catch (err) {
          invoice = { created: false, error: err.message };
          console.error('[factuur] aanmaken mislukt:', err.message);
        }
      }

      const appointment = await proposeAfterClose(projectId, current.code, body.appointment, author);
      const keuring = await keuringAfterClose(projectId, current.code, body, author);
      const mail = await sendCustomerMail(projectId, body.mail, author);
      await markKeuringSent(projectId, keuring, mail);

      const derived = await syncEngine.syncByLegacyProjectId(legacyId);
      res.json({ ok: true, closedPhaseCode: current.code, currentPhaseCode: keuring && keuring.ok ? '06a' : (derived ? derived.currentPhaseCode : null), closed: derived ? derived.closed : null, deal: null, invoice, mail, appointment, keuring });
    } catch (err) {
      const status = err.status && err.status < 500 ? err.status : 502;
      console.error('[fase]', err.message);
      res.status(status).json({ error: status === 502 ? `Teamleader-fout: ${err.message}` : err.message });
    }
  });
  return router;
}

module.exports = buildPhaseAdvanceRouter;
