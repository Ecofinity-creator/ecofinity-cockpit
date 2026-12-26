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
function buildMailRouter({ mailService, allowedOrigins, getWatcher = () => null, getFolderMover = () => null, getReplyWatcher = () => null, getInspections = () => null, getReports = () => null, getPremiums = () => null, getContactForms = () => null }) {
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
      replyWatch: (() => { const w = getReplyWatcher(); return w ? { mailbox: w.mailbox || null, configured: w.configured, lastRun: w.lastRun } : null; })(),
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
    const phase = String(req.query.phase || '');
    const extra = { prev, installDate: okDate(req.query.date), installEndDate: okDate(req.query.enddate), start: okTime(req.query.start), end: okTime(req.query.end), delivery: okDate(req.query.delivery),
      alsoProjects: String(req.query.also || '').split(',').filter(idOk).slice(0, 5) };
    if (phase === 'kp' && getInspections()) {
      // voorstel keuring: eerstvolgende keuringsdag met plaats + persoonlijke formulierlink
      const { day, url } = await getInspections().prepare(projectId);
      extra.keuringsdatum = require('../inspections/inspectionService').longDate(day);
      extra.keuringslink = url;
      // enkel vragen wat nog niet in Teamleader staat
      extra.keuringsvraag = require('../inspections/inspectionService').askText(await getInspections().missing(projectId));
    }
    if (phase === 'ku' && getInspections() && getInspections().days) Object.assign(extra, await getInspections().days.mailExtra(projectId));
    if (phase === 'kv' || phase === 'kr') {
      if (!getReports()) return res.status(503).json({ error: 'Keuringsverslagen zijn niet beschikbaar.' });
      Object.assign(extra, await (phase === 'kr' ? getReports().askExtra(projectId) : getReports().mailExtra(projectId)));
    }
    if (phase === 'pa') {
      if (!getPremiums()) return res.status(503).json({ error: 'Premies zijn niet beschikbaar.' });
      await getPremiums().mailAttachments(projectId); // ontbreekt het attest of het label, dan nu al melden
      Object.assign(extra, await getPremiums().mailExtra(projectId));
    }
    res.json({ ...(await mailService.preview(projectId, phase, typeKeys, extra)), attachmentNames: extra.attachmentNames || [] });
  }));

  /** Losse klantmail (bv. na het invullen/wijzigen van de leverdatum), tekst zoals in de popup goedgekeurd. */
  router.post('/send/:projectId', wrap(async (req, res) => {
    const { projectId } = req.params;
    if (!idOk(projectId)) return res.status(400).json({ error: 'Ongeldig project-ID.' });
    const b = req.body || {};
    const phaseCode = String(b.phaseCode || '');
    if (!['lev', 'levw', 'kp', 'ku', 'kv', 'kr', 'pa'].includes(phaseCode) || (phaseCode === 'kv' && !getReports()) || (phaseCode === 'pa' && !getPremiums())) return res.status(400).json({ error: 'Deze mail kan hier niet verstuurd worden.' });
    // keuringsverslag: de pdf uit het dossier gaat mee; lukt dat niet, dan vertrekt er niets
    const attachments = phaseCode === 'kv' ? await getReports().mailAttachments(projectId) : phaseCode === 'pa' ? await getPremiums().mailAttachments(projectId) : [];
    const out = await mailService.send(projectId, { attachments, phaseCode, to: b.to, subject: b.subject, body: b.body, author: (req.user && req.user.name) || author(b) });
    if (phaseCode === 'pa' && !(out && out.sent === false)) await getPremiums().markSent(projectId);
    // voorstel keuringsdag verstuurd vanuit de keuringspopup -> aanvraag actief (formulier), kaart "wacht op klant"
    if (phaseCode === 'kp' && getInspections() && !(out && out.sent === false)) await getInspections().markSent(projectId);
    // uur van de keuring gemaild (dagfiche) -> fiche toont "uur gemaild"
    if (phaseCode === 'ku' && getInspections() && getInspections().days && !(out && out.sent === false)) await getInspections().days.markTimeMailed(projectId);
    res.json(out);
  }));

  /* ---- klantmappen in de gedeelde mailbox (Offertes -> Lopende projecten) ---- */
  const mover = () => { const m = getFolderMover(); if (!m) throw Object.assign(new Error('Mailmappen zijn niet beschikbaar.'), { status: 503 }); return m; };
  const adminOnly = (req) => { if (req.user && !['admin', 'supervisor'].includes(req.user.role)) throw Object.assign(new Error('Enkel voor supervisors en beheerders.'), { status: 403 }); };
  router.get('/folders', wrap(async (req, res) => { res.json(await mover().overview()); }));
  router.get('/folders/source', wrap(async (req, res) => { res.json({ folders: await mover().listSourceFolders() }); }));
  router.post('/folders/settings', wrap(async (req, res) => { adminOnly(req); res.json(await mover().saveSettings(req.body || {})); }));
  // offerte-opvolging: laatste dagen van de meegelezen mailbox opnieuw koppelen (gemiste klantmails)
  router.post('/watch/rescan', wrap(async (req, res) => {
    adminOnly(req);
    const w = getWatcher();
    if (!w || !w.configured) throw Object.assign(new Error('Mailbox meelezen is niet ingesteld.'), { status: 400 });
    res.json(await w.rescan({ days: (req.body || {}).days }));
  }));
  router.post('/folders/run', wrap(async (req, res) => { adminOnly(req); res.json(await mover().run({ force: true })); }));
  router.post('/folders/move', wrap(async (req, res) => {
    adminOnly(req);
    const b = req.body || {};
    if (!idOk(String(b.dealId || '')) || typeof b.folderId !== 'string' || b.folderId.length > 400) return res.status(400).json({ error: 'Ongeldige aanvraag.' });
    res.json(await mover().moveManual(b.dealId, b.folderId));
  }));
  router.post('/folders/skip', wrap(async (req, res) => {
    adminOnly(req);
    const b = req.body || {};
    if (!idOk(String(b.dealId || ''))) return res.status(400).json({ error: 'Ongeldige aanvraag.' });
    res.json(await mover().skip(b.dealId));
  }));

  /* ---- contactformulieren website (info@) -> nieuwe klant in Teamleader ---- */
  const forms = () => { const f = getContactForms(); if (!f) throw Object.assign(new Error('Contactformulieren verwerken is niet ingesteld.'), { status: 503 }); return f; };
  router.get('/contactforms', wrap(async (req, res) => { res.json(await forms().overview()); }));
  router.post('/contactforms/settings', wrap(async (req, res) => { adminOnly(req); res.json(await forms().saveSettings(req.body || {})); }));
  router.post('/contactforms/run', wrap(async (req, res) => { adminOnly(req); res.json(await forms().run()); }));
  router.post('/contactforms/resolve', wrap(async (req, res) => {
    adminOnly(req);
    const b = req.body || {};
    if (typeof b.key !== 'string' || !b.key || b.key.length > 500 || !['skip', 'create', 'retry'].includes(b.action)) return res.status(400).json({ error: 'Ongeldige aanvraag.' });
    res.json(await forms().resolve(b.key, b.action));
  }));

  /* ---- eenmalig archiveren: Lopende projecten -> Projectarchief A-M / N-Z (plan, dan uitvoeren) ---- */
  let archiver = null;
  const arch = () => {
    if (!archiver) { const { MailArchiver } = require('../mail/mailArchiver'); archiver = new MailArchiver({ mover: mover(), pool: mailService.pool }); }
    return archiver;
  };
  router.get('/folders/archive', wrap(async (req, res) => { res.json(await arch().getPlan()); }));
  router.post('/folders/archive/plan', wrap(async (req, res) => { adminOnly(req); res.json(await arch().plan((req.user && req.user.name) || author(req.body || {}))); }));
  router.post('/folders/archive/run', wrap(async (req, res) => {
    adminOnly(req);
    if ((req.body || {}).confirm !== true) return res.status(400).json({ error: 'Bevestiging ontbreekt.' });
    res.json(await arch().execute((req.user && req.user.name) || author(req.body || {})));
  }));

  router.get('/log/:projectId', wrap(async (req, res) => {
    const { projectId } = req.params;
    if (!idOk(projectId)) return res.status(400).json({ error: 'Ongeldig project-ID.' });
    res.json({ mails: await mailService.listForProject(projectId) });
  }));

  return router;
}

module.exports = buildMailRouter;
