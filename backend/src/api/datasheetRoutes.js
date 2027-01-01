const express = require('express');
const cors = require('cors');

/** /api/datasheets — datasheets uit Handleidingen automatisch in de klantdossiers (enkel supervisors/beheerders). */
function buildDatasheetRouter({ datasheets, allowedOrigins }) {
  const router = express.Router();
  const isAllowed = (origin) => !origin || allowedOrigins.includes(origin);
  router.use(cors({ origin: (origin, cb) => cb(null, isAllowed(origin)) }));
  router.use(express.json({ limit: '50kb' }));
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!isAllowed(req.get('origin'))) return res.status(403).json({ error: 'Enkel vanuit de cockpit.' });
    if (req.user && !['admin', 'supervisor'].includes(req.user.role)) return res.status(403).json({ error: 'Enkel voor supervisors en beheerders.' });
    return next();
  });
  const wrap = (fn) => async (req, res) => {
    try { res.json(await fn(req)); } catch (err) {
      const status = err.status && err.status < 500 ? err.status : 502;
      if (status >= 500) console.error('[datasheets]', err.message);
      res.status(status).json({ error: err.message });
    }
  };
  router.get('/', wrap(() => datasheets.overview()));
  router.post('/fill', wrap(() => datasheets.fill(20)));
  router.post('/fetch', wrap(() => datasheets.fetchMissing()));
  router.post('/organize', wrap(() => datasheets.organize()));
  router.post('/terms', wrap((req) => datasheets.setTerms((req.body || {}).fileId, (req.body || {}).terms, req.user && req.user.name)));
  router.post('/auto', wrap((req) => datasheets.setAuto((req.body || {}).on === true)));
  router.post('/run', wrap((req) => { if ((req.body || {}).confirm !== true) throw Object.assign(new Error('Bevestiging ontbreekt.'), { status: 400 }); return datasheets.run({ projectId: req.body.projectId ? String(req.body.projectId) : null }); }));
  return router;
}
module.exports = buildDatasheetRouter;
