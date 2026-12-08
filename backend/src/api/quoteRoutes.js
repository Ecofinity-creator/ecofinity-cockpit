const express = require('express');
const cors = require('cors');

/**
 * REST-routes voor de offerte-opvolging. Lezen mag vanaf elke origin (zoals de rest van /api);
 * SCHRIJVEN naar Teamleader enkel vanaf de toegelaten cockpit-origins (ALLOWED_ORIGINS).
 * Omdat alle schrijfcalls JSON sturen, dwingt de browser een CORS-preflight af; daarnaast
 * controleren we de Origin-header ook server-side.
 */
function buildQuoteRouter(service, { allowedOrigins }) {
  const router = express.Router();

  const isAllowed = (origin) => !origin || allowedOrigins.includes(origin);
  const writeCors = cors({ origin: (origin, cb) => cb(null, isAllowed(origin)) });
  const guardWrite = (req, res, next) => {
    if (!isAllowed(req.get('origin'))) {
      return res.status(403).json({ error: 'Schrijven naar Teamleader is enkel toegelaten vanuit de cockpit zelf.' });
    }
    if (!req.is('application/json')) return res.status(415).json({ error: 'Verwacht JSON.' });
    next();
  };
  const dealIdOk = (id) => typeof id === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(id);

  const wrap = (fn) => async (req, res) => {
    res.set('Cache-Control', 'no-store'); // altijd de actuele lijst, nooit uit een tussencache
    if (req.params.dealId && !dealIdOk(req.params.dealId)) return res.status(400).json({ error: 'Ongeldig deal-ID.' });
    try {
      res.json(await fn(req));
    } catch (err) {
      const status = err.status && err.status < 500 ? err.status : 502;
      console.error('[offertes]', err.message);
      res.status(status).json({ error: status === 502 ? `Teamleader-fout: ${err.message}` : err.message });
    }
  };

  const readCors = cors();
  router.get('/', readCors, wrap((req) => service.listOpenQuotes({ refresh: req.query.refresh === 'true' })));
  router.get('/stats', readCors, wrap((req) => {
    const n = parseInt(req.query.callAfterDays, 10);
    return service.getStats({ callAfterDays: n >= 0 && n <= 999 ? n : 3 });
  }));
  router.get('/stats/history', readCors, wrap((req) => {
    const n = parseInt(req.query.days, 10);
    return service.getStatsHistory({ days: n > 0 && n <= 3650 ? n : 365 });
  }));
  router.get('/:dealId', readCors, wrap((req) => service.getQuoteDetail(req.params.dealId)));

  router.options('/:dealId/*splat', writeCors);
  router.post('/:dealId/notes', writeCors, guardWrite, wrap((req) =>
    service.addFeedback(req.params.dealId, { content: req.body.content, author: req.body.author, mood: req.body.mood || null, sameCall: req.body.sameCall === true })));
  router.put('/:dealId/follow-up', writeCors, guardWrite, wrap((req) =>
    service.setFollowUpDate(req.params.dealId, { date: req.body.date, author: req.body.author })));
  router.post('/:dealId/lose', writeCors, guardWrite, wrap((req) =>
    service.markLost(req.params.dealId, {
      reasonId: req.body.reasonId || null,
      extraInfo: req.body.extraInfo,
      author: req.body.author,
      confirm: req.body.confirm === true,
      bulk: req.body.bulk === true,
    })));

  return router;
}

module.exports = buildQuoteRouter;
