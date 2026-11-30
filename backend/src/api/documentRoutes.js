const express = require('express');

/**
 * /api/documents — documenten in SharePoint. Aanmelden is al verplicht (requireLogin);
 * de afscherming van de financiële mappen gebeurt in DocumentService op basis van req.user.
 */
const MAX_UPLOAD = 100 * 1024 * 1024;

function buildDocumentRouter({ documents }) {
  const router = express.Router();
  const wrap = (fn) => async (req, res) => {
    try { await fn(req, res); } catch (e) {
      const status = e.status && e.status >= 400 && e.status < 600 ? e.status : 502;
      res.status(status).json({ error: e.message });
    }
  };
  const supervisor = (req) => {
    if (req.user && !['admin', 'supervisor'].includes(req.user.role)) throw Object.assign(new Error('Enkel voor supervisors en beheerders.'), { status: 403 });
  };
  router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

  router.get('/config', wrap(async (req, res) => {
    res.json({ configured: documents.configured, siteUrl: documents.siteUrl || null, settings: await documents.getSettings() });
  }));
  router.post('/config', express.json(), wrap(async (req, res) => {
    supervisor(req);
    res.json({ ok: true, settings: await documents.saveSettings(req.body || {}) });
  }));
  router.get('/check', wrap(async (req, res) => { supervisor(req); res.json(await documents.check()); }));

  router.get('/root', wrap(async (req, res) => res.json(await documents.rootListing(req.user))));
  router.get('/search', wrap(async (req, res) => res.json(await documents.search(req.query.q, req.user))));
  router.post('/project/:projectId/folder', wrap(async (req, res) => {
    if (!/^[A-Za-z0-9-]{1,64}$/.test(req.params.projectId)) return res.status(400).json({ error: 'Ongeldig project.' });
    const folder = await documents.ensureProjectFolder(req.params.projectId);
    res.json(await documents.list(folder.id, req.user));
  }));
  router.get('/items/:id', wrap(async (req, res) => {
    const [listing, crumbs] = await Promise.all([documents.list(req.params.id, req.user), documents.breadcrumb(req.params.id, req.user)]);
    res.json({ ...listing, crumbs });
  }));
  router.post('/items/:id/folder', express.json(), wrap(async (req, res) => res.json({ item: await documents.createFolder(req.params.id, (req.body || {}).name, req.user) })));
  router.post('/items/:id/upload', express.raw({ type: '*/*', limit: MAX_UPLOAD }), wrap(async (req, res) => {
    const name = String(req.query.name || '').slice(0, 200);
    if (!name) return res.status(400).json({ error: 'Bestandsnaam ontbreekt.' });
    if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'Leeg bestand.' });
    res.json({ item: await documents.upload(req.params.id, name, req.body, req.user) });
  }));
  router.post('/items/:id/rename', express.json(), wrap(async (req, res) => res.json({ item: await documents.rename(req.params.id, (req.body || {}).name, req.user) })));
  router.post('/items/:id/delete', wrap(async (req, res) => res.json(await documents.remove(req.params.id, req.user))));
  router.get('/items/:id/download', wrap(async (req, res) => res.json(await documents.downloadUrl(req.params.id, req.user))));

  // te groot bestand -> duidelijke melding
  router.use((err, req, res, next) => {
    if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'Bestand te groot (max. 100 MB).' });
    next(err);
  });
  return router;
}

module.exports = buildDocumentRouter;
