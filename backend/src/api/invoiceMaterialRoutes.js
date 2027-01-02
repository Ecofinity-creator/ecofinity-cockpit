const express = require('express');
const cors = require('cors');

/** /api/finance/materiaal — al gefactureerd materiaal per klant (enkel supervisor/beheerder, zie requireFinance). */
module.exports = function buildInvoiceMaterialRouter({ materials, allowedOrigins }) {
  const router = express.Router();
  const isAllowed = (o) => !o || allowedOrigins.includes(o);
  router.use(cors({ origin: (o, cb) => cb(null, isAllowed(o)) }));
  router.use(express.json({ limit: '20kb' }));
  router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); return isAllowed(req.get('origin')) ? next() : res.status(403).json({ error: 'Enkel vanuit de cockpit.' }); });
  const wrap = (fn) => async (req, res) => { try { res.json(await fn(req)); } catch (err) { const s = err.status && err.status < 500 ? err.status : 502; if (s === 502) console.error('[gefactureerd materiaal]', err.message); res.status(s).json({ error: err.message }); } };
  router.get('/', wrap((req) => materials.forCustomer(req.query.klant, req.user || null)));
  router.post('/soort', wrap((req) => materials.setKind(req.body || {}, (req.user && req.user.name) || null)));
  router.post('/samen', wrap((req) => materials.join(req.body || {}, req.user || null)));
  router.post('/los', wrap((req) => materials.leave(req.body || {}, req.user || null)));
  return router;
};
