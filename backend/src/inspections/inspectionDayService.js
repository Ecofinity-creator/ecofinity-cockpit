/**
 * Dagfiche per keuringsdag: wie komt aan de beurt, voorkeur van de klant, uur + volgorde,
 * een routevoorstel (minste rijtijd, rekening houdend met de voorkeuren) en de mail met het uur.
 *
 *  - Adres: primair adres van de klant in Teamleader (kan op de fiche aangepast worden).
 *  - Ligging: Vlaamse adresdienst; buiten Vlaanderen OpenStreetMap (Nominatim).
 *  - Rijtijden: OSRM (OSRM_URL, standaard de publieke server); lukt dat niet, een schatting.
 */
const { planRound, timesForOrder, estimateMatrix, prefLabel, PREF_KINDS, toMin } = require('./roundPlanner');
const { extractContactInfo } = require('../quotes/quoteHelpers');
const { longDate } = require('./inspectionService');

const SETTINGS_KEY = 'inspection_round';
// keuringen gaan door van 8.00 tot uiterlijk 14.30 (laatste keuring start ten laatste om lastTime)
const DEFAULTS = { startTime: '08:00', lastTime: '14:30', slotMinutes: 45, startAddress: 'Riedeplein 15, 9660 Brakel', returnHome: true, roundMinutes: 15, reminderDays: 4 };
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]?\d|2[0-3]):[0-5]\d$/;
const fail = (status, message) => Object.assign(new Error(message), { status });
const d10 = (v) => (v ? (v instanceof Date ? `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}` : String(v).slice(0, 10)) : null);
const hhmm = (t) => { if (!TIME_RE.test(String(t || ''))) return null; const [h, m] = String(t).split(':'); return `${String(Number(h)).padStart(2, '0')}:${m}`; };
const short = (t) => (t ? String(t).replace(/^0(\d)/, '$1') : null);

class InspectionDayService {
  constructor({ pool, client = null, geo = null, fetchImpl, osrmUrl = process.env.OSRM_URL || 'https://router.project-osrm.org' }) {
    this.pool = pool;
    this.client = client;
    this.geo = geo; // HousePhotoService (locate)
    this.fetch = fetchImpl || ((...a) => fetch(...a));
    this.osrmUrl = String(osrmUrl || '').replace(/\/+$/, '');
  }

  /* ---------- standaardwaarden (Instellingen → Keuringen) ---------- */
  async defaults() {
    const r = await this.pool.query('SELECT value FROM settings WHERE key = $1', [SETTINGS_KEY]).catch(() => ({ rows: [] }));
    return { ...DEFAULTS, ...((r.rows[0] && r.rows[0].value) || {}) };
  }

  async saveDefaults(b) {
    const cur = await this.defaults();
    const next = { ...cur };
    if (b.startTime !== undefined) { if (!hhmm(b.startTime)) throw fail(400, 'Ongeldig startuur.'); next.startTime = hhmm(b.startTime); }
    if (b.lastTime !== undefined) { if (!hhmm(b.lastTime)) throw fail(400, 'Ongeldig uur voor de laatste keuring.'); next.lastTime = hhmm(b.lastTime); }
    if (b.slotMinutes !== undefined) { const n = parseInt(b.slotMinutes, 10); if (!(n >= 10 && n <= 240)) throw fail(400, 'Duur per keuring tussen 10 en 240 minuten.'); next.slotMinutes = n; }
    if (b.roundMinutes !== undefined) { const n = parseInt(b.roundMinutes, 10); if (![5, 10, 15, 30].includes(n)) throw fail(400, 'Afronden op 5, 10, 15 of 30 minuten.'); next.roundMinutes = n; }
    if (b.startAddress !== undefined) next.startAddress = String(b.startAddress || '').trim().slice(0, 300);
    if (b.returnHome !== undefined) next.returnHome = !!b.returnHome;
    if (b.reminderDays !== undefined) { const n = Number(b.reminderDays); if (!Number.isInteger(n) || n < 0 || n > 30) throw fail(400, 'Herinnering na 0 (uit) tot 30 dagen.'); next.reminderDays = n; }
    await this.pool.query('INSERT INTO settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [SETTINGS_KEY, JSON.stringify(next)]);
    return next;
  }

  /* ---------- ligging ---------- */
  async locate(address) {
    const a = String(address || '').trim();
    if (!a) return null;
    if (this.geo) {
      const loc = await this.geo.locate(a).catch(() => null);
      if (loc) return { lat: loc.lat, lng: loc.lng };
    }
    // buiten Vlaanderen (bv. Henegouwen): OpenStreetMap
    try {
      const r = await this.fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=be,nl,fr&q=${encodeURIComponent(a)}`,
        { headers: { 'User-Agent': 'Ecofinity-cockpit/1.0 (info@ecofinity.eu)', 'Accept-Language': 'nl' }, signal: AbortSignal.timeout(8000) });
      const j = r.ok ? await r.json() : [];
      if (j && j[0]) return { lat: Number(j[0].lat), lng: Number(j[0].lon) };
    } catch (e) { /* geen ligging */ }
    return null;
  }

  /** Primair adres van de klant van de deal (Teamleader). */
  async customerAddress(row) {
    if (!this.client || !row.customer_tl_id) return null;
    const ep = row.customer_tl_type === 'company' ? 'companies.info' : 'contacts.info';
    const c = (await this.client.call(ep, { id: row.customer_tl_id })).data || null;
    const info = extractContactInfo(c);
    return info && info.addresses[0] ? info.addresses[0].text : null;
  }

  /* ---------- rijtijden ---------- */
  async matrix(points) {
    if (points.length < 2) return { min: points.map(() => [0]), km: points.map(() => [0]), source: 'schatting' };
    if (this.osrmUrl) {
      try {
        const coords = points.map((p) => `${p.lng.toFixed(6)},${p.lat.toFixed(6)}`).join(';');
        const r = await this.fetch(`${this.osrmUrl}/table/v1/driving/${coords}?annotations=duration,distance`, { signal: AbortSignal.timeout(10000) });
        const j = r.ok ? await r.json() : null;
        if (j && j.code === 'Ok' && Array.isArray(j.durations)) {
          return {
            min: j.durations.map((row) => row.map((s) => (s == null ? 999 : s / 60 + 2))),
            km: (j.distances || j.durations).map((row) => row.map((m) => (m == null ? 0 : j.distances ? m / 1000 : 0))),
            source: 'routeplanner',
          };
        }
      } catch (e) { /* schatting */ }
    }
    return estimateMatrix(points);
  }

  /* ---------- dagfiche ---------- */
  async _day(day) {
    const r = await this.pool.query('SELECT * FROM inspection_days WHERE day = $1', [day]);
    return r.rows[0] || null;
  }

  async _rows(day) {
    const r = await this.pool.query(
      `SELECT q.*, COALESCE(p.project_title, q.description, 'Losse keuring') AS project_title, p.current_phase_code,
              COALESCE(d.customer, q.customer_name) AS customer, d.deal_id,
              COALESCE(d.customer_tl_id, q.customer_tl_id) AS customer_tl_id, COALESCE(d.customer_tl_type, q.customer_tl_type) AS customer_tl_type,
              (SELECT max(m.sent_at) FROM customer_mails m WHERE m.project_id = q.project_id AND m.phase_code = 'kh' AND m.status = 'sent') AS reminded_at
       FROM inspection_requests q LEFT JOIN projects p ON p.project_id = q.project_id LEFT JOIN deals d ON d.deal_id = p.deal_id
       WHERE (p.project_id IS NOT NULL OR q.standalone) AND COALESCE(q.chosen_day, q.proposed_day) = $1 AND q.status IN ('confirmed','sent','review')`, [day]);
    return r.rows;
  }

  /** Adres + ligging aanvullen waar ze ontbreken (max. enkele per keer; Teamleader is gethrottled). */
  async _fillGeo(rows) {
    let budget = 15;
    for (const q of rows) {
      if (budget <= 0) break;
      if (q.status !== 'confirmed') continue;
      try {
        if (!q.address) {
          budget -= 1;
          // eslint-disable-next-line no-await-in-loop
          const a = await this.customerAddress(q);
          if (a) { q.address = a; await this.pool.query('UPDATE inspection_requests SET address = $2 WHERE project_id = $1', [q.project_id, a]); }
        }
        if (q.address && (q.lat == null || q.lng == null) && !q.geo_error) {
          budget -= 1;
          // eslint-disable-next-line no-await-in-loop
          const loc = await this.locate(q.address);
          q.lat = loc ? loc.lat : null; q.lng = loc ? loc.lng : null; q.geo_error = loc ? null : 'Adres niet gevonden op de kaart.';
          // eslint-disable-next-line no-await-in-loop
          await this.pool.query('UPDATE inspection_requests SET lat = $2, lng = $3, geo_error = $4 WHERE project_id = $1', [q.project_id, q.lat, q.lng, q.geo_error]);
        }
      } catch (e) { q.geo_error = q.geo_error || `Adres ophalen mislukt: ${e.message}`; }
    }
  }

  _stop(q) {
    const pref = q.pref_kind ? { kind: q.pref_kind, time: q.pref_time || null } : { kind: 'geen', time: null };
    return {
      projectId: q.project_id, dealId: q.deal_id, customer: q.customer, projectTitle: q.project_title, status: q.status, standalone: !!q.standalone,
      address: q.address || null, addressManual: !!q.address_manual, located: q.lat != null && q.lng != null, geoError: q.geo_error || null,
      lat: q.lat, lng: q.lng,
      pref, prefLabel: prefLabel(pref), customerNote: q.customer_note || null, officeNote: q.office_note || null,
      plannedTime: q.planned_time || null, plannedOrder: q.planned_order, fixedTime: !!q.fixed_time,
      timeMailed: q.time_mailed || null, timeMailedAt: q.time_mailed_at || null,
      mailUpToDate: !!(q.planned_time && q.time_mailed && q.time_mailed === q.planned_time),
      rrnOk: !!q.rrn_ok, eanOk: !!q.ean_ok, remindedAt: q.reminded_at || null, respondedAt: q.responded_at || null,
    };
  }

  async _config(day) {
    const [d0, def] = await Promise.all([this._day(day), this.defaults()]);
    const d = d0 || { capacity: null }; // klant zelf op een dag gezet die (nog) geen keuringsdag is
    const startAddress = d.start_address != null ? d.start_address : def.startAddress;
    let startLat = d.start_address != null ? d.start_lat : null; let startLng = d.start_address != null ? d.start_lng : null;
    // standaardadres (of nooit opgezocht): ligging opzoeken en onthouden
    if (startAddress && startLat == null) {
      this._startCache = this._startCache || new Map();
      if (!this._startCache.has(startAddress)) this._startCache.set(startAddress, await this.locate(startAddress));
      const loc = this._startCache.get(startAddress);
      if (loc) { startLat = loc.lat; startLng = loc.lng; } else this._startCache.delete(startAddress); // volgende keer opnieuw proberen
    }
    return {
      day, label: longDate(day), capacity: d.capacity, note: d.note || null,
      startTime: d.start_time || def.startTime, lastTime: def.lastTime || DEFAULTS.lastTime, slotMinutes: d.slot_minutes || def.slotMinutes, roundMinutes: def.roundMinutes,
      startAddress, startLat, startLng,
      returnHome: d.start_address != null ? d.return_home !== false : def.returnHome,
      plannedAt: d.planned_at || null, roundKm: d.round_km != null ? Number(d.round_km) : null, roundDriveMin: d.round_drive_min, routeSource: d.route_source || null,
    };
  }

  async sheet(day) {
    if (!DATE_RE.test(String(day || ''))) throw fail(400, 'Ongeldige datum.');
    const cfg = await this._config(day);
    let rows = await this._rows(day);
    // "RRN/EAN ontbreekt" enkel als het ook niet in Teamleader staat
    if (typeof this.checkKnown === 'function') {
      const todo = rows.filter((q) => !(q.rrn_ok && q.ean_ok)).slice(0, 25);
      if (todo.length) { await Promise.all(todo.map((q) => this.checkKnown(q.project_id))); rows = await this._rows(day); }
    }
    await this._fillGeo(rows);
    const stops = rows.filter((q) => q.status === 'confirmed').map((q) => this._stop(q))
      .sort((a, b) => (a.plannedOrder ?? 999) - (b.plannedOrder ?? 999) || String(a.plannedTime || '99').localeCompare(String(b.plannedTime || '99')) || String(a.customer).localeCompare(String(b.customer)));
    const waiting = rows.filter((q) => q.status !== 'confirmed').map((q) => ({ projectId: q.project_id, customer: q.customer, projectTitle: q.project_title, status: q.status, sentAt: q.sent_at || null, note: q.customer_note || null, standalone: !!q.standalone }));
    const planned = stops.filter((s) => s.plannedTime);
    const route = [cfg.startAddress, ...planned.map((s) => s.address).filter(Boolean)].filter(Boolean);
    if (cfg.startAddress && cfg.returnHome && planned.length) route.push(cfg.startAddress);
    return {
      ...cfg, stops, waiting,
      mapsUrl: route.length >= 2 ? `https://www.google.com/maps/dir/${route.map((a) => encodeURIComponent(a)).join('/')}` : null,
      toMail: stops.filter((s) => s.plannedTime && !s.mailUpToDate).length,
    };
  }

  /** EAN per bevestigde klant van de dag, live uit Teamleader: voor de afdruk die naar de keurder gaat. */
  async eans(day) {
    if (!DATE_RE.test(String(day || ''))) throw fail(400, 'Ongeldige datum.');
    const rows = (await this._rows(day)).filter((q) => q.status === 'confirmed');
    const out = {}; const failed = [];
    await Promise.all(rows.map(async (q) => {
      try {
        const tl = !q.ean_pending && q.customer_tl_id && this.readCustomer ? await this.readCustomer(q.customer_tl_type, q.customer_tl_id) : null;
        out[q.project_id] = q.ean_pending || (tl && tl.ean) || null;
      } catch (e) { failed.push(q.project_id); }
    }));
    return { eans: out, failed };
  }

  async _ensureDay(day) {
    await this.pool.query('INSERT INTO inspection_days (day, capacity) VALUES ($1, 6) ON CONFLICT (day) DO NOTHING', [day]);
  }

  async saveDayConfig(day, b) {
    if (!DATE_RE.test(String(day || ''))) throw fail(400, 'Ongeldige datum.');
    await this._ensureDay(day);
    const cur = await this._config(day);
    const startTime = b.startTime !== undefined ? hhmm(b.startTime) : cur.startTime;
    if (!startTime) throw fail(400, 'Ongeldig startuur.');
    const slot = b.slotMinutes !== undefined ? parseInt(b.slotMinutes, 10) : cur.slotMinutes;
    if (!(slot >= 10 && slot <= 240)) throw fail(400, 'Duur per keuring tussen 10 en 240 minuten.');
    const addr = b.startAddress !== undefined ? String(b.startAddress || '').trim().slice(0, 300) : cur.startAddress;
    let lat = cur.startLat; let lng = cur.startLng;
    if (addr !== cur.startAddress || (addr && lat == null)) { const loc = addr ? await this.locate(addr) : null; lat = loc ? loc.lat : null; lng = loc ? loc.lng : null; }
    const ret = b.returnHome !== undefined ? !!b.returnHome : cur.returnHome;
    await this.pool.query(
      'UPDATE inspection_days SET start_time = $2, slot_minutes = $3, start_address = $4, start_lat = $5, start_lng = $6, return_home = $7 WHERE day = $1',
      [day, startTime, slot, addr, lat, lng, ret]);
    return { ok: true, startLocated: !addr || lat != null };
  }

  /** Fiche-regel aanpassen (bv. klant belde met een voorkeur, ander adres, vast uur). */
  async updateStop(projectId, b) {
    const q = (await this.pool.query('SELECT * FROM inspection_requests WHERE project_id = $1', [projectId])).rows[0];
    if (!q) throw fail(404, 'Geen keuringsaanvraag voor dit project.');
    const sets = []; const vals = [projectId];
    const set = (col, v) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
    if (b.pref !== undefined) {
      const kind = b.pref && PREF_KINDS.includes(b.pref.kind) ? b.pref.kind : 'geen';
      const time = ['na', 'voor', 'om'].includes(kind) ? hhmm(b.pref.time) : null;
      if (['na', 'voor', 'om'].includes(kind) && !time) throw fail(400, 'Vul het uur van de voorkeur in.');
      set('pref_kind', kind); set('pref_time', time);
    }
    if (b.officeNote !== undefined) set('office_note', b.officeNote ? String(b.officeNote).trim().slice(0, 500) : null);
    if (b.address !== undefined) {
      const a = String(b.address || '').trim().slice(0, 300);
      if (!a) { set('address', null); set('address_manual', false); set('lat', null); set('lng', null); set('geo_error', null); } else {
        const loc = await this.locate(a);
        set('address', a); set('address_manual', true); set('lat', loc ? loc.lat : null); set('lng', loc ? loc.lng : null);
        set('geo_error', loc ? null : 'Adres niet gevonden op de kaart.');
      }
    }
    if (b.plannedTime !== undefined) {
      const t = b.plannedTime ? hhmm(b.plannedTime) : null;
      if (b.plannedTime && !t) throw fail(400, 'Ongeldig uur.');
      set('planned_time', t);
    }
    if (b.fixedTime !== undefined) set('fixed_time', !!b.fixedTime);
    if (!sets.length) return { ok: true };
    await this.pool.query(`UPDATE inspection_requests SET ${sets.join(', ')} WHERE project_id = $1`, vals);
    return { ok: true };
  }

  async _planInput(day) {
    const sheet = await this.sheet(day);
    const usable = sheet.stops.filter((s) => s.located);
    const missing = sheet.stops.filter((s) => !s.located);
    const hasStart = !!(sheet.startAddress && sheet.startLat != null);
    const points = [...(hasStart ? [{ lat: sheet.startLat, lng: sheet.startLng }] : []), ...usable.map((s) => ({ lat: s.lat, lng: s.lng }))];
    const matrix = await this.matrix(points);
    const stops = usable.map((s) => ({ id: s.projectId, pref: s.pref, fixedTime: s.fixedTime && s.plannedTime ? s.plannedTime : null }));
    const opts = { stops, matrix, hasStart, returnHome: sheet.returnHome, startTime: sheet.startTime, lastTime: sheet.lastTime, slotMinutes: sheet.slotMinutes, roundMinutes: sheet.roundMinutes };
    return { sheet, usable, missing, opts };
  }

  /** Routevoorstel (wordt nog niet bewaard). */
  async propose(day) {
    const { sheet, usable, missing, opts } = await this._planInput(day);
    const plan = planRound(opts);
    const byId = new Map(usable.map((s) => [s.projectId, s]));
    return {
      ...plan,
      order: plan.order.map((o) => ({ ...o, customer: byId.get(o.id).customer, prefLabel: byId.get(o.id).prefLabel, address: byId.get(o.id).address })),
      missing: missing.map((s) => ({ projectId: s.projectId, customer: s.customer, reason: s.geoError || (s.address ? 'Adres niet gevonden op de kaart.' : 'Geen adres.') })),
      hasStart: opts.hasStart, startTime: sheet.startTime, lastTime: sheet.lastTime,
    };
  }

  /**
   * Volgorde bewaren. Met `times` (uit het voorstel) worden die uren overgenomen; zonder worden de
   * uren voor deze volgorde herrekend (bv. na zelf verschuiven op de fiche).
   */
  async apply(day, { order, times }) {
    if (!Array.isArray(order) || !order.length) throw fail(400, 'Geen volgorde.');
    const { usable, opts, sheet } = await this._planInput(day);
    const ids = new Set(sheet.stops.map((s) => s.projectId));
    if (order.some((id) => !ids.has(id))) throw fail(409, 'De fiche is intussen gewijzigd. Herlaad en probeer opnieuw.');
    let result;
    if (times && typeof times === 'object') {
      const located = order.filter((id) => usable.some((s) => s.projectId === id));
      const stats = located.length ? timesForOrder({ ...opts, order: located }) : { km: null, driveMinutes: null };
      result = { order: order.map((id) => ({ id, time: hhmm(times[id]) })), km: stats.km, driveMinutes: stats.driveMinutes, source: opts.matrix.source };
      if (result.order.some((o) => !o.time)) throw fail(400, 'Ongeldig uur in het voorstel.');
    } else {
      const located = order.filter((id) => usable.some((s) => s.projectId === id));
      result = timesForOrder({ ...opts, order: located });
      // adressen zonder ligging: achteraan, uur blijft zoals het was
      order.filter((id) => !located.includes(id)).forEach((id) => result.order.push({ id, time: (sheet.stops.find((s) => s.projectId === id) || {}).plannedTime || null }));
    }
    await this._ensureDay(day);
    for (let i = 0; i < result.order.length; i += 1) {
      const o = result.order[i];
      // eslint-disable-next-line no-await-in-loop
      await this.pool.query('UPDATE inspection_requests SET planned_order = $2, planned_time = $3 WHERE project_id = $1', [o.id, i + 1, o.time ? hhmm(o.time) : null]);
    }
    await this.pool.query('UPDATE inspection_days SET planned_at = now(), round_km = $2, round_drive_min = $3, route_source = $4 WHERE day = $1',
      [day, result.km, result.driveMinutes, result.source]);
    return { ok: true, order: result.order };
  }

  /* ---------- mail met het uur ---------- */
  async mailExtra(projectId) {
    if (typeof this.checkKnown === 'function') await this.checkKnown(projectId); // staat het intussen in Teamleader?
    const q = (await this.pool.query('SELECT status, proposed_day, chosen_day, planned_time, token, rrn_ok, ean_ok, rrn_pending, ean_pending FROM inspection_requests WHERE project_id = $1', [projectId])).rows[0];
    if (!q || q.status !== 'confirmed') throw fail(409, 'De keuringsdag is voor deze klant nog niet bevestigd.');
    if (!q.planned_time) throw fail(409, 'Er is nog geen uur gepland. Maak eerst de dagplanning op de keuringsfiche.');
    return { keuringsdatum: longDate(d10(q.chosen_day || q.proposed_day)), keuringsuur: short(q.planned_time),
      keuringsgegevens: missingDataText(q, this.linkFor) };
  }

  async markTimeMailed(projectId) {
    await this.pool.query('UPDATE inspection_requests SET time_mailed = planned_time, time_mailed_at = now() WHERE project_id = $1', [projectId]);
  }
}

/** Tekst voor de mail met het uur als het rijksregisternummer en/of de EAN nog ontbreekt (pure functie, getest). */
function missingDataText(q, linkFor) {
  const rrn = !q.rrn_ok && !q.rrn_pending; const ean = !q.ean_ok && !q.ean_pending;
  if (!rrn && !ean) return null;
  const items = [];
  if (rrn) items.push('- uw rijksregisternummer (achterkant van uw identiteitskaart): nodig om uw installatie na de keuring aan te melden;');
  if (ean) items.push('- de EAN-code van uw elektriciteitsaansluiting (op uw energiefactuur, begint met 54): de keurder heeft die nodig voor het keuringsverslag.');
  const link = q.token && typeof linkFor === 'function' ? linkFor(q.token) : null;
  return `Belangrijk: wij hebben nog niet alle gegevens voor de keuring ontvangen. We missen nog:\n${items.join('\n')}\n\n`
    + (link ? `U kunt ze veilig doorgeven via deze persoonlijke link:\n${link}` : 'U kunt ze doorgeven door op deze mail te antwoorden.')
    + '\nZonder deze gegevens kan de keuring niet volledig afgerond worden.';
}

module.exports = { InspectionDayService, toMin, missingDataText };
