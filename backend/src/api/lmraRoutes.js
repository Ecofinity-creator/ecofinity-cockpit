const express = require('express');
const cors = require('cors');

/**
 * /api/werk/lmra — werfrisicoanalyse (app + cockpit).
 *   GET  /checklist            actuele vragenlijst
 *   POST /checklist            vragenlijst bewaren (supervisor/beheerder)
 *   GET  /projects?q=          projecten om te kiezen (vandaag ingepland, of zoeken)
 *   GET  /event/:eventId       werf vanuit een afspraak in de Planning (ook zonder project)
 *   POST /                     analyse indienen (met foto's en handtekeningen, max. ~12 MB)
 *   GET  /?projectId=          lijst
 *   GET  /:id                  één analyse
 *   POST /:id/retry            PDF/Teamleader opnieuw proberen
 */
function buildLmraRouter({ lmra, allowedOrigins }) {
  const router = express.Router();
  const isAllowed = (origin) => !origin || allowedOrigins.includes(origin);
  router.use(cors({ origin: (origin, cb) => cb(null, isAllowed(origin)) }));
  router.use(express.json({ limit: '14mb' }));
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!isAllowed(req.get('origin'))) return res.status(403).json({ error: 'Enkel vanuit de cockpit of de app.' });
    return next();
  });
  const fail = (status, message) => Object.assign(new Error(message), { status });
  const wrap = (fn) => async (req, res) => {
    try { res.json(await fn(req)); } catch (err) {
      const status = err.status && err.status < 600 ? err.status : 502;
      if (status >= 500) console.error('[lmra]', err.message);
      res.status(status).json({ error: err.message });
    }
  };
  const manager = (req) => { if (req.user && !['admin', 'supervisor'].includes(req.user.role)) throw fail(403, 'Enkel voor supervisors en beheerders.'); };
  const idOf = (v) => { const n = parseInt(v, 10); if (!(n > 0)) throw fail(400, 'Ongeldig ID.'); return n; };

  router.get('/checklist', wrap(() => lmra.getChecklist()));
  router.post('/checklist', wrap((req) => { manager(req); return lmra.saveChecklist({ ...(req.body || {}), author: req.user && req.user.name }); }));
  router.get('/projects', wrap((req) => lmra.projects({ search: req.query.q, user: req.user })));
  router.get('/event/:eventId', wrap((req) => lmra.forEvent(req.params.eventId, req.user)));
  router.get('/', wrap((req) => lmra.list({ projectId: req.query.projectId ? String(req.query.projectId).slice(0, 64) : null, limit: req.query.limit, today: req.query.today === '1' })));
  router.post('/', wrap(async (req) => {
    const r = await lmra.create(req.body || {}, req.user);
    const a = r.assessment;
    return { id: a.id, result: a.result, duplicate: r.duplicate, performedAt: a.performed_at };
  }));
  router.get('/:id', wrap((req) => lmra.get(idOf(req.params.id))));
  router.post('/:id/retry', wrap((req) => { manager(req); return lmra.finish(idOf(req.params.id), { user: req.user }); }));
  // te groot -> nette melding
  router.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    res.status(err.type === 'entity.too.large' ? 413 : 400).json({ error: err.type === 'entity.too.large' ? "Te veel of te grote foto's." : err.message });
  });
  return router;
}

module.exports = buildLmraRouter;
