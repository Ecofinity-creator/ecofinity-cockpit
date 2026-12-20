const express = require('express');
const cors = require('cors');

/** /api/mailings — mailingcampagnes (enkel supervisors en beheerders). */
function buildMailingRouter({ mailing, allowedOrigins = [] }) {
  const router = express.Router();
  // valt onder de /api/mail-uitzondering in server.js: eigen, strikte CORS (enkel vanuit de cockpit)
  const isAllowed = (origin) => !origin || allowedOrigins.includes(origin);
  router.use(cors({ origin: (origin, cb) => cb(null, isAllowed(origin)) }));
  router.use((req, res, next) => (isAllowed(req.get('origin')) ? next() : res.status(403).json({ error: 'Enkel vanuit de cockpit.' })));
  router.use(express.json({ limit: '1mb' }));
  router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  router.use((req, res, next) => {
    if (req.user && !['admin', 'supervisor'].includes(req.user.role)) return res.status(403).json({ error: 'Mailings zijn enkel voor supervisors en beheerders.' });
    return next();
  });
  const wrap = (fn) => async (req, res) => {
    try { res.json(await fn(req)); } catch (e) {
      const status = e.status && e.status < 600 ? e.status : 502;
      if (status >= 500) console.error('[mailing]', e.message);
      res.status(status).json({ error: e.message });
    }
  };
  const who = (req) => (req.user && req.user.name) || null;
  const id = (req) => { const n = parseInt(req.params.id, 10); if (!(n > 0)) throw Object.assign(new Error('Ongeldig ID.'), { status: 400 }); return n; };
  const ids = (req) => (Array.isArray(req.body && req.body.ids) ? req.body.ids : []).map(Number).filter((n) => n > 0).slice(0, 5000);

  router.get('/', wrap(() => mailing.list()));
  router.get('/config', wrap(async () => ({ config: await mailing.getConfig(), categories: require('../mailing/mailingService').CATEGORIES.map((c) => ({ key: c.key, label: c.label })) })));
  router.post('/config', wrap((req) => mailing.saveConfig(req.body || {})));
  router.get('/tags', wrap(() => mailing.listTags()));
  router.post('/audience', wrap((req) => mailing.audience((req.body || {}).tags)));
  router.get('/unsubscribes', wrap(async () => ({ unsubscribes: await mailing.unsubscribes() })));
  router.get('/proposals', wrap(() => mailing.proposals()));
  router.get('/autotag', wrap(() => mailing.autoTagLog()));
  router.post('/proposals/scan', wrap(() => mailing.startScan()));
  router.post('/proposals/apply', wrap((req) => mailing.applyProposals(ids(req), who(req))));
  router.post('/proposals/ignore', wrap((req) => mailing.ignoreProposals(ids(req), who(req))));
  router.post('/campaigns', wrap((req) => mailing.save(null, req.body || {}, who(req))));
  router.get('/campaigns/:id', wrap((req) => mailing.get(id(req))));
  router.post('/campaigns/:id', wrap((req) => mailing.save(id(req), req.body || {}, who(req))));
  router.post('/campaigns/:id/delete', wrap((req) => mailing.remove(id(req))));
  router.post('/campaigns/:id/duplicate', wrap((req) => mailing.duplicate(id(req), who(req))));
  router.post('/campaigns/:id/test', wrap((req) => mailing.sendTest(id(req), (req.body || {}).to)));
  router.post('/campaigns/:id/start', wrap((req) => {
    if (!(req.body && req.body.confirm === true)) throw Object.assign(new Error('Bevestiging ontbreekt.'), { status: 400 });
    return mailing.start(id(req), who(req), { expectedCount: req.body.expectedCount });
  }));
  router.post('/campaigns/:id/pause', wrap((req) => mailing.pause(id(req))));
  router.post('/campaigns/:id/resume', wrap((req) => mailing.resume(id(req))));
  router.post('/campaigns/:id/cancel', wrap((req) => mailing.cancel(id(req))));
  return router;
}

module.exports = buildMailingRouter;
