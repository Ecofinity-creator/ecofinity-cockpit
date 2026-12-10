const express = require('express');
const cors = require('cors');

/** /api/oproep — beller opzoeken. POST, zodat telefoonnummers niet in URL's en logs belanden. */
function buildCallRouter({ calls, allowedOrigins }) {
  const router = express.Router();
  const isAllowed = (origin) => !origin || allowedOrigins.includes(origin);
  router.use(cors({ origin: (origin, cb) => cb(null, isAllowed(origin)) }));
  router.use(express.json());
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!isAllowed(req.get('origin'))) return res.status(403).json({ error: 'Enkel vanuit de cockpit.' });
    return next();
  });
  router.post('/', async (req, res) => {
    const number = req.body && req.body.number;
    if (typeof number !== 'string' || !number.trim()) return res.status(400).json({ error: 'Telefoonnummer ontbreekt.' });
    try { return res.json(await calls.lookup(number)); } catch (err) {
      console.error('[telefonie]', err.message);
      return res.status(502).json({ error: 'De beller kon niet opgezocht worden.' });
    }
  });
  return router;
}

module.exports = buildCallRouter;
