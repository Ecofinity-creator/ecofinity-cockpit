const express = require('express');
const cors = require('cors');

/**
 * /api/werk/punten — openstaande punten (cockpit + app).
 *   GET  /overzicht              klanten met open punten (+ bezoeken vandaag/morgen)
 *   GET  /project/:projectId     punten van een project (+ open punten van dezelfde klant)
 *   GET  /klant/:key             alle punten van een klant
 *   POST /                       nieuw punt {projectId, text, material, clientId?, source?}
 *   POST /:id                    tekst/materiaal aanpassen
 *   POST /:id/afvinken           {outcome: opgelost | niet-opgelost | geschrapt | heropen, note}
 *   GET  /status                 laatste ronde (diagnose)
 */
function buildOpenPointsRouter({ openPoints, allowedOrigins }) {
  const router = express.Router();
  const isAllowed = (origin) => !origin || allowedOrigins.includes(origin);
  router.use(cors({ origin: (origin, cb) => cb(null, isAllowed(origin)) }));
  router.use(express.json({ limit: '100kb' }));
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!isAllowed(req.get('origin'))) return res.status(403).json({ error: 'Enkel vanuit de cockpit of de app.' });
    return next();
  });
  const wrap = (fn) => async (req, res) => {
    try { res.json(await fn(req)); } catch (err) {
      const status = err.status && err.status < 600 ? err.status : 502;
      if (status >= 500) console.error('[punten]', err.message);
      res.status(status).json({ error: err.message });
    }
  };
  const pid = (v) => { const s = String(v || ''); if (!/^[A-Za-z0-9-]{1,64}$/.test(s)) throw Object.assign(new Error('Ongeldig project.'), { status: 400 }); return s; };

  router.get('/overzicht', wrap(() => openPoints.overview()));
  router.get('/status', wrap(async () => ({ lastRun: openPoints.lastRun || null })));
  router.get('/project/:projectId', wrap((req) => openPoints.forProject(pid(req.params.projectId))));
  router.get('/klant/:key', wrap((req) => openPoints.forCustomer(String(req.params.key || '').slice(0, 200))));
  router.post('/', wrap((req) => openPoints.create(req.body || {}, req.user, (req.body || {}).source === 'app' ? 'app' : 'cockpit')));
  router.post('/:id/afvinken', wrap((req) => openPoints.resolve(req.params.id, req.body || {}, req.user)));
  router.post('/:id', wrap((req) => openPoints.update(req.params.id, req.body || {}, req.user)));
  return router;
}

module.exports = buildOpenPointsRouter;
