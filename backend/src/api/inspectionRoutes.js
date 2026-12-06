const express = require('express');
const cors = require('cors');

/** /api/werk/keuringen — keuringsdagen en status per project (cockpit, met login). */
function buildInspectionRouter({ inspections, allowedOrigins }) {
  const router = express.Router();
  const isAllowed = (origin) => !origin || allowedOrigins.includes(origin);
  router.use(cors({ origin: (origin, cb) => cb(null, isAllowed(origin)) }));
  router.use(express.json());
  router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); return isAllowed(req.get('origin')) ? next() : res.status(403).json({ error: 'Enkel vanuit de cockpit.' }); });
  const wrap = (fn) => async (req, res) => {
    try { res.json(await fn(req)); } catch (err) {
      const status = err.status && err.status < 600 ? err.status : 502;
      if (status >= 500) console.error('[keuringen]', err.message);
      res.status(status).json({ error: err.message });
    }
  };
  const manager = (req) => { if (req.user && !['admin', 'supervisor'].includes(req.user.role)) throw Object.assign(new Error('Enkel voor supervisors en beheerders.'), { status: 403 }); };
  const idOk = (v) => { if (!/^[A-Za-z0-9-]{1,64}$/.test(String(v || ''))) throw Object.assign(new Error('Ongeldig project-ID.'), { status: 400 }); return String(v); };

  router.get('/days', wrap(() => inspections.listDays()));
  router.post('/days', wrap((req) => { manager(req); return inspections.saveDay(req.body || {}); }));
  router.delete('/days/:day', wrap((req) => { manager(req); return inspections.deleteDay(req.params.day); }));
  router.get('/fields', wrap(() => inspections.fieldStatus()));
  router.post('/:projectId/status', wrap((req) => inspections.setStatus(idOk(req.params.projectId), req.body || {})));
  router.post('/:projectId/retry', wrap((req) => inspections.pushToTeamleader(idOk(req.params.projectId))));
  return router;
}

module.exports = buildInspectionRouter;
