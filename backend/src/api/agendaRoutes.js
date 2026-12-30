const express = require('express');
const cors = require('cors');

/**
 * /api/agenda — weekrooster (Planning). Lezen en schrijven enkel vanaf de cockpit-origin,
 * zelfde regel als /api/werk. Schrijven gaat (voorlopig) rechtstreeks naar de Teamleader-agenda.
 */
const { validateEventInput } = require('../planning/agendaService');

function buildAgendaRouter({ agenda, notices, allowedOrigins, onSaved, interventions = null, outOfOffice = null, closures = null, regieProjects = null, openWork = null }) {
  const router = express.Router();
  const isAllowed = (origin) => !origin || allowedOrigins.includes(origin);
  router.use(cors({ origin: (origin, cb) => cb(null, isAllowed(origin)) }));
  router.use(express.json());
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!isAllowed(req.get('origin'))) return res.status(403).json({ error: 'Enkel vanuit de cockpit.' });
    return next();
  });
  const author = (req) => (req.user && req.user.name) || (req.body && req.body.author ? String(req.body.author).slice(0, 80) : null);
  const wrap = (fn) => async (req, res) => {
    try { res.json(await fn(req)); } catch (err) {
      const status = err.status && err.status < 500 ? err.status : 502;
      console.error('[agenda]', err.message);
      res.status(status).json({ error: err.message });
    }
  };

  router.get('/', wrap((req) => agenda.week(req.query.from, req.query.to, { fresh: req.query.fresh === '1', viewer: req.user || null })));
  router.get('/zoeken', wrap((req) => agenda.search(req.query.q, { viewer: req.user || null })));
  const manager = (req) => { if (req.user && !['admin', 'supervisor'].includes(req.user.role)) throw Object.assign(new Error('Enkel voor supervisors en beheerders.'), { status: 403 }); };
  // afgeschermde agenda's (personeel ziet daar enkel "Bezet")
  router.get('/privacy', wrap(async (req) => { manager(req); return agenda.privacySettings(); }));
  router.post('/privacy', wrap(async (req) => { manager(req); return agenda.savePrivacy((req.body || {}).privateIds); }));
  const guard = (req) => agenda.assertVisible(req.params.id, req.user || null);
  // afwezigheidsmelding in Outlook bij verlof
  const ooo = () => { if (!outOfOffice) throw Object.assign(new Error('Niet beschikbaar.'), { status: 503 }); return outOfOffice; };
  router.get('/afwezig', wrap(async (req) => { manager(req); return ooo().config(); }));
  router.post('/afwezig', wrap(async (req) => { manager(req); return ooo().saveSettings(req.body || {}); }));
  router.post('/afwezig/preview', wrap(async (req) => { manager(req); return ooo().preview((req.body || {}).text); }));
  // sluitingsperiodes
  const cl = () => { if (!closures) throw Object.assign(new Error('Niet beschikbaar.'), { status: 503 }); return closures; };
  router.get('/sluitingen', wrap(async (req) => { manager(req); return cl().overview(); }));
  router.post('/sluitingen', wrap(async (req) => { manager(req); return cl().upsert(req.body || {}); }));
  router.post('/sluitingen/:id/delete', wrap(async (req) => { manager(req); return cl().remove(req.params.id); }));
  router.post('/afwezig/run', wrap(async (req) => { manager(req); return (await ooo().run()) || { busy: true }; }));
  // na het bewaren: bevestigingsmail en/of WhatsApp-herinnering; een fout daarbij maakt de afspraak niet ongedaan
  const withNotice = async (req, out) => {
    const n = (req.body && req.body.notify) || null;
    if (!notices || !n || !out || !out.id) return out;
    try {
      const ev = validateEventInput(req.body, { requireType: false });
      if (ev.kind !== 'afspraak') return out;
      const pv = n.previous && /^\d{4}-\d{2}-\d{2}$/.test(String(n.previous.date || '')) ? {
        date: String(n.previous.date),
        start: /^\d{1,2}:\d{2}$/.test(String(n.previous.start || '')) ? String(n.previous.start) : null,
        end: /^\d{1,2}:\d{2}$/.test(String(n.previous.end || '')) ? String(n.previous.end) : null,
      } : null;
      out.notice = await notices.notify(String(out.id), ev, { mail: !!n.mail, invite: !!n.invite, whatsapp: !!n.whatsapp, author: author(req), changed: !!n.changed, previous: pv });
    } catch (err) {
      console.warn('[agenda] bevestiging:', err.message);
      out.notice = { error: err.message };
    }
    return out;
  };
  const saved = (req, out) => { if (onSaved && req.body && req.body.dealId) { try { onSaved(); } catch (e) { /* niet kritiek */ } } return out; };
  // afspraak vanuit een interventie: koppelen (status ingepland, datum, techniekers)
  const linkIv = async (req, out) => {
    const ivId = req.body && req.body.interventionId;
    if (!interventions || !ivId || !out || !out.id) return out;
    try {
      const ev = validateEventInput(req.body, { requireType: false });
      await interventions.linkEvent(ivId, out.id, { ...ev, userNames: Array.isArray(req.body.userNames) ? req.body.userNames.map((x) => String(x).slice(0, 60)) : null, warranty: req.body.ivBilling === 'garantie' }, author(req));
      out.interventionLinked = true;
    } catch (e) { console.warn('[agenda] interventie koppelen:', e.message); out.interventionError = e.message; }
    return out;
  };
  // "Regiewerk" aangevinkt zonder bestaand regieproject: eerst het project, dan de afspraak eraan; mislukt de afspraak, dan ook geen project
  const withHours = async (req, out) => {
    if (!openWork || !out || !req.body || !String(req.body.dealId || '').startsWith('regie-')) return out;
    try { out.regieHours = await openWork.attachForEvent(validateEventInput(req.body, { requireType: false }), req.body.dealId); } catch (e) { console.warn('[agenda] uren bij regie:', e.message); }
    return out;
  };
  const withRegie = async (req, save) => {
    const r = req.body && req.body.regie;
    if (!r) {
      // bestaand regieproject: de tarieven uit het venster eerst op het project, daarna pas de mail
      if (req.body && req.body.regieRates && notices && notices.regie && String(req.body.dealId || '').startsWith('regie-')) {
        validateEventInput(req.body, { requireType: false });
        await notices.regie.setTariffs(String(req.body.dealId), req.body.regieRates, author(req));
      }
      return withHours(req, await save());
    }
    const c = (req.body || {}).customer;
    if (!regieProjects) throw Object.assign(new Error('Niet beschikbaar.'), { status: 503 });
    if (!c || !c.id) throw Object.assign(new Error('Kies eerst een klant voor het regiewerk.'), { status: 400 });
    validateEventInput(req.body, { requireType: false });
    const p = await regieProjects.create({ customerId: String(c.id), customer: c, title: r.title, vat: r.vat, stage: 'gepland', day: req.body.date, rates: req.body.regieRates || null,
      ticketId: interventions && req.body.interventionId ? await interventions.ticketOf(req.body.interventionId, String(c.id)) : null }, author(req));
    req.body.dealId = p.dealId;
    let out;
    try { out = await save(); out.regieProject = p; } catch (e) {
      await regieProjects.remove(p.projectId).catch((x) => console.error('[agenda] regieproject opruimen:', x.message)); throw e;
    }
    return withHours(req, out);
  };
  // mail bekijken voor ze vertrekt
  router.post('/mail-voorbeeld', wrap(async (req) => {
    if (!notices) throw Object.assign(new Error('Niet beschikbaar.'), { status: 503 });
    const b = req.body || {}; const pv = b.previous && /^\d{4}-\d{2}-\d{2}$/.test(String(b.previous.date || '')) ? b.previous : null;
    return notices.preview(validateEventInput(b, { requireType: false }), { mode: b.mode, previous: pv, rates: b.regieRates || null });
  }));
  router.post('/events', wrap(async (req) => saved(req, await linkIv(req, await withNotice(req, await withRegie(req, () => agenda.create(req.body || {}, author(req))))))));
  router.put('/events/:id', wrap(async (req) => { await guard(req); return saved(req, await linkIv(req, await withNotice(req, await withRegie(req, () => agenda.update(req.params.id, req.body || {}, author(req)))))); }));
  router.get('/events/:id/notice', wrap(async (req) => { await guard(req); return { notice: notices ? await notices.get(String(req.params.id)) : null }; }));
  // uitnodiging: klant gaat akkoord (telefonisch of per mail nagekeken) -> bevestigd + bevestigingsmail
  router.post('/events/:id/confirm', wrap(async (req) => {
    await guard(req);
    if (!notices) throw Object.assign(new Error('Niet beschikbaar.'), { status: 503 });
    const b = req.body || {};
    const out = await notices.confirm(String(req.params.id), { confirmed: b.confirmed !== false, mail: b.mail !== false, author: author(req) });
    agenda.invalidate && agenda.invalidate();
    return out;
  }));
  router.get('/notices/config', wrap(async () => (notices ? notices.config() : { mail: false, whatsapp: false })));
  router.post('/notices/whatsapp', wrap(async (req) => {
    if (req.user && req.user.role === 'user') throw Object.assign(new Error('Geen toegang.'), { status: 403 });
    return notices.saveWaSettings(req.body || {});
  }));
  router.post('/notices/whatsapp/test', wrap(async (req) => {
    if (req.user && req.user.role === 'user') throw Object.assign(new Error('Geen toegang.'), { status: 403 });
    return notices.test(req.body && req.body.number);
  }));
  router.post('/notices/whatsapp/text', wrap(async (req) => {
    if (req.user && req.user.role === 'user') throw Object.assign(new Error('Geen toegang.'), { status: 403 });
    return notices.submitWaText(req.body && req.body.text, author(req));
  }));
  router.get('/members', wrap(async () => ({ members: await agenda.members({ all: true }) })));
  router.post('/members', wrap((req) => agenda.addMember(req.body || {}, author(req))));
  router.put('/members/:id', wrap((req) => agenda.updateMember(req.params.id, req.body || {})));
  router.post('/events/:id/cancel', wrap(async (req) => {
    await guard(req);
    const out = await agenda.cancel(req.params.id, author(req));
    if (notices) await notices.cancel(String(req.params.id)).catch(() => {});
    if (interventions) await interventions.unlinkEvent(String(req.params.id));
    return out;
  }));
  return router;
}

module.exports = buildAgendaRouter;
