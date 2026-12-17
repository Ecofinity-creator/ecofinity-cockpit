const express = require('express');
const cors = require('cors');
const { canSeeFinance } = require('../auth/roles');

/**
 * /api/voorraad — voorraadaankopen, toewijzen aan projecten, telling.
 * Lezen: iedereen (prijzen worden voor een gewone gebruiker weggefilterd door financeFilter).
 * Wijzigen: supervisor of beheerder.
 */
function buildStockRouter({ stock, allowedOrigins }) {
  const router = express.Router();
  const isAllowed = (origin) => !origin || allowedOrigins.includes(origin);
  router.use(cors({ origin: (origin, cb) => cb(null, isAllowed(origin)) }));
  router.use(express.json());
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!isAllowed(req.get('origin'))) return res.status(403).json({ error: 'Enkel vanuit de cockpit.' });
    if (req.method === 'POST' && !canSeeFinance(req.user)) return res.status(403).json({ error: 'Enkel een supervisor of beheerder kan de voorraad wijzigen.' });
    return next();
  });
  const wrap = (fn) => async (req, res) => {
    try { res.json(await fn(req)); } catch (err) {
      const status = err.status && err.status < 500 ? err.status : 502;
      if (status >= 500) console.error('[voorraad]', err.message);
      res.status(status).json({ error: err.message });
    }
  };
  const who = (req) => (req.user && req.user.name) || (typeof (req.body || {}).author === 'string' ? req.body.author.trim().slice(0, 80) || null : null);

  router.get('/', wrap(() => stock.overview()));
  router.get('/waarde', wrap((req) => {
    if (!canSeeFinance(req.user)) throw Object.assign(new Error('Geen toegang tot financiële gegevens.'), { status: 403 });
    return stock.valuation();
  }));
  router.post('/aankopen', wrap((req) => stock.createPurchase(req.body || {}, who(req))));
  router.post('/aankopen/:id', wrap((req) => stock.updatePurchase(req.params.id, req.body || {}, who(req))));
  router.get('/artikel/:id/historiek', wrap((req) => stock.history(req.params.id)));
  router.post('/artikel/:id/telling', wrap((req) => stock.count(req.params.id, req.body || {}, who(req))));
  router.post('/artikel/:id/herkenning', wrap((req) => stock.setMatch(req.params.id, req.body || {})));
  router.get('/project/:projectId', wrap((req) => stock.forProject(req.params.projectId)));
  router.post('/project/:projectId/toewijzen', wrap((req) => stock.allocate(req.params.projectId, req.body || {}, who(req))));
  router.post('/project/:projectId/vrijgeven', wrap((req) => stock.unallocate(req.params.projectId, req.body || {})));
  return router;
}

module.exports = buildStockRouter;
