const express = require('express');
const cors = require('cors');

/** /api/werk/keuringen — keuringsdagen en status per project (cockpit, met login). */
function buildInspectionRouter({ inspections, days = null, reports = null, mailService = null, allowedOrigins }) {
  const router = express.Router();
  const isAllowed = (origin) => !origin || allowedOrigins.includes(origin);
  router.use(cors({ origin: (origin, cb) => cb(null, isAllowed(origin)) }));
  router.use(express.json());
  router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); return isAllowed(req.get('origin')) ? next() : res.status(403).json({ error: 'Enkel vanuit de cockpit.' }); });
  const wrap = (fn) => async (req, res) => {
    try { res.json(await fn(req)); } catch (err) {
      const status = err.status && err.status < 600 ? err.status : 502;
      if (status >= 500) console.error('[keuringen]', err.message);
      res.status(status).json({ error: err.message });
    }
  };
  const manager = (req) => { if (req.user && !['admin', 'supervisor'].includes(req.user.role)) throw Object.assign(new Error('Enkel voor supervisors en beheerders.'), { status: 403 }); };
  const idOk = (v) => { if (!/^[A-Za-z0-9-]{1,64}$/.test(String(v || ''))) throw Object.assign(new Error('Ongeldig project-ID.'), { status: 400 }); return String(v); };

  router.get('/days', wrap(() => inspections.listDays()));
  router.post('/days', wrap((req) => { manager(req); return inspections.saveDay(req.body || {}); }));
  router.delete('/days/:day', wrap((req) => { manager(req); return inspections.deleteDay(req.params.day); }));
  router.get('/fields', wrap(() => inspections.fieldStatus()));
  // losse keuringen: zonder project, wel altijd aan een klant gekoppeld
  router.get('/los', wrap(() => inspections.listStandalone()));
  router.post('/los', wrap((req) => inspections.createStandalone({ ...(req.body || {}), author: (req.user && req.user.name) || null })));
  router.post('/los/:id', wrap((req) => inspections.updateStandalone(idOk(req.params.id), req.body || {})));
  router.delete('/los/:id', wrap((req) => inspections.deleteStandalone(idOk(req.params.id))));
  // dagfiche per keuringsdag: voorkeuren, volgorde, uren, routevoorstel, mail met het uur
  const dayOk = (v) => { if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v || ''))) throw Object.assign(new Error('Ongeldige datum.'), { status: 400 }); return String(v); };
  const needDays = () => { if (!days) throw Object.assign(new Error('Dagplanning niet beschikbaar.'), { status: 503 }); return days; };
  router.get('/round-defaults', wrap(() => needDays().defaults()));
  router.post('/round-defaults', wrap((req) => { manager(req); return needDays().saveDefaults(req.body || {}); }));
  router.get('/days/:day/sheet', wrap((req) => needDays().sheet(dayOk(req.params.day))));
  router.get('/days/:day/eans', wrap((req) => needDays().eans(dayOk(req.params.day))));
  router.post('/days/:day/config', wrap((req) => needDays().saveDayConfig(dayOk(req.params.day), req.body || {})));
  router.post('/days/:day/propose', wrap((req) => needDays().propose(dayOk(req.params.day))));
  router.post('/days/:day/apply', wrap((req) => needDays().apply(dayOk(req.params.day), req.body || {})));
  router.post('/:projectId/plan', wrap((req) => needDays().updateStop(idOk(req.params.projectId), req.body || {})));
  /** Mail met het uur naar alle (geselecteerde) klanten van de dag, met de tekst uit Instellingen → Klantmails. */
  router.post('/days/:day/mail', wrap(async (req) => {
    const d = needDays(); const day = dayOk(req.params.day);
    if (!mailService) throw Object.assign(new Error('Mailen is niet beschikbaar.'), { status: 503 });
    const T = require('../mail/mailTemplates');
    const sheet = await d.sheet(day);
    const want = Array.isArray((req.body || {}).projectIds) ? new Set(req.body.projectIds.map(String)) : null;
    const targets = sheet.stops.filter((s) => s.plannedTime && (want ? want.has(s.projectId) : !s.mailUpToDate));
    if (!targets.length) throw Object.assign(new Error('Geen klanten om te mailen: plan eerst de uren (of iedereen kreeg zijn uur al).'), { status: 400 });
    const author = (req.user && req.user.name) || null;
    const results = [];
    for (const s of targets) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const pv = await mailService.preview(s.projectId, 'ku', T.typeKeysFor(s.projectTitle), await d.mailExtra(s.projectId));
        if (!pv.applicable || pv.enabled === false) { results.push({ projectId: s.projectId, customer: s.customer, ok: false, error: 'Mail "Uur keuring" staat uit in Instellingen → Klantmails.' }); continue; }
        if (!(pv.to || []).length) { results.push({ projectId: s.projectId, customer: s.customer, ok: false, error: 'Geen e-mailadres in Teamleader.' }); continue; }
        // eslint-disable-next-line no-await-in-loop
        await mailService.send(s.projectId, { phaseCode: 'ku', to: pv.to, subject: pv.subject, body: pv.body, author });
        // eslint-disable-next-line no-await-in-loop
        await d.markTimeMailed(s.projectId);
        results.push({ projectId: s.projectId, customer: s.customer, ok: true, to: pv.to });
      } catch (e) { results.push({ projectId: s.projectId, customer: s.customer, ok: false, error: e.message }); }
    }
    return { sent: results.filter((r) => r.ok).length, results };
  }));
  /* ---- keuringsverslagen: inlezen, bewaren in het dossier, klaarzetten voor Fluvius ---- */
  const needReports = () => { if (!reports) throw Object.assign(new Error('Keuringsverslagen zijn niet beschikbaar.'), { status: 503 }); return reports; };
  const repId = (v) => { if (!/^\d{1,12}$/.test(String(v))) throw Object.assign(new Error('Ongeldig verslag.'), { status: 400 }); return Number(v); };
  const pdf = express.raw({ type: 'application/pdf', limit: 25 * 1024 * 1024 });
  const who = (req) => (req.user && req.user.name) || null;
  router.get('/verslagen', wrap(() => needReports().list()));
  router.post('/verslagen/lees', pdf, wrap((req) => needReports().read(req.body)));
  // doel = project, losse keuring of een klant uit Teamleader zonder project ("contact:<id>" / "company:<id>")
  const target = (v) => (/^(contact|company):[A-Za-z0-9-]{1,64}$/.test(String(v || '')) ? String(v) : idOk(v));
  router.post('/verslagen/zoek', wrap((req) => needReports().search((req.body || {}).q)));
  router.post('/verslagen/dossiers', wrap((req) => needReports().findInDossiers((req.body || {}).q, req.user)));
  router.post('/verslagen/bewaar/:projectId', pdf, wrap((req) => {
    const ctx = { author: who(req), user: req.user, noFluvius: req.query.fluvius === 'nee' }; const t = target(req.params.projectId);
    return req.query.mail ? needReports().saveForMail(repId(req.query.mail), t, req.body, ctx) : needReports().save(t, req.body, ctx);
  }));
  router.get('/verslagen/mails', wrap(() => needReports().mails()));
  router.post('/verslagen/mails/lees', wrap(() => needReports().mails({ scan: true })));
  router.post('/verslagen/mails/:id/bewaar', wrap((req) => needReports().saveMail(repId(req.params.id), target((req.body || {}).projectId), { author: who(req), user: req.user, replace: (req.body || {}).replace === true, noFluvius: (req.body || {}).noFluvius === true })));
  router.post('/verslagen/mails/:id/verbeter/voorbeeld', wrap((req) => needReports().correctionPreview(repId(req.params.id), (req.body || {}).projectId ? target(req.body.projectId) : null, (req.body || {}).reasons)));
  router.post('/verslagen/mails/:id/verbeter', wrap((req) => needReports().sendCorrection(repId(req.params.id), req.body || {}, who(req))));
  router.post('/verslagen/nummers', wrap((req) => { const t = (req.body || {}).targets; return needReports().numbersKnown((Array.isArray(t) ? t : []).slice(0, 300).map(target)); }));
  router.post('/verslagen/mails/:id/keuze', wrap((req) => { const b = req.body || {}; return needReports().chooseMail(repId(req.params.id), b.projectId ? { projectId: target(b.projectId), customer: b.customer, title: b.title } : null); }));
  router.post('/verslagen/mails/:id/negeer', wrap((req) => needReports().ignoreMail(repId(req.params.id))));
  const office = (req) => { if (!require('../auth/roles').canSeeFinance(req.user)) throw Object.assign(new Error('Factureren kan enkel door kantoor (supervisor of beheerder).'), { status: 403 }); };
  router.post('/verslagen/:id/factuur/voorbeeld', wrap((req) => { office(req); return needReports().invoicePreview(repId(req.params.id)); }));
  router.post('/verslagen/:id/factuur', wrap((req) => { office(req); return needReports().createInvoice(repId(req.params.id), req.body || {}, who(req)); }));
  router.post('/verslagen/:id/factuur/status', wrap((req) => { office(req); return needReports().setInvoice(repId(req.params.id), (req.body || {}).status); }));
  router.post('/verslagen/:id/ean', wrap((req) => { manager(req); return needReports().resolveEan(repId(req.params.id), (req.body || {}).use); }));
  router.post('/verslagen/:id', wrap((req) => needReports().update(repId(req.params.id), req.body || {})));
  router.post('/verslagen/:id/fluvius', wrap((req) => needReports().setFluvius(repId(req.params.id), req.body || {}, who(req))));
  router.post('/verslagen/:id/klantnummer', wrap((req) => { manager(req); return needReports().customerNumber(repId(req.params.id)); }));
  router.get('/verslagen/:id/download', wrap((req) => needReports().download(repId(req.params.id), req.query.wat === 'schema' ? 'schema' : 'verslag', req.user)));
  router.post('/:projectId/status', wrap((req) => inspections.setStatus(idOk(req.params.projectId), req.body || {}, (req.user && req.user.name) || null)));
  router.post('/:projectId/retry', wrap((req) => inspections.pushToTeamleader(idOk(req.params.projectId))));
  router.use((err, req, res, next) => (err && err.type === 'entity.too.large' ? res.status(413).json({ error: 'Bestand te groot (max. 25 MB).' }) : next(err)));
  return router;
}

module.exports = buildInspectionRouter;
