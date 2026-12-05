const express = require('express');
const cors = require('cors');
const { PLACEHOLDERS, DEFAULTS } = require('../repairs/repairService');

/**
 * /api/herstel — herstellingen (defecte toestellen naar een hersteller). Enkel vanuit de cockpit.
 * Ingeven en opvolgen: iedereen. Herstellers en mailteksten beheren: supervisor/beheerder.
 */
function buildRepairRouter({ repairs, allowedOrigins, qrcode = null }) {
  const router = express.Router();
  const isAllowed = (origin) => !origin || allowedOrigins.includes(origin);
  router.use(cors({ origin: (origin, cb) => cb(null, isAllowed(origin)) }));
  router.use(express.json());
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!isAllowed(req.get('origin'))) return res.status(403).json({ error: 'Enkel vanuit de cockpit.' });
    return next();
  });
  const fail = (status, message) => Object.assign(new Error(message), { status });
  const wrap = (fn) => async (req, res) => {
    try { res.json(await fn(req)); } catch (err) {
      const status = err.status && err.status < 500 ? err.status : 502;
      console.error('[herstel]', err.message);
      res.status(status).json({ error: err.message });
    }
  };
  const who = (req) => (req.user && req.user.name) || (typeof (req.body || {}).author === 'string' ? req.body.author.trim().slice(0, 80) || null : null);
  const idOf = (req) => { const id = parseInt(req.params.id, 10); if (!(id > 0)) throw fail(400, 'Ongeldig ID.'); return id; };
  const manager = (req) => { if (req.user && !['admin', 'supervisor'].includes(req.user.role)) throw fail(403, 'Enkel voor supervisors en beheerders.'); };

  router.get('/config', wrap(async () => ({ configured: repairs.configured, config: await repairs.getConfig(), placeholders: PLACEHOLDERS, defaults: DEFAULTS })));
  router.post('/config', wrap(async (req) => { manager(req); return { ok: true, config: await repairs.saveConfig(req.body || {}) }; }));

  router.get('/repairers', wrap((req) => repairs.listRepairers(req.query.all === '1')));
  router.post('/repairers', wrap(async (req) => { manager(req); return repairs.saveRepairer(null, req.body || {}); }));
  router.post('/repairers/:id', wrap(async (req) => { manager(req); return repairs.saveRepairer(idOf(req), req.body || {}); }));

  router.get('/locations', wrap((req) => repairs.listLocations(req.query.all === '1')));
  router.post('/locations', wrap(async (req) => { manager(req); return repairs.saveLocation(null, req.body || {}); }));
  router.post('/locations/:id', wrap(async (req) => { manager(req); return repairs.saveLocation(idOf(req), req.body || {}); }));
  router.get('/repairs', wrap((req) => repairs.list({ all: req.query.status === 'all', q: req.query.q })));
  router.post('/repairs', wrap((req) => repairs.create(req.body || {}, who(req))));
  router.get('/repairs/:id', wrap((req) => repairs.get(idOf(req))));
  router.post('/repairs/:id', wrap((req) => repairs.update(idOf(req), req.body || {}, who(req))));
  router.post('/repairs/:id/printed', wrap(async (req) => { await repairs.logPrint(idOf(req), who(req)); return { ok: true }; }));
  router.get('/repairs/:id/mail', wrap((req) => repairs.preview(idOf(req), req.query.kind === 'reminder' ? 'reminder' : 'request')));
  router.post('/repairs/:id/request', wrap((req) => repairs.sendRequest(idOf(req), req.body || {}, who(req))));
  router.post('/repairs/:id/remind', wrap((req) => repairs.sendReminder(idOf(req), req.body || {}, who(req))));
  // QR met enkel onze referentie (HST-…), voor op het label
  if (qrcode) {
    router.get('/repairs/:id/qr', wrap(async (req) => {
      const r = await repairs.get(idOf(req));
      return { svg: await qrcode.toString(r.ref, { type: 'svg', errorCorrectionLevel: 'M', margin: 1 }) };
    }));
  }
  return router;
}

module.exports = buildRepairRouter;
