const express = require('express');
const cors = require('cors');

/** /api/werk/regie — gepresteerde uren, verplaatsingen en materialen per project. */
module.exports = function buildRegieRouter({ regie, allowedOrigins }) {
  const router = express.Router();
  const isAllowed = (o) => !o || allowedOrigins.includes(o);
  router.use(cors({ origin: (o, cb) => cb(null, isAllowed(o)) }));
  router.use(express.json({ limit: '200kb' }));
  router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); return isAllowed(req.get('origin')) ? next() : res.status(403).json({ error: 'Enkel vanuit de cockpit.' }); });
  const wrap = (fn) => async (req, res) => { try { res.json(await fn(req)); } catch (err) { res.status(err.status && err.status < 500 ? err.status : 502).json({ error: err.message }); } };
  const name = (req) => (req.user && req.user.name) || null;
  router.get('/:projectId', wrap((req) => regie.get(req.params.projectId)));
  router.get('/:projectId/zonder-uren', wrap((req) => regie.missing(req.params.projectId)));
  router.post('/:projectId', wrap((req) => regie.save(req.params.projectId, req.body || {}, name(req))));
  router.post('/:projectId/factuur', wrap((req) => regie.invoice(req.params.projectId, name(req))));
  router.post('/:projectId/toewijzen', wrap((req) => regie.assign(req.params.projectId, (req.body || {}).entryId)));
  return router;
};
