const express = require('express');
const cors = require('cors');

/** /api/leveringsmails — leveringsmails van leveranciers: lijst, koppelen, negeren, leverancier toevoegen. */
function buildDeliveryMailRouter({ deliveries, allowedOrigins }) {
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
      if (status >= 500) console.error('[levering]', err.message);
      res.status(status).json({ error: err.message });
    }
  };
  const who = (req) => (req.user && req.user.name) || (req.body && typeof req.body.author === 'string' ? req.body.author.slice(0, 80) : null);
  router.get('/', wrap((req) => deliveries.list({ all: req.query.all === '1' })));
  router.post('/nakijken', wrap((req) => deliveries.rescan({ days: (req.body || {}).days })));
  router.post('/:id/link', wrap((req) => deliveries.link(req.params.id, { projectId: (req.body || {}).projectId, deliveryDate: (req.body || {}).deliveryDate, user: who(req) })));
  router.post('/:id/unlink', wrap((req) => deliveries.unlink(req.params.id, who(req))));
  router.post('/:id/ignore', wrap((req) => deliveries.ignore(req.params.id)));
  router.post('/:id/supplier', wrap((req) => deliveries.addSupplier(req.params.id, req.body || {}, who(req))));
  router.get('/:id/attachments/:attId', async (req, res) => {
    try {
      const a = await deliveries.attachment(req.params.id, String(req.params.attId));
      res.set('Content-Type', /pdf/i.test(a.contentType) ? 'application/pdf' : 'application/octet-stream');
      res.set('Content-Disposition', `inline; filename="${String(a.name).replace(/[^\w .-]+/g, '_')}"`);
      res.send(a.buffer);
    } catch (err) { res.status(err.status && err.status < 500 ? err.status : 502).json({ error: err.message }); }
  });
  return router;
}

module.exports = buildDeliveryMailRouter;
