const express = require('express');
const cors = require('cors');
const { canSeeFinance } = require('../auth/roles');

/** /api/bestellingen — losse klantbestellingen (enkel kantoor: supervisor of beheerder). */
function buildLooseOrderRouter({ orders, allowedOrigins }) {
  const router = express.Router();
  const isAllowed = (origin) => !origin || allowedOrigins.includes(origin);
  router.use(cors({ origin: (origin, cb) => cb(null, isAllowed(origin)) }));
  router.use(express.json());
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!isAllowed(req.get('origin'))) return res.status(403).json({ error: 'Enkel vanuit de cockpit.' });
    if (!canSeeFinance(req.user)) return res.status(403).json({ error: 'Losse bestellingen zijn enkel voor kantoor (supervisor of beheerder).' });
    return next();
  });
  const wrap = (fn) => async (req, res) => {
    try { res.json(await fn(req)); } catch (err) {
      const status = err.status && err.status < 600 ? err.status : 502;
      if (status >= 500) console.error('[bestellingen]', err.message);
      res.status(status).json({ error: err.message });
    }
  };
  const who = (req) => (req.user && req.user.name) || (typeof (req.body || {}).author === 'string' ? req.body.author.trim().slice(0, 80) || null : null);

  router.get('/', wrap((req) => orders.list({ all: req.query.status === 'all' })));
  router.get('/aantallen', wrap(() => orders.counts()));
  router.get('/instellingen', wrap(() => orders.getSettings()));
  router.post('/instellingen', wrap((req) => orders.saveSettings(req.body || {})));
  router.get('/producten', wrap((req) => orders.products(req.query.q)));
  router.get('/producten/:id/prijs', wrap((req) => orders.productPrice(req.params.id)));
  router.get('/btw', wrap((req) => orders.vatSuggestion(String(req.query.type || ''), String(req.query.id || ''))));
  router.post('/', wrap((req) => orders.create(req.body || {}, who(req))));
  router.get('/:id', wrap((req) => orders.get(req.params.id)));
  router.get('/:id/uren', wrap((req) => orders.hours(req.params.id)));
  router.get('/:id/fiche', wrap((req) => orders.fiche(req.params.id)));
  router.post('/:id', wrap((req) => orders.update(req.params.id, req.body || {}, who(req))));
  router.post('/:id/factureren', wrap((req) => orders.invoice(req.params.id, who(req), { separate: !!(req.body || {}).separate })));
  router.post('/:id/gefactureerd', wrap((req) => orders.markInvoiced(req.params.id, who(req))));
  return router;
}

module.exports = buildLooseOrderRouter;
