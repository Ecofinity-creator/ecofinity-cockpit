const express = require('express');

/** /api/materials — welk materiaal bestellen we bij welke leverancier/groothandel (met webshoplinks). */
function buildMaterialsRouter({ pool, getClient = () => null, findIcon = require('../links/iconFinder').findIcon }) {
  const router = express.Router();
  const { extractContactInfo } = require('../quotes/quoteHelpers');
  const norm = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/\b(bv|bvba|nv|vof|srl|sa|bvba|cvba|gmbh|ltd|benelux|belgium|belgie)\b/g, '').replace(/[^a-z0-9]+/g, '');

  /** Bedrijven in Teamleader met deze naam, met website, telefoon, e-mail en (indien te vinden) contactpersoon. */
  const lookupTeamleader = async (q) => {
    const client = getClient();
    if (!client) throw fail(503, 'Teamleader is niet gekoppeld.');
    const res = await client.call('companies.list', { filter: { term: q }, page: { size: 8, number: 1 } });
    const out = [];
    for (const c of res.data || []) {
      let full = c;
      try { full = (await client.call('companies.info', { id: c.id })).data || c; } catch (e) { /* lijstgegevens volstaan */ } // eslint-disable-line no-await-in-loop
      const info = extractContactInfo(full) || { phones: [], emails: [], addresses: [] };
      let contactName = null;
      try {
        const cs = await client.call('contacts.list', { filter: { company_id: c.id }, page: { size: 1, number: 1 } }); // eslint-disable-line no-await-in-loop
        const k = (cs.data || [])[0];
        if (k) contactName = [k.first_name, k.last_name].filter(Boolean).join(' ') || null;
      } catch (e) { /* contactpersoon is optioneel */ }
      out.push({
        companyId: c.id, name: full.name || c.name, website: full.website || null,
        phone: info.phones[0] ? info.phones[0].number : null, email: info.emails[0] || null,
        address: info.addresses[0] ? info.addresses[0].text : null, contactName,
      });
    }
    return out;
  };
  /** Na aanmaken: zelf zoeken in Teamleader en lege velden aanvullen bij een duidelijke treffer. */
  const enrichFromTeamleader = async (id) => {
    try {
      if (!getClient()) return;
      const s = (await pool.query('SELECT * FROM suppliers WHERE id = $1', [id])).rows[0];
      if (!s || s.teamleader_company_id) return;
      const hits = await lookupTeamleader(s.name);
      const exact = hits.filter((h) => norm(h.name) === norm(s.name));
      const hit = exact.length === 1 ? exact[0] : (hits.length === 1 && (norm(hits[0].name).includes(norm(s.name)) || norm(s.name).includes(norm(hits[0].name))) ? hits[0] : null);
      if (!hit) return;
      const site = hit.website ? (/^https?:\/\//i.test(hit.website) ? hit.website : `https://${hit.website}`) : null;
      await pool.query(
        `UPDATE suppliers SET teamleader_company_id = $2,
           webshop_url = COALESCE(webshop_url, $3), phone = COALESCE(phone, $4), email = COALESCE(email, $5), contact_name = COALESCE(contact_name, $6),
           icon_checked_at = CASE WHEN webshop_url IS NULL AND $3::text IS NOT NULL THEN NULL ELSE icon_checked_at END
         WHERE id = $1`, [id, hit.companyId, site, hit.phone, hit.email, hit.contactName]);
      fillIcons(); // eslint-disable-line no-use-before-define
    } catch (e) { console.warn('[materiaal] Teamleader-gegevens ophalen mislukt:', e.message); }
  };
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
    const reminderEmail = txt(b.reminder_email, 200);
    if (reminderEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(reminderEmail)) throw fail(400, 'Ongeldig e-mailadres voor rappels.');
    return {
      name, kind: KINDS.includes(b.kind) ? b.kind : 'leverancier', webshop_url: url(b.webshop_url, 'Webshop'), webshop_login: txt(b.webshop_login, 120),
      teamleader_company_id: txt(b.teamleader_company_id, 64),
      customer_number: txt(b.customer_number, 80), contact_name: txt(b.contact_name, 120), phone: txt(b.phone, 60), email, note: txt(b.note, 1000),
      reminder_email: reminderEmail,
      mail_domains: txt(b.mail_domains, 300) ? txt(b.mail_domains, 300).toLowerCase().split(/[\s,;]+/).map((d) => d.replace(/^@/, '')).filter((d) => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(d)).join(', ') || null : null,
    };
  };
  const cleanItem = (b) => {
    const name = txt(b.name, 200);
    if (!name) throw fail(400, 'Omschrijving van het materiaal is verplicht.');
    return {
      grp: txt(b.grp, 60) || 'Algemeen', name, supplier_id: idOrNull(b.supplier_id), alt_supplier_id: idOrNull(b.alt_supplier_id),
      wholesaler_id: idOrNull(b.wholesaler_id), alt_wholesaler_id: idOrNull(b.alt_wholesaler_id), url: url(b.url, 'Webshoplink'), alt_url: url(b.alt_url, 'Webshoplink alternatief'),
      lead_time: txt(b.lead_time, 120), note: txt(b.note, 1000),
      supplier_ref: txt(b.supplier_ref, 60), wholesaler_ref: txt(b.wholesaler_ref, 60),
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
      `INSERT INTO suppliers (name, kind, webshop_url, customer_number, contact_name, phone, email, note, webshop_login, teamleader_company_id, created_by, reminder_email, mail_domains)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
      [s.name, s.kind, s.webshop_url, s.customer_number, s.contact_name, s.phone, s.email, s.note, s.webshop_login, s.teamleader_company_id, who(req), s.reminder_email, s.mail_domains]);
    fillIcons();
    if (!s.teamleader_company_id) enrichFromTeamleader(r.rows[0].id);
    res.json({ supplier: r.rows[0] });
  }));
  // gegevens van een leverancier opzoeken in Teamleader (bedrijven)
  router.get('/suppliers/lookup', wrap(async (req, res) => {
    const q = txt(req.query.q, 80);
    if (!q || q.length < 2) return res.json({ results: [] });
    res.json({ results: await lookupTeamleader(q) });
  }));
  // leveranciers overnemen uit Nuttige links (namen die nog niet bestaan)
  router.post('/suppliers/import-links', wrap(async (req, res) => {
    const ids = Array.isArray((req.body || {}).linkIds) ? req.body.linkIds.map(Number).filter(Number.isInteger) : [];
    if (!ids.length) throw fail(400, 'Geen links gekozen.');
    const links = (await pool.query('SELECT * FROM useful_links WHERE id = ANY($1::int[])', [ids])).rows;
    let added = 0;
    const ins = [];
    for (const l of links) {
      // eslint-disable-next-line no-await-in-loop
      const exists = (await pool.query('SELECT 1 FROM suppliers WHERE lower(name) = lower($1)', [l.title])).rows.length;
      if (exists) continue;
      // eslint-disable-next-line no-await-in-loop
      const r = await pool.query(
        `INSERT INTO suppliers (name, kind, webshop_url, webshop_login, note, icon, icon_checked_at, created_by)
         VALUES ($1,'leverancier',$2,$3,$4,$5,$6,$7) RETURNING id`,
        [l.title.slice(0, 120), l.url, l.username, l.note, l.icon || null, l.icon_checked_at || null, who(req)]);
      added += 1;
      ins.push(r.rows[0].id);
    }
    fillIcons();
    (async () => { for (const id of ins) await enrichFromTeamleader(id); })(); // eslint-disable-line no-await-in-loop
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
         updated_by=$10, updated_at=now(), webshop_login=$11, teamleader_company_id=COALESCE($12, teamleader_company_id), reminder_email=$13, mail_domains=$14,
         icon_checked_at = CASE WHEN webshop_url IS DISTINCT FROM $4 THEN NULL ELSE icon_checked_at END,
         icon = CASE WHEN webshop_url IS DISTINCT FROM $4 THEN NULL ELSE icon END
       WHERE id=$1 RETURNING *`,
      [id, s.name, s.kind, s.webshop_url, s.customer_number, s.contact_name, s.phone, s.email, s.note, who(req), s.webshop_login, s.teamleader_company_id, s.reminder_email, s.mail_domains]);
    if (!r.rows[0]) throw fail(404, 'Leverancier niet gevonden.');
    fillIcons();
    res.json({ supplier: r.rows[0] });
  }));

  // materiaal
  router.post('/items', wrap(async (req, res) => {
    const i = cleanItem(req.body || {});
    const r = await pool.query(
      `INSERT INTO material_items (grp, name, supplier_id, alt_supplier_id, wholesaler_id, url, alt_url, lead_time, note, created_by, alt_wholesaler_id, supplier_ref, wholesaler_ref)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
      [i.grp, i.name, i.supplier_id, i.alt_supplier_id, i.wholesaler_id, i.url, i.alt_url, i.lead_time, i.note, who(req), i.alt_wholesaler_id, i.supplier_ref, i.wholesaler_ref]);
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
         updated_by=$11, updated_at=now(), alt_wholesaler_id=$12, supplier_ref=$13, wholesaler_ref=$14 WHERE id=$1 RETURNING *`,
      [id, i.grp, i.name, i.supplier_id, i.alt_supplier_id, i.wholesaler_id, i.url, i.alt_url, i.lead_time, i.note, who(req), i.alt_wholesaler_id, i.supplier_ref, i.wholesaler_ref]);
    if (!r.rows[0]) throw fail(404, 'Materiaal niet gevonden.');
    res.json({ item: r.rows[0] });
  }));
  return router;
}

module.exports = buildMaterialsRouter;
