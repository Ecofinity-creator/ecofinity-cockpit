const express = require('express');
const cors = require('cors');
const T = require('../mail/mailTemplates');
const Sig = require('../mail/mailSignature');

/** Voorbeeld van de handtekening voor de instellingenpagina (logo als data-URI i.p.v. cid). */
const signaturePreview = (settings) => Sig.signatureHtml(settings.signature, `data:image/png;base64,${Sig.logoAttachment().contentBytes}`);

/**
 * /api/mail — klantmails: instellingen, teksten, voorstel voor de popup en historiek.
 * Alles enkel vanuit de cockpit-origins (zelfde regel als de andere schrijfacties).
 * Versturen zelf gebeurt samen met de faseovergang (phaseAdvanceRoutes).
 */
function buildMailRouter({ mailService, allowedOrigins, getWatcher = () => null }) {
  const router = express.Router();
  const isAllowed = (origin) => !origin || allowedOrigins.includes(origin);
  router.use(cors({ origin: (origin, cb) => cb(null, isAllowed(origin)) }));
  router.use(express.json());
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!isAllowed(req.get('origin'))) return res.status(403).json({ error: 'Enkel vanuit de cockpit.' });
    next();
  });
  const idOk = (id) => /^[A-Za-z0-9-]{1,64}$/.test(id);
  const wrap = (fn) => async (req, res) => {
    try { await fn(req, res); } catch (err) {
      const status = err.status && err.status < 500 ? err.status : 502;
      res.status(status).json({ error: err.message });
    }
  };
  const author = (b) => (typeof b.author === 'string' ? b.author.trim().slice(0, 80) || null : null);

  router.get('/config', wrap(async (req, res) => {
    const [settings, templates] = await Promise.all([mailService.getSettings(), mailService.listTemplates()]);
    res.json({
      configured: mailService.configured,
      from: mailService.mailer ? mailService.mailer.from : null,
      settings, templates, signaturePreview: signaturePreview(settings), signatureDefault: Sig.DEFAULT_SIGNATURE,
      phases: T.MAIL_PHASES, typeKeys: T.TYPE_KEYS, placeholders: T.PLACEHOLDERS, defaults: T.DEFAULT_TEMPLATES,
      watch: (() => { const w = getWatcher(); return w ? { mailbox: w.mailbox || null, configured: w.configured, lastRun: w.lastRun } : null; })(),
    });
  }));

  router.post('/settings', wrap(async (req, res) => {
    const settings = await mailService.saveSettings(req.body || {});
    res.json({ ok: true, settings, signaturePreview: signaturePreview(settings) });
  }));

  router.post('/templates', wrap(async (req, res) => {
    const b = req.body || {};
    await mailService.saveTemplate({ phaseCode: String(b.phaseCode || ''), typeKey: String(b.typeKey || ''), enabled: b.enabled !== false, subject: b.subject, body: b.body, author: author(b) });
    res.json({ ok: true });
  }));

  router.post('/templates/delete', wrap(async (req, res) => {
    const b = req.body || {};
    await mailService.deleteTemplate(String(b.phaseCode || ''), String(b.typeKey || ''));
    res.json({ ok: true });
  }));

  router.post('/test', wrap(async (req, res) => {
    if (req.user && !['admin', 'supervisor'].includes(req.user.role)) return res.status(403).json({ error: 'Enkel voor supervisors en beheerders.' });
    const b = req.body || {};
    res.json(await mailService.sendTest(b.to, (req.user && req.user.name) || author(b)));
  }));

  router.get('/preview/:projectId', wrap(async (req, res) => {
    const { projectId } = req.params;
    if (!idOk(projectId)) return res.status(400).json({ error: 'Ongeldig project-ID.' });
    const typeKeys = String(req.query.types || '').split(',').filter((k) => T.TYPE_KEYS.includes(k));
    const prev = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.prev || '')) ? String(req.query.prev) : null;
    const okDate = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null);
    const okTime = (v) => (/^([01]\d|2[0-3]):[0-5]\d$/.test(String(v || '')) ? String(v) : null);
    res.json(await mailService.preview(projectId, String(req.query.phase || ''), typeKeys, {
      prev, installDate: okDate(req.query.date), start: okTime(req.query.start), end: okTime(req.query.end),
    }));
  }));

  /** Losse klantmail (bv. na het invullen/wijzigen van de leverdatum), tekst zoals in de popup goedgekeurd. */
  router.post('/send/:projectId', wrap(async (req, res) => {
    const { projectId } = req.params;
    if (!idOk(projectId)) return res.status(400).json({ error: 'Ongeldig project-ID.' });
    const b = req.body || {};
    const phaseCode = String(b.phaseCode || '');
    if (!['lev', 'levw'].includes(phaseCode)) return res.status(400).json({ error: 'Deze mail kan hier niet verstuurd worden.' });
    res.json(await mailService.send(projectId, { phaseCode, to: b.to, subject: b.subject, body: b.body, author: (req.user && req.user.name) || author(b) }));
  }));

  router.get('/log/:projectId', wrap(async (req, res) => {
    const { projectId } = req.params;
    if (!idOk(projectId)) return res.status(400).json({ error: 'Ongeldig project-ID.' });
    res.json({ mails: await mailService.listForProject(projectId) });
  }));

  return router;
}

module.exports = buildMailRouter;
