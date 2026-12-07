/**
 * Openstaande punten (losse eindjes) op het einde van een project.
 *
 *  - Een punt hangt aan een project, maar wordt getoond per KLANT (customer_key): bij een volgend
 *    bezoek aan dezelfde klant komen alle open punten van al zijn projecten boven.
 *  - Komende afspraken bij klanten met open punten komen uit de Teamleader-agenda (dezelfde
 *    events.list als de agendasync, geen extra oproepen). Per afspraak:
 *      * de puntenlijst staat in de beschrijving van de afspraak (tussen vaste markeringen, de rest
 *        van de beschrijving blijft staan);
 *      * de avond voordien (vanaf 18 u) krijgen de ingeplande medewerkers een mail.
 *  - Open punten zonder komend bezoek -> automatisch een kaart bij "Losse werkjes".
 *    Alles opgelost -> die kaart gaat op afgewerkt.
 */
const TZ = 'Europe/Brussels';
const STATUS = ['open', 'opgelost', 'geschrapt'];
const MARK_START = '— OPENSTAANDE PUNTEN (Ecofinity-cockpit) —';
const MARK_END = '— einde openstaande punten —';
const REMIND_HOUR = 18;
const MAX_DESC_UPDATES = 25; // per ronde (rate limit Teamleader)

const FMT_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: TZ });
const FMT_HOUR = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hourCycle: 'h23' });
const FMT_TIME = new Intl.DateTimeFormat('nl-BE', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false });
const FMT_LONG = new Intl.DateTimeFormat('nl-BE', { timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long' });
const dayOf = (d) => FMT_DAY.format(d instanceof Date ? d : new Date(d));
const addDays = (iso, n) => new Date(Date.parse(`${iso}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);

const fail = (status, message) => Object.assign(new Error(message), { status });
const text = (v, max) => (v == null ? null : String(v).replace(/\r/g, '').trim().slice(0, max) || null);
const normName = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
const normLoose = (s) => normName(s).normalize('NFD').replace(/[̀-ͯ]/g, '');
const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Klantsleutel (zelfde regel als KEY_SQL). */
function customerKey({ customerTlId, customerTlType, customer }) {
  if (customerTlId) return `${customerTlType || 'x'}:${customerTlId}`;
  return `naam:${normName(customer)}`;
}
const KEY_SQL = `(CASE WHEN COALESCE(d.customer_tl_id, '') <> '' THEN COALESCE(d.customer_tl_type, 'x') || ':' || d.customer_tl_id
                       ELSE 'naam:' || lower(trim(regexp_replace(COALESCE(d.customer, ''), '\\s+', ' ', 'g'))) END)`;

/** Tekstblok voor de beschrijving van een Teamleader-afspraak ('' = geen open punten). */
function descriptionBlock(points) {
  if (!points.length) return '';
  const lines = points.map((p) => {
    const extra = [p.material ? `mee te nemen: ${p.material}` : null, p.attempts && p.attempts.length ? `${p.attempts.length}× niet opgelost` : null].filter(Boolean);
    return `• ${p.text.replace(/\n+/g, ' ')}${extra.length ? ` (${extra.join('; ')})` : ''}`;
  });
  return `${MARK_START}\n${lines.join('\n')}\nAfvinken in de Ecofinity-app (Openstaande punten).\n${MARK_END}`;
}
/** Bestaande beschrijving zonder ons blok. */
function stripBlock(desc) {
  const s = String(desc || '');
  const a = s.indexOf(MARK_START);
  if (a < 0) return s.trim();
  const b = s.indexOf(MARK_END, a);
  const rest = (s.slice(0, a) + (b < 0 ? '' : s.slice(b + MARK_END.length))).replace(/\n{3,}/g, '\n\n');
  return rest.trim();
}
function withBlock(desc, block) {
  const base = stripBlock(desc);
  if (!block) return base;
  return base ? `${base}\n\n${block}` : block;
}
const hashOf = (s) => require('crypto').createHash('sha1').update(String(s)).digest('hex').slice(0, 16);

/**
 * Welke komende afspraken horen bij welke klant? Pure functie (getest).
 * customers: [{ key, customerTlId, dealIds:[], name }]; events: Teamleader events.list.
 */
function matchVisits(customers, events, today) {
  const out = [];
  for (const c of customers) {
    const name = normLoose(c.name);
    for (const e of events) {
      if (!e.starts_at || dayOf(e.ends_at || e.starts_at) < today) continue;
      const links = e.links || [];
      const linked = links.some((l) => (l.type === 'deal' && c.dealIds.includes(l.id))
        || (c.customerTlId && (l.type === 'contact' || l.type === 'company') && l.id === c.customerTlId));
      const byTitle = !links.length && name.length >= 5 && normLoose(e.title).includes(name);
      if (linked || byTitle) out.push({ key: c.key, ev: e });
    }
  }
  return out;
}

const pointView = (r) => ({
  id: Number(r.id), projectId: r.project_id, dealId: r.deal_id, customerKey: r.customer_key, customer: r.customer,
  text: r.text, material: r.material, status: r.status, source: r.source, attempts: r.attempts || [],
  createdBy: r.created_by, createdAt: r.created_at, closedBy: r.closed_by, closedAt: r.closed_at, closedNote: r.closed_note,
  projectTitle: r.project_title || null, photos: r.photo_count != null ? Number(r.photo_count) : undefined,
});
const visitView = (v) => ({
  eventId: v.event_id, customerKey: v.customer_key, title: v.title, date: v.starts_at ? dayOf(v.starts_at) : null,
  start: v.starts_at ? FMT_TIME.format(new Date(v.starts_at)) : null, users: v.user_names || null, userIds: v.user_ids || [],
  remindedAt: v.reminded_at || null, descError: v.desc_error || null,
});

class OpenPointsService {
  constructor({ pool, client = null, mailer = null, appUrl = null }) {
    this.pool = pool;
    this.client = client;
    this.mailer = mailer;
    this.appUrl = appUrl;
  }

  /* ---------- lezen ---------- */

  async _project(projectId) {
    const r = await this.pool.query(
      `SELECT p.project_id, p.deal_id, p.project_title, d.customer, d.customer_tl_id, d.customer_tl_type, d.title AS deal_title
         FROM projects p JOIN deals d ON d.deal_id = p.deal_id WHERE p.project_id = $1`, [projectId]);
    const p = r.rows[0];
    if (!p) throw fail(404, 'Project niet gevonden.');
    // klant-ID uit Teamleader halen als we die nog niet kennen (dan blijft de sleutel stabiel)
    if (p.customer_tl_id == null && this.client) {
      try {
        const d = (await this.client.call('deals.info', { id: p.deal_id })).data || {};
        const c = d.lead && d.lead.customer;
        p.customer_tl_id = c && c.id ? c.id : ''; p.customer_tl_type = c && c.type ? c.type : null;
        await this.pool.query('UPDATE deals SET customer_tl_id = $2, customer_tl_type = $3 WHERE deal_id = $1', [p.deal_id, p.customer_tl_id, p.customer_tl_type]);
      } catch (e) { /* naam als sleutel */ }
    }
    p.key = customerKey({ customerTlId: p.customer_tl_id, customerTlType: p.customer_tl_type, customer: p.customer });
    return p;
  }

  async _keyOfProject(projectId) {
    const r = await this.pool.query(`SELECT ${KEY_SQL} AS key FROM projects p JOIN deals d ON d.deal_id = p.deal_id WHERE p.project_id = $1`, [projectId]);
    return r.rows[0] ? r.rows[0].key : null;
  }

  async _points(where, args) {
    const r = await this.pool.query(
      `SELECT o.*, p.project_title, (SELECT count(*) FROM photos f WHERE f.kind = 'punt' AND f.entity_id = o.id) AS photo_count
         FROM open_points o LEFT JOIN projects p ON p.project_id = o.project_id
        WHERE ${where} ORDER BY o.created_at ASC, o.id ASC`, args);
    return r.rows.map(pointView);
  }

  async openForKey(key) { return this._points("o.customer_key = $1 AND o.status = 'open'", [key]); }

  /**
   * Punten bij een project: die van het project zelf (alle statussen, recentste gesloten eerst
   * beperkt) + open punten van andere projecten van dezelfde klant.
   */
  async forProject(projectId) {
    const key = await this._keyOfProject(projectId);
    const own = await this._points("o.project_id = $1 AND (o.status = 'open' OR o.closed_at > now() - interval '120 days')", [projectId]);
    const others = key ? (await this.openForKey(key)).filter((p) => p.projectId !== projectId) : [];
    const visits = key ? await this.visitsForKey(key) : [];
    return { customerKey: key, points: own, otherProjects: others, visits };
  }

  async forCustomer(key) {
    const k = text(key, 200);
    if (!k) throw fail(400, 'Klant ontbreekt.');
    const points = await this._points("o.customer_key = $1 AND (o.status = 'open' OR o.closed_at > now() - interval '60 days')", [k]);
    const projects = (await this.pool.query(
      `SELECT p.project_id, COALESCE(p.project_title, d.title) AS title, d.customer FROM projects p JOIN deals d ON d.deal_id = p.deal_id
        WHERE ${KEY_SQL} = $1 ORDER BY COALESCE(p.closed, FALSE), p.project_id DESC LIMIT 20`, [k])).rows;
    const customer = (points[0] && points[0].customer) || (projects[0] && projects[0].customer) || null;
    return { customerKey: k, customer, points, projects: projects.map((p) => ({ projectId: p.project_id, title: p.title })), visits: await this.visitsForKey(k) };
  }

  async visitsForKey(key) {
    const r = await this.pool.query(
      'SELECT * FROM open_point_visits WHERE customer_key = $1 AND COALESCE(ends_at, starts_at) >= now() - interval \'12 hours\' ORDER BY starts_at', [key]);
    return r.rows.map(visitView);
  }

  /** Overzicht voor de app/cockpit: klanten met open punten + hun eerstvolgende bezoek. */
  async overview() {
    const r = await this.pool.query(
      `SELECT customer_key, max(customer) AS customer, count(*)::int AS n, min(created_at) AS oldest,
              count(*) FILTER (WHERE material IS NOT NULL)::int AS with_material
         FROM open_points WHERE status = 'open' GROUP BY customer_key ORDER BY min(created_at)`);
    const v = (await this.pool.query(
      `SELECT DISTINCT ON (customer_key) * FROM open_point_visits WHERE COALESCE(ends_at, starts_at) >= now() - interval '12 hours'
        ORDER BY customer_key, starts_at`)).rows;
    const next = new Map(v.map((x) => [x.customer_key, visitView(x)]));
    const today = dayOf(new Date());
    const customers = r.rows.map((x) => ({ customerKey: x.customer_key, customer: x.customer, open: x.n, withMaterial: x.with_material, oldest: x.oldest, nextVisit: next.get(x.customer_key) || null }));
    const soon = customers.filter((c) => c.nextVisit && c.nextVisit.date && c.nextVisit.date <= addDays(today, 1))
      .sort((a, b) => `${a.nextVisit.date} ${a.nextVisit.start}`.localeCompare(`${b.nextVisit.date} ${b.nextVisit.start}`));
    return { today, soon, customers };
  }

  /** Aantal open punten per project en per klant (Kanban-badge, waarschuwing eindfase). */
  async countsByProject() {
    const r = await this.pool.query(`SELECT project_id, customer_key, count(*)::int AS n FROM open_points WHERE status = 'open' GROUP BY project_id, customer_key`);
    const byKey = new Map();
    for (const x of r.rows) byKey.set(x.customer_key, (byKey.get(x.customer_key) || 0) + x.n);
    return { byProject: new Map(r.rows.map((x) => [x.project_id, x.n])), byKey };
  }

  /* ---------- schrijven ---------- */

  async create(b, user, source = 'cockpit') {
    const clientId = text(b.clientId, 64);
    if (clientId && !/^[A-Za-z0-9-]{8,64}$/.test(clientId)) throw fail(400, 'Ongeldig punt (clientId).');
    if (clientId) {
      const ex = (await this.pool.query('SELECT id FROM open_points WHERE client_id = $1', [clientId])).rows[0];
      if (ex) return { id: Number(ex.id), duplicate: true };
    }
    const projectId = text(b.projectId, 64);
    if (!projectId) throw fail(400, 'Kies het project.');
    const t = text(b.text, 1000);
    if (!t) throw fail(400, 'Beschrijf wat er nog moet gebeuren.');
    const p = await this._project(projectId);
    const author = (user && user.name) || text(b.author, 80);
    const r = await this.pool.query(
      `INSERT INTO open_points (client_id, project_id, deal_id, customer_key, customer, text, material, source, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (client_id) DO NOTHING RETURNING id`,
      [clientId, projectId, p.deal_id, p.key, p.customer, t, text(b.material, 300), source === 'app' ? 'app' : 'cockpit', author]);
    const id = r.rows[0] ? Number(r.rows[0].id) : Number((await this.pool.query('SELECT id FROM open_points WHERE client_id = $1', [clientId])).rows[0].id);
    console.log(`[punten] #${id} ${p.customer}: nieuw punt (${author || 'onbekend'}, ${source})`);
    this._afterChange(p.key);
    return { id, customerKey: p.key, duplicate: false };
  }

  async _get(id) {
    const n = parseInt(id, 10);
    if (!(n > 0)) throw fail(400, 'Ongeldig ID.');
    const r = (await this.pool.query('SELECT * FROM open_points WHERE id = $1', [n])).rows[0];
    if (!r) throw fail(404, 'Punt niet gevonden.');
    return r;
  }

  async update(id, b, user) {
    const r = await this._get(id);
    if (r.status !== 'open') throw fail(409, 'Dit punt is al afgesloten.');
    const t = b.text !== undefined ? text(b.text, 1000) : r.text;
    if (!t) throw fail(400, 'De omschrijving mag niet leeg zijn.');
    const m = b.material !== undefined ? text(b.material, 300) : r.material;
    await this.pool.query('UPDATE open_points SET text = $2, material = $3, updated_at = now() WHERE id = $1', [r.id, t, m]);
    console.log(`[punten] #${r.id}: aangepast (${(user && user.name) || 'onbekend'})`);
    this._afterChange(r.customer_key);
    return { ok: true };
  }

  /**
   * Afvinken na een bezoek.
   *   outcome 'opgelost'      -> gesloten (notitie optioneel)
   *   outcome 'niet-opgelost' -> blijft open, poging bijgehouden (reden verplicht)
   *   outcome 'geschrapt'     -> gesloten zonder uitvoering (reden verplicht)
   *   outcome 'heropen'       -> terug open
   */
  async resolve(id, b, user) {
    const r = await this._get(id);
    const outcome = String(b.outcome || '');
    const note = text(b.note, 500);
    const by = (user && user.name) || text(b.author, 80) || null;
    if (outcome === 'opgelost' || outcome === 'geschrapt') {
      if (r.status !== 'open') return { ok: true, status: r.status, unchanged: true };
      if (outcome === 'geschrapt' && !note) throw fail(400, 'Geef een reden waarom het punt geschrapt wordt.');
      await this.pool.query('UPDATE open_points SET status = $2, closed_by = $3, closed_at = now(), closed_note = $4, updated_at = now() WHERE id = $1', [r.id, outcome, by, note]);
    } else if (outcome === 'niet-opgelost') {
      if (r.status !== 'open') throw fail(409, 'Dit punt is al afgesloten.');
      if (!note) throw fail(400, 'Waarom kon het niet opgelost worden?');
      await this.pool.query(
        `UPDATE open_points SET attempts = attempts || $2::jsonb, updated_at = now() WHERE id = $1`,
        [r.id, JSON.stringify([{ at: new Date().toISOString(), by, note }])]);
    } else if (outcome === 'heropen') {
      if (r.status === 'open') return { ok: true, status: 'open', unchanged: true };
      await this.pool.query("UPDATE open_points SET status = 'open', closed_by = NULL, closed_at = NULL, closed_note = NULL, updated_at = now() WHERE id = $1", [r.id]);
    } else throw fail(400, 'Ongeldige keuze.');
    console.log(`[punten] #${r.id} ${r.customer}: ${outcome} (${by || 'onbekend'})`);
    this._afterChange(r.customer_key);
    return { ok: true, status: outcome === 'niet-opgelost' || outcome === 'heropen' ? 'open' : outcome };
  }

  /** Na een wijziging: Teamleader-afspraken van die klant meteen bijwerken (op de achtergrond). */
  _afterChange(key) {
    if (!this.client) return;
    this.refreshDescriptions({ keys: [key] }).catch((e) => console.warn('[punten] afspraak bijwerken:', e.message));
  }

  /* ---------- Teamleader-afspraken ---------- */

  /** Blok voor de afspraak van dit project (appointmentService plakt het achter zijn eigen tekst). */
  async blockForProject(projectId) {
    const key = await this._keyOfProject(projectId);
    return key ? descriptionBlock(await this.openForKey(key)) : '';
  }

  async refreshDescriptions({ keys = null, limit = MAX_DESC_UPDATES } = {}) {
    if (!this.client) return { updated: 0 };
    const rows = (await this.pool.query(
      `SELECT * FROM open_point_visits WHERE COALESCE(ends_at, starts_at) >= now() - interval '12 hours' ${keys ? 'AND customer_key = ANY($1)' : ''} ORDER BY starts_at`,
      keys ? [keys] : [])).rows;
    const blocks = new Map();
    let updated = 0;
    for (const v of rows) {
      if (updated >= limit) break;
      if (!blocks.has(v.customer_key)) blocks.set(v.customer_key, descriptionBlock(await this.openForKey(v.customer_key))); // eslint-disable-line no-await-in-loop
      const block = blocks.get(v.customer_key);
      const h = block ? hashOf(block) : null;
      if (h === v.desc_hash) continue;
      try {
        const ev = (await this.client.call('events.info', { id: v.event_id })).data || {}; // eslint-disable-line no-await-in-loop
        const next = withBlock(ev.description, block);
        if (next !== String(ev.description || '').trim()) await this.client.call('events.update', { id: v.event_id, description: next }); // eslint-disable-line no-await-in-loop
        await this.pool.query('UPDATE open_point_visits SET desc_hash = $2, desc_error = NULL WHERE event_id = $1', [v.event_id, h]); // eslint-disable-line no-await-in-loop
        updated += 1;
      } catch (e) {
        await this.pool.query('UPDATE open_point_visits SET desc_error = $2 WHERE event_id = $1', [v.event_id, String(e.message).slice(0, 300)]); // eslint-disable-line no-await-in-loop
        console.warn(`[punten] afspraak ${v.event_id} bijwerken mislukt: ${e.message}`);
      }
    }
    return { updated };
  }

  /* ---------- elke sync-ronde (vanuit de agendasync) ---------- */

  /**
   * events: uit events.list (zelfde ronde als de agendasync); users: Map id -> naam.
   */
  async syncRound(events, users = new Map()) {
    // klantsleutel van open punten volgen (klant-ID kan later ingevuld zijn)
    await this.pool.query(
      `UPDATE open_points o SET customer_key = ${KEY_SQL}, updated_at = now()
         FROM deals d WHERE d.deal_id = o.deal_id AND o.status = 'open' AND o.customer_key <> ${KEY_SQL}`);
    const custRows = (await this.pool.query(
      `SELECT o.customer_key AS key, max(o.customer) AS name, array_agg(DISTINCT o.deal_id) AS deal_ids
         FROM open_points o WHERE o.status = 'open' GROUP BY o.customer_key`)).rows;
    // alle deals van die klanten (een bezoek voor een ander project telt ook)
    const keys = custRows.map((c) => c.key);
    const dealRows = keys.length ? (await this.pool.query(
      `SELECT ${KEY_SQL} AS key, d.deal_id, d.customer_tl_id FROM deals d WHERE ${KEY_SQL} = ANY($1)`, [keys])).rows : [];
    const customers = custRows.map((c) => {
      const ds = dealRows.filter((d) => d.key === c.key);
      return { key: c.key, name: c.name, dealIds: [...new Set([...(c.deal_ids || []), ...ds.map((d) => d.deal_id)].filter(Boolean))], customerTlId: (ds.find((d) => d.customer_tl_id) || {}).customer_tl_id || null };
    });
    const today = dayOf(new Date());
    const matches = matchVisits(customers, events || [], today);
    const seen = [];
    for (const { key, ev } of matches) {
      const ids = (ev.attendees || []).filter((a) => a.type === 'user').map((a) => a.id);
      const names = ids.map((id) => users.get(id)).filter(Boolean).join(', ') || null;
      seen.push(ev.id);
      // eslint-disable-next-line no-await-in-loop
      await this.pool.query(
        `INSERT INTO open_point_visits (event_id, customer_key, starts_at, ends_at, title, user_ids, user_names, seen_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7, now())
         ON CONFLICT (event_id) DO UPDATE SET customer_key = EXCLUDED.customer_key, title = EXCLUDED.title, user_ids = EXCLUDED.user_ids, user_names = EXCLUDED.user_names,
           -- verzet naar een andere dag: opnieuw herinneren
           reminded_at = CASE WHEN open_point_visits.starts_at IS DISTINCT FROM EXCLUDED.starts_at THEN NULL ELSE open_point_visits.reminded_at END,
           starts_at = EXCLUDED.starts_at, ends_at = EXCLUDED.ends_at, seen_at = now()`,
        [ev.id, key, ev.starts_at, ev.ends_at || null, String(ev.title || '').slice(0, 200), ids, names]);
    }
    // afspraken die niet meer passen (verwijderd, of klant heeft geen open punten meer): blok weghalen en vergeten
    const gone = (await this.pool.query(
      'SELECT * FROM open_point_visits WHERE NOT (event_id = ANY($1))', [seen])).rows;
    for (const v of gone) {
      const future = v.starts_at && dayOf(v.ends_at || v.starts_at) >= today;
      if (v.desc_hash && future && this.client) {
        try {
          // eslint-disable-next-line no-await-in-loop
          const ev = (await this.client.call('events.info', { id: v.event_id })).data || {};
          const cleaned = stripBlock(ev.description);
          // eslint-disable-next-line no-await-in-loop
          if (cleaned !== String(ev.description || '').trim()) await this.client.call('events.update', { id: v.event_id, description: cleaned });
        } catch (e) { /* afspraak bestaat niet meer */ }
      }
      // eslint-disable-next-line no-await-in-loop
      await this.pool.query('DELETE FROM open_point_visits WHERE event_id = $1', [v.event_id]);
    }
    const desc = await this.refreshDescriptions();
    const iv = await this.syncInterventions();
    const mail = await this.remindDue();
    this.lastRun = { at: new Date().toISOString(), customers: customers.length, visits: seen.length, descriptions: desc.updated, ...iv, reminders: mail.sent };
    return this.lastRun;
  }

  /** Kaarten bij Losse werkjes: open punten zonder komend bezoek -> kaart; alles opgelost -> kaart afgewerkt. */
  async syncInterventions() {
    const open = (await this.pool.query(
      `SELECT o.customer_key AS key, max(o.customer) AS customer, max(o.created_at) AS newest,
              (array_agg(o.deal_id ORDER BY o.created_at DESC))[1] AS deal_id
         FROM open_points o WHERE o.status = 'open' GROUP BY o.customer_key`)).rows;
    const visits = (await this.pool.query(
      `SELECT customer_key, min(starts_at) AS next FROM open_point_visits WHERE COALESCE(ends_at, starts_at) >= now() - interval '12 hours' GROUP BY customer_key`)).rows;
    const nextByKey = new Map(visits.map((v) => [v.customer_key, v.next]));
    let created = 0; let closed = 0;
    for (const c of open) {
      // eslint-disable-next-line no-await-in-loop
      const points = await this.openForKey(c.key);
      const desc = `Openstaande punten (${points.length}):\n${points.map((p) => `• ${p.text}${p.material ? ` (mee te nemen: ${p.material})` : ''}`).join('\n')}`.slice(0, 2000);
      // eslint-disable-next-line no-await-in-loop
      const cards = (await this.pool.query(
        "SELECT * FROM interventions WHERE open_points_key = $1 AND kind = 'werkje' ORDER BY created_at DESC", [c.key])).rows;
      const active = cards.find((x) => x.status === 'open' || x.status === 'ingepland');
      const next = nextByKey.get(c.key);
      if (active) {
        let status = active.status; let planned = active.planned_date ? dayOf(active.planned_date) : null;
        if (next) { status = 'ingepland'; planned = dayOf(next); } else if (active.status === 'ingepland' && active.updated_by === 'cockpit (punten)') { status = 'open'; planned = null; }
        // eslint-disable-next-line no-await-in-loop
        await this.pool.query(
          `UPDATE interventions SET description = $2, status = $3, planned_date = $4, updated_at = now(), updated_by = 'cockpit (punten)'
            WHERE id = $1 AND (description IS DISTINCT FROM $2 OR status IS DISTINCT FROM $3 OR planned_date IS DISTINCT FROM $4::date)`,
          [active.id, desc, status, planned]);
        continue;
      }
      if (next) continue; // bezoek staat al in de agenda
      // niet opnieuw aanmaken als iemand de kaart bewust annuleerde na het laatste nieuwe punt
      if (cards.some((x) => x.status === 'geannuleerd' && x.updated_at > c.newest)) continue;
      // eslint-disable-next-line no-await-in-loop
      const d = (await this.pool.query('SELECT customer_tl_id, customer_tl_type FROM deals WHERE deal_id = $1', [c.deal_id])).rows[0] || {};
      const type = ['contact', 'company'].includes(d.customer_tl_type) ? d.customer_tl_type : null;
      // eslint-disable-next-line no-await-in-loop
      await this.pool.query(
        `INSERT INTO interventions (customer_type, customer_id, customer_name, description, urgency, status, created_by, updated_by, open_points_key, kind)
         VALUES ($1,$2,$3,$4,'normaal','open','cockpit (punten)','cockpit (punten)',$5,'werkje')`,
        [type, type ? d.customer_tl_id : null, c.customer || 'Onbekende klant', desc, c.key]);
      created += 1;
    }
    const keys = open.map((c) => c.key);
    const done = await this.pool.query(
      `UPDATE interventions SET status = 'afgewerkt', done_at = now(), done_by = 'cockpit (punten opgelost)', updated_at = now(), updated_by = 'cockpit (punten)'
        WHERE open_points_key IS NOT NULL AND status IN ('open','ingepland') AND NOT (open_points_key = ANY($1)) RETURNING id`, [keys]);
    closed = done.rowCount || 0;
    return { interventionsCreated: created, interventionsClosed: closed };
  }

  /* ---------- mail de avond voordien ---------- */

  async _userEmails() {
    if (this._emails && Date.now() - this._emails.at < 3600e3) return this._emails.map;
    const map = new Map();
    try {
      for (const u of await this.client.listAll('users', { maxPages: 5 })) if (u.email) map.set(u.id, String(u.email).toLowerCase());
    } catch (e) { /* zonder adressen: naar de algemene mailbox */ }
    this._emails = { at: Date.now(), map };
    return map;
  }

  async remindDue(now = new Date()) {
    if (!this.mailer || !this.mailer.configured) return { sent: 0 };
    if (Number(FMT_HOUR.format(now)) < REMIND_HOUR) return { sent: 0 };
    const tomorrow = addDays(dayOf(now), 1);
    const rows = (await this.pool.query(
      `SELECT v.* FROM open_point_visits v
        WHERE v.reminded_at IS NULL AND (v.starts_at AT TIME ZONE '${TZ}')::date = $1::date
          AND EXISTS (SELECT 1 FROM open_points o WHERE o.customer_key = v.customer_key AND o.status = 'open')`, [tomorrow])).rows;
    if (!rows.length) return { sent: 0 };
    const emails = this.client ? await this._userEmails() : new Map();
    let sent = 0;
    for (const v of rows) {
      // eerst claimen (twee rondes tegelijk mogen niet dubbel mailen)
      // eslint-disable-next-line no-await-in-loop
      const claim = await this.pool.query('UPDATE open_point_visits SET reminded_at = now() WHERE event_id = $1 AND reminded_at IS NULL RETURNING event_id', [v.event_id]);
      if (!claim.rowCount) continue;
      // eslint-disable-next-line no-await-in-loop
      const points = await this.openForKey(v.customer_key);
      const to = [...new Set((v.user_ids || []).map((id) => emails.get(id)).filter(Boolean))];
      const fallback = !to.length;
      try {
        // eslint-disable-next-line no-await-in-loop
        await this.mailer.send({ to: fallback ? [this.mailer.from] : to, subject: `Morgen: ${points.length} openstaand${points.length === 1 ? ' punt' : 'e punten'} bij ${points[0] ? points[0].customer : ''}`, html: this.reminderHtml(v, points, fallback) });
        sent += 1;
        // eslint-disable-next-line no-await-in-loop
        await this.pool.query('UPDATE open_point_visits SET remind_error = NULL WHERE event_id = $1', [v.event_id]);
        console.log(`[punten] herinnering ${v.event_id} (${points.length} punten) naar ${fallback ? this.mailer.from : to.join(', ')}`);
      } catch (e) {
        // eslint-disable-next-line no-await-in-loop
        await this.pool.query('UPDATE open_point_visits SET reminded_at = NULL, remind_error = $2 WHERE event_id = $1', [v.event_id, String(e.message).slice(0, 300)]);
        console.warn(`[punten] herinnering ${v.event_id} mislukt: ${e.message}`);
      }
    }
    return { sent };
  }

  reminderHtml(v, points, fallback) {
    const when = v.starts_at ? `${FMT_LONG.format(new Date(v.starts_at))} om ${FMT_TIME.format(new Date(v.starts_at))}` : 'morgen';
    const link = this.appUrl ? `${this.appUrl.replace(/\/$/, '')}/#/punten/klant/${encodeURIComponent(v.customer_key)}` : null;
    return `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;color:#222;line-height:1.5;">
      ${fallback ? '<p style="color:#b5502b;">Bij deze afspraak staat geen medewerker met een e-mailadres; daarom komt deze herinnering hier toe.</p>' : ''}
      <p>Morgen, <b>${esc(when)}</b>: ${esc(v.title || '')}${v.user_names ? ` <span style="color:#666;">(${esc(v.user_names)})</span>` : ''}.</p>
      <p>Bij <b>${esc(points[0] ? points[0].customer : '')}</b> staan nog deze punten open:</p>
      <ul>${points.map((p) => `<li style="margin-bottom:6px;">${esc(p.text)}${p.projectTitle ? ` <span style="color:#666;">— ${esc(p.projectTitle)}</span>` : ''}
        ${p.material ? `<br><b style="color:#d9760a;">Mee te nemen:</b> ${esc(p.material)}` : ''}
        ${p.attempts.length ? `<br><span style="color:#666;">Vorige keer niet opgelost: ${esc(p.attempts[p.attempts.length - 1].note)}</span>` : ''}</li>`).join('')}</ul>
      ${points.some((p) => p.material) ? '<p><b>Vergeet het materiaal niet in de bestelwagen te leggen.</b></p>' : ''}
      <p>Vink ze ter plaatse af in de Ecofinity-app${link ? `: <a href="${esc(link)}">openstaande punten openen</a>` : ' (Openstaande punten)'}.</p>
    </div>`;
  }
}

module.exports = { KEY_SQL, OpenPointsService, descriptionBlock, stripBlock, withBlock, matchVisits, customerKey, STATUS, MARK_START, MARK_END };
