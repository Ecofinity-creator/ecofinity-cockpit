/**
 * Regiewerk per project: alle gepresteerde uren, verplaatsingen en materialen op één plaats, per dag.
 *  - uren: tijdsregistratie van Teamleader (time_entries, elk uur ververst);
 *  - werkbonnen van de cockpit: tekst, materialen, verplaatsing; hun uren tellen enkel mee op dagen
 *    zonder tijdsregistratie (anders zou hetzelfde werk twee keer tellen);
 *  - afspraken in de Planning zonder geregistreerde uren: melden, zodat er niets vergeten wordt.
 * Wat meetelt, het aantal verplaatsingen en de prijzen zijn per project aan te passen (project_regie).
 */
const { toItem } = require('../planning/agendaService');
const { setEventProject } = require('../planning/eventProject');
const { isRegieDeal } = require('./regieDeal');
const { cleanTariffs, getTariffs } = require('./tariffs');

const { createHash } = require('crypto');

const fail = (status, message) => Object.assign(new Error(message), { status });
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const ID_RE = /^[A-Za-z0-9-]{1,80}$/;
const MODES = ['vast', 'bovenop', 'volledig'];
const KEY_RE = /^[uwm]:[A-Za-z0-9-]{1,64}$/;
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
  const route = b.route && Number(b.route.km) >= 0 && Number(b.route.km) <= 500 && Number(b.route.min) >= 0 && Number(b.route.min) <= 600 && b.route.address
    ? { address: String(b.route.address).slice(0, 300), km: Math.round(Number(b.route.km) * 10) / 10, min: Math.round(Number(b.route.min)) } : null;
  return { off, trips, mode: MODES.includes(b.mode) ? b.mode : 'vast', rate: price(b.rate), kmPrice: price(b.kmPrice), travelRate: price(b.travelRate), minHours: b.minHours != null && b.minHours !== '' && Number(b.minHours) >= 0 && Number(b.minHours) <= 24 ? r2(b.minHours) : null, perPerson: b.perPerson !== false,
    vat: [0.06, 0.21].includes(Number(b.vat)) ? Number(b.vat) : null, route };
}

/** Naar de klant enkel voornamen, geen familienamen. "Arne De Smet, Jan Peeters" -> "Arne, Jan". */
const firstNames = (s) => String(s || '').split(',').map((x) => x.trim().split(/\s+/)[0]).filter(Boolean).join(', ');

const fmtDate = (d) => d.split('-').reverse().join('/');

/**
 * Factuurlijnen per werkdag, met de dag als titel (section): werkuren per persoon, kilometers heen en terug
 * en verplaatsingstijd per persoon (pure functie, getest). unit: 'uur' of 'km'.
 * Wat al op een regiefactuur staat, komt niet terug. Materiaal komt aan € 0: prijs in te vullen op het concept.
 */
function regieLines(days, { rate, kmPrice, travelRate, perPerson, minHours = 0, route, title = '' }) {
  const lines = []; const keys = []; let hours = 0; let km = 0; let travel = 0; let trips = 0; let materials = 0; let late = 0;
  for (const d of days) {
    const rows = d.rows.filter((r) => r.on && !r.billed); const section = [/^regie/i.test(title) ? null : 'Regiewerken', title, fmtDate(d.date)].filter(Boolean).join(' ');
    const add = (l) => lines.push({ section, date: d.date, ...l });
    // per technieker één lijn; de uren op een werkbon zijn die van alle mannen samen: gelijk verdelen over wie er was
    const split = (r) => { const l = [...new Set(String(r.user || '').split(',').map((x) => x.trim()).filter(Boolean))]; return l.length ? l : ['technieker']; };
    const who = new Map(); rows.forEach((r) => { const l = split(r); const part = r2(r.hours / l.length); l.forEach((x, i) => who.set(x, r2((who.get(x) || 0) + (i ? part : r.hours - part * (l.length - 1))))); });
    // het minimum geldt per technieker per dag, niet opnieuw als er van die dag al iets van hem gefactureerd is
    const had = new Set(d.rows.filter((r) => r.on && r.billed && r.hours > 0).flatMap(split));
    for (const [name, h] of who) if (h > 0) {
      const up = minHours > h && !had.has(name); const q = up ? minHours : h;
      add({ description: `Werkuren ${firstNames(name)}${up ? ` (minimum ${String(minHours).replace('.', ',')} uur)` : ''}`, quantity: q, unit: 'uur', amount: r2(rate) }); hours += q;
    }
    rows.filter((r) => r.hours > 0).forEach((r) => keys.push(r.key));
    if (d.trips > 0 && !d.tripBilled) {
      const n = d.trips > 1 ? `, ${d.trips} ritten` : ''; const dist = r2(d.trips * 2 * (route ? route.km : 0)); const once = (2 * (route ? route.min : 0)) / 60;
      if (dist > 0) add({ description: `Verplaatsing heen en terug${n}`, quantity: dist, unit: 'km', amount: r2(kmPrice) });
      const names = [...new Set([...who.keys()].flatMap((x) => x.split(/\s*,\s*/)))]; const price = r2(travelRate == null ? rate : travelRate);
      // per man één keer heen en terug per dag; meer ritten dan mannen: het aantal ritten telt
      const list = perPerson && names.length >= d.trips ? names.map((x) => [`Verplaatsingstijd ${firstNames(x)} heen en terug`, r2(once)]) : [[`Verplaatsingstijd heen en terug${n}`, r2(once * d.trips)]];
      for (const [description, quantity] of list) if (quantity > 0) { add({ description, quantity, unit: 'uur', amount: price }); travel += quantity; }
      km += dist; trips += d.trips; keys.push(`t:${d.date}`);
    }
    for (const m of d.materials) if (!m.billed && m.on !== false) { add({ description: m.desc, quantity: m.qty, amount: 0 }); materials += 1; if (!keys.includes(m.key)) keys.push(m.key); if (m.billKey) keys.push(m.billKey); if (m.late) late += 1; }
  }
  return { lines, keys, hours: r2(hours), km: r2(km), travel: r2(travel), trips, materials, late, total: r2(lines.reduce((s, l) => s + r2(l.quantity * l.amount), 0)) };
}

/**
 * Materiaal van een werkbon: wat al gefactureerd is en wat er nog op moet. "m:<werkbon>" = er is materiaal van die bon
 * gefactureerd; "m:<werkbon>:<omschrijving>:<aantal>:<volgnummer>" = welk. Zo komt materiaal dat later op de bon bijkomt
 * (of een hoger aantal) toch nog op een factuur. Facturen van voor deze sleutels: enkel de eerste, alles geldt als gefactureerd.
 */
const matHash = (desc) => createHash('sha1').update(String(desc || '').toLowerCase().replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 10);
function splitMaterials(w, billed) {
  const base = `m:${w.id}`; const had = billed.has(base); const left = new Map(); const seq = new Map(); let detailed = false;
  if (had) for (const k of billed) if (k.startsWith(`${base}:`)) { const [, , h, q, n] = k.split(':'); detailed = true; left.set(h, (left.get(h) || 0) + Number(q)); seq.set(h, Math.max(seq.get(h) || 0, Number(n) || 0)); }
  return (w.materials || []).flatMap((m) => {
    const qty = Number(m.qty) || 1; const h = matHash(m.desc); const done = !had ? 0 : !detailed ? qty : Math.min(qty, left.get(h) || 0); const open = Math.round((qty - done) * 10000) / 10000;
    const x = { desc: m.desc, ref: w.ref, key: base }; const out = []; left.set(h, Math.max(0, (left.get(h) || 0) - done));
    if (done > 0) out.push({ ...x, qty: done, billed: true });
    if (open > 0) { const n = (seq.get(h) || 0) + 1; seq.set(h, n); out.push({ ...x, qty: open, billed: false, billKey: `${base}:${h}:${open}:${n}`, ...(had ? { late: true } : {}) }); }
    return out;
  });
}

/** Uren en werkbonnen -> dagen met totalen (pure functie, getest). */
function buildDays({ entries = [], workOrders = [], state = {}, billed = new Set() }) {
  const off = state.off || {}; const tripSet = state.trips || {}; const days = new Map();
  const day = (d) => { if (!days.has(d)) days.set(d, { date: d, rows: [], materials: [], orders: [] }); return days.get(d); };
  for (const e of entries) {
    if (isCall(e.text)) continue;
    const key = `u:${e.id}`; // niet factureerbaar in Teamleader: staat uit, zelf aan te vinken
    day(e.date).rows.push({ key, kind: 'uren', user: e.user || null, start: e.start || null, end: e.end || null, hours: r2(e.hours), text: cleanText(e.text), workType: e.workType || null,
      invoiceable: e.invoiceable == null ? null : !!e.invoiceable, on: key in off ? !off[key] : e.invoiceable !== false, billed: billed.has(key) });
  }
  const timed = new Set([...days.keys()]);
  for (const w of workOrders) {
    const d = day(w.date); const double = timed.has(w.date); const key = `w:${w.id}`;
    d.orders.push(w); d.materials.push(...splitMaterials(w, billed).map((m) => ({ ...m, on: !off[`m:${w.id}`] })));
    if (w.hours > 0) d.rows.push({ key, kind: 'werkbon', ref: w.ref, workOrderId: w.id, user: w.technicians || w.createdBy || null, start: w.start, end: w.end, hours: r2(w.hours), text: w.text || '', invoiceable: null, double, on: key in off ? !off[key] : !double, billed: billed.has(key) });
  }
  const out = [...days.values()].sort((a, b) => a.date.localeCompare(b.date)).map((d) => {
    d.rows.sort((a, b) => String(a.start || '').localeCompare(String(b.start || '')) || String(a.user || '').localeCompare(String(b.user || '')));
    const hours = r2(d.rows.reduce((s, x) => s + (x.on ? x.hours : 0), 0));
    // voorstel: één verplaatsing per dag waarop gewerkt werd; zegt de werkbon zelf iets, dan telt dat
    const guess = d.orders.length ? (d.orders.some((w) => w.travel) ? 1 : 0) : 1;
    const trips = d.date in tripSet ? tripSet[d.date] : (hours > 0 || (d.orders.length && !d.rows.length) ? guess : 0);
    return { date: d.date, rows: d.rows, materials: d.materials, orders: d.orders.map((w) => ({ id: w.id, ref: w.ref, text: w.text, travel: !!w.travel, technicians: w.technicians || null })), hours, trips, tripBilled: billed.has(`t:${d.date}`) };
  });
  const users = new Map(); out.forEach((d) => d.rows.filter((x) => x.on).forEach((x) => users.set(x.user || 'Onbekend', r2((users.get(x.user || 'Onbekend') || 0) + x.hours))));
  return { days: out, totals: { hours: r2(out.reduce((s, d) => s + d.hours, 0)), trips: out.reduce((s, d) => s + d.trips, 0), days: out.filter((d) => d.hours > 0).length, materials: out.reduce((s, d) => s + d.materials.length, 0),
    users: [...users].map(([name, hours]) => ({ name, hours })).sort((a, b) => b.hours - a.hours) } };
}

/** Dag voor de lijst "Regie factureren": wat er nog te kiezen valt (niets meer = null). Uitgevinkt: hours = wat er niet op komt. */
function daySummary(d) {
  const rows = d.rows.filter((r) => !r.billed && r.hours > 0 && !(r.double && !r.on)); const mats = d.materials.filter((m) => !m.billed);
  if (!rows.length && !mats.length && !(d.trips > 0 && !d.tripBilled)) return null;
  const on = rows.some((r) => r.on) || mats.some((m) => m.on !== false) || (d.trips > 0 && !d.tripBilled); const use = rows.filter((r) => r.on || !on);
  return { date: d.date, on, hours: r2(use.reduce((s, r) => s + r.hours, 0)), who: firstNames([...new Set(use.map((r) => r.user).filter(Boolean))].join(', ')) };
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
  constructor({ pool, client, timeService, workOrders, looseOrders = null, billing = null, routes = null, depot = async () => 'Riedeplein 15, 9660 Brakel' }) {
    this.pool = pool; this.client = client; this.time = timeService; this.workOrders = workOrders; this.looseOrders = looseOrders; this.billing = billing; this.routes = routes; this.depot = depot; this._busy = new Set();
  }

  /** Wat al op een regiefactuur staat; een factuur die in Teamleader gewist is, komt weer vrij. */
  async _billed(projectId) {
    const rows = (await this.pool.query('SELECT id, invoice_id, keys, amount_excl, created_at FROM regie_invoices WHERE project_id = $1 ORDER BY id', [projectId])).rows; const keep = [];
    for (const r of rows) {
      let gone = false;
      // eslint-disable-next-line no-await-in-loop
      try { await this.client.call('invoices.info', { id: r.invoice_id }); } catch (e) { gone = e.status === 404; }
      if (gone) await this.pool.query('DELETE FROM regie_invoices WHERE id = $1', [r.id]); else keep.push(r); // eslint-disable-line no-await-in-loop
    }
    return { set: new Set(keep.flatMap((r) => r.keys || [])), invoices: keep.map((r) => ({ id: r.invoice_id, amount: Number(r.amount_excl), at: r.created_at })) };
  }

  async mark(projectId, invoiceId, keys, amount, author) {
    await this.pool.query('INSERT INTO regie_invoices (project_id, invoice_id, keys, amount_excl, author) VALUES ($1,$2,$3,$4,$5)', [projectId, invoiceId, JSON.stringify(keys), amount, author || null]);
  }

  /** Prijzen: van dit project; oudere projecten zonder eigen prijzen: de laatst gebruikte van toen, anders de tarieven uit Instellingen. */
  async _prices(state) {
    const def = ((await this.pool.query("SELECT value FROM settings WHERE key = 'regie_defaults'")).rows[0] || {}).value || {};
    const std = await getTariffs(this.pool);
    const pick = (k) => (state[k] != null ? state[k] : def[k] != null ? def[k] : std[k]);
    return { rate: pick('rate'), kmPrice: pick('kmPrice'), travelRate: state.travelRate, minHours: state.minHours || 0, perPerson: state.perPerson };
  }

  /** Enkele rit van het magazijn naar de werf; aangepaste waarden gelden zolang het adres hetzelfde blijft. */
  async _route(projectId, state) {
    const from = await this.depot(); let address = null; let error = null;
    try {
      const i = this.billing ? await this.billing.deliveryInfo(projectId) : {}; const a = i.choice && !i.choice.same && i.choice.address;
      address = a ? `${a.line_1}, ${a.postal_code} ${a.city}` : i.customerAddress || null; if (!address) error = i.error || 'Geen adres op de klantfiche.';
    } catch (e) { error = e.message; }
    const base = { from, address, mapsUrl: address ? `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(from)}&destination=${encodeURIComponent(address)}&travelmode=driving` : null };
    if (state.route && (!address || state.route.address === address)) return { ...base, address: address || state.route.address, km: state.route.km, min: state.route.min, source: 'zelf ingevuld', manual: true };
    if (!address) return { ...base, km: null, min: null, error };
    const c = (await this.pool.query('SELECT route FROM project_regie WHERE project_id = $1', [projectId])).rows[0]; const old = c && c.route;
    if (old && old.address === address && old.from === from) return { ...base, km: old.km, min: old.min, source: old.source, note: old.note || null };
    try {
      const x = await this.routes.between(from, address);
      await this.pool.query("INSERT INTO project_regie (project_id, data, route) VALUES ($1, '{}', $2) ON CONFLICT (project_id) DO UPDATE SET route = EXCLUDED.route", [projectId, JSON.stringify({ from, address, ...x })]);
      return { ...base, ...x };
    } catch (e) { return { ...base, km: null, min: null, error: `Afstand niet berekend: ${e.message}` }; }
  }

  /** Alles wat nog te factureren is, als factuurlijnen (zonder btw-tarief). */
  _draft(days, prices, route, title) {
    const x = regieLines(days, { ...prices, title, route: route.km != null ? route : null }); let blocked = null;
    if (!x.lines.length) blocked = 'Er zijn geen regie-uren meer te factureren.';
    else if (!(prices.rate > 0)) blocked = 'Vul het uurtarief in bij het regie-overzicht op de projectpagina.';
    else if (x.trips && route.km == null) blocked = 'De afstand is niet gekend. Vul ze in bij het regie-overzicht op de projectpagina.';
    else if (x.trips && prices.kmPrice == null) blocked = 'Vul de prijs per kilometer in bij het regie-overzicht op de projectpagina (0 mag ook).';
    return { ...x, blocked, warnings: [...(x.materials ? [`${x.materials} materiaallijn${x.materials === 1 ? '' : 'en'} aan € 0: vul de prijs in op het concept.`] : []), ...(x.late ? [`${x.late} keer materiaal dat op een werkbon bijkwam of wijzigde nadat die al gefactureerd was. Kijk na of het nog niet op een vorige factuur staat.`] : [])], lastDay: days.filter((d) => d.hours > 0 || d.trips > 0).map((d) => d.date).pop() || null };
  }

  /** Voor de conceptfactuur bij het doorschuiven: null bij een project met vaste prijs. */
  /** until: enkel het werk t/m die dag (wekelijkse facturatie). */
  async part(projectId, { until = null } = {}) {
    const state = await this.state(projectId); if (state.mode === 'vast') return null;
    const p = await this._project(projectId); const { entries, wos, open } = await this._load(p); const billed = await this._billed(p.project_id);
    const days = buildDays({ entries, workOrders: wos, state, billed: billed.set }).days.filter((x) => !until || x.date <= until);
    const d = this._draft(days, await this._prices(state), await this._route(p.project_id, state), p.project_title || p.deal_title);
    if (open.length) d.warnings.push(`${open.length} urenregistratie${open.length === 1 ? '' : 's'} van deze klant ${open.length === 1 ? 'hoort' : 'horen'} nog bij geen project: kijk dat na op de projectpagina.`);
    return { ...d, days: days.map(daySummary).filter(Boolean), mode: state.mode, vat: state.vat, billedIds: billed.invoices.map((i) => i.id) };
  }

  /** Aparte conceptfactuur: regie bovenop de offerte, of tussentijds bij een project volledig in regie. Wat erop staat, komt niet meer op de eindfactuur. */
  /** expected: totaal dat de gebruiker zag. prices: { lijnnummer: prijs } voor materiaal dat nog op € 0 staat. */
  async invoice(projectId, author, { until = null, expected = null, prices = {} } = {}) {
    const p = await this._project(projectId); if (this._busy.has(p.project_id)) throw fail(409, 'Er wordt al een factuur gemaakt.');
    this._busy.add(p.project_id);
    try {
      const d = await this.part(p.project_id, { until }); if (!d) throw fail(409, 'Dit project staat op "vaste prijs": kies eerst een regievorm.');
      const tk = d.mode === 'volledig' ? (await this.pool.query('SELECT t.number FROM projects p JOIN tickets t ON t.id = p.ticket_id WHERE p.project_id = $1', [p.project_id])).rows[0] : null;
      if (tk) throw fail(409, `Dit project wordt samen gefactureerd met ticket ${tk.number}: maak de factuur in het ticket.`);
      if (d.blocked) throw fail(409, d.blocked);
      if (expected != null && Math.abs(Number(expected) - d.total) > 0.005) throw fail(409, 'De bedragen zijn intussen gewijzigd. Kijk het overzicht opnieuw na.');
      for (const [i, v] of Object.entries(prices || {})) {
        const l = /^\d{1,3}$/.test(i) ? d.lines[Number(i)] : null; const n = Number(v);
        if (!l || l.amount !== 0 || !Number.isFinite(n) || n < 0 || n > 100000) throw fail(400, 'Ongeldige prijs bij het materiaal.');
        l.amount = r2(n);
      }
      d.total = r2(d.lines.reduce((s, l) => s + r2(l.quantity * l.amount), 0));
      const r = await this.billing.draftRegie(p.project_id, d);
      await this.mark(p.project_id, r.invoiceId, d.keys, d.total, author);
      return { created: true, ...r, totalExcl: d.total, warnings: [...d.warnings, ...(r.warnings || [])], overview: await this.get(p.project_id) };
    } finally { this._busy.delete(p.project_id); }
  }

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
    // regieproject: alle uren van de klant zonder project, ook van voor het project gemaakt werd (dat gebeurt vaak achteraf)
    const open = !p.customer_id ? [] : isRegieDeal(p.deal_id)
      ? await this._entries("customer_id = $1 AND project_id IS NULL AND manual_project_id IS NULL AND started_on >= CURRENT_DATE - 550 AND NOT EXISTS (SELECT 1 FROM work_ignored w WHERE w.key = 'u:' || time_entries.id)", [p.customer_id], names, types)
      : await this._entries('customer_id = $1 AND project_id IS NULL AND manual_project_id IS NULL AND ambiguous AND started_on >= $2::date', [p.customer_id, p.ordered || '2000-01-01'], names, types);
    const wos = (await this.pool.query(`SELECT * FROM work_orders WHERE project_id = $1 OR deal_id = $2 OR ($5::boolean AND project_id IS NULL AND deal_id IS NULL AND customer_id = $3 AND source = 'planning' AND work_date >= $4::date) ORDER BY work_date`,
      [p.project_id, p.deal_id, p.customer_id, p.ordered || '2000-01-01', !isRegieDeal(p.deal_id)])).rows.map((w) => ({ id: Number(w.id), ref: `WB-${String(w.id).padStart(4, '0')}`, eventId: w.event_id || null,
      date: w.work_date instanceof Date ? FMT_DAY.format(w.work_date) : String(w.work_date).slice(0, 10), start: w.start_time, end: w.end_time, hours: Number(w.hours) || 0, travel: !!w.travel, text: w.text, materials: Array.isArray(w.materials) ? w.materials : [], technicians: w.technicians, createdBy: w.created_by }));
    return { entries, open, wos, names };
  }

  async state(projectId) { const r = await this.pool.query('SELECT data FROM project_regie WHERE project_id = $1', [projectId]); return cleanState((r.rows[0] && r.rows[0].data) || {}); }

  /** Tarieven van een regieproject (via zijn deal) en wanneer ze aan de klant meegedeeld werden. */
  async tariffsFor(dealId) {
    if (!isRegieDeal(dealId)) return null;
    const r = (await this.pool.query('SELECT p.project_id, g.data, g.told FROM projects p LEFT JOIN project_regie g ON g.project_id = p.project_id WHERE p.deal_id = $1', [dealId])).rows[0];
    if (!r) return null;
    const p = await this._prices(cleanState(r.data || {}));
    return { projectId: r.project_id, rates: { rate: p.rate, kmPrice: p.kmPrice, travelRate: p.travelRate == null ? p.rate : p.travelRate, minHours: p.minHours }, told: r.told || null };
  }

  /** Tarieven van een regieproject zetten (vanuit een afspraak); de rest van het overzicht blijft zoals het is. */
  async setTariffs(dealId, rates, author) {
    const cur = await this.tariffsFor(dealId); if (!cur) throw fail(404, 'Regieproject niet gevonden.');
    const next = cleanTariffs(rates, cur.rates);
    await this.pool.query(`INSERT INTO project_regie (project_id, data, updated_by, updated_at) VALUES ($1, $2, $3, now())
      ON CONFLICT (project_id) DO UPDATE SET data = project_regie.data || EXCLUDED.data, updated_by = EXCLUDED.updated_by, updated_at = now()`, [cur.projectId, JSON.stringify(next), author || null]);
    return next;
  }

  async markTold(dealId, { to, rates }) {
    await this.pool.query('UPDATE project_regie SET told = $2 WHERE project_id = (SELECT project_id FROM projects WHERE deal_id = $1)', [dealId, JSON.stringify({ at: new Date().toISOString(), to, rates })]);
  }

  async get(projectId) {
    const p = await this._project(projectId); const { entries, open, wos } = await this._load(p); const state = await this.state(p.project_id);
    const [prices, route, billed] = await Promise.all([this._prices(state), this._route(p.project_id, state), this._billed(p.project_id)]); const built = buildDays({ entries, workOrders: wos, state, billed: billed.set });
    const { lines, keys, ...draft } = this._draft(built.days, prices, route);
    const told = ((await this.pool.query('SELECT told FROM project_regie WHERE project_id = $1', [p.project_id])).rows[0] || {}).told || null;
    return { projectId: p.project_id, customer: p.customer, customerId: p.customer_id || null, title: p.project_title || p.deal_title, ordered: p.ordered, regieProject: isRegieDeal(p.deal_id), told, ...built, prices, route, draft, invoices: billed.invoices, state,
      open: open.filter((e) => !isCall(e.text)).map((e) => ({ id: e.id, date: e.date, user: e.user, start: e.start, end: e.end, hours: r2(e.hours), text: cleanText(e.text) })), refreshedAt: (this.time.lastRun && this.time.lastRun.at) || null };
  }

  async save(projectId, body, author) {
    const p = await this._project(projectId);
    if (body && body.recalcRoute === true) await this.pool.query('UPDATE project_regie SET route = NULL WHERE project_id = $1', [p.project_id]);
    const next = cleanState(body);
    if (!body || !('minHours' in body)) next.minHours = (await this.state(p.project_id)).minHours; // oudere cockpit in een open tabblad
    await this.pool.query('INSERT INTO project_regie (project_id, data, updated_by, updated_at) VALUES ($1, $2, $3, now()) ON CONFLICT (project_id) DO UPDATE SET data = EXCLUDED.data, updated_by = EXCLUDED.updated_by, updated_at = now()', [p.project_id, JSON.stringify(next), author || null]);
    return this.get(projectId);
  }

  async assign(projectId, entryId) {
    if (!/^[A-Za-z0-9-]{1,64}$/.test(String(entryId || ''))) throw fail(400, 'Ongeldige registratie.');
    await this.time.assignEntry(entryId, (await this._project(projectId)).project_id); return this.get(projectId);
  }

  /** Volledige dag wel of niet factureren: uren, werkbonnen, materiaal en verplaatsing samen. Blijft bewaard op het project. */
  async setDay(projectId, { date, on } = {}, author = null) {
    if (!DAY_RE.test(String(date || '')) || typeof on !== 'boolean') throw fail(400, 'Ongeldige dag.');
    const p = await this._project(projectId); const { entries, wos } = await this._load(p); const state = await this.state(p.project_id);
    const d = buildDays({ entries, workOrders: wos, state, billed: (await this._billed(p.project_id)).set }).days.find((x) => x.date === date); if (!d) throw fail(404, 'Op die dag staat er niets op dit project.');
    const off = { ...state.off }; const trips = { ...state.trips };
    // uren van een werkbon naast uren uit Teamleader blijven uit: anders telt hetzelfde werk dubbel
    d.rows.filter((r) => !r.billed).forEach((r) => { off[r.key] = on ? !!r.double : true; }); d.materials.filter((m) => !m.billed).forEach((m) => { off[m.key] = !on; });
    if (!d.tripBilled) { if (on) delete trips[date]; else trips[date] = 0; }
    await this.pool.query(`INSERT INTO project_regie (project_id, data, updated_by, updated_at) VALUES ($1, $2, $3, now())
      ON CONFLICT (project_id) DO UPDATE SET data = project_regie.data || EXCLUDED.data, updated_by = EXCLUDED.updated_by, updated_at = now()`, [p.project_id, JSON.stringify({ off, trips }), author || null]);
    return { ok: true };
  }

  /** Uren ("u:<id>") en werkbonnen ("w:<id>") naar een ander project, ook van een andere klant. Wat al op een regiefactuur staat, blijft. */
  async move(projectId, { keys, to } = {}, author = null) {
    const p = await this._project(projectId); const list = Array.isArray(keys) ? [...new Set(keys.map(String))] : [];
    if (!list.length || list.length > 500 || !list.every((k) => /^u:[A-Za-z0-9-]{1,64}$/.test(k) || /^w:\d{1,9}$/.test(k))) throw fail(400, 'Vink minstens één dag aan.');
    const t = await this._project(to); if (t.project_id === p.project_id) throw fail(400, 'Kies een ander project.');
    const { set } = await this._billed(p.project_id);
    if (list.some((k) => set.has(k) || (k[0] === 'w' && set.has(`m:${k.slice(2)}`)))) throw fail(409, 'Dit werk staat al op een regiefactuur van dit project.');
    const ids = (c) => list.filter((k) => k[0] === c).map((k) => k.slice(2)); const c = await this.pool.connect(); let hours; let wos;
    try {
      await c.query('BEGIN');
      hours = (await c.query('UPDATE time_entries SET manual_project_id = $2 WHERE id = ANY($1::text[]) AND COALESCE(manual_project_id, project_id) = $3', [ids('u'), t.project_id, p.project_id])).rowCount;
      wos = (await c.query('UPDATE work_orders SET project_id = $2, deal_id = $3 WHERE id = ANY($1::int[]) AND (project_id = $4 OR deal_id = $5) RETURNING event_id', [ids('w').map(Number), t.project_id, t.deal_id, p.project_id, p.deal_id])).rows;
      if (hours + wos.length !== list.length) throw fail(409, 'Een deel van deze uren staat intussen niet meer op dit project. Vernieuw de pagina.');
      // de afspraak onthoudt het project, anders verliest de werkbon het bij een aanpassing
      for (const w of wos) if (w.event_id) await setEventProject((s, a) => c.query(s, a), w.event_id, t.deal_id, author); // eslint-disable-line no-await-in-loop
      await c.query('COMMIT');
    } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
    if (hours) for (const id of [p.project_id, t.project_id]) await this.time._regieDate(id); // eslint-disable-line no-await-in-loop
    console.log(`[regie] ${list.length} regel(s) van ${p.project_id} naar ${t.project_id} (${author || 'onbekend'})`);
    return { moved: list.length, to: { dealId: t.deal_id, title: t.project_title || t.deal_title, customer: t.customer }, overview: await this.get(p.project_id) };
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

module.exports = { splitMaterials, RegieService, buildDays, regieLines, firstNames, missingHours, cleanState, daySummary };
