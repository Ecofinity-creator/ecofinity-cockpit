const express = require('express');
const cors = require('cors');
const { parseCsv, customerFolders } = require('../documents/nasMigration');

/** /api/nas — verhuis van de NAS-projectmappen naar de dossiers in SharePoint (enkel supervisors/beheerders). */
function buildNasRouter({ nas, names, allowedOrigins }) {
  const router = express.Router();
  const isAllowed = (origin) => !origin || allowedOrigins.includes(origin);
  router.use(cors({ origin: (origin, cb) => cb(null, isAllowed(origin)) }));
  router.use(express.json({ limit: '12mb' }));
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!isAllowed(req.get('origin'))) return res.status(403).json({ error: 'Enkel vanuit de cockpit.' });
    if (req.user && !['admin', 'supervisor'].includes(req.user.role)) return res.status(403).json({ error: 'Enkel voor supervisors en beheerders.' });
    return next();
  });
  const wrap = (fn) => async (req, res) => {
    try { res.json(await fn(req)); } catch (err) {
      const status = err.status && err.status < 500 ? err.status : 502;
      if (status >= 500) console.error('[nas]', err.message);
      res.status(status).json({ error: err.message });
    }
  };
  const who = (req) => (req.user && req.user.name) || null;
  router.get('/', wrap(() => nas.list()));
  router.post('/import', wrap((req) => {
    const b = req.body || {};
    const source = b.source === 'offertes' ? 'offertes' : 'projecten';
    const folders = customerFolders(parseCsv(String(b.csv || '')), source);
    if (!folders.length) throw Object.assign(new Error('Geen klantmappen gevonden in dit bestand. Is het de lijst van W: of Y:?'), { status: 400 });
    return nas.importFolders(folders, { user: who(req) });
  }));
  router.post('/decide-many', wrap((req) => nas.decideMany((req.body || {}).ids, req.body || {}, who(req))));
  // klantnamen vergelijken met Teamleader
  router.get('/names', wrap((req) => names.list({ names: req.query.names === '1' })));
  router.post('/names/refresh', wrap(() => { names.refresh(); return { ok: true }; }));
  router.post('/names/apply', wrap(() => names.applySure()));
  router.post('/names/assign', wrap((req) => names.assign((req.body || {}).ids, req.body || {}, who(req))));
  router.post('/prepare', wrap(() => nas.prepare()));
  router.post('/:id/decision', wrap((req) => nas.decide(req.params.id, req.body || {}, who(req))));
  router.get('/plan', wrap(() => nas.plan()));
  router.post('/copied', wrap((req) => nas.markCopied((req.body || {}).ids)));
  // PowerShell-script (UTF-8 met BOM, zodat Windows PowerShell 5.1 de accenten goed leest)
  router.get('/script', (req, res) => {
    const txt = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'tools', 'nas-naar-sharepoint.ps1'), 'utf8');
    res.set('Content-Type', 'text/plain; charset=utf-8');
    res.send(`\uFEFF${txt.replace(/\r?\n/g, '\r\n')}`);
  });
  router.post('/sort', wrap((req) => nas.sort({ customer: String((req.body || {}).customer || '').trim().slice(0, 200) || null })));
  return router;
}

module.exports = buildNasRouter;
