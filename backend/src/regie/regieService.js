/**
 * Regiewerk per project: alle gepresteerde uren, verplaatsingen en materialen op één plaats, per dag.
 *  - uren: tijdsregistratie van Teamleader (time_entries, elk uur ververst);
 *  - werkbonnen van de cockpit: tekst, materialen, verplaatsing; hun uren tellen enkel mee op dagen
 *    zonder tijdsregistratie (anders zou hetzelfde werk twee keer tellen);
 *  - afspraken in de Planning zonder geregistreerde uren: melden, zodat er niets vergeten wordt.
 * Wat meetelt, het aantal verplaatsingen en de prijzen zijn per project aan te passen (project_regie).
 */
const { toItem } = require('../planning/agendaService');

const fail = (status, message) => Object.assign(new Error(message), { status });
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const ID_RE = /^[A-Za-z0-9-]{1,80}$/;
const KEY_RE = /^[uw]:[A-Za-z0-9-]{1,64}$/;
const DAY_RE = /^20\d\d-\d\d-\d\d$/;
const TZ = 'Europe/Brussels';
const FMT_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: TZ });
const FMT_TIME = new Intl.DateTimeFormat('nl-BE', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false });
const time = (v) => (v ? FMT_TIME.format(new Date(v)) : null);

/** Telefoongesprekken die Teamleader zelf registreert: geen werk op de werf. */
const isCall = (t) => /^\s*(incoming|outgoing|inkomend|uitgaand|missed)\s*-\s*\+?\d/i.test(t || '');
/** Tekst zonder inhoud (Teamleader vult "Werkbon" in als de technieker niets schreef). */
const cleanText = (t) => { const s = String(t || '').trim(); return /^werkbon$/i.test(s) ? '' : s; };

function cleanState(b = {}) {
  const off = {}; const trips = {};
  for (const [k, v] of Object.entries(b.off || {}).slice(0, 2000)) if (KEY_RE.test(k) && typeof v === 'boolean') off[k] = v;
  for (const [d, n] of Object.entries(b.trips || {}).slice(0, 1000)) if (DAY_RE.test(d) && Number.isInteger(n) && n >= 0 && n <= 20) trips[d] = n;
  const price = (v) => (v !== '' && v != null && Number.isFinite(Number(v)) && Number(v) >= 0 && Number(v) <= 1000 ? r2(v) : null);
  return { off, trips, rate: price(b.rate), tripPrice: price(b.tripPrice) };
}

/** Uren en werkbonnen -> dagen met totalen (pure functie, getest). */
function buildDays({ entries = [], workOrders = [], state = {} }) {
  const off = state.off || {}; const tripSet = state.trips || {}; const days = new Map();
  const day = (d) => { if (!days.has(d)) days.set(d, { date: d, rows: [], materials: [], orders: [] }); return days.get(d); };
  for (const e of entries) {
    if (isCall(e.text)) continue;
    const key = `u:${e.id}`; // niet factureerbaar in Teamleader: staat uit, zelf aan te vinken
    day(e.date).rows.push({ key, kind: 'uren', user: e.user || null, start: e.start || null, end: e.end || null, hours: r2(e.hours), text: cleanText(e.text), workType: e.workType || null,
      invoiceable: e.invoiceable == null ? null : !!e.invoiceable, on: key in off ? !off[key] : e.invoiceable !== false });
  }
  const timed = new Set([...days.keys()]);
  for (const w of workOrders) {
    const d = day(w.date); const double = timed.has(w.date); const key = `w:${w.id}`;
    d.orders.push(w); d.materials.push(...(w.materials || []).map((m) => ({ desc: m.desc, qty: Number(m.qty) || 1, ref: w.ref })));
    if (w.hours > 0) d.rows.push({ key, kind: 'werkbon', ref: w.ref, workOrderId: w.id, user: w.technicians || w.createdBy || null, start: w.start, end: w.end, hours: r2(w.hours), text: w.text || '', invoiceable: null, double, on: key in off ? !off[key] : !double });
  }
  const out = [...days.values()].sort((a, b) => a.date.localeCompare(b.date)).map((d) => {
    d.rows.sort((a, b) => String(a.start || '').localeCompare(String(b.start || '')) || String(a.user || '').localeCompare(String(b.user || '')));
    const hours = r2(d.rows.reduce((s, x) => s + (x.on ? x.hours : 0), 0));
    // voorstel: één verplaatsing per dag waarop gewerkt werd; zegt de werkbon zelf iets, dan telt dat
    const guess = d.orders.length ? (d.orders.some((w) => w.travel) ? 1 : 0) : 1;
    const trips = d.date in tripSet ? tripSet[d.date] : (hours > 0 || (d.orders.length && !d.rows.length) ? guess : 0);
    return { date: d.date, rows: d.rows, materials: d.materials, orders: d.orders.map((w) => ({ id: w.id, ref: w.ref, text: w.text, travel: !!w.travel, technicians: w.technicians || null })), hours, trips };
  });
  const users = new Map(); out.forEach((d) => d.rows.filter((x) => x.on).forEach((x) => users.set(x.user || 'Onbekend', r2((users.get(x.user || 'Onbekend') || 0) + x.hours))));
  return { days: out, totals: { hours: r2(out.reduce((s, d) => s + d.hours, 0)), trips: out.reduce((s, d) => s + d.trips, 0), days: out.filter((d) => d.hours > 0).length, materials: out.reduce((s, d) => s + d.materials.length, 0),
    users: [...users].map(([name, hours]) => ({ name, hours })).sort((a, b) => b.hours - a.hours) } };
}

/** Afspraken waarvoor iemand geen uren registreerde (pure functie, getest). */
function missingHours(events, entries, workOrders, today) {
  const had = new Set(entries.map((e) => `${e.date}|${e.userId}`)); const wo = new Set(workOrders.map((w) => w.eventId).filter(Boolean)); const out = [];
  for (const ev of events) {
    if (ev.date > today || ev.proposal || wo.has(ev.id)) continue;
    const inSpan = (u) => entries.some((e) => e.userId === u && e.date >= ev.date && e.date <= (ev.endDate || ev.date));
    const who = (ev.userIds || []).filter((u) => !had.has(`${ev.date}|${u}`) && !inSpan(u));
    if (who.length) out.push({ id: ev.id, date: ev.date, endDate: ev.endDate, start: ev.start, end: ev.end, title: ev.title, userIds: who });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

class RegieService {
  constructor({ pool, client, timeService, workOrders, looseOrders = null }) { this.pool = pool; this.client = client; this.time = timeService; this.workOrders = workOrders; this.looseOrders = looseOrders; }

  async _project(id) {
    if (!ID_RE.test(String(id || ''))) throw fail(400, 'Ongeldig project.');
    const r = await this.pool.query(`SELECT p.project_id, p.deal_id, p.project_title, d.customer, d.title AS deal_title, d.customer_id, d.deal_closed_at::text AS ordered
      FROM projects p JOIN deals d ON d.deal_id = p.deal_id WHERE p.project_id = $1`, [id]);
    if (!r.rows[0]) throw fail(404, 'Project niet gevonden.');
    return { ...r.rows[0], ordered: String(r.rows[0].ordered || '').slice(0, 10) || null };
  }

  async _names() { const l = await this.time.userList(); return new Map(l.map((u) => [u.id, u.name])); }

  async _workTypes() {
    if (this._wt && Date.now() - this._wt.at < 6 * 3600000) return this._wt.map;
    const map = new Map();
    try { for (const t of await this.client.listAll('workTypes', { maxPages: 3 })) map.set(t.id, t.name); } catch (e) { /* soort werk is een extraatje */ }
    this._wt = { at: Date.now(), map }; return map;
  }

  async _entries(where, params, names, types) {
    const rows = (await this.pool.query(`SELECT id, user_id, started_on::text AS date, duration_seconds, description, started_at, ended_at, invoiceable, work_type FROM time_entries
      WHERE ${where} ORDER BY started_on, started_at NULLS LAST LIMIT 1000`, params)).rows;
    return rows.filter((r) => r.date).map((r) => ({ id: r.id, userId: r.user_id, user: names.get(r.user_id) || null, date: r.date, hours: Number(r.duration_seconds) / 3600, start: time(r.started_at), end: time(r.ended_at),
      text: r.description || '', invoiceable: r.invoiceable, workType: types.get(r.work_type) || null }));
  }

  async _load(p) {
    const [names, types] = await Promise.all([this._names(), this._workTypes()]);
    const entries = await this._entries('COALESCE(manual_project_id, project_id) = $1', [p.project_id], names, types);
    // klant had meerdere projecten lopen: zelf te kiezen
    const open = p.customer_id ? await this._entries('customer_id = $1 AND project_id IS NULL AND manual_project_id IS NULL AND ambiguous AND started_on >= $2::date', [p.customer_id, p.ordered || '2000-01-01'], names, types) : [];
    const wos = (await this.pool.query(`SELECT * FROM work_orders WHERE project_id = $1 OR deal_id = $2 OR (project_id IS NULL AND deal_id IS NULL AND customer_id = $3 AND source = 'planning' AND work_date >= $4::date) ORDER BY work_date`,
      [p.project_id, p.deal_id, p.customer_id, p.ordered || '2000-01-01'])).rows.map((w) => ({ id: Number(w.id), ref: `WB-${String(w.id).padStart(4, '0')}`, eventId: w.event_id || null,
      date: w.work_date instanceof Date ? FMT_DAY.format(w.work_date) : String(w.work_date).slice(0, 10), start: w.start_time, end: w.end_time, hours: Number(w.hours) || 0, travel: !!w.travel, text: w.text, materials: Array.isArray(w.materials) ? w.materials : [], technicians: w.technicians, createdBy: w.created_by }));
    return { entries, open, wos, names };
  }

  async state(projectId) { const r = await this.pool.query('SELECT data FROM project_regie WHERE project_id = $1', [projectId]); return cleanState((r.rows[0] && r.rows[0].data) || {}); }

  async get(projectId) {
    const p = await this._project(projectId); const { entries, open, wos } = await this._load(p); const state = await this.state(p.project_id);
    let rate = state.rate; if (rate == null && this.looseOrders) rate = (await this.looseOrders.getSettings().catch(() => ({}))).hourlyRate || null;
    return { projectId: p.project_id, customer: p.customer, title: p.project_title || p.deal_title, ordered: p.ordered, ...buildDays({ entries, workOrders: wos, state }), rate, tripPrice: state.tripPrice, state,
      open: open.filter((e) => !isCall(e.text)).map((e) => ({ id: e.id, date: e.date, user: e.user, start: e.start, end: e.end, hours: r2(e.hours), text: cleanText(e.text) })), refreshedAt: (this.time.lastRun && this.time.lastRun.at) || null };
  }

  async save(projectId, body, author) {
    const p = await this._project(projectId);
    await this.pool.query('INSERT INTO project_regie (project_id, data, updated_by, updated_at) VALUES ($1, $2, $3, now()) ON CONFLICT (project_id) DO UPDATE SET data = EXCLUDED.data, updated_by = EXCLUDED.updated_by, updated_at = now()', [p.project_id, JSON.stringify(cleanState(body)), author || null]);
    return this.get(projectId);
  }

  async assign(projectId, entryId) {
    if (!/^[A-Za-z0-9-]{1,64}$/.test(String(entryId || ''))) throw fail(400, 'Ongeldige registratie.');
    await this.time.assignEntry(entryId, (await this._project(projectId)).project_id); return this.get(projectId);
  }

  /** Afspraken bij deze klant sinds de bestelling waarvoor iemand geen uren registreerde. */
  async missing(projectId) {
    const p = await this._project(projectId); if (!p.customer_id) return { items: [] };
    const today = FMT_DAY.format(new Date()); const agenda = this.workOrders._agenda(); const { entries, open, wos, names } = await this._load(p);
    const from = p.ordered || today;
    const events = (await agenda.source.list(from, today)).map(toItem).filter((e) => e.date >= from && e.date <= today && (e.dealId === p.deal_id || (!e.dealId && e.customer && e.customer.id === p.customer_id)));
    return { items: missingHours(events, [...entries, ...open], wos, today).map((x) => ({ ...x, users: x.userIds.map((u) => names.get(u)).filter(Boolean) })).filter((x) => x.users.length) };
  }
}

module.exports = { RegieService, buildDays, missingHours, cleanState };
