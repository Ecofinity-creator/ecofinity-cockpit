/**
 * Werk zonder project: alle werkbonnen en uren die nog aan geen enkel project hangen.
 *  - uren uit Teamleader (time_entries, ook die van een werkbon die daar gemaakt is) zonder project;
 *  - werkbonnen uit de cockpit (afspraak in de Planning) zonder project.
 * "Uren toe te wijzen" (Marge per project) toont enkel klanten met meerdere lopende projecten; hier staat ook werk
 * bij klanten met geen enkel (lopend) project. Van hieruit: regieproject maken, bestaand project kiezen of negeren.
 */
const { matchTitles } = require('../billing/entryTitles');
const { setEventProject } = require('../planning/eventProject');
const { isRegieDeal } = require('./regieDeal');

const fail = (status, message) => Object.assign(new Error(message), { status });
const KEY_RE = /^([uw]):([A-Za-z0-9-]{1,64})$/;
const ID_RE = /^[A-Za-z0-9-]{1,80}$/;
const FMT_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Brussels' });
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const isCall = (t) => /^\s*(incoming|outgoing|inkomend|uitgaand|missed)\s*-\s*\+?\d/i.test(t || '');
const refsOf = (r) => (typeof r === 'string' ? JSON.parse(r) : r || []);
const back = (day, n) => { const d = new Date(`${day}T12:00:00Z`); d.setUTCDate(d.getUTCDate() - n); return d.toISOString().slice(0, 10); };
const sinceDay = (days) => back(FMT_DAY.format(new Date()), Math.min(Math.max(parseInt(days, 10) || 60, 7), 550));

/** Sleutels ("u:<id>" uren, "w:<id>" werkbon) splitsen en nakijken (pure functie). */
function splitKeys(keys) {
  if (!Array.isArray(keys) || keys.length > 500) throw fail(400, 'Ongeldige selectie.');
  const out = { u: [], w: [] };
  for (const k of keys) {
    const m = KEY_RE.exec(String(k)); if (!m || (m[1] === 'w' && !/^\d{1,9}$/.test(m[2]))) throw fail(400, 'Ongeldige selectie.');
    out[m[1]].push(m[1] === 'w' ? Number(m[2]) : m[2]);
  }
  return out;
}

class OpenWorkService {
  constructor({ pool, client, timeService, regieProjects }) { Object.assign(this, { pool, client, time: timeService, regieProjects }); this._names = new Map(); this._ev = null; }

  async _entries(since, excluded) {
    return (await this.pool.query(`SELECT id, user_id, customer_id, started_on::text AS date, started_at, ended_at, duration_seconds, description, refs FROM time_entries
      WHERE project_id IS NULL AND manual_project_id IS NULL AND customer_id IS NOT NULL AND started_on >= $1::date AND NOT (COALESCE(user_id, '') = ANY($2::text[]))
      ORDER BY started_on DESC, started_at DESC NULLS LAST LIMIT 3000`, [since, excluded])).rows.filter((e) => !isCall(e.description));
  }

  /** Namen: eerst uit de eigen deals, dan uit Teamleader. want: Map id -> 'contact'|'company' */
  async _customerNames(want) {
    const todo = [...want.keys()].filter((id) => !this._names.has(id));
    if (todo.length) (await this.pool.query('SELECT DISTINCT ON (customer_id) customer_id, customer FROM deals WHERE customer_id = ANY($1) ORDER BY customer_id, deal_closed_at DESC', [todo])).rows.forEach((r) => r.customer && this._names.set(r.customer_id, r.customer));
    for (const [type, action] of [['contact', 'contacts.list'], ['company', 'companies.list']]) {
      const ids = todo.filter((id) => !this._names.has(id) && want.get(id) === type);
      for (let i = 0; i < ids.length; i += 100) {
        try {
          const r = await this.client.call(action, { filter: { ids: ids.slice(i, i + 100) }, page: { size: 100, number: 1 } }); // eslint-disable-line no-await-in-loop
          for (const c of (r && r.data) || []) this._names.set(c.id, type === 'company' ? c.name : [c.first_name, c.last_name].filter(Boolean).join(' '));
        } catch (e) { console.warn(`[zonder project] ${action}:`, e.message); }
      }
    }
  }

  async list({ days = 60, ignored = false, excluded = [] } = {}) {
    const since = sinceDay(days);
    const users = new Map((await this.time.userList()).map((u) => [u.id, u.name]));
    const skip = new Set((await this.pool.query('SELECT key FROM work_ignored')).rows.map((r) => r.key));
    const wos = (await this.pool.query(`SELECT id, event_id, work_date::text AS date, start_time, end_time, hours, title, text, materials, technicians, created_by, customer_id, customer_type, customer_name FROM work_orders
      WHERE source = 'planning' AND project_id IS NULL AND customer_id IS NOT NULL AND work_date >= $1::date ORDER BY work_date DESC LIMIT 1000`, [since])).rows;
    const rows = [
      ...(await this._entries(since, excluded)).map((e) => ({ key: `u:${e.id}`, source: 'teamleader', date: e.date, who: users.get(e.user_id) || null, hours: r2(e.duration_seconds / 3600), title: null,
        text: /^\s*werkbon\s*$/i.test(e.description || '') ? '' : e.description || '', customerId: e.customer_id, type: refsOf(e.refs).some((x) => x.id === e.customer_id && x.type === 'company') ? 'company' : 'contact' })),
      ...wos.map((w) => ({ key: `w:${w.id}`, source: 'cockpit', ref: `WB-${String(w.id).padStart(4, '0')}`, workOrderId: w.id, date: w.date, who: w.technicians || w.created_by || null, hours: r2(w.hours), title: w.title || null,
        text: w.text || '', materials: Array.isArray(w.materials) ? w.materials.length : 0, customerId: w.customer_id, type: w.customer_type === 'company' ? 'company' : 'contact', name: w.customer_name })),
    ];
    const ignoredCount = rows.filter((r) => skip.has(r.key)).length;
    const shown = rows.filter((r) => skip.has(r.key) === !!ignored);
    await this._customerNames(new Map(shown.map((r) => [r.customerId, r.type])));
    const projects = (await this.pool.query(`SELECT d.customer_id, p.project_id, COALESCE(p.project_title, d.title) AS title, p.closed, p.deal_id FROM projects p JOIN deals d ON d.deal_id = p.deal_id
      WHERE d.customer_id = ANY($1) ORDER BY p.closed, d.deal_closed_at DESC`, [[...new Set(shown.map((r) => r.customerId))]])).rows;
    const by = new Map();
    for (const { customerId, type, name, ...r } of shown) {
      if (!by.has(customerId)) by.set(customerId, { customerId, customerType: type, customer: this._names.get(customerId) || name || '(onbekende klant)', hours: 0, rows: [],
        projects: projects.filter((p) => p.customer_id === customerId).map((p) => ({ projectId: p.project_id, title: p.title, closed: !!p.closed, regie: isRegieDeal(p.deal_id) })) });
      const g = by.get(customerId); g.rows.push(r); g.hours = r2(g.hours + r.hours);
    }
    const customers = [...by.values()]; customers.forEach((c) => c.rows.sort((a, b) => b.date.localeCompare(a.date)));
    customers.sort((a, b) => b.rows[0].date.localeCompare(a.rows[0].date));
    return { since, customers, ignored: ignoredCount, refreshedAt: (this.time.lastRun && this.time.lastRun.at) || null };
  }

  /** Titel van de afspraak bij de uren uit Teamleader (daar staat enkel "Werkbon"). Eén keer de agenda ophalen voor alle klanten. */
  async titles({ days = 60, excluded = [] } = {}) {
    const since = sinceDay(days); const from = back(since, 10);
    if (!this._ev || Date.now() - this._ev.at > 10 * 60 * 1000 || this._ev.from > from) {
      const all = [];
      for (let page = 1; page <= 40; page += 1) {
        const items = ((await this.client.call('events.list', { page: { size: 100, number: page }, sort: [{ field: 'starts_at', order: 'desc' }] })) || {}).data || []; // eslint-disable-line no-await-in-loop
        all.push(...items); const last = items[items.length - 1];
        if (items.length < 100 || (last.starts_at && String(last.starts_at).slice(0, 10) < from)) break;
      }
      this._ev = { at: Date.now(), from, events: all };
    }
    const groups = new Map();
    for (const e of await this._entries(since, excluded)) { if (!groups.has(e.customer_id)) groups.set(e.customer_id, []); groups.get(e.customer_id).push(e); }
    const iso = (v) => (v ? new Date(v).toISOString() : null); const out = {};
    for (const [cid, list] of groups) {
      const evs = this._ev.events.filter((e) => (e.links || []).some((l) => l.id === cid));
      const t = matchTitles(list.map((r) => ({ id: r.id, userId: r.user_id, date: r.date, startedAt: iso(r.started_at), endedAt: iso(r.ended_at), seconds: r.duration_seconds, refs: refsOf(r.refs) })), evs);
      for (const [id, v] of Object.entries(t)) if (v.title) out[`u:${id}`] = { title: v.title, day: v.day || null };
    }
    return { titles: out };
  }

  /** Uren en werkbonnen van één klant aan een bestaand project hangen; wat intussen al een project heeft, blijft zo. */
  /** otherCustomer: bewust op een project van een andere klant zetten. */
  async assign({ projectId, keys, otherCustomer = false } = {}, author = null) {
    const any = otherCustomer === true;
    if (!ID_RE.test(String(projectId || ''))) throw fail(400, 'Kies een project.');
    const { u, w } = splitKeys(keys); if (!u.length && !w.length) throw fail(400, 'Vink minstens één werkbon aan.');
    const p = (await this.pool.query('SELECT p.project_id, p.deal_id, d.customer_id, d.customer_tl_id FROM projects p JOIN deals d ON d.deal_id = p.deal_id WHERE p.project_id = $1', [projectId])).rows[0];
    if (!p) throw fail(404, 'Project niet gevonden.');
    const cust = [p.customer_id, p.customer_tl_id].filter(Boolean);
    const hours = u.length ? (await this.time.assignEntries(u.map((entryId) => ({ entryId, projectId })), { anyCustomer: any })).assigned : [];
    const wos = w.length ? (await this.pool.query('UPDATE work_orders SET project_id = $2, deal_id = $3 WHERE id = ANY($1::int[]) AND project_id IS NULL AND ($5::boolean OR customer_id = ANY($4::text[])) RETURNING id, event_id', [w, p.project_id, p.deal_id, cust, any])).rows : [];
    // de afspraak onthoudt het project, anders verliest de werkbon het bij een aanpassing
    for (const x of wos) if (x.event_id) await setEventProject((s, a) => this.pool.query(s, a), x.event_id, p.deal_id, author); // eslint-disable-line no-await-in-loop
    if (isRegieDeal(p.deal_id) && wos.length) {
      await this.pool.query(`UPDATE deals SET deal_closed_at = LEAST(deal_closed_at, (SELECT min(work_date) FROM work_orders WHERE project_id = $2)) WHERE deal_id = $1`, [p.deal_id, p.project_id]);
    }
    const done = hours.length + wos.length;
    if (!done) throw fail(409, 'Niets toegewezen: deze werkbonnen hebben intussen al een project, of horen bij een andere klant.');
    return { assigned: done, skipped: u.length + w.length - done };
  }

  /** Afspraak op regie gezet: uren uit Teamleader van die dag(en), klant en medewerkers die nog geen project hebben, komen mee op het project. */
  async attachForEvent(ev, dealId) {
    if (!isRegieDeal(dealId) || !ev.customer || !ev.userIds.length) return { hours: 0, entries: 0 };
    const p = (await this.pool.query('SELECT project_id FROM projects WHERE deal_id = $1', [dealId])).rows[0]; if (!p) return { hours: 0, entries: 0 };
    const rows = (await this.pool.query(`SELECT id, duration_seconds, description FROM time_entries WHERE customer_id = $1 AND started_on BETWEEN $2::date AND $3::date AND user_id = ANY($4::text[]) AND project_id IS NULL AND manual_project_id IS NULL`,
      [ev.customer.id, ev.date, ev.endDate || ev.date, ev.userIds])).rows.filter((e) => !isCall(e.description));
    if (!rows.length) return { hours: 0, entries: 0 };
    const done = new Set((await this.time.assignEntries(rows.map((e) => ({ entryId: e.id, projectId: p.project_id })))).assigned);
    return { entries: done.size, hours: r2(rows.filter((e) => done.has(e.id)).reduce((s, e) => s + e.duration_seconds / 3600, 0)) };
  }

  /** Regieproject maken; aangevinkte werkbonnen komen er meteen op. */
  async create(body = {}, author = null) {
    const keys = body.keys || []; splitKeys(keys);
    const p = await this.regieProjects.create({ customerId: body.customerId, customer: body.customer, title: body.title, vat: body.vat, stage: body.stage, ticketId: body.ticketId || null }, author);
    if (!keys.length) return { ...p, assigned: 0, skipped: 0 };
    try { return { ...p, ...(await this.assign({ projectId: p.projectId, keys, otherCustomer: body.otherCustomer === true }, author)) }; } catch (e) { return { ...p, assigned: 0, skipped: keys.length, warning: e.message }; }
  }

  async ignore({ keys, on } = {}, author = null) {
    splitKeys(keys); if (!keys.length) throw fail(400, 'Vink minstens één werkbon aan.');
    if (on === false) await this.pool.query('DELETE FROM work_ignored WHERE key = ANY($1::text[])', [keys]);
    else await this.pool.query('INSERT INTO work_ignored (key, author) SELECT k, $2 FROM unnest($1::text[]) k ON CONFLICT DO NOTHING', [keys, author]);
    return { ok: true, n: keys.length };
  }
}

module.exports = { OpenWorkService, splitKeys };
