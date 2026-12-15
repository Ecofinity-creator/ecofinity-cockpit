const express = require('express');
const cors = require('cors');

/** /api/materiaalfiche — A5-fiche voor geleverd materiaal (cockpit + app). */
function buildMaterialFicheRouter({ fiches, allowedOrigins }) {
  const router = express.Router();
  const isAllowed = (origin) => !origin || allowedOrigins.includes(origin);
  router.use(cors({ origin: (origin, cb) => cb(null, isAllowed(origin)) }));
  router.use(express.json());
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!isAllowed(req.get('origin'))) return res.status(403).json({ error: 'Enkel vanuit de cockpit.' });
    return next();
  });
  const wrap = (fn) => async (req, res) => {
    try { res.json(await fn(req)); } catch (err) {
      const status = err.status && err.status < 500 ? err.status : 502;
      if (status >= 500) console.error('[materiaalfiche]', err.message);
      res.status(status).json({ error: err.message });
    }
  };
  const who = (req) => (req.user && req.user.name) || (req.body && typeof req.body.author === 'string' ? req.body.author.slice(0, 80) : null);
  router.get('/:projectId', wrap((req) => fiches.get(req.params.projectId, { appBase: req.query.app || null, lines: req.query.lines === '1', docs: req.query.docs === '1' })));
  router.get('/:projectId/docs/:itemId', wrap((req) => fiches.werfDocUrl(req.params.projectId, req.params.itemId)));
  router.post('/:projectId/printed', wrap((req) => fiches.logPrint(req.params.projectId, who(req))));
  return router;
}

module.exports = buildMaterialFicheRouter;
