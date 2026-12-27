const express = require('express');
const cors = require('cors');

/** /api/premies — attesten Mijn VerbouwPremie (enkel supervisor en beheerder: er staan bedragen op). */
module.exports = function buildPremiumRouter({ premiums, allowedOrigins }) {
  const router = express.Router();
  const isAllowed = (origin) => !origin || allowedOrigins.includes(origin);
  router.use(cors({ origin: (origin, cb) => cb(null, isAllowed(origin)) }));
  router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); return isAllowed(req.get('origin')) ? next() : res.status(403).json({ error: 'Enkel vanuit de cockpit.' }); });
  const json = express.json({ limit: '1mb' });
  const run = (fn) => async (req, res) => {
    try { await fn(req, res); } catch (err) {
      const status = err.status && err.status < 600 ? err.status : 502;
      if (status >= 500) console.error('[premie]', err.message);
      res.status(status).json({ error: err.message });
    }
  };
  const wrap = (fn) => run(async (req, res) => { res.json(await fn(req)); });
  const file = (res, type, buf) => { res.set('Content-Type', type); res.set('X-Content-Type-Options', 'nosniff'); res.send(buf); };
  const pid = (v) => { if (!/^[A-Za-z0-9-]{1,64}$/.test(String(v || ''))) throw Object.assign(new Error('Ongeldig project-ID.'), { status: 400 }); return String(v); };
  const nid = (v) => { if (!/^\d{1,9}$/.test(String(v))) throw Object.assign(new Error('Ongeldig toestel.'), { status: 400 }); return Number(v); };
  const who = (req) => (req.user && req.user.name) || null;

  router.get('/', wrap((req) => premiums.list(req.user)));
  router.get('/zoek', wrap((req) => premiums.search(req.query.q)));
  router.post('/ondertekenaar', json, wrap((req) => premiums.saveSigner(req.user, req.body || {})));
  router.post('/toestellen', json, wrap((req) => premiums.saveDevice(null, req.body || {}, who(req))));
  router.post('/toestellen/:id', json, wrap((req) => premiums.saveDevice(nid(req.params.id), req.body || {}, who(req))));
  router.delete('/toestellen/:id', wrap((req) => premiums.deleteDevice(nid(req.params.id))));
  router.post('/toestellen/:id/label', express.raw({ type: () => true, limit: '4mb' }), wrap((req) => premiums.saveLabel(nid(req.params.id), req.body, req.query.naam)));
  router.get('/toestellen/:id/label', run(async (req, res) => { const l = await premiums.labelFile(nid(req.params.id)); file(res, l.type, l.buffer); }));
  router.get('/:projectId', wrap((req) => premiums.detail(pid(req.params.projectId))));
  router.post('/:projectId', json, wrap((req) => premiums.save(pid(req.params.projectId), req.body || {})));
  router.post('/:projectId/open', wrap((req) => premiums.open(pid(req.params.projectId))));
  router.post('/:projectId/status', json, wrap((req) => premiums.setState(pid(req.params.projectId), String((req.body || {}).state || ''))));
  router.post('/:projectId/geen-premie', json, wrap((req) => premiums.exempt(pid(req.params.projectId), String((req.body || {}).reason || ''), who(req))));
  router.delete('/:projectId/geen-premie', wrap((req) => premiums.unexempt(pid(req.params.projectId))));
  router.get('/:projectId/voorbeeld', run(async (req, res) => file(res, 'application/pdf', await premiums.preview(pid(req.params.projectId)))));
  router.post('/:projectId/teken', wrap((req) => premiums.sign(pid(req.params.projectId), req.user)));
  router.get('/:projectId/attest', run(async (req, res) => file(res, 'application/pdf', await premiums.pdf(pid(req.params.projectId)))));
  return router;
};
