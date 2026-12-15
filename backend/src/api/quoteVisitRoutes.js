const express = require('express');
const cors = require('cors');

/** /api/quote-visits — bezoeken uit de agenda voorstellen als offerte-opvolging. */
function buildQuoteVisitRouter({ visits, allowedOrigins }) {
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
      console.error('[offertes] bezoeken:', err.message);
      res.status(err.status && err.status < 500 ? err.status : 502).json({ error: err.message });
    }
  };
  const author = (req) => (req.body && req.body.author ? String(req.body.author).slice(0, 80) : null) || (req.user && req.user.name) || null;
  router.get('/', wrap((req) => visits.list({ viewer: req.user || null })));
  router.post('/:eventId/register', wrap((req) => visits.register(req.params.eventId, req.body || {}, author(req))));
  router.post('/:eventId/dismiss', wrap((req) => visits.dismiss(req.params.eventId, author(req))));
  return router;
}

module.exports = buildQuoteVisitRouter;
