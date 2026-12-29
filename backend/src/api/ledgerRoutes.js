const express = require('express');
const cors = require('cors');

/** /api/finance/facturatie — facturatieoverzicht per klant. Lezen: supervisor/beheerder; aanpassen: Isabel en Steven. */
module.exports = function buildLedgerRouter({ ledger, allowedOrigins }) {
  const router = express.Router();
  const isAllowed = (o) => !o || allowedOrigins.includes(o);
  router.use(cors({ origin: (o, cb) => cb(null, isAllowed(o)) }));
  router.use(express.json({ limit: '100kb' }));
  router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); return isAllowed(req.get('origin')) ? next() : res.status(403).json({ error: 'Enkel vanuit de cockpit.' }); });
  const wrap = (fn) => async (req, res) => { try { res.json(await fn(req)); } catch (err) { const s = err.status && err.status < 500 ? err.status : 502; if (s === 502) console.error('[facturatieoverzicht]', err.message); res.status(s).json({ error: err.message }); } };
  const query = (req) => ({ q: String(req.query.q || '').slice(0, 100), show: ['alles', 'nakijken'].includes(req.query.toon) ? req.query.toon : 'open', limit: req.query.max });
  router.get('/', wrap((req) => ledger.overview(query(req), req.user || null)));
  router.get('/excel', async (req, res) => {
    try {
      const b = await ledger.excel(query(req), req.user || null);
      res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').set('Content-Disposition', 'attachment; filename="Facturatieoverzicht.xlsx"').send(b);
    } catch (err) { res.status(502).json({ error: err.message }); }
  });
  router.get('/afgesloten', wrap(async (req) => ({ items: await ledger.closedUnbilled(), canEdit: await ledger.canEdit(req.user || null) })));
  router.get('/vergelijking', wrap((req) => ledger.compare(req.user || null)));
  router.post('/inlezen', express.raw({ type: ['application/octet-stream', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'], limit: '8mb' }), wrap((req) => ledger.importExcel(req.body, req.query.naam, req.user || null)));
  router.post('/vernieuwen', wrap(async () => { ledger.run({ force: true }).catch(() => {}); return { started: true }; }));
  router.post('/cel', wrap((req) => ledger.edit(req.body || {}, req.user || null)));
  router.post('/werk', wrap((req) => ledger.addItem(req.body || {}, req.user || null)));
  router.post('/regel', wrap((req) => ledger.addLine(req.body || {}, req.user || null)));
  router.post('/verwijderen', wrap((req) => ledger.remove(req.body || {}, req.user || null)));
  return router;
};
