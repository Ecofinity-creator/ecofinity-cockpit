const express = require('express');
const cors = require('cors');
const { extractContactInfo } = require('../quotes/quoteHelpers');

/**
 * Interventies (dringend), losse werkjes (als er eens tijd is) en uitleningen. Gegevens staan enkel in de cockpit; klanten
 * worden opgezocht in Teamleader (contacts.list / companies.list met zoekterm).
 * Alles enkel vanaf de cockpit-origin (zelfde regel als de offerte-opvolging).
 */
const INTERVENTION_STATUS = ['open', 'ingepland', 'afgewerkt', 'geannuleerd'];
const URGENCY = ['normaal', 'dringend'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function buildWorkItemsRouter({ client, pool, allowedOrigins, loanReminders = null }) {
  const router = express.Router();
  const isAllowed = (origin) => !origin || allowedOrigins.includes(origin);
  const corsMw = cors({ origin: (origin, cb) => cb(null, isAllowed(origin)) });
  router.use(corsMw);
  router.use(express.json());
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!isAllowed(req.get('origin'))) return res.status(403).json({ error: 'Enkel vanuit de cockpit.' });
    return next();
  });
  const fail = (status, message) => Object.assign(new Error(message), { status });
  const wrap = (fn) => async (req, res) => {
    try { res.json(await fn(req)); } catch (err) {
      const status = err.status && err.status < 500 ? err.status : 502;
      console.error('[werk]', err.message);
      res.status(status).json({ error: err.message });
    }
  };
  const text = (v, max = 500) => (v == null ? null : String(v).trim().slice(0, max) || null);
  const date = (v, label) => {
    if (v == null || v === '') return null;
    if (!DATE_RE.test(String(v))) throw fail(400, `Ongeldige datum (${label}).`);
    return String(v);
  };
  const author = (b) => text(b.author, 80);
  const customerFields = (c) => {
    if (!c || !text(c.name, 200)) throw fail(400, 'Klant ontbreekt.');
    const type = ['contact', 'company'].includes(c.type) ? c.type : null;
    return {
      customer_type: type,
      customer_id: type && /^[A-Za-z0-9-]{1,64}$/.test(String(c.id || '')) ? String(c.id) : null,
      customer_name: text(c.name, 200),
      customer_phone: text(c.phone, 60),
      customer_address: text(c.address, 300),
    };
  };
  const EMAIL_RE = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;
  const email = (v) => {
    const e = text(v, 200);
    if (e && !EMAIL_RE.test(e)) throw fail(400, 'Ongeldig e-mailadres.');
    return e ? e.toLowerCase() : null;
  };

  /** Medewerkers uit Teamleader (users.list, enkel actieve), 1 uur gecachet. */
  let usersCache = null;
  const getUsers = async () => {
    if (usersCache && Date.now() - usersCache.at < 60 * 60 * 1000) return usersCache.list;
    const all = await client.listAll('users', { filter: { status: ['active'] } });
    const list = all.filter((u) => !u.status || u.status === 'active')
      .map((u) => ({ id: u.id, name: [u.first_name, u.last_name].filter(Boolean).join(' ') || u.email || u.id }))
      .sort((a, b) => a.name.localeCompare(b.name, 'nl'));
    usersCache = { list, at: Date.now() };
    return list;
  };
  router.get('/users', wrap(() => getUsers()));
  /** { id } -> { id, name } (enkel gekende medewerkers); null/'' = leeg. */
  const userRef = async (v, label) => {
    if (v == null || v === '') return { id: null, name: null };
    const u = (await getUsers()).find((x) => x.id === String(v));
    if (!u) throw fail(400, `Onbekende medewerker (${label}).`);
    return u;
  };

  /** Klant zoeken in Teamleader (contacten + bedrijven). */
  router.get('/customers', wrap(async (req) => {
    const q = text(req.query.q, 80);
    if (!q || q.length < 2) return [];
    const out = [];
    const errors = [];
    for (const [endpoint, type] of [['contacts.list', 'contact'], ['companies.list', 'company']]) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const res = await client.call(endpoint, { filter: { term: q }, page: { size: 8, number: 1 } });
        for (const c of res.data || []) {
          const info = extractContactInfo(c) || { phones: [], emails: [], addresses: [] };
          out.push({
            type, id: c.id,
            name: type === 'company' ? c.name : [c.first_name, c.last_name].filter(Boolean).join(' '),
            phone: info.phones[0] ? info.phones[0].number : null,
            email: info.emails[0] || null,
            address: info.addresses[0] ? info.addresses[0].text : null,
          });
        }
      } catch (err) { errors.push(`${type}: ${err.message}`); }
    }
    if (!out.length && errors.length === 2) throw fail(502, `Zoeken in Teamleader mislukt (${errors.join('; ')})`);
    return out;
  }));

  // ---------- Interventies (dringend) en losse werkjes: zelfde tabel, kolom kind ----------
  const ivRoutes = (path, kind) => {
  router.get(`/${path}`, wrap(async (req) => {
    const all = req.query.status === 'all';
    return (await pool.query(
      `SELECT * FROM interventions WHERE kind = $1 ${all ? '' : "AND status IN ('open','ingepland')"}
       ORDER BY CASE urgency WHEN 'dringend' THEN 0 ELSE 1 END, created_at ASC LIMIT 500`, [kind])).rows;
  }));
  router.post(`/${path}`, wrap(async (req) => {
    const b = req.body || {};
    const c = customerFields(b.customer);
    const description = text(b.description, 1000);
    if (!description) throw fail(400, 'Omschrijving ontbreekt.');
    const urgency = URGENCY.includes(b.urgency) ? b.urgency : 'normaal';
    const r = await pool.query(
      `INSERT INTO interventions (customer_type, customer_id, customer_name, customer_phone, customer_address, description, urgency, planned_date, status, note, created_by, updated_by, kind)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11,$12) RETURNING *`,
      [c.customer_type, c.customer_id, c.customer_name, c.customer_phone, c.customer_address, description, urgency,
        date(b.plannedDate, 'ingepland op'), b.plannedDate ? 'ingepland' : 'open', text(b.note), author(b), kind]);
    return r.rows[0];
  }));
  router.post(`/${path}/:id`, wrap(async (req) => {
    const id = parseInt(req.params.id, 10);
    if (!(id > 0)) throw fail(400, 'Ongeldig ID.');
    const b = req.body || {};
    const sets = []; const vals = [id];
    const set = (col, v) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
    if (b.customer) { const c = customerFields(b.customer); Object.entries(c).forEach(([k, v]) => set(k, v)); }
    if ('description' in b) { const d = text(b.description, 1000); if (!d) throw fail(400, 'Omschrijving ontbreekt.'); set('description', d); }
    if ('urgency' in b) { if (!URGENCY.includes(b.urgency)) throw fail(400, 'Ongeldige urgentie.'); set('urgency', b.urgency); }
    if ('plannedDate' in b) set('planned_date', date(b.plannedDate, 'ingepland op'));
    if ('status' in b) {
      if (!INTERVENTION_STATUS.includes(b.status)) throw fail(400, 'Ongeldige status.');
      set('status', b.status);
      // afgewerkt/geannuleerd: moment + wie bijhouden (enkel bij de overgang); terug open: wissen
      if (['afgewerkt', 'geannuleerd'].includes(b.status)) {
        vals.push(b.status); const p = vals.length; vals.push(author(b)); const q = vals.length;
        sets.push(`done_at = CASE WHEN status = $${p} AND done_at IS NOT NULL THEN done_at ELSE now() END`);
        sets.push(`done_by = CASE WHEN status = $${p} AND done_at IS NOT NULL THEN done_by ELSE $${q} END`);
      } else { sets.push('done_at = NULL'); sets.push('done_by = NULL'); }
    }
    if ('note' in b) set('note', text(b.note));
    if (!sets.length) throw fail(400, 'Niets te wijzigen.');
    set('updated_by', author(b)); sets.push('updated_at = now()');
    vals.push(kind);
    const r = await pool.query(`UPDATE interventions SET ${sets.join(', ')} WHERE id = $1 AND kind = $${vals.length} RETURNING *`, vals);
    if (!r.rows.length) throw fail(404, 'Niet gevonden.');
    return r.rows[0];
  }));
  };
  ivRoutes('interventions', 'interventie');
  ivRoutes('werkjes', 'werkje');

  // ---------- Uitleningen ----------
  router.get('/loans', wrap(async (req) => {
    const all = req.query.status === 'all';
    // ontbrekende e-mailadressen op de achtergrond uit Teamleader aanvullen (zichtbaar bij de volgende keer laden)
    if (loanReminders) loanReminders.fillMissingEmails(5).catch((e) => console.warn('[uitleningen] e-mail aanvullen:', e.message));
    return (await pool.query(
      `SELECT * FROM loans ${all ? '' : 'WHERE returned_on IS NULL'}
       ORDER BY (returned_on IS NULL) DESC, expected_back ASC NULLS LAST, loaned_on ASC LIMIT 500`)).rows;
  }));
  router.get('/loans/:id', wrap(async (req) => {
    const id = parseInt(req.params.id, 10);
    if (!(id > 0)) throw fail(400, 'Ongeldig ID.');
    const r = await pool.query('SELECT * FROM loans WHERE id = $1', [id]);
    if (!r.rows.length) throw fail(404, 'Niet gevonden.');
    return r.rows[0];
  }));
  router.post('/loans', wrap(async (req) => {
    const b = req.body || {};
    const c = customerFields(b.customer);
    const item = text(b.item, 300);
    if (!item) throw fail(400, 'Wat werd uitgeleend?');
    const by = await userRef(b.loanedById, 'uitgeleend door');
    const r = await pool.query(
      `INSERT INTO loans (customer_type, customer_id, customer_name, customer_phone, customer_address, item, loaned_on, expected_back, note, created_by, updated_by, loaned_by_id, loaned_by_name, customer_email, reminders_enabled)
       VALUES ($1,$2,$3,$4,$5,$6,COALESCE($7::date, CURRENT_DATE),$8,$9,$10,$10,$11,$12,$13,$14) RETURNING *`,
      [c.customer_type, c.customer_id, c.customer_name, c.customer_phone, c.customer_address, item,
        date(b.loanedOn, 'uitgeleend op'), date(b.expectedBack, 'verwacht terug'), text(b.note), author(b), by.id, by.name,
        email(b.customer && b.customer.email), b.remindersEnabled !== false]);
    const loan = r.rows[0];
    // bevestigingsmail naar de klant; lukt die niet, dan blijft de uitlening toch bewaard
    if (b.sendConfirmation !== false && loanReminders && loan && loan.customer_email) {
      try {
        const res = await loanReminders.sendConfirmation(loan, { author: (req.user && req.user.name) || author(b) });
        return { ...loan, confirmation: { sent: !!res.sent, to: res.to || null, reason: res.reason || null } };
      } catch (err) { return { ...loan, confirmation: { sent: false, error: err.message } }; }
    }
    return loan;
  }));
  router.post('/loans/:id', wrap(async (req) => {
    const id = parseInt(req.params.id, 10);
    if (!(id > 0)) throw fail(400, 'Ongeldig ID.');
    const b = req.body || {};
    const sets = []; const vals = [id];
    const set = (col, v) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
    if (b.customer) { const c = customerFields(b.customer); Object.entries(c).forEach(([k, v]) => set(k, v)); }
    if (b.customer && 'email' in b.customer) set('customer_email', email(b.customer.email));
    if ('remindersEnabled' in b) set('reminders_enabled', b.remindersEnabled !== false);
    if ('item' in b) { const it = text(b.item, 300); if (!it) throw fail(400, 'Wat werd uitgeleend?'); set('item', it); }
    if ('loanedOn' in b) { const d = date(b.loanedOn, 'uitgeleend op'); if (!d) throw fail(400, 'Uitgeleend op ontbreekt.'); set('loaned_on', d); }
    if ('expectedBack' in b) {
      set('expected_back', date(b.expectedBack, 'verwacht terug'));
      // nieuwe afspraak met de klant: herinneringen opnieuw tellen vanaf de nieuwe datum
      vals.push(vals[vals.length - 1]); const p = vals.length;
      sets.push(`reminder_count = CASE WHEN expected_back IS DISTINCT FROM $${p}::date THEN 0 ELSE reminder_count END`);
      sets.push(`last_reminder_at = CASE WHEN expected_back IS DISTINCT FROM $${p}::date THEN NULL ELSE last_reminder_at END`);
    }
    if ('returnedOn' in b) set('returned_on', date(b.returnedOn, 'teruggebracht op'));
    if ('loanedById' in b) { const u = await userRef(b.loanedById, 'uitgeleend door'); set('loaned_by_id', u.id); set('loaned_by_name', u.name); }
    if ('receivedById' in b) { const u = await userRef(b.receivedById, 'aangenomen door'); set('received_by_id', u.id); set('received_by_name', u.name); }
    if ('note' in b) set('note', text(b.note));
    if (!sets.length) throw fail(400, 'Niets te wijzigen.');
    set('updated_by', author(b)); sets.push('updated_at = now()');
    const r = await pool.query(`UPDATE loans SET ${sets.join(', ')} WHERE id = $1 RETURNING *`, vals);
    if (!r.rows.length) throw fail(404, 'Niet gevonden.');
    return r.rows[0];
  }));

  // ---------- Herinneringsmails uitleningen ----------
  const needMail = () => { if (!loanReminders) throw fail(503, 'Mailen is niet beschikbaar.'); return loanReminders; };
  const loanId = (req) => { const id = parseInt(req.params.id, 10); if (!(id > 0)) throw fail(400, 'Ongeldig ID.'); return id; };
  const canConfigure = (req) => { if (req.user && !['admin', 'supervisor'].includes(req.user.role)) throw fail(403, 'Enkel voor supervisors en beheerders.'); };
  router.get('/loan-reminders/config', wrap(async () => {
    const svc = needMail();
    const { PLACEHOLDERS, DEFAULTS } = require('../mail/loanReminderService');
    return { configured: svc.configured, config: await svc.getConfig(), placeholders: PLACEHOLDERS, defaults: DEFAULTS };
  }));
  router.post('/loan-reminders/config', wrap(async (req) => { canConfigure(req); return { ok: true, config: await needMail().saveConfig(req.body || {}) }; }));
  router.get('/loans/:id/reminder', wrap(async (req) => {
    const id = loanId(req);
    const svc = needMail();
    const [preview, log] = await Promise.all([svc.preview(id), svc.listForLoan(id)]);
    return { ...preview, log };
  }));
  router.post('/loans/:id/confirm', wrap(async (req) => needMail().sendConfirmation(loanId(req), { author: (req.user && req.user.name) || author(req.body || {}), force: true })));
  router.post('/loans/:id/remind', wrap(async (req) => {
    const b = req.body || {};
    return needMail().sendNow(loanId(req), { to: b.to, subject: b.subject, body: b.body, author: (req.user && req.user.name) || author(b) });
  }));

  return router;
}

module.exports = buildWorkItemsRouter;
