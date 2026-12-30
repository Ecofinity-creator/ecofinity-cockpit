const express = require('express');
const cors = require('cors');

/** /api/finance/regie-week — regiewerken van de week in één keer factureren (enkel supervisor/beheerder, zie requireFinance). */
module.exports = function buildRegieWeekRouter({ week, allowedOrigins }) {
  const router = express.Router();
  const isAllowed = (o) => !o || allowedOrigins.includes(o);
  router.use(cors({ origin: (o, cb) => cb(null, isAllowed(o)) }));
  router.use(express.json({ limit: '50kb' }));
  router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); return isAllowed(req.get('origin')) ? next() : res.status(403).json({ error: 'Enkel vanuit de cockpit.' }); });
  const wrap = (fn) => async (req, res) => { try { res.json(await fn(req)); } catch (err) { const s = err.status && err.status < 500 ? err.status : 502; if (s === 502) console.error('[regie per week]', err.message); res.status(s).json({ error: err.message }); } };
  const until = (v) => (v ? String(v) : null);
  router.get('/', wrap((req) => week.list({ until: until(req.query.tot) })));
  router.get('/detail', wrap((req) => week.detail({ key: req.query.key, until: until(req.query.tot) })));
  router.post('/dag', wrap((req) => week.day(req.body || {}, (req.user && req.user.name) || null)));
  router.post('/factuur', wrap((req) => week.invoice(req.body || {}, (req.user && req.user.name) || null)));
  return router;
};
