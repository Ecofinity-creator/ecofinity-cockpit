const express = require('express');
const cors = require('cors');

/** /api/bestel — verbruiksmateriaal bijbestellen (app + cockpit). Enkel vanuit de cockpit/app. */
function buildReorderRouter({ reorders, allowedOrigins }) {
  const router = express.Router();
  const isAllowed = (origin) => !origin || allowedOrigins.includes(origin);
  router.use(cors({ origin: (origin, cb) => cb(null, isAllowed(origin)) }));
  router.use(express.json());
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!isAllowed(req.get('origin'))) return res.status(403).json({ error: 'Enkel vanuit de cockpit of de app.' });
    return next();
  });
  const wrap = (fn) => async (req, res) => {
    try { res.json(await fn(req)); } catch (err) {
      const status = err.status && err.status < 500 ? err.status : 502;
      if (status >= 500) console.error('[bestel]', err.message);
      res.status(status).json({ error: err.message });
    }
  };
  const who = (req) => (req.user && req.user.name) || (typeof (req.body || {}).author === 'string' ? req.body.author.trim().slice(0, 80) || null : null);

  router.get('/boekhouding', wrap(() => reorders.knownFromBooks()));
  router.get('/counts', wrap(() => reorders.counts()));
  router.get('/requests', wrap((req) => reorders.list({ all: req.query.status === 'all', q: req.query.q })));
  router.post('/requests', wrap((req) => reorders.create(req.body || {}, who(req))));
  router.post('/requests/ordered', wrap((req) => reorders.orderMany((req.body || {}).ids, (req.body || {}).orderRef, who(req), (req.body || {}).expectedDate)));
  router.get('/requests/:id', wrap((req) => reorders.get(req.params.id)));
  router.post('/requests/:id', wrap((req) => reorders.update(req.params.id, req.body || {}, who(req))));
  router.post('/requests/:id/ref', wrap((req) => reorders.setRef(req.params.id, (req.body || {}).ref, who(req))));
  router.post('/requests/:id/to-materials', wrap((req) => reorders.addToMaterials(req.params.id, req.body || {}, who(req))));
  return router;
}

module.exports = buildReorderRouter;
