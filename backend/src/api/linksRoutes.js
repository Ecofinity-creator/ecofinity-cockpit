const express = require('express');

/** /api/links — "Nuttige links" (leveranciersportalen e.d.), door de gebruikers zelf beheerd. */
function buildLinksRouter({ pool, findIcon = require('../links/iconFinder').findIcon }) {
  const router = express.Router();
  // Icoontjes op de achtergrond zoeken: nieuwe/gewijzigde links meteen, zonder icoon opnieuw na 7 dagen.
  let iconBusy = false;
  const fillIcons = async () => {
    if (iconBusy) return; iconBusy = true;
    try {
      const todo = (await pool.query(`SELECT id, url FROM useful_links
        WHERE icon_checked_at IS NULL OR (icon IS NULL AND icon_checked_at < now() - interval '7 days')
        ORDER BY icon_checked_at NULLS FIRST LIMIT 10`)).rows;
      for (const l of todo) {
        let icon = null;
        try { icon = await findIcon(l.url); } catch (e) { icon = null; } // eslint-disable-line no-await-in-loop
        await pool.query('UPDATE useful_links SET icon = $2, icon_checked_at = now() WHERE id = $1', [l.id, icon]); // eslint-disable-line no-await-in-loop
      }
    } catch (e) { console.warn('[links] icoontjes zoeken mislukt:', e.message); } finally { iconBusy = false; }
  };
  router.use(express.json());
  const clean = (b) => {
    const title = String(b.title || '').trim().slice(0, 120);
    const url = String(b.url || '').trim().slice(0, 1000);
    const category = String(b.category || '').trim().slice(0, 60) || 'Algemeen';
    const note = String(b.note || '').trim().slice(0, 500) || null;
    const username = String(b.username || '').trim().slice(0, 120) || null;
    if (!title) throw Object.assign(new Error('Naam is verplicht.'), { status: 400 });
    if (!/^https?:\/\/[^\s]+$/i.test(url)) throw Object.assign(new Error('De link moet met http:// of https:// beginnen.'), { status: 400 });
    return { title, url, category, note, username };
  };
  const wrap = (fn) => async (req, res) => {
    try { await fn(req, res); } catch (e) { res.status(e.status && e.status < 500 ? e.status : 500).json({ error: e.message }); }
  };
  const who = (req) => (req.user ? req.user.name : null);

  router.get('/', wrap(async (req, res) => {
    const links = (await pool.query('SELECT * FROM useful_links ORDER BY lower(category), sort_order, lower(title)')).rows;
    if (links.some((l) => !l.icon_checked_at)) fillIcons();
    res.json({ links });
  }));
  router.post('/', wrap(async (req, res) => {
    const l = clean(req.body || {});
    const r = await pool.query(
      `INSERT INTO useful_links (category, title, url, note, username, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [l.category, l.title, l.url, l.note, l.username, who(req)]);
    fillIcons();
    res.json({ link: r.rows[0] });
  }));
  // icoon opnieuw laten zoeken (knop bij Bewerken)
  router.post('/:id/icon', wrap(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Ongeldige link.' });
    await pool.query('UPDATE useful_links SET icon_checked_at = NULL WHERE id = $1', [id]);
    await fillIcons();
    res.json({ link: (await pool.query('SELECT * FROM useful_links WHERE id = $1', [id])).rows[0] || null });
  }));
  router.post('/:id', wrap(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Ongeldige link.' });
    if (req.body && req.body.delete === true) {
      await pool.query('DELETE FROM useful_links WHERE id = $1', [id]);
      return res.json({ ok: true });
    }
    const l = clean(req.body || {});
    const r = await pool.query(
      `UPDATE useful_links SET category=$2, title=$3, url=$4, note=$5, username=$6, updated_by=$7, updated_at=now(),
         icon_checked_at = CASE WHEN url IS DISTINCT FROM $4 THEN NULL ELSE icon_checked_at END,
         icon = CASE WHEN url IS DISTINCT FROM $4 THEN NULL ELSE icon END
       WHERE id=$1 RETURNING *`,
      [id, l.category, l.title, l.url, l.note, l.username, who(req)]);
    if (!r.rows[0]) return res.status(404).json({ error: 'Link niet gevonden.' });
    fillIcons();
    res.json({ link: r.rows[0] });
  }));
  return router;
}

module.exports = buildLinksRouter;
