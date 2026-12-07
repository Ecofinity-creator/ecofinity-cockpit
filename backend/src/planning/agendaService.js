/**
 * Agenda (Planning): weekrooster per medewerker.
 *
 * Voorlopig is de Teamleader-agenda de bron (events.list / events.create / events.update /
 * events.cancel). Alles wat met Teamleader praat zit in TeamleaderAgendaSource; de rest van de
 * cockpit kent enkel AgendaService. Wanneer de cockpit later zelf de agenda wordt, volstaat een
 * andere bron met dezelfde vier methodes (list/create/update/cancel).
 *
 * Teamleader-weetjes (zie ook het losse planner-project):
 *  - events.list: filter ends_after/starts_before in het formaat 2026-12-01T07:00:00+00:00
 *    (zelfde als de agendasync); we filteren daarna toch nog zelf op de periode.
 *  - page.size max 100.
 *  - de klantnaam zit niet in het event, enkel in links[] -> apart opzoeken.
 *  - annuleren = events.cancel (events.delete bestaat niet).
 */
const { brusselsToUtc } = require('./appointmentService');

const TZ = 'Europe/Brussels';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const CACHE_MS = 60 * 1000;
const LOOKUP_TTL_MS = 60 * 60 * 1000;
const MAX_DAYS = 42;

const FMT_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: TZ });
const FMT_TIME = new Intl.DateTimeFormat('nl-BE', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false });
const dateIn = (iso) => FMT_DATE.format(new Date(iso));
const timeIn = (iso) => FMT_TIME.format(new Date(iso));
const addDays = (date, n) => { const d = new Date(`${date}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const fail = (status, message) => Object.assign(new Error(message), { status });

function validateRange(from, to) {
  if (!DATE_RE.test(String(from || '')) || !DATE_RE.test(String(to || ''))) throw fail(400, 'Ongeldige periode.');
  if (to < from) throw fail(400, 'Einde van de periode ligt voor het begin.');
  if ((Date.parse(to) - Date.parse(from)) / 864e5 > MAX_DAYS) throw fail(400, `Maximaal ${MAX_DAYS} dagen tegelijk.`);
  return { from: String(from), to: String(to) };
}

/** Invoer van het formulier -> nette afspraak (pure functie, getest). */
function validateEventInput(b, { requireType = true } = {}) {
  const title = String(b.title || '').replace(/\s+/g, ' ').trim().slice(0, 180);
  if (!title) throw fail(400, 'Geef de afspraak een titel.');
  const date = String(b.date || '');
  if (!DATE_RE.test(date)) throw fail(400, 'Kies een datum.');
  const endDate = b.endDate && String(b.endDate) !== date ? String(b.endDate) : date;
  if (!DATE_RE.test(endDate) || endDate < date) throw fail(400, 'De einddatum moet op of na de begindatum liggen.');
  if ((Date.parse(endDate) - Date.parse(date)) / 864e5 > 21) throw fail(400, 'Een afspraak kan maximaal 3 weken duren.');
  const start = String(b.start || '08:00');
  const end = String(b.end || '17:00');
  if (!TIME_RE.test(start) || !TIME_RE.test(end)) throw fail(400, 'Ongeldig uur.');
  if (endDate === date && end <= start) throw fail(400, 'Het einduur moet na het beginuur liggen.');
  const userIds = (Array.isArray(b.userIds) ? b.userIds : []).map(String).filter((id) => ID_RE.test(id)).slice(0, 15);
  if (!userIds.length) throw fail(400, 'Kies minstens één medewerker.');
  const activityTypeId = b.activityTypeId && ID_RE.test(String(b.activityTypeId)) ? String(b.activityTypeId) : null;
  if (requireType && !activityTypeId) throw fail(400, 'Kies een soort afspraak.');
  const links = [];
  const c = b.customer;
  if (c && ['contact', 'company'].includes(c.type) && ID_RE.test(String(c.id || ''))) links.push({ type: c.type, id: String(c.id) });
  if (b.dealId && ID_RE.test(String(b.dealId))) links.push({ type: 'deal', id: String(b.dealId) });
  const description = b.description == null ? null : String(b.description).slice(0, 4000);
  return { title, date, endDate, start, end, userIds, activityTypeId, links, description };
}

/** Teamleader-event -> agenda-item (zonder namen; pure functie, getest). */
function toItem(e) {
  const links = e.links || [];
  const cust = links.find((l) => l.type === 'company') || links.find((l) => l.type === 'contact') || null;
  const deal = links.find((l) => l.type === 'deal') || null;
  const start = e.starts_at; const end = e.ends_at || e.starts_at;
  return {
    id: e.id,
    title: e.title || '(zonder titel)',
    description: e.description || '',
    date: dateIn(start), start: timeIn(start),
    endDate: dateIn(end), end: timeIn(end),
    userIds: (e.attendees || []).filter((a) => a.type === 'user').map((a) => a.id),
    activityTypeId: (e.activity_type && e.activity_type.id) || null,
    customer: cust ? { type: cust.type, id: cust.id, name: null } : null,
    dealId: deal ? deal.id : null,
    proposal: /\(voorstel\)\s*$/i.test(e.title || ''),
  };
}

/** Valt de afspraak (deels) in de periode? (pure functie) */
const overlaps = (item, from, to) => item.date <= to && item.endDate >= from;

class TeamleaderAgendaSource {
  constructor(client) { this.client = client; }

  /**
   * Teamleader negeert de datumfilter op events.list en geeft dan alles van oud naar nieuw terug
   * (afspraken uit 2021 eerst). Daarom: nieuwste eerst ophalen (sort starts_at desc) en stoppen
   * zodra we vóór de periode zitten — zoals in het losse planner-project.
   * Afspraken die tot 3 weken voor de periode starten, worden nog meegenomen (meerdaags).
   */
  async list(from) {
    const stopBefore = addDays(from, -22);
    let all = [];
    for (let page = 1; page <= 40; page += 1) {
      // eslint-disable-next-line no-await-in-loop
      const r = await this.client.call('events.list', { page: { size: 100, number: page }, sort: [{ field: 'starts_at', order: 'desc' }] });
      const items = (r && r.data) || [];
      all = all.concat(items);
      const last = items[items.length - 1];
      if (items.length < 100 || !last || (last.starts_at && dateIn(last.starts_at) < stopBefore)) break;
    }
    return all;
  }

  async create(ev) {
    const r = await this.client.call('events.create', {
      title: ev.title, description: ev.description || '', activity_type_id: ev.activityTypeId,
      starts_at: brusselsToUtc(ev.date, ev.start), ends_at: brusselsToUtc(ev.endDate, ev.end),
      attendees: ev.userIds.map((id) => ({ type: 'user', id })), links: ev.links,
    });
    return (r && r.data && r.data.id) || null;
  }

  async update(id, ev) {
    const body = {
      id, title: ev.title,
      starts_at: brusselsToUtc(ev.date, ev.start), ends_at: brusselsToUtc(ev.endDate, ev.end),
      attendees: ev.userIds.map((u) => ({ type: 'user', id: u })), links: ev.links,
    };
    if (ev.description != null) body.description = ev.description;
    if (ev.activityTypeId) body.activity_type_id = ev.activityTypeId;
    await this.client.call('events.update', body);
  }

  async cancel(id) { await this.client.call('events.cancel', { id }); }

  async users() {
    const all = await this.client.listAll('users', { filter: { status: ['active'] } });
    return all.filter((u) => !u.status || u.status === 'active')
      .map((u) => ({ id: u.id, name: [u.first_name, u.last_name].filter(Boolean).join(' ') || u.email || u.id, email: u.email || null }))
      .sort((a, b) => a.name.localeCompare(b.name, 'nl'));
  }

  async activityTypes() {
    const all = await this.client.listAll('activityTypes');
    return all.map((t) => ({ id: t.id, name: t.name || t.id }));
  }

  /** Namen van klanten (contacten/bedrijven) per id, in blokken van 100. */
  async customerNames(ids) {
    const out = new Map();
    for (const [type, endpoint] of [['contact', 'contacts.list'], ['company', 'companies.list']]) {
      const list = ids.filter((x) => x.type === type).map((x) => x.id);
      for (let i = 0; i < list.length; i += 100) {
        try {
          // eslint-disable-next-line no-await-in-loop
          const r = await this.client.call(endpoint, { filter: { ids: list.slice(i, i + 100) }, page: { size: 100, number: 1 } });
          for (const c of r.data || []) out.set(c.id, type === 'company' ? c.name : [c.first_name, c.last_name].filter(Boolean).join(' '));
        } catch (e) { console.warn(`[agenda] ${endpoint}:`, e.message); }
      }
    }
    return out;
  }
}

class AgendaService {
  constructor({ pool, source }) {
    this.pool = pool;
    this.source = source;
    this._cache = new Map(); // "from|to" -> { at, items }
    this._names = new Map(); // klant-id -> naam (blijft tot herstart)
    this._lookups = null;
  }

  invalidate() { this._cache.clear(); }

  async lookups(force = false) {
    if (!force && this._lookups && Date.now() - this._lookups.at < LOOKUP_TTL_MS) return this._lookups;
    const [users, activityTypes] = await Promise.all([
      this.source.users().catch((e) => { console.warn('[agenda] gebruikers:', e.message); return (this._lookups && this._lookups.users) || []; }),
      this.source.activityTypes().catch((e) => { console.warn('[agenda] activiteitstypes:', e.message); return (this._lookups && this._lookups.activityTypes) || []; }),
    ]);
    this._lookups = { at: Date.now(), users, activityTypes };
    return this._lookups;
  }

  async _fillNames(items) {
    const want = new Map();
    for (const it of items) if (it.customer && !this._names.has(it.customer.id)) want.set(it.customer.id, it.customer);
    if (want.size && this.pool) {
      // eerst uit de eigen database (klanten van gesynchroniseerde deals)
      const r = await this.pool.query('SELECT DISTINCT ON (customer_tl_id) customer_tl_id, customer FROM deals WHERE customer_tl_id = ANY($1)', [[...want.keys()]]).catch(() => ({ rows: [] }));
      for (const row of r.rows) if (row.customer) { this._names.set(row.customer_tl_id, row.customer); want.delete(row.customer_tl_id); }
    }
    if (want.size) {
      const found = await this.source.customerNames([...want.values()]);
      for (const [id, name] of found) this._names.set(id, name);
    }
    for (const it of items) if (it.customer) it.customer.name = this._names.get(it.customer.id) || null;
  }

  async week(from, to, { fresh = false } = {}) {
    ({ from, to } = validateRange(from, to));
    const key = `${from}|${to}`;
    const hit = this._cache.get(key);
    let items;
    if (!fresh && hit && Date.now() - hit.at < CACHE_MS) items = hit.items;
    else {
      const events = await this.source.list(from, to);
      items = events.filter((e) => e.starts_at).map(toItem).filter((it) => overlaps(it, from, to));
      await this._fillNames(items);
      this._cache.set(key, { at: Date.now(), items });
      if (this._cache.size > 30) this._cache.delete(this._cache.keys().next().value);
    }
    const { users, activityTypes } = await this.lookups();
    return { from, to, events: items, users, activityTypes, fetchedAt: new Date((this._cache.get(key) || {}).at || Date.now()).toISOString() };
  }

  async create(body, author) {
    const ev = validateEventInput(body);
    const id = await this.source.create(ev);
    this.invalidate();
    console.log(`[agenda] nieuw: ${ev.date} ${ev.start} "${ev.title}" (${author || 'onbekend'})`);
    return { ok: true, id };
  }

  async update(id, body, author) {
    if (!ID_RE.test(String(id || ''))) throw fail(400, 'Ongeldige afspraak.');
    const ev = validateEventInput(body, { requireType: false });
    await this.source.update(String(id), ev);
    this.invalidate();
    // verzette uitvoeringsafspraak: Kanban/planning meteen mee laten volgen
    if (this.pool) {
      const p = [String(id), ev.date, ev.start, ev.end, ev.endDate !== ev.date ? ev.endDate : null];
      await this.pool.query('UPDATE project_appointments SET install_date = $2, start_time = $3, end_time = $4, end_date = $5 WHERE event_id = $1', p).catch(() => {});
      await this.pool.query('UPDATE project_installations SET install_date = $2, start_time = $3, end_time = $4, end_date = $5, synced_at = now() WHERE event_id = $1', p).catch(() => {});
    }
    console.log(`[agenda] gewijzigd: ${id} -> ${ev.date} ${ev.start} (${author || 'onbekend'})`);
    return { ok: true };
  }

  async cancel(id, author) {
    if (!ID_RE.test(String(id || ''))) throw fail(400, 'Ongeldige afspraak.');
    await this.source.cancel(String(id));
    this.invalidate();
    // gekoppelde uitvoeringsafspraak niet laten verwijzen naar een geannuleerd event
    if (this.pool) await this.pool.query('DELETE FROM project_installations WHERE event_id = $1', [String(id)]).catch(() => {});
    console.log(`[agenda] geannuleerd: ${id} (${author || 'onbekend'})`);
    return { ok: true };
  }
}

module.exports = { AgendaService, TeamleaderAgendaSource, validateEventInput, validateRange, toItem, overlaps };
