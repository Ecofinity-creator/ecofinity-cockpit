const express = require('express');
const cors = require('cors');
const { MAX_BYTES } = require('../photos/photoService');

/**
 * /api/fotos — foto's bij herstellingen en uitleningen (cockpit en app).
 *   GET  /:kind/:id            lijst
 *   POST /:kind/:id            upload (ruwe afbeelding in de body, ?caption=…)
 *   GET  /foto/:photoId?size=  beeld (medium | large | original)
 *   POST /foto/:photoId/delete
 */
function buildPhotoRouter({ photos, allowedOrigins }) {
  const router = express.Router();
  const isAllowed = (origin) => !origin || allowedOrigins.includes(origin);
  router.use(cors({ origin: (origin, cb) => cb(null, isAllowed(origin)) }));
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!isAllowed(req.get('origin'))) return res.status(403).json({ error: 'Enkel vanuit de cockpit of de app.' });
    return next();
  });
  const wrap = (fn) => async (req, res) => {
    try { await fn(req, res); } catch (err) {
      const status = err.status && err.status < 600 ? err.status : 502;
      if (status >= 500) console.error('[fotos]', err.message);
      res.status(status).json({ error: err.message });
    }
  };

  router.get('/foto/:photoId', wrap(async (req, res) => {
    const size = ['medium', 'large', 'original'].includes(req.query.size) ? req.query.size : 'medium';
    const img = await photos.image(req.params.photoId, size);
    res.set('Content-Type', img.contentType);
    res.set('Cache-Control', 'private, max-age=86400');
    res.send(img.buffer);
  }));
  router.post('/foto/:photoId/delete', wrap(async (req, res) => res.json(await photos.remove(req.params.photoId, req.user))));
  // fotoset bij een afspraak (app: foto's nemen vóór het verslag/de werkbon bestaat)
  router.post('/afspraak-set/:eventId', express.json(), wrap(async (req, res) => res.json(await photos.eventSet(req.params.eventId, req.body || {}, req.user))));
  router.get('/:kind/counts', wrap(async (req, res) => res.json(await photos.counts(req.params.kind))));
  router.get('/:kind/:id', wrap(async (req, res) => res.json(await photos.list(req.params.kind, req.params.id))));
  router.post('/:kind/:id', express.raw({ type: ['image/*', 'application/octet-stream'], limit: MAX_BYTES + 1024 }), wrap(async (req, res) => {
    res.json(await photos.upload(req.params.kind, req.params.id, req.body, { caption: req.query.caption, user: req.user }));
  }));
  // te groot (express.raw) -> nette melding
  router.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    res.status(err.type === 'entity.too.large' ? 413 : 400).json({ error: err.type === 'entity.too.large' ? 'Foto te groot (max. 4 MB).' : err.message });
  });
  return router;
}

module.exports = buildPhotoRouter;
