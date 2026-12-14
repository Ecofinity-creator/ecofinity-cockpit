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

function buildWorkItemsRouter({ client, pool, allowedOrigins, loanReminders = null, interventions = null }) {
  const { InterventionService } = require('../interventions/interventionService');
  const router = express.Router();
  const isAllowed = (origin) => !origin || allowedOrigins.includes(origin);
  const corsMw = cors({ origin: (origin, cb) => cb(null, isAllowed(origin)) });
  router.use(corsMw);
  router.use(express.json({ limit: '1mb' })); // werkbon met handtekening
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
  // Soort werk: een gewone gebruiker ziet enkel kaarten zonder soort of van een soort waarvoor hij aangeduid is.
  // ?mine=1 (de app) past dat ook toe op supervisors/beheerders.
  const isManager = (req) => !req.user || ['admin', 'supervisor'].includes(req.user.role);
  const limitToUser = (req) => req.user && (!isManager(req) || req.query.mine === '1') ? Number(req.user.id) : null;
  const VISIBLE_SQL = (n) => `(i.work_type_id IS NULL OR EXISTS (SELECT 1 FROM work_types w WHERE w.id = i.work_type_id AND $${n}::int = ANY(w.user_ids)))`;
  const workTypeId = async (v) => {
    if (v == null || v === '') return null;
    const n = parseInt(v, 10);
    if (!(n > 0) || !(await pool.query('SELECT 1 FROM work_types WHERE id = $1', [n])).rows.length) throw fail(400, 'Onbekende soort werk.');
    return n;
  };
  const ivRoutes = (path, kind) => {
  // open_points_key: oude automatische kaarten van openstaande punten; die horen enkel bij "Open punten"
  router.get(`/${path}`, wrap(async (req) => {
    const all = req.query.status === 'all';
    const uid = limitToUser(req);
    return (await pool.query(
      `SELECT i.*, i.workorder - 'signaturePng' AS workorder, w.name AS work_type_name FROM interventions i LEFT JOIN work_types w ON w.id = i.work_type_id
        WHERE i.kind = $1 AND i.open_points_key IS NULL ${all ? '' : "AND i.status IN ('open','ingepland')"} ${uid != null ? `AND ${VISIBLE_SQL(2)}` : ''}
       ORDER BY CASE i.urgency WHEN 'dringend' THEN 0 ELSE 1 END, i.created_at ASC LIMIT 500`, uid != null ? [kind, uid] : [kind])).rows;
  }));
  router.post(`/${path}`, wrap(async (req) => {
    const b = req.body || {};
    const c = customerFields(b.customer);
    const description = text(b.description, 1000);
    if (!description) throw fail(400, 'Omschrijving ontbreekt.');
    const urgency = URGENCY.includes(b.urgency) ? b.urgency : 'normaal';
    const r = await pool.query(
      `INSERT INTO interventions (customer_type, customer_id, customer_name, customer_phone, customer_address, description, urgency, planned_date, status, note, created_by, updated_by, kind, work_type_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11,$12,$13) RETURNING *`,
      [c.customer_type, c.customer_id, c.customer_name, c.customer_phone, c.customer_address, description, urgency,
        date(b.plannedDate, 'ingepland op'), b.plannedDate ? 'ingepland' : 'open', text(b.note), author(b) || (req.user && req.user.name) || null, kind, await workTypeId(b.workTypeId)]);
    let row = r.rows[0];
    if (kind === 'interventie') {
      const extra = InterventionService.extraFields({ ...(b.customer && b.customer.email ? { customerEmail: b.customer.email } : {}), ...b });
      const cols = Object.keys(extra);
      if (cols.length) {
        try {
          row = (await pool.query(`UPDATE interventions SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')} WHERE id = $1 RETURNING *`, [row.id, ...cols.map((c) => extra[c])])).rows[0];
        } catch (e) {
          if (e.code === '23505') { await pool.query('DELETE FROM interventions WHERE id = $1', [row.id]); throw fail(409, 'Van deze mail werd al een interventie gemaakt.'); }
          throw e;
        }
      }
      if (interventions && b.sendReceived) row.receivedMail = await interventions.sendReceived(row.id, author(b) || (req.user && req.user.name) || null);
    }
    return row;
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
        vals.push(b.status); const p = vals.length; vals.push(author(b) || (req.user && req.user.name) || null); const q = vals.length;
        sets.push(`done_at = CASE WHEN status = $${p} AND done_at IS NOT NULL THEN done_at ELSE now() END`);
        sets.push(`done_by = CASE WHEN status = $${p} AND done_at IS NOT NULL THEN done_by ELSE $${q} END`);
      } else { sets.push('done_at = NULL'); sets.push('done_by = NULL'); }
    }
    if ('note' in b) set('note', text(b.note));
    if ('workTypeId' in b) set('work_type_id', await workTypeId(b.workTypeId));
    if (kind === 'interventie') Object.entries(InterventionService.extraFields(b)).forEach(([k, v]) => set(k, v));
    if (!sets.length) throw fail(400, 'Niets te wijzigen.');
    set('updated_by', author(b) || (req.user && req.user.name) || null); sets.push('updated_at = now()');
    vals.push(kind);
    const uid = limitToUser(req);
    if (uid != null) vals.push(uid);
    const r = await pool.query(`UPDATE interventions i SET ${sets.join(', ')} WHERE i.id = $1 AND i.kind = $${uid != null ? vals.length - 1 : vals.length}
      ${uid != null ? `AND ${VISIBLE_SQL(vals.length)}` : ''} RETURNING *`, vals);
    if (!r.rows.length) throw fail(404, 'Niet gevonden.');
    return r.rows[0];
  }));
  };
  // ---------- interventies: extra's (vóór ivRoutes, anders vangt /:id deze paden op) ----------
  if (interventions) {
    const manage = (req) => { if (!isManager(req)) throw fail(403, 'Enkel voor supervisors en beheerders.'); };
    const who = (req) => author(req.body || {}) || (req.user && req.user.name) || null;
    router.get('/interventions/alerts', wrap(() => interventions.alerts()));
    router.get('/interventions/settings', wrap(() => interventions.settingsView()));
    router.post('/interventions/settings', wrap((req) => { manage(req); return interventions.saveSettings(req.body || {}); }));
    router.get('/interventions/inbox', wrap(() => interventions.inboxList()));
    router.get('/interventions/inbox/:msgId', wrap((req) => interventions.inboxMessage(req.params.msgId)));
    router.get('/interventions/projects', wrap((req) => interventions.customerProjects(req.query.customerId)));
    router.get('/interventions/:id/detail', wrap((req) => interventions.get(req.params.id)));
    router.get('/interventions/:id/signature', async (req, res) => {
      try {
        const r = await pool.query(`SELECT workorder->>'signaturePng' AS png FROM interventions WHERE id = $1 AND kind = 'interventie'`, [parseInt(req.params.id, 10) || 0]);
        const png = r.rows[0] && r.rows[0].png;
        if (!png) return res.status(404).json({ error: 'Geen handtekening.' });
        res.set('Content-Type', 'image/png').send(Buffer.from(png.split(',')[1], 'base64'));
      } catch (e) { res.status(500).json({ error: e.message }); }
    });
    // werkbon (app): bewaren + afwerken (verslagmail, conceptfactuur bij betalend)
    router.post('/interventions/:id/werkbon', wrap((req) => {
      const b = req.body || {};
      return interventions.saveWorkOrder(req.params.id, b, { user: req.user, finish: b.finish !== false, sendReport: b.sendReport !== false, invoice: b.invoice !== false });
    }));
    router.post('/interventions/:id/mail-received', wrap((req) => interventions.sendReceived(req.params.id, who(req))));
    router.post('/interventions/:id/mail-report', wrap((req) => interventions.sendReport(req.params.id, who(req))));
    router.post('/interventions/:id/invoice', wrap((req) => { manage(req); return interventions.createInvoice(req.params.id, who(req)); }));
  }
  ivRoutes('interventions', 'interventie');
  ivRoutes('werkjes', 'werkje');

  // ---------- Soort werk (wie voert wat uit) ----------
  router.get('/soorten', wrap(async () => {
    const types = (await pool.query('SELECT id, name, user_ids, active FROM work_types ORDER BY active DESC, name')).rows;
    const users = (await pool.query('SELECT id, name, role FROM users WHERE active ORDER BY name').catch(() => ({ rows: [] }))).rows;
    return { types, users };
  }));
  router.post('/soorten', wrap(async (req) => {
    if (!isManager(req)) throw fail(403, 'Enkel voor supervisors en beheerders.');
    const b = req.body || {};
    const name = text(b.name, 80);
    if (!name) throw fail(400, 'Naam ontbreekt.');
    const ids = [...new Set((Array.isArray(b.userIds) ? b.userIds : []).map((x) => parseInt(x, 10)).filter((x) => x > 0))].slice(0, 100);
    const id = b.id ? parseInt(b.id, 10) : null;
    try {
      const r = id
        ? await pool.query('UPDATE work_types SET name = $2, user_ids = $3, active = $4 WHERE id = $1 RETURNING *', [id, name, ids, b.active !== false])
        : await pool.query('INSERT INTO work_types (name, user_ids) VALUES ($1, $2) RETURNING *', [name, ids]);
      if (!r.rows.length) throw fail(404, 'Niet gevonden.');
      return r.rows[0];
    } catch (e) { if (e.code === '23505') throw fail(409, 'Deze soort bestaat al.'); throw e; }
  }));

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
