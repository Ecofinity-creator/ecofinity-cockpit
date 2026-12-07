const express = require('express');
const cors = require('cors');

/**
 * /api/agenda — weekrooster (Planning). Lezen en schrijven enkel vanaf de cockpit-origin,
 * zelfde regel als /api/werk. Schrijven gaat (voorlopig) rechtstreeks naar de Teamleader-agenda.
 */
function buildAgendaRouter({ agenda, allowedOrigins }) {
  const router = express.Router();
  const isAllowed = (origin) => !origin || allowedOrigins.includes(origin);
  router.use(cors({ origin: (origin, cb) => cb(null, isAllowed(origin)) }));
  router.use(express.json());
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!isAllowed(req.get('origin'))) return res.status(403).json({ error: 'Enkel vanuit de cockpit.' });
    return next();
  });
  const author = (req) => (req.user && req.user.name) || (req.body && req.body.author ? String(req.body.author).slice(0, 80) : null);
  const wrap = (fn) => async (req, res) => {
    try { res.json(await fn(req)); } catch (err) {
      const status = err.status && err.status < 500 ? err.status : 502;
      console.error('[agenda]', err.message);
      res.status(status).json({ error: err.message });
    }
  };

  router.get('/', wrap((req) => agenda.week(req.query.from, req.query.to, { fresh: req.query.fresh === '1' })));
  router.post('/events', wrap((req) => agenda.create(req.body || {}, author(req))));
  router.put('/events/:id', wrap((req) => agenda.update(req.params.id, req.body || {}, author(req))));
  router.get('/members', wrap(async () => ({ members: await agenda.members({ all: true }) })));
  router.post('/members', wrap((req) => agenda.addMember(req.body || {}, author(req))));
  router.put('/members/:id', wrap((req) => agenda.updateMember(req.params.id, req.body || {})));
  router.post('/events/:id/cancel', wrap((req) => agenda.cancel(req.params.id, author(req))));
  return router;
}

module.exports = buildAgendaRouter;
