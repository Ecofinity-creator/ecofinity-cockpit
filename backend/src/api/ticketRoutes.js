const express = require('express');
const cors = require('cors');

/** /api/tickets — klantvragen (service@/support@): lijst, detail, antwoorden, toewijzen, partijen, interventies. */
function buildTicketRouter({ tickets, allowedOrigins }) {
  const router = express.Router();
  const isAllowed = (origin) => !origin || allowedOrigins.includes(origin);
  router.use(cors({ origin: (origin, cb) => cb(null, isAllowed(origin)) }));
  router.use((req, res, next) => (isAllowed(req.get('origin')) ? next() : res.status(403).json({ error: 'Enkel vanuit de cockpit.' })));
  router.use(express.json({ limit: '200kb' }));
  router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  const wrap = (fn) => async (req, res) => {
    try { res.json(await fn(req)); } catch (e) {
      const status = e.status && e.status < 600 ? e.status : 502;
      if (status >= 500) console.error('[tickets]', e.message);
      res.status(status).json({ error: e.message });
    }
  };
  const manager = (req) => { if (req.user && !['admin', 'supervisor'].includes(req.user.role)) throw Object.assign(new Error('Enkel voor supervisors en beheerders.'), { status: 403 }); };
  const who = (req) => (req.user && req.user.name) || (req.body && typeof req.body.author === 'string' ? req.body.author.slice(0, 80) : null);
  const uid = (req) => (req.user ? req.user.id : (req.query.userId || null));

  router.get('/', wrap((req) => tickets.list({ filter: String(req.query.filter || 'open'), q: String(req.query.q || ''), userId: uid(req) })));
  router.get('/stats', wrap((req) => tickets.stats(uid(req))));
  router.get('/users', wrap(() => tickets.users()));
  router.get('/suppliers', wrap(() => tickets.suppliers()));
  router.get('/settings', wrap(() => tickets.settingsView()));
  router.post('/settings', wrap((req) => { manager(req); return tickets.saveSettings(req.body || {}); }));
  router.post('/run', wrap((req) => { manager(req); return tickets.runDue({ force: true }); }));
  router.post('/', wrap((req) => tickets.create(req.body || {}, who(req))));
  router.get('/voor-klant', wrap((req) => { manager(req); return tickets.ticketBilling.forCustomer(req.query.klant); }));
  router.get('/:id/factuur', wrap((req) => { manager(req); return tickets.ticketBilling.preview(req.params.id); }));
  router.post('/:id/factuur', wrap((req) => { manager(req); return tickets.ticketBilling.invoice(req.params.id, req.body || {}, who(req)); }));
  router.post('/:id/regie', wrap((req) => { manager(req); return tickets.ticketBilling.link((req.body || {}).projectId, (req.body || {}).unlink === true ? null : req.params.id, who(req)); }));
  router.get('/:id', wrap((req) => tickets.detail(req.params.id)));
  router.post('/:id/reply', wrap((req) => tickets.reply(req.params.id, req.body || {}, who(req))));
  router.post('/:id/note', wrap((req) => tickets.note(req.params.id, (req.body || {}).text, who(req))));
  router.post('/:id/assign', wrap((req) => { manager(req); return tickets.assign(req.params.id, (req.body || {}).userId || null, who(req)); }));
  router.post('/:id/status', wrap((req) => tickets.setStatus(req.params.id, req.body || {}, who(req))));
  router.post('/:id/subject', wrap((req) => tickets.setSubject(req.params.id, (req.body || {}).subject, who(req))));
  router.post('/:id/customer', wrap((req) => tickets.setCustomer(req.params.id, req.body || {}, who(req))));
  router.post('/:id/merge', wrap((req) => tickets.merge(req.params.id, { source: (req.body || {}).source }, who(req))));
  router.post('/:id/parties/:pid/stop', wrap((req) => tickets.stopParty(req.params.id, req.params.pid, who(req))));
  router.post('/:id/intervention', wrap((req) => tickets.createIntervention(req.params.id, req.body || {}, who(req))));
  return router;
}

module.exports = buildTicketRouter;
