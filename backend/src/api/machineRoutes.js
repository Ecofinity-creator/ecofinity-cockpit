const express = require('express');
const cors = require('cors');

/** /api/machines — eigen machines en hun vaste plaats. Bekijken: iedereen. Aanpassen: supervisors en beheerders. */
function buildMachineRouter({ machines, allowedOrigins, qrcode }) {
  const router = express.Router();
  const isAllowed = (origin) => !origin || allowedOrigins.includes(origin);
  router.use(cors({ origin: (origin, cb) => cb(null, isAllowed(origin)) }));
  router.use(express.json({ limit: '500kb' }));
  router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); return isAllowed(req.get('origin')) ? next() : res.status(403).json({ error: 'Enkel vanuit de cockpit.' }); });
  const fail = (status, message) => Object.assign(new Error(message), { status });
  const wrap = (fn) => async (req, res) => {
    try { res.json(await fn(req)); } catch (err) {
      const status = err.status && err.status < 500 ? err.status : 502; if (status >= 500) console.error('[machines]', err.message);
      res.status(status).json({ error: err.message });
    }
  };
  const idOf = (req) => { const id = parseInt(req.params.id, 10); if (!(id > 0)) throw fail(400, 'Ongeldig ID.'); return id; };
  const manager = (req) => { if (req.user && !['admin', 'supervisor'].includes(req.user.role)) throw fail(403, 'Enkel voor supervisors en beheerders.'); };
  const who = (req) => (req.user && req.user.name) || null;
  router.get('/', wrap(() => machines.list()));
  router.get('/for/:itemId', wrap((req) => { if (!/^[A-Za-z0-9!_-]{5,100}$/.test(req.params.itemId)) throw fail(400, 'Ongeldig document.'); return machines.forItem(req.params.itemId); }));
  // QR-codes voor stickers: <cockpit-URL>#machine=<id>. Aanmelden blijft nodig.
  router.get('/qr', wrap(async (req) => {
    let base; try { base = new URL(String(req.query.base || '')); } catch (e) { throw fail(400, 'Ongeldige cockpit-URL.'); }
    if (!allowedOrigins.includes(base.origin)) throw fail(400, 'Deze URL hoort niet bij de cockpit.');
    const ids = [...new Set(String(req.query.ids || '').split(',').map(Number))].filter((n) => Number.isInteger(n) && n > 0).slice(0, 200); const out = {};
    for (const id of ids) out[id] = await qrcode.toString(`${base.origin}${base.pathname}#machine=${id}`, { type: 'svg', errorCorrectionLevel: 'M', margin: 1 }); // eslint-disable-line no-await-in-loop
    return out;
  }));
  router.post('/import', wrap((req) => { manager(req); return machines.importList((req.body || {}).locations, who(req)); }));
  router.get('/:id', wrap((req) => machines.get(idOf(req))));
  router.post('/', wrap((req) => { manager(req); return machines.save(null, req.body, who(req)); }));
  router.post('/:id/delete', wrap((req) => { manager(req); return machines.remove(idOf(req)); }));
  router.post('/:id', wrap((req) => { manager(req); return machines.save(idOf(req), req.body, who(req)); }));
  return router;
}
module.exports = buildMachineRouter;
