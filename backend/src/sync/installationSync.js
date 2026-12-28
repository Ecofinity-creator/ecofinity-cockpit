/**
 * Uitvoeringsafspraken uit de Teamleader-agenda (events.list) koppelen aan projecten.
 *
 * Een afspraak hoort bij een project als ze in Teamleader gekoppeld is aan:
 *   1. de deal van het project, of
 *   2. de klant (contact/bedrijf) van de deal.
 * Enkel afspraken die starten na de besteldatum tellen. Per project nemen we de eerstvolgende
 * afspraak (vanaf vandaag), anders de meest recente uit het verleden.
 *
 * Resultaat in project_installations (datum, start, einde, deelnemers); de rest van de cockpit
 * (waarschuwing "geen planningsafspraak", Kanban, klantmail {uitvoeringsdatum}) leest daaruit.
 */
const RELEVANT_PHASES = ['04', '05', '05b', '06', '06a', '06b'];
const TZ = 'Europe/Brussels';

/** Teamleader wil datums als 2026-12-01T10:55:00+00:00 (geen milliseconden, geen "Z"). */
const tlDateTime = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, '+00:00');
const eventWindow = () => {
  const now = Date.now();
  return { ends_after: tlDateTime(now - 60 * 86400000), starts_before: tlDateTime(now + 365 * 86400000) };
};

// Formatters één keer aanmaken: een nieuwe Intl.DateTimeFormat per aanroep (duizenden keren per ronde)
// liet het procesgeheugen oplopen tot boven de 512 MB van Render (ICU-geheugen buiten de JS-heap).
const FMT_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: TZ });
const FMT_TIME = new Intl.DateTimeFormat('nl-BE', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false });
const dateIn = (iso) => FMT_DATE.format(new Date(iso));
const timeIn = (iso) => FMT_TIME.format(new Date(iso));

/** Welke afspraak hoort bij dit project? (pure functie, getest) */
const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim();

function pickEvent(events, { dealId, customerId, customerName, closedAt, today }) {
  const after = (e) => e.starts_at && (!closedAt || dateIn(e.starts_at) >= closedAt);
  let linked = events.filter((e) => {
    const links = e.links || [];
    const hit = links.some((l) => (l.type === 'deal' && l.id === dealId) || (customerId && (l.type === 'contact' || l.type === 'company') && l.id === customerId));
    return hit && after(e);
  });
  // laatste redmiddel: afspraak zonder koppeling, met de volledige klantnaam in de titel
  const name = norm(customerName);
  if (!linked.length && name.length >= 5) {
    linked = events.filter((e) => !(e.links || []).length && after(e) && norm(e.title).includes(name));
  }
  if (!linked.length) return null;
  // voorkeur: rechtstreeks aan de deal gekoppeld
  const byDeal = linked.filter((e) => (e.links || []).some((l) => l.type === 'deal' && l.id === dealId));
  const pool = byDeal.length ? byDeal : linked;
  const upcoming = pool.filter((e) => dateIn(e.ends_at || e.starts_at) >= today).sort((a, b) => a.starts_at.localeCompare(b.starts_at));
  if (upcoming.length) return upcoming[0];
  return pool.sort((a, b) => b.starts_at.localeCompare(a.starts_at))[0];
}

/**
 * Eén afspraak hoort niet bij álle lopende projecten van een klant. pickEvent kiest per project;
 * hier wordt dat rechtgezet over alle projecten heen:
 *  - een afspraak die rechtstreeks aan een deal hangt, hoort enkel bij de projecten van die deal;
 *  - een afspraak die enkel aan de klant (of via de titel) hangt en bij projecten van meerdere deals
 *    past: enkel de projecten die op "Uitvoering ingepland" staan (05/06a), als die er zijn.
 * Pure functie (getest).
 */
function assignEvents(picks) {
  const isDealLinked = (ev, dealId) => (ev.links || []).some((l) => l.type === 'deal' && l.id === dealId);
  const dealClaims = new Map(); // event-id -> deal-ids die er rechtstreeks aan hangen
  for (const { project, ev } of picks) {
    if (ev && isDealLinked(ev, project.deal_id)) {
      if (!dealClaims.has(ev.id)) dealClaims.set(ev.id, new Set());
      dealClaims.get(ev.id).add(project.deal_id);
    }
  }
  const out = picks.map(({ project, ev }) => {
    if (!ev) return { project, ev: null };
    if (isDealLinked(ev, project.deal_id)) return { project, ev };
    // aan een andere deal gekoppeld -> niet voor dit project
    if (dealClaims.has(ev.id) || (ev.links || []).some((l) => l.type === 'deal')) return { project, ev: null };
    return { project, ev, loose: true };
  });
  // losse (klant-)afspraken die bij projecten van meerdere deals passen
  const byEvent = new Map();
  out.forEach((x, i) => { if (x.loose) { if (!byEvent.has(x.ev.id)) byEvent.set(x.ev.id, []); byEvent.get(x.ev.id).push(i); } });
  for (const idx of byEvent.values()) {
    const deals = new Set(idx.map((i) => out[i].project.deal_id));
    if (deals.size < 2) continue;
    const planned = idx.filter((i) => ['05', '05b', '06a'].includes(out[i].project.phase));
    if (planned.length) idx.filter((i) => !planned.includes(i)).forEach((i) => { out[i].ev = null; });
  }
  return out.map(({ project, ev }) => ({ project, ev }));
}

const { linkRawEvents } = require('../planning/eventProject');

class InstallationSync {
  constructor({ client, pool }) {
    this.client = client;
    this.pool = pool;
    this._users = null;
  }

  async _userNames() {
    if (this._users && Date.now() - this._users.at < 3600000) return this._users.map;
    const map = new Map();
    try {
      const users = await this.client.listAll('users', { maxPages: 5 });
      for (const u of users) map.set(u.id, [u.first_name, u.last_name].filter(Boolean).join(' ') || u.email || u.id);
    } catch (e) { /* namen zijn een extraatje */ }
    this._users = { at: Date.now(), map };
    return map;
  }

  /** Klant-ID van deals die we nog niet kennen (in porties). */
  async _fillCustomerIds(dealIds, max = 30) {
    const missing = (await this.pool.query(
      'SELECT deal_id FROM deals WHERE deal_id = ANY($1) AND customer_tl_id IS NULL LIMIT $2', [dealIds, max])).rows;
    for (const r of missing) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const d = (await this.client.call('deals.info', { id: r.deal_id })).data || {};
        const c = d.lead && d.lead.customer;
        // eslint-disable-next-line no-await-in-loop
        await this.pool.query('UPDATE deals SET customer_tl_id = $2, customer_tl_type = $3 WHERE deal_id = $1',
          [r.deal_id, c && c.id ? c.id : '', c && c.type ? c.type : null]);
      } catch (e) { console.warn(`[agenda] klant van deal ${r.deal_id}: ${e.message}`); }
    }
  }

  async run() {
    if (this._running && Date.now() - this._runningSince < 15 * 60 * 1000) return { skipped: true };
    this._running = true; this._runningSince = Date.now();
    try {
      const projects = (await this.pool.query(`
        SELECT p.project_id, p.deal_id, d.customer_tl_id, d.customer, d.deal_closed_at,
               COALESCE(p.cockpit_phase_code, p.current_phase_code) AS phase
          FROM projects p JOIN deals d ON d.deal_id = p.deal_id
         WHERE NOT p.closed AND (p.current_phase_code = ANY($1) OR p.cockpit_phase_code = ANY($1))`, [RELEVANT_PHASES])).rows;
      const withPoints = this.openPoints
        ? (await this.pool.query("SELECT 1 FROM open_points WHERE status = 'open' LIMIT 1").catch(() => ({ rows: [] }))).rows.length > 0 : false;
      if (!projects.length && !withPoints) return { projects: 0 };
      if (projects.length) await this._fillCustomerIds([...new Set(projects.map((p) => p.deal_id))]);
      const custById = new Map((await this.pool.query(
        'SELECT deal_id, customer_tl_id FROM deals WHERE deal_id = ANY($1)', [[...new Set(projects.map((p) => p.deal_id))]])).rows
        .map((r) => [r.deal_id, r.customer_tl_id || null]));

      const now = Date.now();
      const events = await linkRawEvents((sql, p) => this.pool.query(sql, p), await this.client.listAll('events', {
        filter: eventWindow(),
        pageSize: 100, maxPages: 30,
      }));
      const users = await this._userNames();
      const today = dateIn(new Date().toISOString());
      let found = 0;
      const picks = assignEvents(projects.map((p) => {
        const closedAt = p.deal_closed_at ? (p.deal_closed_at instanceof Date ? p.deal_closed_at.toISOString() : String(p.deal_closed_at)).slice(0, 10) : null;
        return { project: p, ev: pickEvent(events, { dealId: p.deal_id, customerId: custById.get(p.deal_id), customerName: p.customer, closedAt, today }) };
      }));
      for (const { project: p, ev } of picks) {
        if (ev) {
          found += 1;
          const team = (ev.attendees || []).filter((a) => a.type === 'user').map((a) => users.get(a.id)).filter(Boolean).join(', ') || null;
          // eslint-disable-next-line no-await-in-loop
          await this.pool.query(
            `INSERT INTO project_installations (project_id, install_date, start_time, end_time, team_label, event_id, event_title, synced_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7, now())
             ON CONFLICT (project_id) DO UPDATE SET install_date = EXCLUDED.install_date, start_time = EXCLUDED.start_time,
               end_time = EXCLUDED.end_time, team_label = EXCLUDED.team_label, event_id = EXCLUDED.event_id,
               event_title = EXCLUDED.event_title, synced_at = now()`,
            [p.project_id, dateIn(ev.starts_at), timeIn(ev.starts_at), ev.ends_at ? timeIn(ev.ends_at) : null, team, ev.id, (ev.title || '').slice(0, 200)]);
        } else {
          // afspraak verwijderd/verplaatst weg: enkel rijen wissen die uit de agenda kwamen
          // eslint-disable-next-line no-await-in-loop
          await this.pool.query('DELETE FROM project_installations WHERE project_id = $1 AND event_id IS NOT NULL', [p.project_id]);
        }
      }
      // openstaande punten: komende bezoeken, blok in de afspraak, mail de avond voordien
      let points = null;
      if (this.openPoints) {
        try { points = await this.openPoints.syncRound(events, users); } catch (e) { points = { error: e.message }; console.warn('[punten] ronde mislukt:', e.message); }
      }
      this.lastRun = { at: new Date().toISOString(), projects: projects.length, events: events.length, found, points };
      return this.lastRun;
    } catch (e) {
      this.lastRun = { at: new Date().toISOString(), error: e.message };
      throw e;
    } finally { this._running = false; }
  }
}

/**
 * Diagnose voor één project (enkel lezen): wat zag de laatste ronde, welke afspraken zijn er
 * gekoppeld aan de deal/klant, en welke vermelden de klantnaam. Toont ook welke velden Teamleader
 * in events.list meestuurt (om te zien of 'links' aanwezig is).
 */
InstallationSync.prototype.diagnose = async function diagnose(projectId) {
  const p = (await this.pool.query(`
    SELECT p.project_id, p.deal_id, p.current_phase_code, p.cockpit_phase_code, p.closed, d.customer, d.customer_tl_id, d.customer_tl_type, d.deal_closed_at
      FROM projects p JOIN deals d ON d.deal_id = p.deal_id WHERE p.project_id = $1`, [projectId])).rows[0];
  if (!p) return { error: 'Project niet gevonden.' };
  let customerId = p.customer_tl_id;
  let customerSource = 'database';
  if (!customerId) {
    try {
      const d = (await this.client.call('deals.info', { id: p.deal_id })).data || {};
      customerId = d.lead && d.lead.customer ? d.lead.customer.id : null; customerSource = 'deals.info';
    } catch (e) { customerSource = `fout: ${e.message}`; }
  }
  const now = Date.now();
  let events = []; let listError = null;
  try {
    events = await this.client.listAll('events', {
      filter: eventWindow(),
      pageSize: 100, maxPages: 30,
    });
  } catch (e) { listError = e.message; }
  const name = norm(p.customer);
  const view = (e) => ({ id: e.id, title: e.title, starts_at: e.starts_at, ends_at: e.ends_at, links: e.links || null, keys: Object.keys(e) });
  const linked = events.filter((e) => (e.links || []).some((l) => l.id === p.deal_id || (customerId && l.id === customerId)));
  const byName = events.filter((e) => name.length >= 3 && norm(e.title).includes(name));
  const inst = (await this.pool.query('SELECT * FROM project_installations WHERE project_id = $1', [projectId])).rows[0] || null;
  const closedAt = p.deal_closed_at ? (p.deal_closed_at instanceof Date ? p.deal_closed_at.toISOString() : String(p.deal_closed_at)).slice(0, 10) : null;
  const picked = pickEvent(events, { dealId: p.deal_id, customerId, customerName: p.customer, closedAt, today: dateIn(new Date().toISOString()) });
  return {
    lastRun: this.lastRun || null,
    project: { phase: p.current_phase_code, cockpitPhase: p.cockpit_phase_code, closed: p.closed, inRelevantPhase: RELEVANT_PHASES.includes(p.current_phase_code) || RELEVANT_PHASES.includes(p.cockpit_phase_code) },
    deal: { id: p.deal_id, closedAt, customer: p.customer, customerId: customerId || null, customerType: p.customer_tl_type || null, customerSource },
    eventsInWindow: events.length, listError,
    sampleEventKeys: events[0] ? Object.keys(events[0]) : [],
    linkedToDealOrCustomer: linked.slice(0, 10).map(view),
    withCustomerNameInTitle: byName.slice(0, 10).map(view),
    picked: picked ? view(picked) : null,
    stored: inst,
  };
};

module.exports = { assignEvents, InstallationSync, pickEvent, RELEVANT_PHASES, tlDateTime };
