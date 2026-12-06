const express = require('express');
const cors = require('cors');

/** /api/werk/leverrappels — rappels naar leveranciers bij een verstreken leverdatum. */
function buildSupplierReminderRouter({ reminders, allowedOrigins }) {
  const router = express.Router();
  const isAllowed = (origin) => !origin || allowedOrigins.includes(origin);
  router.use(cors({ origin: (origin, cb) => cb(null, isAllowed(origin)) }));
  router.use((req, res, next) => (isAllowed(req.get('origin')) ? next() : res.status(403).json({ error: 'Enkel vanuit de cockpit.' })));
  router.use(express.json());
  router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  const wrap = (fn) => async (req, res) => {
    try { res.json(await fn(req)); } catch (e) {
      const status = e.status && e.status < 600 ? e.status : 502;
      if (status >= 500) console.error('[leverrappels]', e.message);
      res.status(status).json({ error: e.message });
    }
  };
  const manager = (req) => { if (req.user && !['admin', 'supervisor'].includes(req.user.role)) throw Object.assign(new Error('Enkel voor supervisors en beheerders.'), { status: 403 }); };
  const idOk = (v) => { if (!/^[A-Za-z0-9-]{1,64}$/.test(String(v || ''))) throw Object.assign(new Error('Ongeldig project-ID.'), { status: 400 }); return String(v); };
  const who = (req) => (req.user && req.user.name) || null;

  router.get('/', wrap(() => reminders.overview()));
  router.post('/config', wrap((req) => { manager(req); return reminders.saveConfig(req.body || {}); }));
  router.post('/run', wrap((req) => { manager(req); return reminders.runDue({ force: true }); }));
  router.get('/preview/:projectId', wrap((req) => reminders.preview(idOk(req.params.projectId))));
  router.post('/send/:projectId', wrap((req) => reminders.sendNow(idOk(req.params.projectId), { ...(req.body || {}), author: who(req) })));
  return router;
}

module.exports = buildSupplierReminderRouter;
