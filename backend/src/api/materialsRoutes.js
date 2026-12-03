const express = require('express');

/** /api/materials — welk materiaal bestellen we bij welke leverancier/groothandel (met webshoplinks). */
function buildMaterialsRouter({ pool, findIcon = require('../links/iconFinder').findIcon }) {
  const router = express.Router();
  router.use(express.json());
  const fail = (status, message) => Object.assign(new Error(message), { status });
  const wrap = (fn) => async (req, res) => {
    try { await fn(req, res); } catch (e) { res.status(e.status && e.status < 500 ? e.status : 500).json({ error: e.message }); }
  };
  const who = (req) => (req.user ? req.user.name : null);
  const txt = (v, max) => (String(v == null ? '' : v).trim().slice(0, max) || null);
  const url = (v, label) => {
    let u = txt(v, 1000);
    if (!u) return null;
    if (!/^https?:\/\//i.test(u)) u = `https://${u}`;
    if (!/^https?:\/\/[^\s]+$/i.test(u)) throw fail(400, `${label}: ongeldige link.`);
    return u;
  };
  const idOrNull = (v) => (v === '' || v == null ? null : (Number.isInteger(Number(v)) ? Number(v) : null));
  const KINDS = ['leverancier', 'groothandel', 'fabrikant'];

  // icoontjes van leveranciers op de achtergrond zoeken (zelfde zoeker als Nuttige links)
  let iconBusy = false;
  const fillIcons = async () => {
    if (iconBusy) return; iconBusy = true;
    try {
      const todo = (await pool.query(`SELECT id, webshop_url FROM suppliers WHERE webshop_url IS NOT NULL
        AND (icon_checked_at IS NULL OR (icon IS NULL AND icon_checked_at < now() - interval '7 days')) ORDER BY icon_checked_at NULLS FIRST LIMIT 10`)).rows;
      for (const s of todo) {
        let icon = null;
        try { icon = await findIcon(s.webshop_url); } catch (e) { icon = null; } // eslint-disable-line no-await-in-loop
        await pool.query('UPDATE suppliers SET icon = $2, icon_checked_at = now() WHERE id = $1', [s.id, icon]); // eslint-disable-line no-await-in-loop
      }
    } catch (e) { console.warn('[materiaal] icoontjes zoeken mislukt:', e.message); } finally { iconBusy = false; }
  };

  const cleanSupplier = (b) => {
    const name = txt(b.name, 120);
    if (!name) throw fail(400, 'Naam is verplicht.');
    const email = txt(b.email, 200);
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw fail(400, 'Ongeldig e-mailadres.');
    return {
      name, kind: KINDS.includes(b.kind) ? b.kind : 'leverancier', webshop_url: url(b.webshop_url, 'Webshop'),
      customer_number: txt(b.customer_number, 80), contact_name: txt(b.contact_name, 120), phone: txt(b.phone, 60), email, note: txt(b.note, 1000),
    };
  };
  const cleanItem = (b) => {
    const name = txt(b.name, 200);
    if (!name) throw fail(400, 'Omschrijving van het materiaal is verplicht.');
    return {
      grp: txt(b.grp, 60) || 'Algemeen', name, supplier_id: idOrNull(b.supplier_id), alt_supplier_id: idOrNull(b.alt_supplier_id),
      wholesaler_id: idOrNull(b.wholesaler_id), url: url(b.url, 'Webshoplink'), alt_url: url(b.alt_url, 'Webshoplink alternatief'),
      lead_time: txt(b.lead_time, 120), note: txt(b.note, 1000),
    };
  };

  router.get('/', wrap(async (req, res) => {
    const suppliers = (await pool.query('SELECT * FROM suppliers ORDER BY lower(name)')).rows;
    const items = (await pool.query('SELECT * FROM material_items ORDER BY lower(grp), lower(name)')).rows;
    if (suppliers.some((s) => s.webshop_url && !s.icon_checked_at)) fillIcons();
    res.json({ suppliers, items });
  }));

  // leveranciers
  router.post('/suppliers', wrap(async (req, res) => {
    const s = cleanSupplier(req.body || {});
    const r = await pool.query(
      `INSERT INTO suppliers (name, kind, webshop_url, customer_number, contact_name, phone, email, note, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [s.name, s.kind, s.webshop_url, s.customer_number, s.contact_name, s.phone, s.email, s.note, who(req)]);
    fillIcons();
    res.json({ supplier: r.rows[0] });
  }));
  // leveranciers overnemen uit Nuttige links (namen die nog niet bestaan)
  router.post('/suppliers/import-links', wrap(async (req, res) => {
    const ids = Array.isArray((req.body || {}).linkIds) ? req.body.linkIds.map(Number).filter(Number.isInteger) : [];
    if (!ids.length) throw fail(400, 'Geen links gekozen.');
    const links = (await pool.query('SELECT * FROM useful_links WHERE id = ANY($1::int[])', [ids])).rows;
    let added = 0;
    for (const l of links) {
      // eslint-disable-next-line no-await-in-loop
      const exists = (await pool.query('SELECT 1 FROM suppliers WHERE lower(name) = lower($1)', [l.title])).rows.length;
      if (exists) continue;
      // eslint-disable-next-line no-await-in-loop
      await pool.query(
        `INSERT INTO suppliers (name, kind, webshop_url, customer_number, note, icon, icon_checked_at, created_by)
         VALUES ($1,'leverancier',$2,$3,$4,$5,$6,$7)`,
        [l.title.slice(0, 120), l.url, l.username, l.note, l.icon || null, l.icon_checked_at || null, who(req)]);
      added += 1;
    }
    fillIcons();
    res.json({ added });
  }));
  router.post('/suppliers/:id', wrap(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw fail(400, 'Ongeldige leverancier.');
    if (req.body && req.body.delete === true) {
      await pool.query('DELETE FROM suppliers WHERE id = $1', [id]);
      return res.json({ ok: true });
    }
    const s = cleanSupplier(req.body || {});
    const r = await pool.query(
      `UPDATE suppliers SET name=$2, kind=$3, webshop_url=$4, customer_number=$5, contact_name=$6, phone=$7, email=$8, note=$9,
         updated_by=$10, updated_at=now(),
         icon_checked_at = CASE WHEN webshop_url IS DISTINCT FROM $4 THEN NULL ELSE icon_checked_at END,
         icon = CASE WHEN webshop_url IS DISTINCT FROM $4 THEN NULL ELSE icon END
       WHERE id=$1 RETURNING *`,
      [id, s.name, s.kind, s.webshop_url, s.customer_number, s.contact_name, s.phone, s.email, s.note, who(req)]);
    if (!r.rows[0]) throw fail(404, 'Leverancier niet gevonden.');
    fillIcons();
    res.json({ supplier: r.rows[0] });
  }));

  // materiaal
  router.post('/items', wrap(async (req, res) => {
    const i = cleanItem(req.body || {});
    const r = await pool.query(
      `INSERT INTO material_items (grp, name, supplier_id, alt_supplier_id, wholesaler_id, url, alt_url, lead_time, note, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [i.grp, i.name, i.supplier_id, i.alt_supplier_id, i.wholesaler_id, i.url, i.alt_url, i.lead_time, i.note, who(req)]);
    res.json({ item: r.rows[0] });
  }));
  router.post('/items/:id', wrap(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw fail(400, 'Ongeldig materiaal.');
    if (req.body && req.body.delete === true) {
      await pool.query('DELETE FROM material_items WHERE id = $1', [id]);
      return res.json({ ok: true });
    }
    const i = cleanItem(req.body || {});
    const r = await pool.query(
      `UPDATE material_items SET grp=$2, name=$3, supplier_id=$4, alt_supplier_id=$5, wholesaler_id=$6, url=$7, alt_url=$8, lead_time=$9, note=$10,
         updated_by=$11, updated_at=now() WHERE id=$1 RETURNING *`,
      [id, i.grp, i.name, i.supplier_id, i.alt_supplier_id, i.wholesaler_id, i.url, i.alt_url, i.lead_time, i.note, who(req)]);
    if (!r.rows[0]) throw fail(404, 'Materiaal niet gevonden.');
    res.json({ item: r.rows[0] });
  }));
  return router;
}

module.exports = buildMaterialsRouter;
