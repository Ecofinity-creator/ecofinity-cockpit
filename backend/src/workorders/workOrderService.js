/**
 * Werkbonnen: één overzicht van alle werkbonnen, met een pdf per werkbon.
 *
 * Een werkbon ontstaat op twee plaatsen:
 *  - bij een interventie (InterventionService.saveWorkOrder schrijft hier ook een rij weg;
 *    elke werkbon blijft bewaard, ook bij een vervolgbezoek);
 *  - bij een afspraak in de Planning (Teamleader-afspraak of afspraak enkel in de cockpit).
 *    Eén werkbon per afspraak; nadien aanvullen kan.
 *
 * Werkbonnen in Teamleader worden niet meer gebruikt (beslissing dec 2026).
 */
const PDFDocument = require('pdfkit');
const Sig = require('../mail/mailSignature');
const { decoratePages } = require('../safety/lmraService');
const { cleanWorkOrder } = require('../interventions/interventionService');
const { toItem, localToItem } = require('../planning/agendaService');
const { annotateEvents } = require('../planning/visitTypes');
const { pickNext, byDay, siteAddress } = require('./nextAppointment');
const { extractContactInfo } = require('../quotes/quoteHelpers');

const TZ = 'Europe/Brussels';
const NEXT_MAX_AGE_MS = 5 * 60 * 1000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const EVENT_RE = /^(L\d{1,9}|[A-Za-z0-9-]{8,64})$/;
const FMT_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
const FMT_LONG = new Intl.DateTimeFormat('nl-BE', { timeZone: TZ, day: 'numeric', month: 'long', year: 'numeric' });
const FMT_DT = new Intl.DateTimeFormat('nl-BE', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const fail = (status, message) => Object.assign(new Error(message), { status });
const today = () => FMT_DAY.format(new Date());
const addDays = (date, n) => { const d = new Date(`${date}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const dstr = (d) => (d instanceof Date ? FMT_DAY.format(d) : String(d || '').slice(0, 10));
const ref = (id) => `WB-${String(id).padStart(4, '0')}`;
const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
const canManage = (user) => !user || ['admin', 'supervisor'].includes(user.role);

/** Filters van het overzicht (pure functie, getest). */
function listFilters(q = {}) {
  const from = DATE_RE.test(String(q.from || '')) ? String(q.from) : null;
  const to = DATE_RE.test(String(q.to || '')) ? String(q.to) : null;
  if (from && to && to < from) throw fail(400, 'Einde van de periode ligt voor het begin.');
  const source = ['interventie', 'planning'].includes(q.source) ? q.source : null;
  const search = String(q.q || '').replace(/[%_]/g, '').trim().slice(0, 80) || null;
  const limit = Math.min(Math.max(parseInt(q.limit, 10) || 300, 1), 1000);
  return { from, to, source, search, limit, followUp: q.followUp === '1' };
}

/** Rij uit de database -> werkbon voor de cockpit en de app (zonder handtekening-data). */
function toView(r) {
  return {
    id: Number(r.id), ref: ref(r.id), source: r.source,
    interventionId: r.intervention_id ? Number(r.intervention_id) : null, eventId: r.event_id || null,
    date: dstr(r.work_date), start: r.start_time || null, end: r.end_time || null,
    customer: r.customer_name || null, customerType: r.customer_type || null, customerId: r.customer_id || null,
    customerAddress: r.customer_address || null, customerEmail: r.customer_email || null,
    dealId: r.deal_id || null, projectId: r.project_id || null, projectTitle: r.project_title || null, title: r.title || null,
    text: r.text, hours: Number(r.hours) || 0, travel: !!r.travel, materials: Array.isArray(r.materials) ? r.materials : [],
    followUp: !!r.follow_up, technicians: r.technicians || null,
    signatureName: r.signature_name || null, hasSignature: !!(r.has_signature || r.signature_png),
    createdBy: r.created_by || null, createdAt: r.created_at, updatedBy: r.updated_by || null, updatedAt: r.updated_at,
    photos: r.photo_count != null ? Number(r.photo_count) : undefined,
    nextTime: r.next_text ? { text: r.next_text, material: r.next_material || '', status: r.next_status, customerKey: r.next_key } : null,
  };
}

/** Wie staat er bij de afspraak? (ids -> namen; pure functie, getest) */
function technicianNames(userIds, users) {
  const byId = new Map((users || []).map((u) => [String(u.id), u.name]));
  return (userIds || []).map((id) => byId.get(String(id))).filter(Boolean).join(', ') || null;
}

/** Is de aangemelde gebruiker ingepland op deze afspraak? (pure functie, getest) */
function isMine(item, user, users) {
  if (!user) return false;
  const email = String(user.email || '').toLowerCase();
  const name = norm(user.name);
  return (item.userIds || []).some((id) => {
    const u = (users || []).find((x) => String(x.id) === String(id));
    if (!u) return false;
    if (u.userId && user.id && String(u.userId) === String(user.id)) return true;
    if (email && u.email && String(u.email).toLowerCase() === email) return true;
    return !!name && norm(u.name) === name;
  });
}

const SELECT = `SELECT w.*, (w.signature_png IS NOT NULL) AS has_signature, p.project_title,
  (SELECT count(*) FROM photos f WHERE f.kind = 'werkbon' AND f.entity_id = w.id) AS photo_count,
  np.text AS next_text, np.material AS next_material, np.status AS next_status, np.customer_key AS next_key
  FROM work_orders w LEFT JOIN LATERAL (SELECT project_title FROM projects WHERE project_id = w.project_id LIMIT 1) p ON TRUE
  LEFT JOIN LATERAL (SELECT text, material, status, customer_key FROM open_points WHERE work_order_id = w.id ORDER BY (status = 'open') DESC, id DESC LIMIT 1) np ON TRUE`;

/** "Volgende keer niet vergeten" bewaren; mislukt dat, dan blijft de werkbon wel bewaard. -> foutmelding of null */
async function saveNextTime(openPoints, next, ctx, who) {
  if (!openPoints || !next || typeof next !== 'object') return null;
  try { await openPoints.saveFromWorkOrder(ctx, next, who ? { name: who } : null); return null; } catch (e) {
    console.warn('[werkbonnen] volgende keer niet vergeten:', e.message);
    return e.message;
  }
}

class WorkOrderService {
  constructor({ pool, getAgenda = () => null, client = null, openPoints = null }) {
    this.openPoints = openPoints; // "volgende keer niet vergeten" komt bij de open punten van de klant
    this.pool = pool;
    this.getAgenda = getAgenda;
    this.client = client;
    this._cust = new Map(); // klantfiche voor adres en telefoon, kort onthouden
  }

  async _q(sql, params) { return this.pool.query(sql, params); }

  // ---------- overzicht ----------
  async list(query = {}) {
    const f = listFilters(query);
    const where = []; const p = [];
    if (f.from) { p.push(f.from); where.push(`w.work_date >= $${p.length}`); }
    if (f.to) { p.push(f.to); where.push(`w.work_date <= $${p.length}`); }
    if (f.source) { p.push(f.source); where.push(`w.source = $${p.length}`); }
    if (f.followUp) where.push('w.follow_up');
    if (f.search) {
      p.push(`%${f.search}%`);
      where.push(`(w.customer_name ILIKE $${p.length} OR w.text ILIKE $${p.length} OR w.title ILIKE $${p.length} OR w.technicians ILIKE $${p.length} OR w.created_by ILIKE $${p.length})`);
    }
    p.push(f.limit);
    const r = await this._q(`${SELECT.replace('w.*,', `w.id, w.source, w.intervention_id, w.event_id, w.work_date, w.start_time, w.end_time, w.customer_name, w.customer_type, w.customer_id,
      w.customer_address, w.customer_email, w.deal_id, w.project_id, w.title, w.text, w.hours, w.travel, w.materials, w.follow_up, w.technicians,
      w.signature_name, w.created_by, w.created_at, w.updated_by, w.updated_at,`)}
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY w.work_date DESC, w.created_at DESC LIMIT $${p.length}`, p);
    return r.rows.map(toView);
  }

  async _row(id) {
    const n = parseInt(id, 10);
    if (!(n > 0)) throw fail(400, 'Ongeldige werkbon.');
    const r = await this._q(`${SELECT} WHERE w.id = $1`, [n]);
    if (!r.rows[0]) throw fail(404, 'Werkbon niet gevonden.');
    return r.rows[0];
  }

  async get(id) { return toView(await this._row(id)); }

  async signature(id) {
    const r = await this._row(id);
    const m = String(r.signature_png || '').match(/^data:image\/png;base64,([A-Za-z0-9+/=]+)$/);
    if (!m) throw fail(404, 'Geen handtekening.');
    return Buffer.from(m[1], 'base64');
  }

  // ---------- afspraken uit de Planning ----------
  _agenda() {
    const a = this.getAgenda();
    if (!a) throw fail(503, 'De Planning is nog niet beschikbaar.');
    return a;
  }

  async _people() {
    const agenda = this._agenda();
    const { users } = await agenda.lookups();
    let extras = [];
    try {
      const r = await this._q('SELECT id, name, user_id FROM agenda_members');
      extras = r.rows.map((m) => ({ id: `x${m.id}`, name: m.name, userId: m.user_id }));
    } catch (e) { /* geen extra teamleden */ }
    return [...(users || []), ...extras];
  }

  /** Eén afspraak (Teamleader of cockpit) als agenda-item met klantnaam. */
  async _event(eventId) {
    const id = String(eventId || '');
    if (!EVENT_RE.test(id)) throw fail(400, 'Ongeldige afspraak.');
    const agenda = this._agenda();
    let item;
    if (id.startsWith('L')) {
      const r = await this._q('SELECT * FROM agenda_local_events WHERE id = $1', [Number(id.slice(1))]);
      if (!r.rows[0] || r.rows[0].kind === 'verlof') throw fail(404, 'Afspraak niet gevonden.');
      item = localToItem(r.rows[0]);
    } else {
      const r = await agenda.source.client.call('events.info', { id }).catch((e) => { throw fail(e.status === 404 ? 404 : 502, `Afspraak niet gevonden in Teamleader (${e.message}).`); });
      if (!r || !r.data) throw fail(404, 'Afspraak niet gevonden.');
      item = toItem(r.data);
      const ex = await this._q('SELECT member_id FROM agenda_event_extras WHERE tl_event_id = $1', [id]).catch(() => ({ rows: [] }));
      item.userIds = [...item.userIds, ...ex.rows.map((x) => `x${x.member_id}`)];
    }
    await require('../planning/eventProject').applyEventProjects((sql, p) => this._q(sql, p), [item]);
    await agenda._fillNames([item]);
    return item;
  }

  async _projectFor(dealId) {
    if (!dealId) return null;
    const r = await this._q(`SELECT project_id, project_title FROM projects WHERE deal_id = $1 ORDER BY COALESCE(closed, FALSE), project_id LIMIT 1`, [dealId]).catch(() => ({ rows: [] }));
    return r.rows[0] || null;
  }

  /**
   * Is er een risicoanalyse (LMRA) voor deze afspraken? Telt: een analyse bij de afspraak zelf, of
   * een analyse voor het project van de deal op de dag van de afspraak. -> Map eventId -> LMRA-id.
   */
  async lmraFor(events) {
    const list = (events || []).filter((e) => e && e.id);
    if (!list.length) return new Map();
    const ids = list.map((e) => String(e.id));
    const deals = [...new Set(list.map((e) => e.dealId).filter(Boolean))];
    const proj = deals.length ? (await this._q('SELECT project_id, deal_id FROM projects WHERE deal_id = ANY($1)', [deals]).catch(() => ({ rows: [] }))).rows : [];
    const projByDeal = new Map();
    for (const r of proj) { if (!projByDeal.has(r.deal_id)) projByDeal.set(r.deal_id, []); projByDeal.get(r.deal_id).push(r.project_id); }
    const projIds = proj.map((r) => r.project_id);
    const r = await this._q(`SELECT id, event_id, project_id, (performed_at AT TIME ZONE '${TZ}')::date AS day FROM site_assessments
      WHERE event_id = ANY($1) OR project_id = ANY($2)`, [ids, projIds]).catch(() => ({ rows: [] }));
    const out = new Map();
    for (const e of list) {
      const pids = projByDeal.get(e.dealId) || [];
      const hit = r.rows.find((x) => x.event_id === String(e.id))
        || r.rows.find((x) => x.project_id && pids.includes(x.project_id) && dstr(x.day) >= e.date && dstr(x.day) <= (e.endDate || e.date));
      if (hit) out.set(String(e.id), Number(hit.id));
    }
    return out;
  }

  /** Afspraken voor de app: gisteren t/m morgen (of een eigen periode), met of er al een werkbon is. */
  async appointments({ user = null, mine = true, from = null, to = null } = {}) {
    const t = today();
    const f = DATE_RE.test(String(from || '')) ? String(from) : addDays(t, -2);
    const e = DATE_RE.test(String(to || '')) ? String(to) : addDays(t, 1);
    const agenda = this._agenda();
    const week = await agenda.week(f, e, { viewer: user, maxAge: NEXT_MAX_AGE_MS, quick: true }); // niet wachten op Teamleader
    const people = await this._people();
    const ids = week.events.map((x) => x.id);
    const wo = ids.length ? (await this._q("SELECT id, event_id FROM work_orders WHERE source = 'planning' AND event_id = ANY($1)", [ids])).rows : [];
    const woBy = new Map(wo.map((r) => [r.event_id, Number(r.id)]));
    const ivs = ids.length ? (await this._q("SELECT id, event_id FROM interventions WHERE event_id = ANY($1)", [ids]).catch(() => ({ rows: [] }))).rows : [];
    const ivBy = new Map(ivs.map((r) => [r.event_id, Number(r.id)]));
    const visible = week.events.filter((x) => x.kind !== 'verlof' && !x.private); // afgeschermde agenda: niet in de app
    const lmra = await this.lmraFor(visible.filter((x) => x.visitType === 'werk'));
    return visible
      .map((x) => ({
        eventId: x.id, title: x.title, date: x.date, start: x.start, end: x.end, endDate: x.endDate,
        customer: x.customer ? x.customer.name : null, dealId: x.dealId || null,
        technicians: technicianNames(x.userIds, people), mine: isMine(x, user, people),
        workOrderId: woBy.get(x.id) || null, interventionId: ivBy.get(x.id) || null,
        visitType: x.visitType || null, visitTypeSource: x.visitTypeSource || null, visitReportId: x.visitReportId || null,
        done: !!x.done, report: !!x.report, reportMissing: !!x.reportMissing, lmraId: lmra.get(String(x.id)) || null,
      }))
      .filter((x) => !mine || x.mine)
      .sort((a, b) => (a.date + (a.start || '')).localeCompare(b.date + (b.start || '')));
  }

  /** Startscherm van de app: de eigen eerstvolgende afspraak, wat er die dag nog volgt en welke verslagen ontbreken. */
  async next({ user = null, now = new Date() } = {}) {
    const t = FMT_DAY.format(now);
    // elke open app vraagt dit elke minuut: Teamleader hoogstens om de 5 min (wijzigingen in de cockpit zijn meteen zichtbaar),
    // en nooit wachten op Teamleader: eerst wat we al hebben, het vernieuwen gebeurt op de achtergrond
    const week = await this._agenda().week(addDays(t, -14), addDays(t, 21), { viewer: user, maxAge: NEXT_MAX_AGE_MS, quick: true });
    const people = await this._people();
    const mine = week.events.filter((x) => x.kind !== 'verlof' && !x.private && isMine(x, user, people));
    const { current, later, missing } = pickNext(mine, now);
    const exempt = missing.length ? new Set((await this._q("SELECT substr(key, 3) AS id FROM billing_check_exempt WHERE key LIKE 'e:%'").catch(() => ({ rows: [] }))).rows.map((r) => r.id)) : new Set();
    const ids = [current, ...later, ...missing].filter(Boolean).map((x) => String(x.id));
    const ivs = ids.length ? (await this._q('SELECT id, event_id FROM interventions WHERE event_id = ANY($1)', [ids]).catch(() => ({ rows: [] }))).rows : [];
    const ivBy = new Map(ivs.map((r) => [r.event_id, Number(r.id)]));
    const lmra = await this.lmraFor([current, ...later].filter((x) => x && x.visitType === 'werk'));
    const view = (x) => ({
      eventId: x.id, title: x.title, description: x.description || '', date: x.day || x.date, start: x.start, end: x.end, endDate: x.endDate,
      customer: x.customer ? x.customer.name : null, dealId: x.dealId || null, technicians: technicianNames(x.userIds, people), mine: true,
      interventionId: ivBy.get(String(x.id)) || null, visitType: x.visitType || null, running: !!x.running,
      proposal: !!(x.invite && !x.invite.confirmed), lmraId: lmra.get(String(x.id)) || null, reportMissing: !!x.reportMissing,
    });
    return { today: t, current: current ? view(current) : null, later: later.map(view), missing: missing.filter((x) => !exempt.has(String(x.id))).map(view) };
  }

  /** Agenda in de app: vandaag en de komende drie weken, per dag, met het project voor de materiaalpagina. */
  async agendaDays({ user = null, mine = true, now = new Date() } = {}) {
    const t = FMT_DAY.format(now); const DAYS = 21;
    // zelfde periode als het startscherm: staat dus al klaar
    const week = await this._agenda().week(addDays(t, -14), addDays(t, 21), { viewer: user, maxAge: NEXT_MAX_AGE_MS, quick: true });
    const people = await this._people();
    const list = week.events.filter((x) => x.kind !== 'verlof' && !x.private && (!mine || isMine(x, user, people)));
    const days = byDay(list, t, DAYS);
    const seen = [...new Map(days.flatMap((d) => d.items).map((x) => [String(x.id), x])).values()];
    const ids = seen.map((x) => String(x.id)); const deals = [...new Set(seen.map((x) => x.dealId).filter(Boolean))];
    const rows = async (sql, p) => (await this._q(sql, p).catch(() => ({ rows: [] }))).rows;
    const [ivs, direct, viaDeal] = ids.length ? await Promise.all([
      rows('SELECT id, event_id FROM interventions WHERE event_id = ANY($1)', [ids]),
      rows(`SELECT x.event_id, p.project_id FROM (SELECT project_id, event_id FROM project_appointments UNION SELECT project_id, event_id FROM project_installations) x
        JOIN projects p ON p.project_id = x.project_id WHERE x.event_id = ANY($1) ORDER BY COALESCE(p.closed, FALSE), p.project_id`, [ids]),
      deals.length ? rows('SELECT deal_id, project_id FROM projects WHERE deal_id = ANY($1) ORDER BY COALESCE(closed, FALSE), project_id', [deals]) : [],
    ]) : [[], [], []];
    const first = (list2, k) => { const m = new Map(); for (const r of list2) if (!m.has(r[k])) m.set(r[k], r.project_id); return m; };
    const ivBy = new Map(ivs.map((r) => [r.event_id, Number(r.id)])); const byEv = first(direct, 'event_id'); const byDeal = first(viaDeal, 'deal_id');
    return { today: t, days: days.map((d) => ({ day: d.day, items: d.items.map((x) => ({
      eventId: x.id, title: x.title, description: x.description || '', start: x.start, end: x.end, date: x.date, endDate: x.endDate || x.date,
      customer: x.customer ? x.customer.name : null, technicians: technicianNames(x.userIds, people), interventionId: ivBy.get(String(x.id)) || null,
      visitType: x.visitType || null, proposal: !!(x.invite && !x.invite.confirmed), projectId: byEv.get(String(x.id)) || byDeal.get(x.dealId) || null,
    })) })) };
  }

  async _customerCard(c) {
    if (!c || !c.id || !this.client) return null;
    const hit = this._cust.get(c.id);
    if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.data;
    const data = (await this.client.call(c.type === 'company' ? 'companies.info' : 'contacts.info', { id: c.id })).data || null;
    if (this._cust.size > 200) this._cust.clear();
    this._cust.set(c.id, { at: Date.now(), data });
    return data;
  }

  /** Waar moeten we zijn? Adres, telefoon en het project met de werfinfo (zelfde pagina als de QR-code op het materiaal). */
  async place(eventId, user = null) {
    if (this.getAgenda() && this.getAgenda().assertVisible) await this.getAgenda().assertVisible(String(eventId || ''), user);
    const item = await this._event(eventId);
    const one = async (sql, p) => (await this._q(sql, p).catch(() => ({ rows: [] }))).rows[0] || null;
    const iv = await one('SELECT id, customer_type, customer_id, customer_phone, customer_address FROM interventions WHERE event_id = $1 LIMIT 1', [item.id]);
    // rechtstreeks aan de afspraak gekoppeld project gaat voor; anders dat van de deal
    const proj = await one(`SELECT p.project_id, p.project_title FROM projects p WHERE p.project_id IN (
        SELECT project_id FROM project_appointments WHERE event_id = $1 UNION SELECT project_id FROM project_installations WHERE event_id = $1)
        ORDER BY COALESCE(p.closed, FALSE), p.project_id LIMIT 1`, [item.id]) || await this._projectFor(item.dealId);
    return this._placeOf({ customer: item.customer, dealId: item.dealId, iv, proj });
  }

  /**
   * Adres bij een klant die in de Planning gekozen is (nog geen afspraak). vanaf = id van een andere afspraak:
   * dan ook de rit van daar naar hier (afspraak erna in de buurt).
   */
  async placeForCustomer({ type, id, dealId = null, from = null }, user = null) {
    if (!['contact', 'company'].includes(type) || !/^[A-Za-z0-9-]{1,64}$/.test(String(id || ''))) throw fail(400, 'Ongeldige klant.');
    const deal = dealId && /^[A-Za-z0-9-]{1,80}$/.test(String(dealId)) ? String(dealId) : null;
    const out = await this._placeOf({ customer: { type, id: String(id) }, dealId: deal, iv: null, proj: await this._projectFor(deal) });
    if (from && out.address) {
      const start = await this.place(from, user);
      if (start.address && this.routes) out.drive = await this.routes.between(start.address, out.address).then((x) => ({ km: x.km, min: x.min }), () => null);
    }
    return out;
  }

  async _placeOf({ customer: known, dealId, iv, proj }) {
    const item = { customer: known, dealId };
    const one = async (sql, p) => (await this._q(sql, p).catch(() => ({ rows: [] }))).rows[0] || null;
    const site = proj ? await one('SELECT line_1, postal_code, city, country FROM project_delivery_addresses WHERE project_id = $1 AND NOT same_as_customer', [proj.project_id]) : null;
    let customer = null; let error = null;
    try {
      let c = item.customer || (iv && iv.customer_id ? { type: iv.customer_type, id: iv.customer_id } : null);
      if (!c && item.dealId && this.client && !/^regie-/.test(item.dealId)) {
        const d = (await this.client.call('deals.info', { id: item.dealId })).data || {};
        c = (d.lead && d.lead.customer) || null;
      }
      customer = await this._customerCard(c);
    } catch (e) { error = 'De klantfiche kon niet geladen worden.'; console.warn('[werkbonnen] adres:', e.message); }
    const a = siteAddress({ project: site, intervention: iv && iv.customer_address, customer });
    const info = extractContactInfo(customer);
    const phones = info ? info.phones : [];
    if (iv && iv.customer_phone && !phones.some((p) => p.number.replace(/\D/g, '') === iv.customer_phone.replace(/\D/g, ''))) phones.unshift({ label: 'Tel', number: iv.customer_phone });
    return { ...a, phones, projectId: proj ? proj.project_id : null, projectTitle: proj ? proj.project_title : null,
      customer: customer ? customer.name || [customer.first_name, customer.last_name].filter(Boolean).join(' ') || null : null,
      webUrl: customer && /^https:\/\/[^\s"'<>]+$/.test(String(customer.web_url || '')) ? customer.web_url : null, error };
  }

  /** Afspraak + bestaande werkbon (om in te vullen of aan te vullen). */
  async forEvent(eventId, user = null) {
    if (this.getAgenda() && this.getAgenda().assertVisible) await this.getAgenda().assertVisible(String(eventId || ''), user);
    const item = await this._event(eventId);
    const people = await this._people();
    const proj = await this._projectFor(item.dealId);
    const r = await this._q(`${SELECT} WHERE w.source = 'planning' AND w.event_id = $1`, [item.id]);
    const iv = await this._q('SELECT id FROM interventions WHERE event_id = $1 LIMIT 1', [item.id]).catch(() => ({ rows: [] }));
    item.workOrder = !!r.rows[0];
    await this._annotate(item);
    const lmra = await this.lmraFor([item]);
    return {
      event: {
        eventId: item.id, title: item.title, description: item.description || '', date: item.date, start: item.start, end: item.end,
        customer: item.customer ? item.customer.name : null, dealId: item.dealId || null,
        projectId: proj ? proj.project_id : null, projectTitle: proj ? proj.project_title : null,
        technicians: technicianNames(item.userIds, people), interventionId: iv.rows[0] ? Number(iv.rows[0].id) : null,
        visitType: item.visitType || null, visitTypeSource: item.visitTypeSource || null, visitTypeReason: item.visitTypeReason || null,
        visitReportId: item.visitReportId || null, lmraId: lmra.get(String(item.id)) || null,
      },
      workOrder: r.rows[0] ? toView(r.rows[0]) : null,
      photoSetId: r.rows[0] ? null : await require('../photos/photoService').eventPhotoSetId((sql, p) => this._q(sql, p), item.id),
    };
  }

  /** Soort afspraak + verslag op één agenda-item zetten (zelfde regels als de Planning). */
  async _annotate(item) {
    const agenda = this.getAgenda();
    let activityTypes = [];
    if (agenda && agenda.lookups) { try { ({ activityTypes } = await agenda.lookups()); } catch (e) { /* zonder namen */ } }
    await annotateEvents((sql, p) => this._q(sql, p), [item], { activityTypes });
    return item;
  }

  /** Werkbon bij een afspraak bewaren (nieuw of aanvullen). */
  async saveForEvent(eventId, body = {}, user = null) {
    if (this.getAgenda() && this.getAgenda().assertVisible) await this.getAgenda().assertVisible(String(eventId || ''), user);
    const item = await this._event(eventId);
    const iv = await this._q('SELECT id FROM interventions WHERE event_id = $1 LIMIT 1', [item.id]).catch(() => ({ rows: [] }));
    if (iv.rows[0]) throw fail(409, `Deze afspraak hoort bij interventie INT-${String(iv.rows[0].id).padStart(4, '0')}. Vul de werkbon daar in.`);
    const wo = cleanWorkOrder(body);
    const who = (user && user.name) || String(body.author || '').trim().slice(0, 80) || null;
    // een collega mag aanvullen; created_by blijft wie de werkbon maakte, updated_by wie het laatst aanpaste
    const existing = (await this._q("SELECT id, signature_png, signature_name FROM work_orders WHERE source = 'planning' AND event_id = $1", [item.id])).rows[0];
    const people = await this._people();
    const proj = await this._projectFor(item.dealId);
    const sigPng = wo.signaturePng || (existing ? existing.signature_png : null);
    const sigName = wo.signatureName || (existing ? existing.signature_name : null);
    const r = await this._q(
      `INSERT INTO work_orders (source, event_id, work_date, start_time, end_time, customer_name, customer_type, customer_id, deal_id, project_id, title,
         text, hours, travel, materials, follow_up, technicians, signature_name, signature_png, created_by, updated_by)
       VALUES ('planning', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $19)
       ON CONFLICT (event_id) WHERE source = 'planning' DO UPDATE SET
         work_date = EXCLUDED.work_date, start_time = EXCLUDED.start_time, end_time = EXCLUDED.end_time,
         customer_name = EXCLUDED.customer_name, customer_type = EXCLUDED.customer_type, customer_id = EXCLUDED.customer_id,
         deal_id = EXCLUDED.deal_id, project_id = EXCLUDED.project_id, title = EXCLUDED.title,
         text = EXCLUDED.text, hours = EXCLUDED.hours, travel = EXCLUDED.travel, materials = EXCLUDED.materials, follow_up = EXCLUDED.follow_up,
         technicians = EXCLUDED.technicians, signature_name = EXCLUDED.signature_name, signature_png = EXCLUDED.signature_png,
         updated_by = EXCLUDED.updated_by, updated_at = now()
       RETURNING id, (xmax = 0) AS inserted`,
      [item.id, item.date, item.start || null, item.end || null, item.customer ? item.customer.name : null,
        item.customer ? item.customer.type : null, item.customer ? item.customer.id : null, item.dealId || null,
        proj ? proj.project_id : null, String(item.title || '').slice(0, 200), wo.text, wo.hours, wo.travel, JSON.stringify(wo.materials),
        wo.followUp, technicianNames(item.userIds, people), sigName, sigPng, who]);
    await require('../photos/photoService').attachEventPhotos((sql, p) => this._q(sql, p), item.id, 'werkbon', Number(r.rows[0].id));
    // werkbon bij een afspraak van soort bezoek of taak = er werd toch gewerkt -> soort Werk
    await this._annotate(item);
    if (item.visitType && item.visitType !== 'werk') {
      await this._q(`INSERT INTO agenda_event_types (event_id, visit_type, set_by) VALUES ($1,'werk',$2)
        ON CONFLICT (event_id) DO UPDATE SET visit_type = 'werk', set_by = EXCLUDED.set_by, set_at = now()`, [String(item.id), who]).catch(() => {});
    }
    if (this.getAgenda() && this.getAgenda().invalidate) this.getAgenda().invalidate();
    // een oudere versie van de app stuurt nextTime niet mee: dan blijft het punt zoals het is
    const nextError = await saveNextTime(this.openPoints, body.nextTime, {
      workOrderId: Number(r.rows[0].id), projectId: proj ? proj.project_id : null, customer: item.customer,
    }, who);
    return { ok: true, id: Number(r.rows[0].id), ref: ref(r.rows[0].id), created: !!r.rows[0].inserted, ...(nextError ? { nextError } : {}) };
  }

  /** Werkbon verwijderen (enkel beheerders/supervisors; enkel werkbonnen uit de Planning). */
  async remove(id, user) {
    if (!canManage(user)) throw fail(403, 'Enkel voor supervisors en beheerders.');
    const row = await this._row(id);
    if (row.source !== 'planning') throw fail(400, 'Een werkbon van een interventie blijft bewaard bij de interventie.');
    await this._q('DELETE FROM work_orders WHERE id = $1', [row.id]);
    if (this.getAgenda() && this.getAgenda().invalidate) this.getAgenda().invalidate();
    return { ok: true };
  }

  // ---------- pdf ----------
  async pdf(id) {
    const row = await this._row(id);
    let company = null;
    try { const r = await this._q("SELECT value FROM settings WHERE key = 'customer_mail'"); company = r.rows[0] && r.rows[0].value && r.rows[0].value.signature; } catch (e) { /* standaard */ }
    let extra = {};
    if (row.intervention_id) {
      const r = await this._q('SELECT description, device_brand, device_model, device_serial, billing, customer_address, customer_phone FROM interventions WHERE id = $1', [row.intervention_id]).catch(() => ({ rows: [] }));
      extra = r.rows[0] || {};
    }
    const buffer = await buildPdf(toView(row), { company, signaturePng: row.signature_png, intervention: extra });
    return { buffer, filename: `${ref(row.id)} ${String(row.customer_name || '').replace(/[^\w\- ]+/g, '').trim()}`.trim() + '.pdf' };
  }
}

/** PDF van een werkbon (Buffer). */
function buildPdf(w, { company = null, signaturePng = null, intervention = {} } = {}) {
  return new Promise((resolve, reject) => {
    const comp = Sig.normalizeSignature(company);
    const doc = new PDFDocument({ size: 'A4', bufferPages: true, margins: { top: 104, bottom: 76, left: 40, right: 40 }, info: { Title: `Werkbon ${w.ref}`, Author: 'Ecofinity BV' } });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    const grey = '#666666'; const ink = '#222222';
    const L = 40; const W = doc.page.width - 80;
    doc.fontSize(18).fillColor('#5a9a23').text(`Werkbon ${w.ref}`);
    doc.moveDown(0.6);
    const row = (k, v) => {
      if (!v) return;
      const y = doc.y;
      doc.fontSize(10).fillColor(grey).text(k, L, y, { width: 120 });
      doc.fillColor(ink).text(String(v), L + 125, y, { width: W - 125 });
      doc.x = L; doc.moveDown(0.15);
    };
    const date = DATE_RE.test(w.date) ? FMT_LONG.format(new Date(`${w.date}T12:00:00Z`)) : w.date;
    row('Klant', w.customer || '-');
    row('Adres', intervention.customer_address || w.customerAddress);
    row('Datum', `${date}${w.start ? `, ${w.start}${w.end ? `–${w.end}` : ''}` : ''}`);
    row('Bron', w.source === 'interventie' ? `Interventie INT-${String(w.interventionId || '').padStart(4, '0')}` : `Afspraak in de Planning${w.title ? ` — ${w.title}` : ''}`);
    row('Project', w.projectTitle);
    const device = [intervention.device_brand, intervention.device_model].filter(Boolean).join(' ');
    row('Toestel', device ? `${device}${intervention.device_serial ? ` (sn ${intervention.device_serial})` : ''}` : null);
    row('Uitgevoerd door', w.technicians || w.createdBy);
    if (intervention.description) {
      doc.moveDown(0.5).fontSize(12).fillColor(ink).text('Melding', L, doc.y, { underline: true });
      doc.moveDown(0.2).fontSize(10).text(intervention.description, { width: W });
    }
    doc.moveDown(0.6).fontSize(12).fillColor(ink).text('Uitgevoerde werken', L, doc.y, { underline: true });
    doc.moveDown(0.2).fontSize(10).text(w.text || '-', { width: W });
    doc.moveDown(0.6).fontSize(12).text('Prestaties', { underline: true });
    doc.moveDown(0.2).fontSize(10);
    row('Arbeid', `${String(w.hours).replace('.', ',')} uur`);
    row('Verplaatsing', w.travel ? 'ja' : 'nee');
    if (w.materials.length) {
      doc.moveDown(0.5).fontSize(12).fillColor(ink).text('Gebruikt materiaal', L, doc.y, { underline: true });
      doc.moveDown(0.3).fontSize(10);
      for (const m of w.materials) {
        if (doc.y > 740) doc.addPage();
        const y = doc.y;
        doc.fillColor(ink).text(String(m.qty).replace('.', ','), L, y, { width: 50, align: 'right' });
        doc.text(m.desc, L + 62, y, { width: W - 62 });
        doc.x = L; doc.moveDown(0.1);
      }
    }
    if (w.followUp) doc.moveDown(0.5).fontSize(11).fillColor('#c2780c').text('Nog niet volledig opgelost: vervolgbezoek nodig.', L, doc.y, { width: W });
    // handtekening
    if (doc.y > 640) doc.addPage();
    doc.moveDown(1).fontSize(12).fillColor(ink).text('Handtekening klant', L, doc.y, { underline: true });
    doc.moveDown(0.3);
    const m = String(signaturePng || '').match(/^data:image\/png;base64,([A-Za-z0-9+/=]+)$/);
    if (m) {
      const y = doc.y;
      try { doc.image(Buffer.from(m[1], 'base64'), L, y, { fit: [220, 90] }); } catch (e) { /* onleesbare handtekening */ }
      doc.y = y + 94;
    } else doc.fontSize(10).fillColor(grey).text('Niet ondertekend.');
    doc.fontSize(10).fillColor(ink).text(w.signatureName || w.customer || '', L, doc.y);
    doc.moveDown(0.8).fontSize(8).fillColor(grey).text(`Opgemaakt door ${w.createdBy || '-'} op ${FMT_DT.format(new Date(w.createdAt || Date.now()))}${w.updatedAt && w.updatedBy && String(w.updatedAt) !== String(w.createdAt) ? ` · laatst aangepast door ${w.updatedBy}` : ''}.`, L, doc.y, { width: W });
    decoratePages(doc, comp, `Werkbon ${w.ref}`);
    doc.end();
  });
}

module.exports = { WorkOrderService, buildPdf, listFilters, toView, technicianNames, isMine, ref, saveNextTime };
