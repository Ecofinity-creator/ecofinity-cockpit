const express = require('express');
const cors = require('cors');
const { PHASES, resolvePhaseCode } = require('../phases/phaseModel');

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
function buildPhaseAdvanceRouter({ syncEngine, projectsApi, projectsRepo, settingsRepo, pool, allowedOrigins }) {
  const router = express.Router();
  const isAllowed = (origin) => !origin || allowedOrigins.includes(origin);
  const writeCors = cors({ origin: (origin, cb) => cb(null, isAllowed(origin)) });
  const fail = (status, message) => Object.assign(new Error(message), { status });

  router.options('/:projectId', writeCors);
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

      const legacyId = await projectsRepo.getLegacyProjectId(projectId);
      if (!legacyId) throw fail(409, 'Dit project werd (nog) niet teruggevonden in de projectmodule van Teamleader. Zet de fase in Teamleader zelf op klaar.');

      const aliases = await settingsRepo.getPhaseAliases();
      const phases = await projectsApi.listLegacyPhases(legacyId);
      const byCode = new Map();
      for (const ph of phases) {
        const code = resolvePhaseCode(ph.title, aliases);
        if (code && !byCode.has(code)) byCode.set(code, ph);
      }
      const current = PHASES.map((p) => ({ code: p.code, ph: byCode.get(p.code) })).find((x) => x.ph && !x.ph.closed);
      if (!current) throw fail(409, 'Alle fasen staan in Teamleader al op klaar.');
      if (current.code !== from) {
        throw fail(409, `De fase is intussen gewijzigd in Teamleader (nu: "${PHASES.find((p) => p.code === current.code).label}"). De Kanban wordt ververst; er werd niets aangepast.`);
      }

      await projectsApi.closeLegacyMilestone(current.ph.id);
      await pool.query(
        `INSERT INTO phase_writes (project_id, legacy_milestone_id, phase_code, author) VALUES ($1,$2,$3,$4)`,
        [projectId, current.ph.id, current.code, author]);
      console.log(`[fase] ${projectId}: fase ${current.code} op klaar gezet in Teamleader (${author || 'onbekend'})`);

      const derived = await syncEngine.syncByLegacyProjectId(legacyId);
      res.json({ ok: true, closedPhaseCode: current.code, currentPhaseCode: derived ? derived.currentPhaseCode : null, closed: derived ? derived.closed : null });
    } catch (err) {
      const status = err.status && err.status < 500 ? err.status : 502;
      console.error('[fase]', err.message);
      res.status(status).json({ error: status === 502 ? `Teamleader-fout: ${err.message}` : err.message });
    }
  });
  return router;
}

module.exports = buildPhaseAdvanceRouter;
