const express = require('express');

/**
 * /api/documents — documenten in SharePoint. Aanmelden is al verplicht (requireLogin);
 * de afscherming van de financiële mappen gebeurt in DocumentService op basis van req.user.
 */
const MAX_UPLOAD = 100 * 1024 * 1024;

function buildDocumentRouter({ documents, projects = true, allowedOrigins = [], qrcode = null }) {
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
  // QR-code (SVG) die naar dit item in de cockpit leidt: <cockpit-URL>#handleiding=<id>. Aanmelden blijft nodig.
  if (qrcode) router.get('/items/:id/qr', wrap(async (req, res) => {
    let base;
    try { base = new URL(String(req.query.base || '')); } catch (e) { return res.status(400).json({ error: 'Ongeldige cockpit-URL.' }); }
    if (!allowedOrigins.includes(base.origin)) return res.status(400).json({ error: 'Deze URL hoort niet bij de cockpit.' });
    const { item } = await documents._checkedItem(req.params.id, req.user);
    const link = `${base.origin}${base.pathname}#handleiding=${encodeURIComponent(item.id)}`;
    const svg = await qrcode.toString(link, { type: 'svg', errorCorrectionLevel: 'M', margin: 1 });
    res.json({ svg, link, name: item.name });
  }));

  // Mapnamen van de lopende projecten (zoals de cockpit ze aanmaakt), voor de NAS-migratie.
  if (projects) router.get('/project-folders', wrap(async (req, res) => {
    const r = await documents.pool.query(
      `SELECT p.project_id, p.project_title, d.title AS deal_title, d.customer, d.deal_closed_at
         FROM projects p JOIN deals d ON d.deal_id = p.deal_id WHERE NOT p.closed`);
    res.json({ items: r.rows.map((row) => ({ projectId: row.project_id, customer: row.customer, title: row.project_title || row.deal_title || '', folderName: documents.constructor.projectFolderName(row) })) });
  }));
  if (projects) router.post('/customer/folder', express.json(), wrap(async (req, res) => {
    const ids = Array.isArray((req.body || {}).projectIds) ? req.body.projectIds : [];
    const listing = await documents.ensureCustomerFolder(ids, req.user);
    res.json({ ...listing, crumbs: await documents.breadcrumb(listing.folder.id, req.user) });
  }));
  if (projects) router.post('/project/:projectId/folder', wrap(async (req, res) => {
    if (!/^[A-Za-z0-9-]{1,64}$/.test(req.params.projectId)) return res.status(400).json({ error: 'Ongeldig project.' });
    const folder = await documents.ensureProjectFolder(req.params.projectId);
    res.json(await documents.list(folder.id, req.user));
  }));
  router.get('/items/:id/search', wrap(async (req, res) => res.json(await documents.searchIn(req.params.id, req.query.q, req.user))));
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
