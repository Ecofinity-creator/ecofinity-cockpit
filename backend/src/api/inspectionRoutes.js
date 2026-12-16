const express = require('express');
const cors = require('cors');

/** /api/werk/keuringen — keuringsdagen en status per project (cockpit, met login). */
function buildInspectionRouter({ inspections, days = null, mailService = null, allowedOrigins }) {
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
  router.post('/:projectId/status', wrap((req) => inspections.setStatus(idOk(req.params.projectId), req.body || {}, (req.user && req.user.name) || null)));
  router.post('/:projectId/retry', wrap((req) => inspections.pushToTeamleader(idOk(req.params.projectId))));
  return router;
}

module.exports = buildInspectionRouter;
