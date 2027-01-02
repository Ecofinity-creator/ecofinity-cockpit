const express = require('express');
const cors = require('cors');

/** /api/finance/samenstellingen — samengestelde artikelen en productgroepen met opslag (enkel supervisor/beheerder, zie requireFinance). */
module.exports = function buildAssemblyRouter({ assemblies, allowedOrigins }) {
  const router = express.Router();
  const isAllowed = (o) => !o || allowedOrigins.includes(o);
  router.use(cors({ origin: (o, cb) => cb(null, isAllowed(o)) }));
  router.use(express.json({ limit: '100kb' }));
  router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); return isAllowed(req.get('origin')) ? next() : res.status(403).json({ error: 'Enkel vanuit de cockpit.' }); });
  const wrap = (fn) => async (req, res) => { try { res.json(await fn(req, (req.user && req.user.name) || null)); } catch (err) { const s = err.status && err.status < 500 ? err.status : 502; if (s === 502) console.error('[samenstellingen]', err.message); res.status(s).json({ error: err.message }); } };
  router.get('/', wrap(() => assemblies.overview()));
  router.get('/zoeken', wrap((req) => assemblies.search(req.query.q)));
  router.post('/', wrap((req, by) => assemblies.save(req.body || {}, by)));
  router.post('/weg', wrap((req, by) => assemblies.remove(req.body || {}, by)));
  router.post('/teamleader', wrap((req, by) => assemblies.push(req.body || {}, by)));
  router.post('/vernieuwen', wrap(async () => { await assemblies.refresh(); return assemblies.overview(); }));
  router.post('/artikel', wrap((req) => assemblies.addProduct(req.body || {})));
  router.post('/artikel/groep', wrap((req) => assemblies.setProduct(req.body || {})));
  router.post('/groep', wrap((req, by) => assemblies.saveGroup(req.body || {}, by)));
  router.post('/groep/weg', wrap((req) => assemblies.deleteGroup(req.body || {})));
  router.post('/uurtarief', wrap((req) => assemblies.saveSettings(req.body || {})));
  return router;
};
