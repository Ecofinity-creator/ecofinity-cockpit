const express = require('express');
const cors = require('cors');

/** /api/invoice-holds — facturatie uitstellen per project, openstaande schijven, factuur alsnog maken. */
function buildInvoiceHoldRouter({ holds, allowedOrigins }) {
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
      console.error('[facturatie]', err.message);
      res.status(err.status && err.status < 500 ? err.status : 502).json({ error: err.message });
    }
  };
  const user = (req) => req.user || (req.body && req.body.author ? { name: String(req.body.author).slice(0, 80) } : null);
  router.post('/:projectId', wrap((req) => holds.set([req.params.projectId, ...((req.body && req.body.alsoProjectIds) || [])], req.body || {}, user(req))));
  router.post('/:projectId/clear', wrap((req) => holds.clear(req.params.projectId, user(req))));
  router.get('/:projectId/pending', wrap((req) => holds.pendingWithAddress(req.params.projectId)));
  router.post('/:projectId/delivery-address', wrap((req) => holds.saveAddress(req.params.projectId, (req.body || {}).deliveryAddress, user(req))));
  router.post('/:projectId/invoice', wrap((req) => holds.createNow(req.params.projectId, String((req.body || {}).phaseCode || ''), user(req), (req.body || {}).deliveryAddress || null, (req.body || {}).include || [], (req.body || {}).deliveryDate || null)));
  return router;
}

module.exports = buildInvoiceHoldRouter;
