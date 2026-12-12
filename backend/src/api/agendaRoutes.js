const express = require('express');
const cors = require('cors');

/**
 * /api/agenda — weekrooster (Planning). Lezen en schrijven enkel vanaf de cockpit-origin,
 * zelfde regel als /api/werk. Schrijven gaat (voorlopig) rechtstreeks naar de Teamleader-agenda.
 */
const { validateEventInput } = require('../planning/agendaService');

function buildAgendaRouter({ agenda, notices, allowedOrigins, onSaved, publicBaseUrl }) {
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

  router.get('/', wrap((req) => agenda.week(req.query.from, req.query.to, { fresh: req.query.fresh === '1' })));
  // na het bewaren: bevestigingsmail en/of WhatsApp-herinnering; een fout daarbij maakt de afspraak niet ongedaan
  const withNotice = async (req, out) => {
    const n = (req.body && req.body.notify) || null;
    if (!notices || !n || !out || !out.id) return out;
    try {
      const ev = validateEventInput(req.body, { requireType: false });
      if (ev.kind !== 'afspraak') return out;
      out.notice = await notices.notify(String(out.id), ev, { mail: !!n.mail, whatsapp: !!n.whatsapp, author: author(req) });
    } catch (err) {
      console.warn('[agenda] bevestiging:', err.message);
      out.notice = { error: err.message };
    }
    return out;
  };
  const saved = (req, out) => { if (onSaved && req.body && req.body.dealId) { try { onSaved(); } catch (e) { /* niet kritiek */ } } return out; };
  router.post('/events', wrap(async (req) => saved(req, await withNotice(req, await agenda.create(req.body || {}, author(req))))));
  router.put('/events/:id', wrap(async (req) => saved(req, await withNotice(req, await agenda.update(req.params.id, req.body || {}, author(req))))));
  router.get('/events/:id/notice', wrap(async (req) => ({ notice: notices ? await notices.get(String(req.params.id)) : null })));
  router.get('/notices/config', wrap(async () => (notices ? notices.config() : { mail: false, whatsapp: false })));
  router.post('/notices/whatsapp', wrap(async (req) => {
    if (req.user && req.user.role === 'user') throw Object.assign(new Error('Geen toegang.'), { status: 403 });
    return notices.saveWaSettings(req.body || {});
  }));
  router.post('/notices/whatsapp/test', wrap(async (req) => {
    if (req.user && req.user.role === 'user') throw Object.assign(new Error('Geen toegang.'), { status: 403 });
    return notices.test(req.body && req.body.number);
  }));
  router.post('/notices/whatsapp/setup', wrap(async (req) => {
    if (req.user && req.user.role === 'user') throw Object.assign(new Error('Geen toegang.'), { status: 403 });
    if (!publicBaseUrl || /localhost/.test(publicBaseUrl)) throw Object.assign(new Error('PUBLIC_BASE_URL staat niet goed op Render.'), { status: 400 });
    return notices.setupTelnyx(`${publicBaseUrl.replace(/\/$/, '')}/webhooks/telnyx-whatsapp`);
  }));
  router.get('/members', wrap(async () => ({ members: await agenda.members({ all: true }) })));
  router.post('/members', wrap((req) => agenda.addMember(req.body || {}, author(req))));
  router.put('/members/:id', wrap((req) => agenda.updateMember(req.params.id, req.body || {})));
  router.post('/events/:id/cancel', wrap(async (req) => {
    const out = await agenda.cancel(req.params.id, author(req));
    if (notices) await notices.cancel(String(req.params.id)).catch(() => {});
    return out;
  }));
  return router;
}

module.exports = buildAgendaRouter;
