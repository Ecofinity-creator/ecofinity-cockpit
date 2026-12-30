const express = require('express');
const cors = require('cors');

/** /api/wacht-op-antwoord — persoonlijke mails: enkel de eigenaar van de mailbox en beheerders. */
module.exports = function buildAwaitReplyRouter({ service, allowedOrigins }) {
  const router = express.Router();
  const isAllowed = (o) => !o || allowedOrigins.includes(o);
  router.use(cors({ origin: (o, cb) => cb(null, isAllowed(o)) }));
  router.use(express.json({ limit: '50kb' }));
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!isAllowed(req.get('origin'))) return res.status(403).json({ error: 'Enkel vanuit de cockpit.' });
    const u = req.user; if (u && u.role !== 'admin' && String(u.email || '').toLowerCase() !== service.mailbox) return res.status(403).json({ error: 'Dit overzicht is persoonlijk.' });
    return next();
  });
  const wrap = (fn) => async (req, res) => { try { res.json(await fn(req)); } catch (err) { const s = err.status && err.status < 500 ? err.status : 502; if (s === 502) console.error('[wacht op antwoord]', err.message); res.status(s).json({ error: err.message }); } };
  router.get('/', wrap(() => service.list()));
  router.get('/verzonden', wrap((req) => service.recent({ days: req.query.dagen })));
  router.get('/deals', wrap(async (req) => ({ items: await service.searchDeals(String(req.query.q || '').slice(0, 80)) })));
  router.get('/:id/ontvangen', wrap((req) => service.received(req.params.id)));
  router.post('/', wrap((req) => service.add(req.body || {})));
  router.post('/instellingen', wrap(async (req) => ({ settings: await service.saveSettings(req.body || {}) })));
  router.post('/controleren', wrap(() => service.checkNow()));
  router.post('/test', wrap(() => service.test()));
  router.post('/:id', wrap((req) => service.act(req.params.id, req.body || {}, (req.user && req.user.name) || null)));
  return router;
};
