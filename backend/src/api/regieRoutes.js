const express = require('express');
const cors = require('cors');
const { getTariffs, saveTariffs } = require('../regie/tariffs');
const { canSeeFinance } = require('../auth/roles');

/** /api/werk/regie — gepresteerde uren, verplaatsingen en materialen per project. */
module.exports = function buildRegieRouter({ regie, allowedOrigins }) {
  const router = express.Router();
  const isAllowed = (o) => !o || allowedOrigins.includes(o);
  router.use(cors({ origin: (o, cb) => cb(null, isAllowed(o)) }));
  router.use(express.json({ limit: '200kb' }));
  router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); return isAllowed(req.get('origin')) ? next() : res.status(403).json({ error: 'Enkel vanuit de cockpit.' }); });
  const wrap = (fn) => async (req, res) => { try { res.json(await fn(req)); } catch (err) { res.status(err.status && err.status < 500 ? err.status : 502).json({ error: err.message }); } };
  const name = (req) => (req.user && req.user.name) || null;
  // tarieven (Instellingen) en die van één regieproject, voor de afspraak in de Planning
  router.get('/tarieven', wrap(async (req) => ({ standard: await getTariffs(regie.pool), project: req.query.deal ? await regie.tariffsFor(String(req.query.deal)) : null })));
  router.post('/tarieven', wrap(async (req) => {
    if (!canSeeFinance(req.user)) throw Object.assign(new Error('Enkel kantoor kan de tarieven wijzigen.'), { status: 403 });
    const t = await saveTariffs(regie.pool, req.body || {});
    if (regie.looseOrders) await regie.looseOrders.saveSettings({ hourlyRate: t.rate }).catch((e) => console.warn('[tarieven] losse bestellingen:', e.message)); // zelfde uurtarief
    return { standard: t };
  }));
  router.get('/:projectId', wrap((req) => regie.get(req.params.projectId)));
  router.get('/:projectId/zonder-uren', wrap((req) => regie.missing(req.params.projectId)));
  router.post('/:projectId', wrap((req) => regie.save(req.params.projectId, req.body || {}, name(req))));
  router.post('/:projectId/factuur', wrap((req) => regie.invoice(req.params.projectId, name(req))));
  router.post('/:projectId/verplaatsen', wrap((req) => regie.move(req.params.projectId, req.body || {}, name(req))));
  router.post('/:projectId/toewijzen', wrap((req) => regie.assign(req.params.projectId, (req.body || {}).entryId)));
  return router;
};
