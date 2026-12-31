const express = require('express');
const cors = require('cors');

/**
 * /api/werk/werkbonnen — werkbonnen (cockpit + app).
 *   GET    /                    overzicht (?from=&to=&source=interventie|planning&q=&followUp=1&limit=)
 *   GET    /afspraken           afspraken om een werkbon bij te maken (?all=1 voor iedereen, ?from=&to=)
 *   GET    /volgende            startscherm app: eigen eerstvolgende afspraak + rest van de dag + ontbrekende verslagen
 *   GET    /agenda              agenda in de app: komende drie weken per dag (?all=1 voor iedereen)
 *   GET    /afspraak/:eventId/plaats   adres, telefoon en project (werfinfo)
 *   GET    /klant/:type/:id/plaats     zelfde voor een klant uit de Planning (?deal=, ?vanaf=<afspraak> = rijtijd van daar)
 *   GET    /afspraak/:eventId   afspraak + bestaande werkbon
 *   POST   /afspraak/:eventId   werkbon bij de afspraak bewaren (nieuw of aanvullen)
 *   GET    /:id                 één werkbon
 *   GET    /:id/pdf             pdf
 *   GET    /:id/signature       handtekening (png)
 *   DELETE /:id                 werkbon uit de Planning verwijderen (supervisor/beheerder)
 */
function buildWorkOrderRouter({ workOrders, allowedOrigins }) {
  const router = express.Router();
  const isAllowed = (origin) => !origin || allowedOrigins.includes(origin);
  router.use(cors({ origin: (origin, cb) => cb(null, isAllowed(origin)) }));
  router.use(express.json({ limit: '1mb' }));
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!isAllowed(req.get('origin'))) return res.status(403).json({ error: 'Enkel vanuit de cockpit of de app.' });
    return next();
  });
  const wrap = (fn) => async (req, res) => {
    try { res.json(await fn(req)); } catch (err) {
      const status = err.status && err.status < 600 ? err.status : 502;
      if (status >= 500) console.error('[werkbonnen]', err.message);
      res.status(status).json({ error: err.message });
    }
  };
  const raw = (fn) => async (req, res) => {
    try { await fn(req, res); } catch (err) {
      const status = err.status && err.status < 600 ? err.status : 502;
      if (status >= 500) console.error('[werkbonnen]', err.message);
      res.status(status).json({ error: err.message });
    }
  };

  router.get('/', wrap((req) => workOrders.list(req.query)));
  router.get('/afspraken', wrap((req) => workOrders.appointments({ user: req.user, mine: req.query.all !== '1', from: req.query.from, to: req.query.to })));
  router.get('/volgende', wrap((req) => workOrders.next({ user: req.user })));
  router.get('/agenda', wrap((req) => workOrders.agendaDays({ user: req.user, mine: req.query.all !== '1' })));
  router.get('/afspraak/:eventId/plaats', wrap((req) => workOrders.place(req.params.eventId, req.user)));
  router.get('/klant/:type/:id/plaats', wrap((req) => workOrders.placeForCustomer({ type: req.params.type, id: req.params.id, dealId: req.query.deal, from: req.query.vanaf }, req.user)));
  router.get('/afspraak/:eventId', wrap((req) => workOrders.forEvent(req.params.eventId, req.user)));
  router.post('/afspraak/:eventId', wrap((req) => workOrders.saveForEvent(req.params.eventId, req.body || {}, req.user)));
  router.get('/:id', wrap((req) => workOrders.get(req.params.id)));
  router.get('/:id/pdf', raw(async (req, res) => {
    const { buffer, filename } = await workOrders.pdf(req.params.id);
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', `${req.query.download === '1' ? 'attachment' : 'inline'}; filename="${filename.replace(/"/g, '')}"`);
    res.send(buffer);
  }));
  router.get('/:id/signature', raw(async (req, res) => { res.set('Content-Type', 'image/png').send(await workOrders.signature(req.params.id)); }));
  router.delete('/:id', wrap((req) => workOrders.remove(req.params.id, req.user)));
  router.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    res.status(err.type === 'entity.too.large' ? 413 : 400).json({ error: err.type === 'entity.too.large' ? 'Handtekening te groot.' : err.message });
  });
  return router;
}

module.exports = buildWorkOrderRouter;
