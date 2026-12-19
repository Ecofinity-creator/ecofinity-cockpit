const express = require('express');
const cors = require('cors');
const { PLACEHOLDERS, DEFAULTS, REASONS, OUTCOMES, DESIRED } = require('../returns/returnService');
const code128 = require('../returns/code128');

/**
 * /api/retours — retours naar leveranciers. Enkel vanuit de cockpit (en de app op hetzelfde domein).
 * Ingeven en opvolgen: iedereen. Mailteksten en rappels instellen: supervisor/beheerder.
 * Bedragen van creditnota's (credit_amount) gaan niet naar gewone gebruikers (financeFilter op /api).
 */
function buildReturnRouter({ returns, allowedOrigins, qrcode = null }) {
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
      console.error('[retours]', err.message);
      res.status(status).json({ error: err.message });
    }
  };
  const who = (req) => (req.user && req.user.name) || (typeof (req.body || {}).author === 'string' ? req.body.author.trim().slice(0, 80) || null : null);
  const idOf = (req) => { const id = parseInt(req.params.id, 10); if (!(id > 0)) throw fail(400, 'Ongeldig ID.'); return id; };
  const manager = (req) => { if (req.user && !['admin', 'supervisor'].includes(req.user.role)) throw fail(403, 'Enkel voor supervisors en beheerders.'); };

  router.get('/config', wrap(async () => ({
    configured: returns.configured, config: await returns.getConfig(), placeholders: PLACEHOLDERS, defaults: DEFAULTS,
    reasons: REASONS, outcomes: OUTCOMES, desired: DESIRED,
  })));
  router.post('/config', wrap(async (req) => { manager(req); return { ok: true, config: await returns.saveConfig(req.body || {}) }; }));
  router.get('/suppliers', wrap(() => returns.listSuppliers()));

  router.get('/returns', wrap((req) => returns.list({ all: req.query.status === 'all', q: req.query.q })));
  router.post('/returns', wrap((req) => returns.create(req.body || {}, who(req))));
  router.get('/scan/:code', wrap((req) => returns.findByCode(req.params.code)));
  router.get('/returns/:id', wrap((req) => returns.get(idOf(req))));
  router.post('/returns/:id', wrap((req) => returns.update(idOf(req), req.body || {}, who(req))));
  router.post('/returns/:id/printed', wrap(async (req) => { await returns.logPrint(idOf(req), who(req)); return { ok: true }; }));
  router.get('/returns/:id/mail', wrap((req) => returns.preview(idOf(req), req.query.kind === 'reminder' ? 'reminder' : 'request')));
  router.post('/returns/:id/request', wrap((req) => returns.sendRequest(idOf(req), req.body || {}, who(req))));
  router.post('/returns/:id/remind', wrap((req) => returns.sendReminder(idOf(req), req.body || {}, who(req))));
  // Barcodes (Code 128) voor het etiket: onze referentie en, indien gekend, het retournummer van de leverancier.
  router.get('/returns/:id/codes', wrap(async (req) => {
    const r = await returns.get(idOf(req));
    const safe = (v) => { try { return code128.toSvg(v); } catch (e) { return null; } };
    return {
      ref: code128.toSvg(r.ref),
      rma: r.supplier_rma ? safe(r.supplier_rma) : null,
      qr: qrcode ? await qrcode.toString(r.ref, { type: 'svg', errorCorrectionLevel: 'M', margin: 1 }) : null,
    };
  }));
  return router;
}

module.exports = buildReturnRouter;
