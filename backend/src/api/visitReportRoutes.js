const express = require('express');
const cors = require('cors');

/**
 * /api/werk/verslagen — soort afspraak (bezoek/werk/taak) en bezoeksverslagen (cockpit + app).
 *   GET    /sjablonen             sjablonen per doel
 *   POST   /sjablonen             sjablonen bewaren (supervisor/beheerder)
 *   POST   /sjablonen/reset       terug naar de standaardsjablonen (supervisor/beheerder)
 *   GET    /ontbrekend            afgelopen afspraken zonder verplicht verslag (?days=14&mine=1)
 *   POST   /soort/:eventId        soort kiezen { type: 'bezoek'|'werk'|'taak'|null (= automatisch) }
 *   POST   /klaar/:eventId        taak klaar of terug open zetten { done: true|false }
 *   GET    /afspraak/:eventId     afspraak + bezoeksverslag + sjablonen
 *   POST   /afspraak/:eventId     bezoeksverslag bewaren { templateKey, values }
 *   GET    /                      overzicht (?from=&to=&q=&limit=)
 *   GET    /:id                   één verslag
 *   GET    /:id/pdf               pdf
 *   POST   /:id/retry             notitie in Teamleader opnieuw proberen (supervisor/beheerder)
 *   DELETE /:id                   verslag verwijderen (supervisor/beheerder)
 */
function buildVisitReportRouter({ reports, allowedOrigins }) {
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
      if (status >= 500) console.error('[verslagen]', err.message);
      res.status(status).json({ error: err.message });
    }
  };

  router.get('/sjablonen', wrap(() => reports.templates()));
  router.post('/sjablonen', wrap((req) => reports.saveTemplates(req.body || {}, req.user)));
  router.post('/sjablonen/reset', wrap((req) => reports.resetTemplates(req.user)));
  router.get('/ontbrekend', wrap((req) => reports.missing({ days: req.query.days, user: req.user, mine: req.query.mine === '1' })));
  router.post('/soort/:eventId', wrap((req) => reports.setType(req.params.eventId, (req.body || {}).type, req.user)));
  router.post('/klaar/:eventId', wrap((req) => reports.setDone(req.params.eventId, (req.body || {}).done, req.user)));
  router.get('/afspraak/:eventId', wrap((req) => reports.forEvent(req.params.eventId, req.user)));
  router.post('/afspraak/:eventId', wrap((req) => reports.save(req.params.eventId, req.body || {}, req.user)));
  router.get('/', wrap((req) => reports.list(req.query)));
  router.get('/:id', wrap((req) => reports.get(req.params.id)));
  router.get('/:id/pdf', async (req, res) => {
    try {
      const { buffer, filename } = await reports.pdf(req.params.id);
      res.set('Content-Type', 'application/pdf');
      res.set('Content-Disposition', `${req.query.download === '1' ? 'attachment' : 'inline'}; filename="${filename.replace(/"/g, '')}"`);
      res.send(buffer);
    } catch (err) {
      const status = err.status && err.status < 600 ? err.status : 502;
      res.status(status).json({ error: err.message });
    }
  });
  router.post('/:id/retry', wrap((req) => reports.retry(req.params.id, req.user)));
  router.delete('/:id', wrap((req) => reports.remove(req.params.id, req.user)));
  return router;
}

module.exports = buildVisitReportRouter;
