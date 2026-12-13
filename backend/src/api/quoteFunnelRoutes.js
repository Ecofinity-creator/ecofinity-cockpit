const express = require('express');
const cors = require('cors');

/** /api/quote-funnel — offerte-mailreeks: instellingen, teksten, overzicht, stoppen. */
function buildQuoteFunnelRouter({ funnel, allowedOrigins }) {
  const router = express.Router();
  const isAllowed = (origin) => !origin || allowedOrigins.includes(origin);
  router.use(cors({ origin: (origin, cb) => cb(null, isAllowed(origin)) }));
  router.use((req, res, next) => (isAllowed(req.get('origin')) ? next() : res.status(403).json({ error: 'Enkel vanuit de cockpit.' })));
  router.use(express.json());
  router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  const wrap = (fn) => async (req, res) => {
    try { res.json(await fn(req)); } catch (e) {
      const status = e.status && e.status < 600 ? e.status : 502;
      if (status >= 500) console.error('[offertemails]', e.message);
      res.status(status).json({ error: e.message });
    }
  };
  const manager = (req) => { if (req.user && !['admin', 'supervisor'].includes(req.user.role)) throw Object.assign(new Error('Enkel voor supervisors en beheerders.'), { status: 403 }); };
  const idOk = (v) => { if (!/^[A-Za-z0-9-]{1,64}$/.test(String(v || ''))) throw Object.assign(new Error('Ongeldig deal-ID.'), { status: 400 }); return String(v); };
  const who = (req) => (req.user && req.user.name) || (req.body && typeof req.body.author === 'string' ? req.body.author.slice(0, 80) : null);

  router.get('/', wrap((req) => funnel.overview({ refreshField: req.query.refreshField === '1' })));
  router.post('/config', wrap((req) => { manager(req); return funnel.saveConfig(req.body || {}, who(req)); }));
  router.post('/templates', wrap((req) => { manager(req); return funnel.saveTemplate(req.body || {}); }));
  router.post('/templates/delete', wrap((req) => { manager(req); return funnel.deleteTemplate(req.body || {}); }));
  router.get('/preview', wrap((req) => { manager(req); return funnel.preview(); }));
  router.post('/prime', wrap((req) => { manager(req); return funnel.prime(); }));
  router.post('/run', wrap((req) => { manager(req); return funnel.runDue({ force: true }); }));
  router.post('/test', wrap((req) => { manager(req); return funnel.sendTest(req.body || {}); }));
  router.post('/stop/:dealId', wrap((req) => funnel.stopManually(idOk(req.params.dealId), who(req))));
  return router;
}

module.exports = buildQuoteFunnelRouter;
