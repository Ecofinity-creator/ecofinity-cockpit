const express = require('express');
const cors = require('cors');

/** /api/finance/controle — "Alles gefactureerd?" (enkel supervisor/beheerder, zie requireFinance). */
module.exports = function buildBillingCheckRouter({ check, excludedUsers, allowedOrigins }) {
  const router = express.Router();
  const isAllowed = (o) => !o || allowedOrigins.includes(o);
  router.use(cors({ origin: (o, cb) => cb(null, isAllowed(o)) }));
  router.use(express.json({ limit: '50kb' }));
  router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); return isAllowed(req.get('origin')) ? next() : res.status(403).json({ error: 'Enkel vanuit de cockpit.' }); });
  const wrap = (fn) => async (req, res) => { try { res.json(await fn(req)); } catch (err) { const s = err.status && err.status < 500 ? err.status : 502; if (s === 502) console.error('[controle]', err.message); res.status(s).json({ error: err.message }); } };
  const name = (req) => (req.user && req.user.name) || null;
  router.get('/', wrap(async (req) => check.overview({ week: req.query.week ? String(req.query.week) : null, fresh: req.query.vers === '1', excluded: await excludedUsers() })));
  router.post('/project', wrap((req) => check.link(req.body || {}, name(req))));
  router.post('/regie', wrap((req) => check.regie(req.body || {}, name(req))));
  router.post('/reden', wrap((req) => check.exempt(req.body || {}, name(req))));
  router.post('/week', wrap(async (req) => check.closeWeek(req.body || {}, name(req), { excluded: await excludedUsers() })));
  return router;
};
