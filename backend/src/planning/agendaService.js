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
const { annotateEvents } = require('./visitTypes');
const { applyEventProjects, setEventProject } = require('./eventProject');
const { searchCustomers } = require('../teamleader/customerSearch');
const { isRegieDeal } = require('../regie/regieDeal');

/** Marge rond de opgevraagde periode bij het ophalen van Teamleader-verlof (lang verlof). */
const LEAVE_MARGIN_DAYS = 120;
const TZ = 'Europe/Brussels';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const EXTRA_RE = /^x\d{1,9}$/; // extra teamlid (enkel in de cockpit)
const LOCAL_RE = /^L\d{1,9}$/; // afspraak enkel in de cockpit
const CACHE_MS = 60 * 1000;
const QUICK_MAX_MS = 30 * 60 * 1000;
const LOOKUP_STALE_MS = 24 * 60 * 60 * 1000;
const WO_RECHECK_MS = 10 * 60 * 1000; // afspraak zonder werkbon: na 10 min opnieuw kijken
const LOOKUP_TTL_MS = 60 * 60 * 1000;
const MAX_DAYS = 42;

const FMT_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: TZ });
const FMT_TIME = new Intl.DateTimeFormat('nl-BE', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false });
const dateIn = (iso) => FMT_DATE.format(new Date(iso));
const timeIn = (iso) => FMT_TIME.format(new Date(iso));
const addDays = (date, n) => { const d = new Date(`${date}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const DEFAULT_WORK_DAYS = [0, 1, 2, 3, 4];
const DAY_NAMES = ['maandag', 'dinsdag', 'woensdag', 'donderdag', 'vrijdag', 'zaterdag', 'zondag'];
const dow = (date) => (new Date(`${date}T12:00:00Z`).getUTCDay() + 6) % 7; // 0 = maandag
/** Dagen waarop een extra teamlid volgens zijn vaste rooster niet werkt -> verlofblokken (pure functie, getest). */
function scheduleOff(member, from, to) {
  const days = Array.isArray(member.workDays) ? member.workDays : DEFAULT_WORK_DAYS;
  const out = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    if (!days.includes(dow(d))) out.push({ id: `ws-${member.id}-${d}`, memberId: member.id, source: 'rooster', status: 'approved', date: d, endDate: d, start: '00:00', end: '23:59', label: 'Werkt niet' });
  }
  return out;
}
const fail = (status, message) => Object.assign(new Error(message), { status });

function validateRange(from, to) {
  if (!DATE_RE.test(String(from || '')) || !DATE_RE.test(String(to || ''))) throw fail(400, 'Ongeldige periode.');
  if (to < from) throw fail(400, 'Einde van de periode ligt voor het begin.');
  if ((Date.parse(to) - Date.parse(from)) / 864e5 > MAX_DAYS) throw fail(400, `Maximaal ${MAX_DAYS} dagen tegelijk.`);
  return { from: String(from), to: String(to) };
}

/** Invoer van het formulier -> nette afspraak (pure functie, getest).
 *  userIds: Teamleader-gebruikers (uuid) en extra teamleden uit de cockpit ("x<nummer>"). */
function validateEventInput(b, { requireType = true } = {}) {
  const kind = b.kind === 'verlof' ? 'verlof' : 'afspraak';
  const title = String(b.title || (kind === 'verlof' ? 'Verlof' : '')).replace(/\s+/g, ' ').trim().slice(0, 180);
  if (!title) throw fail(400, 'Geef de afspraak een titel.');
  const date = String(b.date || '');
  if (!DATE_RE.test(date)) throw fail(400, 'Kies een datum.');
  const endDate = b.endDate && String(b.endDate) !== date ? String(b.endDate) : date;
  if (!DATE_RE.test(endDate) || endDate < date) throw fail(400, 'De einddatum moet op of na de begindatum liggen.');
  const maxDays = kind === 'verlof' ? 62 : 21;
  if ((Date.parse(endDate) - Date.parse(date)) / 864e5 > maxDays) throw fail(400, kind === 'verlof' ? 'Verlof kan maximaal 2 maanden in één keer.' : 'Een afspraak kan maximaal 3 weken duren.');
  const start = String(b.start || '08:00');
  const end = String(b.end || '17:00');
  if (!TIME_RE.test(start) || !TIME_RE.test(end)) throw fail(400, 'Ongeldig uur.');
  if (endDate === date && end <= start) throw fail(400, 'Het einduur moet na het beginuur liggen.');
  const ids = (Array.isArray(b.userIds) ? b.userIds : []).map(String);
  const tlUserIds = ids.filter((id) => !EXTRA_RE.test(id) && ID_RE.test(id)).slice(0, 15);
  const extraIds = [...new Set(ids.filter((id) => EXTRA_RE.test(id)).map((id) => Number(id.slice(1))))].slice(0, 15);
  if (!tlUserIds.length && !extraIds.length) throw fail(400, 'Kies minstens één medewerker.');
  if (kind === 'verlof' && tlUserIds.length) throw fail(400, 'Verlof van Teamleader-gebruikers registreer je in Teamleader; in de cockpit enkel voor extra teamleden.');
  const activityTypeId = b.activityTypeId && ID_RE.test(String(b.activityTypeId)) ? String(b.activityTypeId) : null;
  if (requireType && kind === 'afspraak' && tlUserIds.length && !activityTypeId) throw fail(400, 'Kies een soort afspraak.');
  const links = [];
  let customer = null;
  const c = b.customer;
  if (kind === 'afspraak' && c && ['contact', 'company'].includes(c.type) && ID_RE.test(String(c.id || ''))) {
    links.push({ type: c.type, id: String(c.id) });
    customer = { type: c.type, id: String(c.id), name: c.name ? String(c.name).slice(0, 200) : null };
  }
  const dealId = kind === 'afspraak' && b.dealId && ID_RE.test(String(b.dealId)) ? String(b.dealId) : null;
  if (dealId) links.push({ type: 'deal', id: dealId });
  const description = b.description == null ? null : String(b.description).slice(0, 4000);
  return { kind, title, date, endDate, start, end, userIds: tlUserIds, tlUserIds, extraIds, activityTypeId, links, customer, dealId, description };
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
    source: 'teamleader',
    startsAtMs: Date.parse(start),
  };
}

/** Lokale (cockpit-)afspraak -> agenda-item. */
const dstr = (d) => (d instanceof Date ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` : String(d).slice(0, 10));
function localToItem(r) {
  return {
    id: `L${r.id}`, title: r.title, description: r.description || '',
    date: dstr(r.start_date), endDate: dstr(r.end_date), start: r.start_time, end: r.end_time,
    userIds: (r.member_ids || []).map((m) => `x${m}`), activityTypeId: null,
    customer: r.customer || null, dealId: r.deal_id || null, proposal: false, source: 'cockpit', kind: r.kind || 'afspraak',
  };
}

/** Teamleader-verlof -> verlofblok (pure functie). */
function leaveFromTl(d, userId, typeNames) {
  const typeId = d.leave_type && d.leave_type.id;
  return {
    id: `tl-${d.id}`, memberId: userId, source: 'teamleader', status: d.status || 'approved',
    date: dateIn(d.starts_at), start: timeIn(d.starts_at), endDate: dateIn(d.ends_at || d.starts_at), end: timeIn(d.ends_at || d.starts_at),
    label: (typeId && typeNames.get(typeId)) || 'Verlof',
  };
}

/** Valt de afspraak (deels) in de periode? (pure functie) */
const overlaps = (item, from, to) => item.date <= to && item.endDate >= from;

/** Tijdvakken die een afspraak per dag bezet (zelfde regel als het rooster: meerdaags = elke dag hetzelfde venster). */
function eventWindows(ev) {
  const out = [];
  const multi = ev.endDate !== ev.date;
  const daily = !multi || ev.end > ev.start;
  for (let d = ev.date; d <= ev.endDate; d = addDays(d, 1)) {
    const s = daily ? ev.start : (d === ev.date ? ev.start : '00:00');
    const e = daily ? ev.end : (d === ev.endDate ? ev.end : '24:00');
    out.push([`${d} ${s}`, `${d} ${e}`]);
  }
  return out;
}
/** Verlof dat botst met de afspraak (enkel goedgekeurd/cockpit-verlof blokkeert). Pure functie, getest. */
function leaveConflicts(ev, memberIds, leaves) {
  const wins = eventWindows(ev);
  return leaves.filter((l) => memberIds.includes(l.memberId) && l.status !== 'not_approved' && l.status !== 'pending')
    .filter((l) => wins.some(([s, e]) => s < `${l.endDate} ${l.end}` && `${l.date} ${l.start}` < e));
}

/**
 * Teamleader zet de gekoppelde (OAuth-)gebruiker van de cockpit automatisch mee als deelnemer
 * bij events.create. Daarna exact de gekozen deelnemers terugzetten, zodat bv. een afspraak die
 * Matthias voor Arne maakt niet ook in de agenda van de koppelende gebruiker belandt.
 * Faalt dit, dan blijft de afspraak gewoon bestaan (enkel een waarschuwing).
 */
async function enforceAttendees(client, id, userIds) {
  if (!id || !Array.isArray(userIds) || !userIds.length) return false;
  try {
    const r = await client.call('events.info', { id });
    const cur = ((r && r.data && r.data.attendees) || []).filter((a) => a && a.type === 'user').map((a) => String(a.id));
    const want = userIds.map(String);
    if (!cur.length || cur.every((u) => want.includes(u))) return false;
    await client.call('events.update', { id, attendees: want.map((u) => ({ type: 'user', id: u })) });
    return true;
  } catch (e) {
    console.warn('[planning] deelnemers rechtzetten mislukt:', e.message);
    return false;
  }
}


// ---------- afgeschermde agenda's ----------
/** Agenda's waarvan personeel (rol "user") enkel "Bezet" ziet. Instelbaar; standaard Isabel en Steven. */
const PRIVATE_KEY = 'agenda_private_members';
const DEFAULT_PRIVATE_FIRST_NAMES = ['isabel', 'steven'];
const normName = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
const fold = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const canSeeAll = (viewer) => !viewer || ['admin', 'supervisor'].includes(viewer.role);
/** Standaardkeuze zolang niets bewaard is: teamleden met voornaam Isabel of Steven (pure functie, getest). */
function defaultPrivateIds(people) {
  return (people || []).filter((p) => DEFAULT_PRIVATE_FIRST_NAMES.includes(normName(p.name).split(/\s+/)[0])).map((p) => String(p.id));
}
/** Welke agenda-ids horen bij de aangemelde gebruiker? (Teamleader via e-mail, extra teamlid via login of naam) */
function viewerIds(viewer, people) {
  if (!viewer) return [];
  const email = String(viewer.email || '').toLowerCase();
  const name = normName(viewer.name);
  return (people || []).filter((p) => (p.userId && viewer.id && String(p.userId) === String(viewer.id))
    || (email && p.email && String(p.email).toLowerCase() === email)
    || (name && normName(p.name) === name)).map((p) => String(p.id));
}
/** Is deze afspraak afgeschermd voor de kijker? Enkel als ALLE deelnemers een afgeschermde agenda hebben
 *  en de kijker er zelf niet bij is. Gaat Steven mee met Arne, dan blijft de afspraak zichtbaar. */
function isHidden(userIds, privateIds, mine) {
  const ids = (userIds || []).map(String);
  if (!ids.length || !privateIds.size) return false;
  if (ids.some((id) => mine.includes(id))) return false;
  return ids.every((id) => privateIds.has(id));
}
/** Weekoverzicht afschermen voor de kijker (pure functie, getest). Inhoud gaat er echt uit, niet enkel verborgen. */
function redactWeek(week, { privateIds, mine }) {
  const events = week.events.map((ev) => (!isHidden(ev.userIds, privateIds, mine) ? ev : {
    id: ev.id, kind: ev.kind, source: ev.source, date: ev.date, start: ev.start, endDate: ev.endDate, end: ev.end,
    userIds: ev.userIds, done: ev.done, workOrder: false, proposal: false,
    visitType: ev.visitType, report: ev.report, reportMissing: ev.reportMissing,
    title: 'Bezet', description: '', customer: null, dealId: null, activityTypeId: null, private: true,
  }));
  const leave = week.leave.map((l) => (!privateIds.has(String(l.memberId)) || mine.includes(String(l.memberId)) ? l : {
    id: l.id, memberId: l.memberId, source: l.source, status: l.status, date: l.date, endDate: l.endDate, start: l.start, end: l.end,
    label: 'Afwezig', private: true,
  }));
  return { ...week, events, leave };
}

class TeamleaderAgendaSource {
  constructor(client) { this.client = client; }

  /**
   * Teamleader negeert de datumfilter op events.list en geeft dan alles van oud naar nieuw terug
   * (afspraken uit 2021 eerst). Daarom: nieuwste eerst ophalen (sort starts_at desc) en stoppen
   * zodra we vóór de periode zitten — zoals in het losse planner-project.
   * Afspraken die tot 3 weken voor de periode starten, worden nog meegenomen (meerdaags).
   */
  async list(from, to, { filter } = {}) {
    const all = [];
    await this.eachPage(from, (items) => { all.push(...items); }, { filter });
    return all;
  }

  /** Bladzijde per bladzijde, nieuwste eerst. Geeft true als er tot voor `from` gelezen is (false: gestopt op maxPages). */
  async eachPage(from, fn, { filter, maxPages = 40 } = {}) {
    const stopBefore = addDays(from, -22);
    for (let page = 1; page <= maxPages; page += 1) {
      const body = { page: { size: 100, number: page }, sort: [{ field: 'starts_at', order: 'desc' }] };
      if (filter) body.filter = filter;
      // eslint-disable-next-line no-await-in-loop
      const r = await this.client.call('events.list', body);
      const items = (r && r.data) || [];
      await fn(items); // eslint-disable-line no-await-in-loop
      const last = items[items.length - 1];
      if (items.length < 100 || !last || (last.starts_at && dateIn(last.starts_at) < stopBefore)) return true;
    }
    return false;
  }

  /** Afspraken met deze tekst in titel/omschrijving, of van klanten met deze naam (alle data, nieuwste eerst per zoekopdracht). */
  async search(q) {
    const { results } = await searchCustomers(this.client, q);
    const page = (filter) => this.client.call('events.list', { filter, page: { size: 50, number: 1 }, sort: [{ field: 'starts_at', order: 'desc' }] }).then((r) => (r && r.data) || []);
    const custs = results.slice(0, 6); const words = fold(q).split(/\s+/).filter(Boolean); const out = new Map(); const errors = [];
    // Teamleader negeert soms een filter: zelf nakijken of de afspraak echt past
    const add = (list, ok) => list.filter((e) => e.starts_at && ok(e)).forEach((e) => out.set(e.id, e));
    await Promise.all([
      page({ term: q }).then((l) => add(l, (e) => { const t = fold(`${e.title} ${e.description || ''}`); return words.every((w) => t.includes(w)); })).catch((e) => errors.push(e.message)),
      ...custs.map((c) => page({ link: { type: c.type, id: c.id } }).then((l) => add(l, (e) => (e.links || []).some((x) => x.id === c.id))).catch((e) => errors.push(e.message))),
    ]);
    if (!out.size && errors.length) throw new Error(errors[0]);
    return { events: [...out.values()], names: new Map(custs.map((c) => [c.id, c.name])), suggested: custs.length && custs[0].suggested ? custs.map((c) => c.name) : null };
  }

  async create(ev) {
    const r = await this.client.call('events.create', {
      title: ev.title, description: ev.description || '', activity_type_id: ev.activityTypeId,
      starts_at: brusselsToUtc(ev.date, ev.start), ends_at: brusselsToUtc(ev.endDate, ev.end),
      attendees: ev.userIds.map((id) => ({ type: 'user', id })), links: ev.links,
    });
    const id = (r && r.data && r.data.id) || null;
    await enforceAttendees(this.client, id, ev.userIds);
    return id;
  }

  async update(id, ev) {
    const body = {
      id, title: ev.title,
      starts_at: brusselsToUtc(ev.date, ev.start), ends_at: brusselsToUtc(ev.endDate, ev.end),
      attendees: ev.userIds.map((u) => ({ type: 'user', id: u })), links: ev.links,
    };
    if (ev.description != null) body.description = ev.description;
    if (ev.activityTypeId) body.activity_type_id = ev.activityTypeId;
    try {
      await this.client.call('events.update', body);
    } catch (e) {
      // Teamleader weigert soms de deelnemerslijst ("attendees must be valid"), bv. bij een afspraak van een
      // taak of met een niet-actieve deelnemer. Zijn de gebruikers ongewijzigd, dan zonder deelnemers bijwerken.
      if (!/attendees/i.test(String(e.message || ''))) throw e;
      const r = await this.client.call('events.info', { id }).catch(() => null);
      const cur = ((r && r.data && r.data.attendees) || []).filter((a) => a && a.type === 'user').map((a) => String(a.id)).sort();
      const want = ev.userIds.map(String).sort();
      if (!r || cur.join(',') !== want.join(',')) {
        throw Object.assign(new Error('Teamleader aanvaardt deze medewerkers niet voor deze afspraak (mogelijk een niet-actieve gebruiker of een taak). Pas de medewerkers aan in Teamleader, of verzet enkel datum/uur.'), { status: 400 });
      }
      const { attendees, ...rest } = body; // eslint-disable-line no-unused-vars
      await this.client.call('events.update', rest);
    }
  }

  async cancel(id) { await this.client.call('events.cancel', { id }); }

  /** Afspraken die nog NIET afgewerkt zijn (filter done:false). Wordt de filter genegeerd,
   *  dan komt alles terug en wordt er dus niets ten onrechte als afgewerkt getoond. */
  async notDoneIds(from, to) {
    const items = await this.list(from, to, { filter: { done: false } });
    return new Set(items.map((e) => e.id));
  }

  /** Is er een werkbon gemaakt bij deze afspraak? (events.info -> links met type work_order) */
  async hasWorkOrder(id) {
    const r = await this.client.call('events.info', { id });
    return ((r && r.data && r.data.links) || []).some((l) => l.type === 'work_order');
  }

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

  /**
   * Verlof per gebruiker (users.listDaysOff, scope "users"). Filter in YYYY-MM-DD.
   * Teamleader filtert op starts_after/ends_before: verlof dat vóór de periode begint of erna
   * eindigt (bv. over twee weken heen) viel daardoor weg. Daarom een ruime marge; de juiste
   * overlap met de periode wordt nadien gecontroleerd (overlaps in _tlLeaves).
   */
  async daysOff(userIds, from, to) {
    const out = [];
    for (const id of userIds) {
      for (let page = 1; page <= 5; page += 1) {
        // eslint-disable-next-line no-await-in-loop
        const r = await this.client.call('users.listDaysOff', { id, filter: { starts_after: addDays(from, -LEAVE_MARGIN_DAYS), ends_before: addDays(to, LEAVE_MARGIN_DAYS) }, page: { size: 100, number: page } });
        const items = (r && r.data) || [];
        for (const d of items) out.push({ ...d, userId: id });
        if (items.length < 100) break;
      }
    }
    return out;
  }

  async dayOffTypes() {
    const r = await this.client.call('dayOffTypes.list', {});
    return ((r && r.data) || []).map((t) => ({ id: t.id, name: t.name || 'Verlof' }));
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
    this._refreshing = new Set(); this._cache = new Map(); // "from|to" -> { at, items, leaves, leaveError }
    this._names = new Map(); // klant-id -> naam (blijft tot herstart)
    this._lookups = null;
    this._wo = new Map(); // event-id -> { has, at } (werkbon gemaakt?)
    this._woRunning = false;
  }

  /** Laatst gekende status uit de database; gevonden werkbonnen gaan meteen in het geheugen (dat is leeg na een herstart). */
  async _knownStatus(ids) {
    if (!ids.length) return new Map();
    const r = await this._q('SELECT event_id, done, work_order FROM agenda_tl_status WHERE event_id = ANY($1)', [ids]).catch(() => ({ rows: [] }));
    for (const x of r.rows) if (x.work_order && !this._wo.has(x.event_id)) this._wo.set(x.event_id, { has: true, at: Date.now() });
    return new Map(r.rows.map((x) => [x.event_id, x]));
  }

  async _saveDone(items, known) {
    const ch = items.filter((it) => it.done !== !!(known.get(it.id) || {}).done);
    if (!ch.length) return;
    await this._q(`INSERT INTO agenda_tl_status (event_id, done) SELECT * FROM unnest($1::text[], $2::boolean[])
      ON CONFLICT (event_id) DO UPDATE SET done = EXCLUDED.done, updated_at = now()`, [ch.map((it) => it.id), ch.map((it) => it.done)]).catch((e) => console.warn('[agenda] status bewaren:', e.message));
  }

  /** Werkbonnen op de achtergrond opzoeken (één events.info per begonnen afspraak, onthouden). */
  _checkWorkOrders(items) {
    const now = Date.now();
    const todo = items.filter((it) => it.source === 'teamleader' && it.startsAtMs <= now)
      .filter((it) => { const c = this._wo.get(it.id); return !c || (!c.has && now - c.at > WO_RECHECK_MS); })
      .slice(0, 40);
    if (!todo.length || this._woRunning || !this.source.hasWorkOrder) return;
    this._woRunning = true;
    (async () => {
      for (const it of todo) {
        try {
          // eslint-disable-next-line no-await-in-loop
          const has = await this.source.hasWorkOrder(it.id);
          this._wo.set(it.id, { has, at: Date.now() });
          // eslint-disable-next-line no-await-in-loop
          if (has) await this._q('INSERT INTO agenda_tl_status (event_id, work_order) VALUES ($1, TRUE) ON CONFLICT (event_id) DO UPDATE SET work_order = TRUE, updated_at = now()', [it.id]).catch(() => {});
        } catch (e) { console.warn('[agenda] werkbon-check:', e.message); break; }
      }
      if (this._wo.size > 5000) this._wo.clear();
    })().finally(() => { this._woRunning = false; });
  }

  invalidate() { this._cache.clear(); }

  /** Afgewerkt volgens Teamleader? Enkel uit de al geladen weken (geen extra oproep). */
  cachedDone(id) {
    for (const hit of this._cache.values()) { const it = hit.items.find((x) => x.id === String(id)); if (it) return !!it.done; }
    return false;
  }

  async _q(sql, params) { return this.pool ? this.pool.query(sql, params) : { rows: [] }; }

  async lookups(force = false) {
    if (!force && this._lookups) {
      const age = Date.now() - this._lookups.at;
      if (age < LOOKUP_TTL_MS) return this._lookups;
      if (age < LOOKUP_STALE_MS) { // gekende lijst meteen teruggeven en intussen vernieuwen
        if (!this._lookupsBusy) this._lookupsBusy = this.lookups(true).catch(() => {}).finally(() => { this._lookupsBusy = null; });
        return this._lookups;
      }
    }
    const prev = this._lookups || {};
    const [users, activityTypes, dayOffTypes] = await Promise.all([
      this.source.users().catch((e) => { console.warn('[agenda] gebruikers:', e.message); return prev.users || []; }),
      this.source.activityTypes().catch((e) => { console.warn('[agenda] activiteitstypes:', e.message); return prev.activityTypes || []; }),
      this.source.dayOffTypes().catch((e) => { console.warn('[agenda] verlofsoorten:', e.message); return prev.dayOffTypes || []; }),
    ]);
    this._lookups = { at: Date.now(), users, activityTypes, dayOffTypes };
    return this._lookups;
  }

  // ---------- extra teamleden (enkel in de cockpit) ----------
  /** Cockpitgebruikers (login) zonder Teamleader-account automatisch als extra teamlid; max. 1x per minuut. */
  async _syncCockpitUsers() {
    if (!this.pool || (this._syncedAt && Date.now() - this._syncedAt < 60 * 1000)) return;
    const tl = ((this._lookups || {}).users) || [];
    if (!tl.length) return; // zonder Teamleader-lijst niet gokken wie al in Teamleader zit
    this._syncedAt = Date.now();
    const emails = tl.map((u) => String(u.email || '').toLowerCase()).filter(Boolean);
    try {
      await this._q(`INSERT INTO agenda_members (name, user_id, created_by)
        SELECT u.name, u.id, 'cockpitgebruiker' FROM users u
         WHERE u.active AND lower(u.email) <> ALL($1::text[]) AND NOT EXISTS (SELECT 1 FROM agenda_members m WHERE m.user_id = u.id)`, [emails]);
      await this._q(`UPDATE agenda_members m SET name = u.name, active = (u.active AND lower(u.email) <> ALL($1::text[]) AND NOT m.removed)
          FROM users u WHERE m.user_id = u.id`, [emails]);
    } catch (e) { console.warn('[agenda] cockpitgebruikers:', e.message); }
  }

  async members({ all = false } = {}) {
    await this._syncCockpitUsers();
    const r = await this._q(`SELECT id, name, role, active, user_id, work_days FROM agenda_members ${all ? '' : 'WHERE active'} ORDER BY name`);
    return r.rows.map((m) => ({ id: `x${m.id}`, name: m.name, role: m.role || (m.user_id ? 'cockpitgebruiker' : null), active: m.active, extra: true,
      workDays: Array.isArray(m.work_days) ? m.work_days : DEFAULT_WORK_DAYS }));
  }

  async addMember(body, author) {
    const name = String((body && body.name) || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!name) throw fail(400, 'Geef een naam.');
    const role = String((body && body.role) || '').trim().slice(0, 80) || null;
    const r = await this._q('INSERT INTO agenda_members (name, role, created_by) VALUES ($1, $2, $3) RETURNING id', [name, role, author || null]);
    return { ok: true, id: `x${r.rows[0].id}` };
  }

  async updateMember(id, body) {
    if (!EXTRA_RE.test(String(id))) throw fail(400, 'Ongeldig teamlid.');
    const name = body.name == null ? null : String(body.name).replace(/\s+/g, ' ').trim().slice(0, 80);
    if (name === '') throw fail(400, 'Geef een naam.');
    const role = body.role == null ? null : (String(body.role).trim().slice(0, 80) || '');
    const active = typeof body.active === 'boolean' ? body.active : null;
    let workDays = null;
    if (Array.isArray(body.workDays)) workDays = [...new Set(body.workDays.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6))].sort();
    const r = await this._q(`UPDATE agenda_members SET name = COALESCE($2, name), role = CASE WHEN $3::text IS NULL THEN role ELSE NULLIF($3, '') END,
      active = COALESCE($4, active), removed = CASE WHEN $4::boolean IS NULL THEN removed ELSE NOT $4 END,
      work_days = COALESCE($5::int[], work_days) WHERE id = $1 RETURNING id`, [Number(String(id).slice(1)), name, role, active, workDays]);
    if (!r.rows.length) throw fail(404, 'Teamlid niet gevonden.');
    return { ok: true };
  }

  async _memberNames(extraIds) {
    if (!extraIds.length) return new Map();
    const r = await this._q('SELECT id, name FROM agenda_members WHERE id = ANY($1)', [extraIds]);
    return new Map(r.rows.map((m) => [m.id, m.name]));
  }

  // ---------- verlof ----------
  async _localLeaves(from, to) {
    const sched = [];
    for (const m of await this.members()) sched.push(...scheduleOff(m, from, to));
    const r = await this._q("SELECT * FROM agenda_local_events WHERE kind = 'verlof' AND start_date <= $2 AND end_date >= $1", [from, to]);
    const out = [];
    for (const row of r.rows) {
      const it = localToItem(row);
      for (const m of it.userIds) out.push({ id: it.id, memberId: m, source: 'cockpit', status: 'approved', date: it.date, endDate: it.endDate, start: it.start, end: it.end, label: it.title, description: it.description, userIds: it.userIds });
    }
    return [...sched, ...out];
  }

  async _tlLeaves(userIds, from, to) {
    if (!userIds.length) return [];
    const { dayOffTypes } = await this.lookups();
    const names = new Map(dayOffTypes.map((t) => [t.id, t.name]));
    const days = await this.source.daysOff(userIds, from, to);
    return days.filter((d) => d.starts_at && d.status !== 'not_approved').map((d) => leaveFromTl(d, d.userId, names))
      .filter((l) => overlaps(l, from, to));
  }

  async _assertNoLeave(ev, ignoreId) {
    const leaves = [
      ...(await this._tlLeaves(ev.tlUserIds, ev.date, ev.endDate).catch((e) => { console.warn('[agenda] verlofcontrole:', e.message); return []; })),
      ...(await this._localLeaves(ev.date, ev.endDate)).filter((l) => l.id !== ignoreId),
    ];
    const hits = leaveConflicts(ev, [...ev.tlUserIds, ...ev.extraIds.map((n) => `x${n}`)], leaves);
    if (!hits.length) return;
    const users = new Map([...(((this._lookups || {}).users) || []).map((u) => [u.id, u.name]), ...[...(await this._memberNames(ev.extraIds))].map(([k, v]) => [`x${k}`, v])]);
    const fmt = (d) => d.split('-').reverse().slice(0, 2).join('/');
    const l = hits[0];
    if (l.source === 'rooster') throw fail(409, `${users.get(l.memberId) || 'Dit teamlid'} werkt niet op ${DAY_NAMES[dow(l.date)]} (${fmt(l.date)}). Pas de werkdagen aan via Team als dat uitzonderlijk wel zo is.`);
    throw fail(409, `${users.get(l.memberId) || 'Een medewerker'} heeft verlof (${l.label}) op ${fmt(l.date)}${l.endDate !== l.date ? ` t/m ${fmt(l.endDate)}` : ''}. Er kan dan niets ingepland worden.`);
  }


  // ---------- afgeschermde agenda's ----------
  async _people() {
    const { users } = await this.lookups();
    let extras = [];
    try { extras = (await this._q('SELECT id, name, user_id FROM agenda_members')).rows.map((m) => ({ id: `x${m.id}`, name: m.name, userId: m.user_id })); } catch (e) { /* geen */ }
    return [...(users || []), ...extras];
  }

  async privateIds() {
    const r = await this._q('SELECT value FROM settings WHERE key = $1', [PRIVATE_KEY]).catch(() => ({ rows: [] }));
    if (r.rows[0] && Array.isArray(r.rows[0].value)) return new Set(r.rows[0].value.map(String));
    return new Set(defaultPrivateIds(await this._people()));
  }

  async privacySettings() {
    const [ids, people] = await Promise.all([this.privateIds(), this._people()]);
    return { privateIds: [...ids], people: people.map((p) => ({ id: String(p.id), name: p.name })) };
  }

  async savePrivacy(ids) {
    if (!Array.isArray(ids)) throw fail(400, 'Ongeldige lijst.');
    const clean = [...new Set(ids.map(String).filter((id) => ID_RE.test(id)))].slice(0, 50);
    await this._q('INSERT INTO settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [PRIVATE_KEY, JSON.stringify(clean)]);
    return { ok: true, privateIds: clean };
  }

  async _viewerCtx(viewer) {
    if (canSeeAll(viewer)) return null;
    const [privateIds, people] = await Promise.all([this.privateIds(), this._people()]);
    return { privateIds, mine: viewerIds(viewer, people) };
  }

  /** Deelnemers van één afspraak (voor de controle bij openen/wijzigen/annuleren). */
  async _eventUserIds(id) {
    if (LOCAL_RE.test(id)) {
      const r = await this._q('SELECT member_ids FROM agenda_local_events WHERE id = $1', [Number(id.slice(1))]);
      return r.rows[0] ? (r.rows[0].member_ids || []).map((m) => `x${m}`) : [];
    }
    const r = await this.source.client.call('events.info', { id });
    const tl = (((r && r.data && r.data.attendees) || [])).filter((a) => a.type === 'user').map((a) => a.id);
    const ex = (await this._q('SELECT member_id FROM agenda_event_extras WHERE tl_event_id = $1', [id])).rows.map((x) => `x${x.member_id}`);
    return [...tl, ...ex];
  }

  /** Gooit 403 als de kijker deze afspraak niet mag zien of wijzigen. */
  async assertVisible(id, viewer) {
    const ctx = await this._viewerCtx(viewer);
    if (!ctx || !ctx.privateIds.size) return;
    const users = await this._eventUserIds(String(id || ''));
    if (isHidden(users, ctx.privateIds, ctx.mine)) throw fail(403, 'Deze afspraak staat in een afgeschermde agenda.');
  }


  // ---------- weekoverzicht ----------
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

  /**
   * Afspraken zonder te wachten op Teamleader (startscherm van de app): de laatst geladen periode, anders de eigen
   * kopie van de agenda. Is dat ouder dan refreshMs, dan wordt intussen op de achtergrond vernieuwd. null = nog geen kopie.
   */
  async _quickHit(from, to, refreshMs) {
    const key = `${from}|${to}`; const hit = this._cache.get(key); const age = hit ? Date.now() - hit.at : Infinity;
    let out = age < QUICK_MAX_MS ? hit : null;
    if (!out && this.copy && await this.copy.fullAt().catch(() => null)) {
      try {
        const items = await this.copy.between(from, to);
        for (const it of items) if (it.customer && it.customer.name && !this._names.has(it.customer.id)) this._names.set(it.customer.id, it.customer.name);
        await this._fillNames(items);
        const known = await this._knownStatus(items.map((it) => it.id));
        for (const it of items) it.done = !!(known.get(it.id) || {}).done;
        out = { at: Date.now(), items, leaves: [], leaveError: null };
      } catch (e) { console.warn('[agendakopie] snel laden:', e.message); }
    }
    if (out && age >= refreshMs && !this._refreshing.has(key)) {
      this._refreshing.add(key);
      this.week(from, to, { fresh: true }).catch((e) => console.warn('[agenda] vernieuwen:', e.message)).finally(() => this._refreshing.delete(key));
    }
    return out;
  }

  async week(from, to, { fresh = false, viewer = null, maxAge = CACHE_MS, quick = false } = {}) {
    ({ from, to } = validateRange(from, to));
    const key = `${from}|${to}`;
    const { users, activityTypes } = await this.lookups();
    let hit = this._cache.get(key);
    const fast = quick ? await this._quickHit(from, to, maxAge) : null;
    if (fast) hit = fast;
    else if (fresh || !hit || Date.now() - hit.at >= maxAge) {
      const events = await this.source.list(from, to);
      const items = events.filter((e) => e.starts_at).map(toItem).filter((it) => overlaps(it, from, to));
      await this._fillNames(items);
      let notDone = null;
      try { notDone = await this.source.notDoneIds(from, to); } catch (e) { console.warn('[agenda] afgewerkt-status:', e.message); }
      const known = await this._knownStatus(items.map((it) => it.id));
      for (const it of items) it.done = notDone ? !notDone.has(it.id) : !!(known.get(it.id) || {}).done; // Teamleader antwoordt niet: laatst gekende status
      if (notDone) await this._saveDone(items, known);
      if (this.copy) this.copy.save(items).catch((e) => console.warn('[agendakopie]', e.message));
      let leaves = []; let leaveError = null;
      try { leaves = await this._tlLeaves(users.map((u) => u.id), from, to); } catch (e) {
        leaveError = `Verlof uit Teamleader kon niet geladen worden (${e.message}).`; console.warn('[agenda]', leaveError);
      }
      hit = { at: Date.now(), items, leaves, leaveError };
      this._cache.set(key, hit);
      if (this._cache.size > 30) this._cache.delete(this._cache.keys().next().value);
    }
    // cockpit-gegevens altijd vers uit de database
    const extras = await this.members();
    const tlIds = hit.items.map((it) => it.id);
    const ex = tlIds.length ? (await this._q('SELECT tl_event_id, member_id FROM agenda_event_extras WHERE tl_event_id = ANY($1)', [tlIds])).rows : [];
    this._checkWorkOrders(hit.items);
    const local = (await this._q("SELECT * FROM agenda_local_events WHERE kind <> 'verlof' AND start_date <= $2 AND end_date >= $1", [from, to])).rows.map(localToItem);
    // werkbonnen uit de cockpit (Planning of interventie)
    const allIds = [...tlIds, ...local.map((l) => l.id)];
    const cwo = new Set(allIds.length ? (await this._q('SELECT DISTINCT event_id FROM work_orders WHERE event_id = ANY($1)', [allIds]).catch(() => ({ rows: [] }))).rows.map((r) => r.event_id) : []);
    for (const l of local) l.workOrder = cwo.has(l.id);
    const items = hit.items.map((it) => {
      const add = ex.filter((r) => r.tl_event_id === it.id).map((r) => `x${r.member_id}`);
      const wo = this._wo.get(it.id);
      return { ...it, userIds: [...it.userIds, ...add], workOrder: !!(wo && wo.has) || cwo.has(it.id) };
    });
    // uitnodigingen (voorstel "past dit?"): wacht op bevestiging / bevestigd / antwoord nakijken
    if (this.notices) {
      try {
        const inv = await this.notices.invites([...items.map((x) => x.id), ...local.map((x) => x.id)]);
        for (const it of [...items, ...local]) { const v = inv.get(it.id); if (v) it.invite = v; }
      } catch (e) { console.warn('[agenda] uitnodigingen:', e.message); }
    }
    // voorstel uitvoeringsdatum vanuit de Kanban (project op "Uitvoering ingepland"): zelfde status als een uitnodiging,
    // ook als de agenda-afspraak niet door de cockpit gemaakt werd (bestaande afspraak gekoppeld)
    try {
      const ids = [...items.map((x) => x.id), ...local.map((x) => x.id)];
      const pa = ids.length ? (await this._q(
        `SELECT a.project_id, COALESCE(a.event_id, i.event_id) AS ev, a.proposed_at, a.confirmed_at, a.confirmed_by, a.reply_at, a.reply_from, a.reply_text, a.reply_status
           FROM project_appointments a
           JOIN projects p ON p.project_id = a.project_id
           LEFT JOIN project_installations i ON i.project_id = a.project_id
          WHERE COALESCE(a.event_id, i.event_id) = ANY($1) AND a.proposed_at IS NOT NULL
            AND p.current_phase_code = '05' AND NOT COALESCE(p.closed, false)`, [ids])).rows : [];
      const byEv = new Map(pa.map((r) => [r.ev, r]));
      for (const it of [...items, ...local]) {
        const r = byEv.get(it.id);
        if (!r || it.invite) continue;
        it.invite = {
          at: r.proposed_at, confirmed: !!r.confirmed_at, confirmedAt: r.confirmed_at || null, confirmedBy: r.confirmed_by || null, projectId: r.project_id,
          reply: r.reply_at && /^review/.test(String(r.reply_status || '')) ? { at: r.reply_at, from: r.reply_from || null, text: r.reply_text || '', status: r.reply_status || null } : null,
        };
      }
    } catch (e) { console.warn('[agenda] voorstellen projecten:', e.message); }
    // dag en uur liggen vast met de klant (bevestigingsmail of akkoord): merkteken in de Planning
    try {
      const all = [...items, ...local];
      const agreed = this.notices && this.notices.agreed ? await this.notices.agreed(all) : new Map();
      for (const it of all) {
        if (it.invite && !it.invite.confirmed) continue;
        if (agreed.has(it.id)) it.agreed = agreed.get(it.id);
        else if (it.invite && it.invite.projectId) it.agreed = { at: it.invite.confirmedAt };
      }
    } catch (e) { console.warn('[agenda] bevestigde afspraken:', e.message); }
    await applyEventProjects((sql, p) => this._q(sql, p), [...items, ...local]); // regieprojecten kent Teamleader niet
    // soort afspraak (bezoek/werk/taak) + verslag aanwezig/ontbrekend
    await annotateEvents((sql, p) => this._q(sql, p), [...items, ...local], { activityTypes });
    const leaves = [...hit.leaves, ...(await this._localLeaves(from, to))];
    const out = {
      from, to, events: [...items, ...local], leave: leaves, leaveError: hit.leaveError,
      users: [...users, ...extras], activityTypes, fetchedAt: new Date(hit.at).toISOString(),
    };
    const ctx = await this._viewerCtx(viewer);
    return ctx ? redactWeek(out, ctx) : out;
  }

  /** Zoeken in alle afspraken: komende eerst (dichtstbij bovenaan), daarna voorbije (recentste bovenaan). Afgeschermde afspraken komen er niet in. */
  async search(q, { viewer = null } = {}) {
    const term = String(q || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (term.length < 2) throw fail(400, 'Geef minstens twee letters in.');
    // eigen kopie van de agenda: meteen antwoord. Niets gevonden: toch in Teamleader kijken (nieuwe afspraak, naam anders geschreven)
    const quick = async () => {
      if (!this.copy || !(await this.copy.ready().catch(() => false))) return null;
      const list = await this.copy.search(term).catch((e) => { console.warn('[agendakopie] zoeken:', e.message); return []; });
      return list.length ? { items: list, names: new Map(), suggested: null } : null;
    };
    const [found, local] = await Promise.all([quick().then((x) => x || this.source.search(term)),
      this._q("SELECT * FROM agenda_local_events WHERE kind <> 'verlof' ORDER BY start_date DESC LIMIT 3000")]);
    const words = fold(term).split(' ');
    const items = found.items || found.events.map(toItem); found.names.forEach((n, id) => this._names.set(id, n)); await this._fillNames(items);
    const ids = items.map((i) => i.id);
    if (ids.length) for (const r of (await this._q('SELECT tl_event_id, member_id FROM agenda_event_extras WHERE tl_event_id = ANY($1)', [ids])).rows) items.find((i) => i.id === r.tl_event_id).userIds.push(`x${r.member_id}`);
    items.push(...local.rows.map(localToItem).filter((e) => { const t = fold(`${e.title} ${(e.customer && e.customer.name) || ''} ${e.description}`); return words.every((w) => t.includes(w)); }));
    const ctx = await this._viewerCtx(viewer); const today = dateIn(new Date().toISOString());
    const seen = items.filter((e) => !ctx || !isHidden(e.userIds, ctx.privateIds, ctx.mine)).sort((a, b) => (a.date + a.start).localeCompare(b.date + b.start));
    const next = seen.filter((e) => e.endDate >= today); const past = seen.filter((e) => e.endDate < today).reverse();
    return { total: seen.length, suggested: found.suggested, items: [...next.slice(0, 40), ...past.slice(0, 40)].map((e) => ({ id: e.id, title: e.title, date: e.date, endDate: e.endDate, start: e.start, end: e.end, customer: e.customer ? e.customer.name : null, userIds: e.userIds, past: e.endDate < today })) };
  }

  // ---------- schrijven ----------
  async _setExtras(tlId, extraIds) {
    await this._q('DELETE FROM agenda_event_extras WHERE tl_event_id = $1', [tlId]);
    for (const m of extraIds) {
      // eslint-disable-next-line no-await-in-loop
      await this._q('INSERT INTO agenda_event_extras (tl_event_id, member_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [tlId, m]);
    }
  }

  async _insertLocal(ev, author) {
    const r = await this._q(`INSERT INTO agenda_local_events (kind, title, description, start_date, end_date, start_time, end_time, member_ids, customer, deal_id, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
    [ev.kind, ev.title, ev.description, ev.date, ev.endDate, ev.start, ev.end, ev.extraIds, ev.customer ? JSON.stringify(ev.customer) : null, ev.dealId, author || null]);
    return `L${r.rows[0].id}`;
  }

  async _syncProjectDates(id, ev) {
    const p = [String(id), ev.date, ev.start, ev.end, ev.endDate !== ev.date ? ev.endDate : null];
    await this._q('UPDATE project_appointments SET install_date = $2, start_time = $3, end_time = $4, end_date = $5 WHERE event_id = $1', p).catch(() => {});
    await this._q('UPDATE project_installations SET install_date = $2, start_time = $3, end_time = $4, end_date = $5, synced_at = now() WHERE event_id = $1', p).catch(() => {});
  }

  /** Regieproject van de afspraak in de cockpit onthouden; een ander (of geen) project wist die koppeling. */
  async _linkProject(id, ev, author) {
    if (!id || ev.kind !== 'afspraak') return;
    await setEventProject((sql, p) => this._q(sql, p), id, isRegieDeal(ev.dealId) ? ev.dealId : null, author);
  }

  async create(body, author) {
    const ev = validateEventInput(body);
    if (ev.kind === 'afspraak') await this._assertNoLeave(ev, null);
    let id;
    if (ev.kind === 'afspraak' && ev.tlUserIds.length) {
      id = await this.source.create(ev);
      if (id && ev.extraIds.length) await this._setExtras(id, ev.extraIds);
    } else id = await this._insertLocal(ev, author);
    await this._linkProject(id, ev, author);
    this.invalidate();
    console.log(`[agenda] nieuw (${ev.kind}): ${ev.date} ${ev.start} "${ev.title}" (${author || 'onbekend'})`);
    return { ok: true, id };
  }

  async update(id, body, author) {
    id = String(id || '');
    if (!ID_RE.test(id)) throw fail(400, 'Ongeldige afspraak.');
    const ev = validateEventInput(body, { requireType: false });
    if (ev.kind === 'afspraak') await this._assertNoLeave(ev, id);
    let newId = id;
    if (LOCAL_RE.test(id)) {
      const n = Number(id.slice(1));
      if (ev.kind === 'afspraak' && ev.tlUserIds.length) {
        // er komt een Teamleader-gebruiker bij -> afspraak verhuist naar Teamleader
        if (!ev.activityTypeId) throw fail(400, 'Kies een soort afspraak (nodig voor Teamleader).');
        newId = await this.source.create(ev);
        if (newId && ev.extraIds.length) await this._setExtras(newId, ev.extraIds);
        await this._q('DELETE FROM agenda_local_events WHERE id = $1', [n]);
      } else {
        const r = await this._q(`UPDATE agenda_local_events SET kind=$2, title=$3, description=$4, start_date=$5, end_date=$6, start_time=$7, end_time=$8,
          member_ids=$9, customer=$10, deal_id=$11, updated_at=now() WHERE id=$1 RETURNING id`,
        [n, ev.kind, ev.title, ev.description, ev.date, ev.endDate, ev.start, ev.end, ev.extraIds, ev.customer ? JSON.stringify(ev.customer) : null, ev.dealId]);
        if (this.pool && !r.rows.length) throw fail(404, 'Afspraak niet gevonden.');
      }
    } else if (!ev.tlUserIds.length) {
      // geen Teamleader-gebruiker meer -> enkel nog in de cockpit
      await this.source.cancel(id);
      await this._q('DELETE FROM agenda_event_extras WHERE tl_event_id = $1', [id]);
      await this._q('DELETE FROM project_installations WHERE event_id = $1', [id]).catch(() => {});
      newId = await this._insertLocal(ev, author);
    } else {
      await this.source.update(id, ev);
      await this._setExtras(id, ev.extraIds);
    }
    if (newId !== id) await setEventProject((sql, p) => this._q(sql, p), id, null);
    await this._linkProject(newId, ev, author);
    if (newId !== id) {
      // uitvoeringsafspraak van een project verhuisde (cockpit <-> Teamleader): koppeling volgt mee
      await this._q('UPDATE project_appointments SET event_id = $2 WHERE event_id = $1', [id, String(newId)]).catch(() => {});
      await this._q('UPDATE project_installations SET event_id = $2 WHERE event_id = $1', [id, String(newId)]).catch(() => {});
    }
    // verzette uitvoeringsafspraak (ook enkel-cockpit, bv. met een extra teamlid): Kanban/project volgt mee
    if (ev.kind === 'afspraak') await this._syncProjectDates(newId, ev);
    if (newId !== id) {
      // afspraak kreeg een nieuw id (cockpit <-> Teamleader): soort en verslag verhuizen mee
      await this._q('UPDATE agenda_event_types SET event_id = $2 WHERE event_id = $1', [id, String(newId)]).catch(() => {});
      await this._q('UPDATE agenda_event_done SET event_id = $2 WHERE event_id = $1', [id, String(newId)]).catch(() => {});
      await this._q('UPDATE visit_reports SET event_id = $2 WHERE event_id = $1', [id, String(newId)]).catch(() => {});
      await this._q("UPDATE work_orders SET event_id = $2 WHERE event_id = $1 AND source = 'planning'", [id, String(newId)]).catch(() => {});
    }
    this.invalidate();
    console.log(`[agenda] gewijzigd: ${id}${newId !== id ? ` -> ${newId}` : ''} -> ${ev.date} ${ev.start} (${author || 'onbekend'})`);
    return { ok: true, id: newId };
  }

  async cancel(id, author) {
    id = String(id || '');
    if (!ID_RE.test(id)) throw fail(400, 'Ongeldige afspraak.');
    if (LOCAL_RE.test(id)) await this._q('DELETE FROM agenda_local_events WHERE id = $1', [Number(id.slice(1))]);
    else {
      await this.source.cancel(id);
      await this._q('DELETE FROM agenda_event_extras WHERE tl_event_id = $1', [id]);
      if (this.copy) await this.copy.gone(id).catch(() => {});
      // gekoppelde uitvoeringsafspraak niet laten verwijzen naar een geannuleerd event
      await this._q('DELETE FROM project_installations WHERE event_id = $1', [id]).catch(() => {});
    }
    await setEventProject((sql, p) => this._q(sql, p), id, null);
    this.invalidate();
    console.log(`[agenda] geannuleerd: ${id} (${author || 'onbekend'})`);
    return { ok: true };
  }
}

module.exports = { redactWeek, isHidden, viewerIds, defaultPrivateIds, enforceAttendees, scheduleOff, AgendaService, TeamleaderAgendaSource, validateEventInput, validateRange, toItem, localToItem, leaveFromTl, leaveConflicts, eventWindows, overlaps };
