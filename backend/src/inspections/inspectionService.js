/**
 * Keuringen: voorstel van keuringsdatum aan de klant + rijksregisternummer en EAN via een beveiligd formulier.
 *
 * Flow:
 *  1. Kaart naar "Keuring in te plannen" (cockpitfase 06a) → klantmail 'kp' met de eerstvolgende
 *     keuringsdag met vrije plaats (Instellingen → Keuringen) en een persoonlijke link (token).
 *  2. Klant opent /keuring/<token>: datum OK, of een andere keuringsdag kiezen (volgende dagen met plaats),
 *     of "geen van deze" (→ nakijken). Rijksregisternummer + EAN worden gecontroleerd (checksum).
 *  3. Bij versturen: RRN en EAN naar de eigen velden op de klantfiche in Teamleader (contact of bedrijf),
 *     notitie op de deal (zonder het rijksregisternummer), status bevestigd → kaart groen.
 *     Lukt Teamleader niet, dan blijven RRN/EAN tijdelijk bewaard tot een volgende poging lukt.
 * Het uur volgt later, wanneer de dagplanning gemaakt is.
 */
const crypto = require('crypto');

const FIELDS_KEY = 'inspection_fields';
const TZ = 'Europe/Brussels';
const FMT_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
const FMT_LONG = new Intl.DateTimeFormat('nl-BE', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
/** Klant/project voor een aanvraag: via project + deal, of rechtstreeks op de aanvraag (losse keuring zonder project). */
const JOIN_SQL = `LEFT JOIN projects p ON p.project_id = q.project_id LEFT JOIN deals d ON d.deal_id = p.deal_id`;
const COLS_SQL = `COALESCE(p.project_title, q.description, 'Losse keuring') AS project_title, p.deal_id,
  COALESCE(d.customer, q.customer_name) AS customer, COALESCE(d.customer_tl_id, q.customer_tl_id) AS customer_tl_id,
  COALESCE(d.customer_tl_type, q.customer_tl_type) AS customer_tl_type`;
const fail = (status, message) => Object.assign(new Error(message), { status });
const iso = (d) => (d ? (d instanceof Date ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` : String(d).slice(0, 10)) : null); // DATE-kolom = lokale middernacht
/** Geldige rijksregisternummers in het Teamleader-veld (controlegetal klopt); tekst of een tikfout telt niet als gekend. */
const rrnsIn = (v) => [...String(v == null ? '' : v).matchAll(/(?<!\d)\d{2}[.\s/-]*\d{2}[.\s/-]*\d{2}[.\s/-]*\d{3}[.\s/-]*\d{2}(?!\d)/g)].map((m) => validRrn(m[0])).filter(Boolean);
const hasRrn = (v) => rrnsIn(v).length > 0;
const longDate = (d) => FMT_LONG.format(new Date(`${iso(d)}T12:00:00Z`));
const todayIso = () => FMT_DAY.format(new Date());

/** Belgisch rijksregisternummer: 11 cijfers, controlegetal 97 - (eerste 9 mod 97); voor wie na 1999 geboren is met '2' ervoor. */
function validRrn(input) {
  const d = String(input || '').replace(/\D/g, '');
  if (d.length !== 11) return null;
  const base = Number(d.slice(0, 9)); const check = Number(d.slice(9));
  const ok = 97 - (base % 97) === check || 97 - (Number(`2${d.slice(0, 9)}`) % 97) === check;
  return ok ? `${d.slice(0, 2)}.${d.slice(2, 4)}.${d.slice(4, 6)}-${d.slice(6, 9)}.${d.slice(9)}` : null;
}
/** EAN van een Belgisch aansluitingspunt: 18 cijfers, begint met 54, GS1-controlecijfer. */
function validEan(input) {
  const d = String(input || '').replace(/\D/g, '');
  if (d.length !== 18 || !d.startsWith('54')) return null;
  let sum = 0;
  for (let i = 0; i < 17; i += 1) sum += Number(d[i]) * (i % 2 === 0 ? 3 : 1);
  return (10 - (sum % 10)) % 10 === Number(d[17]) ? d : null;
}

class InspectionService {
  constructor({ pool, client = null, notes = null, publicBaseUrl = '' }) {
    this.pool = pool;
    this.client = client;
    this.notes = notes;
    this.publicBaseUrl = String(publicBaseUrl || '').replace(/\/+$/, '');
  }

  /* ---------- keuringsdagen ---------- */
  async listDays({ from = todayIso() } = {}) {
    const r = await this.pool.query(
      `SELECT d.day, d.capacity, d.note,
              (SELECT count(*) FROM inspection_requests q WHERE COALESCE(q.chosen_day, q.proposed_day) = d.day AND q.status IN ('sent','confirmed'))::int AS booked
       FROM inspection_days d WHERE d.day >= $1 ORDER BY d.day`, [from]);
    return r.rows.map((x) => ({ day: iso(x.day), capacity: x.capacity, note: x.note || null, booked: x.booked, free: Math.max(0, x.capacity - x.booked) }));
  }

  async saveDay({ day, capacity, note }) {
    if (!DATE_RE.test(String(day || ''))) throw fail(400, 'Ongeldige datum.');
    const cap = parseInt(capacity, 10);
    if (!(cap >= 1 && cap <= 50)) throw fail(400, 'Aantal keuringen tussen 1 en 50.');
    const used = (await this.pool.query(
      "SELECT count(*)::int AS n FROM inspection_requests WHERE COALESCE(chosen_day, proposed_day) = $1 AND status IN ('sent','confirmed')", [day])).rows[0].n;
    if (cap < used) throw fail(409, `Er zijn al ${used} klant(en) voor deze dag voorgesteld of bevestigd. Het maximum kan niet lager dan ${used}.`);
    await this.pool.query(
      `INSERT INTO inspection_days (day, capacity, note) VALUES ($1,$2,$3)
       ON CONFLICT (day) DO UPDATE SET capacity = EXCLUDED.capacity, note = EXCLUDED.note`,
      [day, cap, note ? String(note).slice(0, 200) : null]);
    return { ok: true };
  }

  async deleteDay(day) {
    if (!DATE_RE.test(String(day || ''))) throw fail(400, 'Ongeldige datum.');
    const used = (await this.pool.query(
      "SELECT count(*)::int AS n FROM inspection_requests WHERE COALESCE(chosen_day, proposed_day) = $1 AND status IN ('sent','confirmed')", [day])).rows[0].n;
    if (used) throw fail(409, `Er zijn al ${used} klant(en) voor deze dag voorgesteld of bevestigd.`);
    await this.pool.query('DELETE FROM inspection_days WHERE day = $1', [day]);
    return { ok: true };
  }

  /** Keuringsdagen met vrije plaats (vanaf morgen). */
  async availableDays({ exclude = [], limit = 4 } = {}) {
    const tomorrow = new Date(`${todayIso()}T12:00:00Z`); tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
    const days = await this.listDays({ from: tomorrow.toISOString().slice(0, 10) });
    return days.filter((d) => d.free > 0 && !exclude.includes(d.day)).slice(0, limit);
  }

  /* ---------- aanvraag per project ---------- */
  async get(projectId) {
    return (await this.pool.query('SELECT * FROM inspection_requests WHERE project_id = $1', [projectId])).rows[0] || null;
  }

  link(token) { return `${this.publicBaseUrl}/keuring/${token}`; }

  /**
   * Voor de klantmail: aanvraag maken of hergebruiken, met de eerstvolgende keuringsdag met plaats.
   * Een al bevestigde aanvraag wordt niet aangeraakt.
   */
  async prepare(projectId) {
    let req = await this.get(projectId);
    // losse keuring: staat al op een dag; de uitnodiging vraagt de klant die dag te bevestigen (+ RRN/EAN)
    if (req && req.standalone) return { day: iso(req.chosen_day || req.proposed_day), url: this.link(req.token), confirmed: false };
    if (req && req.status === 'confirmed') return { day: iso(req.chosen_day || req.proposed_day), url: this.link(req.token), confirmed: true };
    const keep = req && req.proposed_day && iso(req.proposed_day) > todayIso();
    let day = keep ? iso(req.proposed_day) : null;
    if (!day) {
      const [first] = await this.availableDays({ limit: 1 });
      if (!first) throw fail(409, 'Geen keuringsdag met vrije plaats. Voeg keuringsdagen toe in Instellingen → Keuringen.');
      day = first.day;
    }
    if (!req) {
      const token = crypto.randomBytes(24).toString('base64url');
      await this.pool.query(
        `INSERT INTO inspection_requests (project_id, token, proposed_day, status) VALUES ($1,$2,$3,'draft') ON CONFLICT (project_id) DO NOTHING`,
        [projectId, token, day]);
    } else {
      await this.pool.query("UPDATE inspection_requests SET proposed_day = $2, chosen_day = NULL, status = CASE WHEN status = 'review' THEN 'draft' ELSE status END WHERE project_id = $1", [projectId, day]);
    }
    req = await this.get(projectId);
    return { day, url: this.link(req.token), confirmed: false };
  }

  /** Voorstelmail is verstuurd (of de kaart staat op 06a zonder mail: dan blijft het concept). */
  async markSent(projectId) {
    await this.pool.query("UPDATE inspection_requests SET status = 'sent', sent_at = now() WHERE project_id = $1 AND status IN ('draft','sent')", [projectId]);
    // losse keuring (ingegeven als bevestigd): na de uitnodiging wachten we op de bevestiging van de klant
    await this.pool.query(`UPDATE inspection_requests SET status = 'sent', sent_at = now(), proposed_day = COALESCE(chosen_day, proposed_day)
      WHERE project_id = $1 AND standalone AND status = 'confirmed' AND responded_at IS NULL`, [projectId]);
  }

  /** Voor Kanban/projectpagina. */
  async byProject() {
    const r = await this.pool.query('SELECT project_id, status, proposed_day, chosen_day, rrn_ok, ean_ok, responded_at, tl_error, customer_note FROM inspection_requests').catch(() => ({ rows: [] }));
    return new Map(r.rows.map((x) => [x.project_id, view(x)]));
  }

  /* ---------- publiek formulier ---------- */
  async _byToken(token) {
    if (!/^[A-Za-z0-9_-]{20,64}$/.test(String(token || ''))) return null;
    const r = await this.pool.query(
      `SELECT q.*, ${COLS_SQL} FROM inspection_requests q ${JOIN_SQL} WHERE q.token = $1`, [token]);
    const q = r.rows[0];
    if (!q) return null;
    if (q.created_at && Date.now() - new Date(q.created_at).getTime() > 120 * 864e5) return null; // link 4 maanden geldig
    return q;
  }

  /** Gegevens voor het formulier (geen gevoelige gegevens terug). */
  async formData(token) {
    let q = await this._byToken(token);
    if (!q) return null;
    if (!(q.rrn_ok && q.ean_ok)) { await this.checkKnown(q.project_id); q = await this._byToken(token); }
    const proposed = iso(q.proposed_day);
    const other = await this.availableDays({ exclude: [proposed], limit: 3 });
    return {
      customer: q.customer, project: q.project_title, proposed, proposedLabel: proposed ? longDate(proposed) : null,
      chosen: iso(q.chosen_day), chosenLabel: q.chosen_day ? longDate(q.chosen_day) : null,
      past: !!(q.chosen_day && iso(q.chosen_day) < todayIso()),
      status: q.status, rrnOk: !!(q.rrn_ok || q.rrn_pending), eanOk: !!(q.ean_ok || q.ean_pending),
      pref: q.pref_kind ? { kind: q.pref_kind, time: q.pref_time || null } : null,
      otherDays: other.map((d) => ({ day: d.day, label: longDate(d.day) })),
    };
  }

  async submit(token, b) {
    const q = await this._byToken(token);
    if (!q) throw fail(404, 'Deze link is niet (meer) geldig. Neem contact op met Ecofinity.');
    const choice = ['ok', 'other', 'none'].includes(b.choice) ? b.choice : null;
    if (!choice) throw fail(400, 'Kies of de datum past.');
    const rrn = validRrn(b.rrn); const ean = validEan(b.ean);
    if (!q.rrn_ok && !rrn) throw fail(400, 'Het rijksregisternummer klopt niet. Je vindt het op de achterkant van je identiteitskaart (11 cijfers).');
    if (!q.ean_ok && !ean) throw fail(400, 'De EAN-code klopt niet: 18 cijfers, begint met 54. Je vindt ze op je energiefactuur.');
    let day = null; let status = 'confirmed';
    if (choice === 'ok') day = iso(q.proposed_day);
    else if (choice === 'other') {
      const days = (await this.availableDays({ limit: 10 })).map((d) => d.day);
      if (!days.includes(String(b.otherDay || ''))) throw fail(409, 'Die keuringsdag is intussen volzet. Kies een andere dag.');
      day = String(b.otherDay);
    } else status = 'review';
    const note = b.note ? String(b.note).trim().slice(0, 1000) : null;
    // het formulier vraagt geen tijdsvoorkeur meer (keuringen 8u–14u30): wat kantoor ingaf blijft staan
    const pref = b.pref != null && b.pref !== '' ? parsePref(b) : { kind: q.pref_kind || null, time: q.pref_time || null };
    await this.pool.query(
      `UPDATE inspection_requests SET status = $2, chosen_day = $3, customer_note = $4, responded_at = now(),
         rrn_pending = COALESCE($5, rrn_pending), ean_pending = COALESCE($6, ean_pending), pref_kind = $7, pref_time = $8 WHERE project_id = $1`,
      [q.project_id, status, day, note, rrn, ean, pref.kind, pref.time]);
    console.log(`[keuring] ${q.project_id} ${q.customer}: ${status === 'confirmed' ? `bevestigd ${day}` : 'geen van de dagen past → nakijken'}`);
    await this.pushToTeamleader(q.project_id).catch((e) => console.warn('[keuring] Teamleader:', e.message));
    if (status === 'confirmed' && !q.standalone) await this.advanceConfirmed(q.project_id, 'klant (formulier)');
    if (this.notes && q.deal_id) {
      const txt = status === 'confirmed'
        ? `🔎 Keuring: klant bevestigde ${longDate(day)} via het formulier (uur volgt na de dagplanning).`
        : '🔎 Keuring: geen van de voorgestelde keuringsdagen past voor de klant — graag contact opnemen.';
      const pl = pref.kind !== 'geen' ? `\nVoorkeur tijdstip: ${require('./roundPlanner').prefLabel(pref)}` : '';
      await this.notes.addDealNote(q.deal_id, `${txt}${pl}${note ? `\nOpmerking klant: ${note}` : ''}\nRijksregisternummer en EAN ingevuld via het formulier (staan op de klantfiche).`).catch(() => {});
    }
    return { status, day, dayLabel: day ? longDate(day) : null };
  }

  /** Na de bevestiging: enkel het ontbrekende rijksregisternummer en/of EAN aanvullen (dag en status blijven). */
  async complete(token, b) {
    const q = await this._byToken(token);
    if (!q) throw fail(404, 'Deze link is niet (meer) geldig. Neem contact op met Ecofinity.');
    const needRrn = !q.rrn_ok && !q.rrn_pending; const needEan = !q.ean_ok && !q.ean_pending;
    if (!needRrn && !needEan) return { ok: true, nothing: true };
    const rrn = needRrn ? validRrn(b.rrn) : null; const ean = needEan ? validEan(b.ean) : null;
    if (needRrn && !rrn) throw fail(400, 'Het rijksregisternummer klopt niet. Je vindt het op de achterkant van je identiteitskaart (11 cijfers).');
    if (needEan && !ean) throw fail(400, 'De EAN-code klopt niet: 18 cijfers, begint met 54. Je vindt ze op je energiefactuur.');
    const note = b.note ? String(b.note).trim().slice(0, 1000) : null;
    await this.pool.query(`UPDATE inspection_requests SET rrn_pending = COALESCE($2, rrn_pending), ean_pending = COALESCE($3, ean_pending),
        customer_note = CASE WHEN $4::text IS NULL THEN customer_note ELSE concat_ws(E'\n', customer_note, $4::text) END WHERE project_id = $1`,
    [q.project_id, rrn, ean, note]);
    console.log(`[keuring] ${q.project_id} ${q.customer}: gegevens aangevuld via het formulier`);
    await this.pushToTeamleader(q.project_id).catch((e) => console.warn('[keuring] Teamleader:', e.message));
    if (this.notes && q.deal_id) {
      const what = [rrn ? 'rijksregisternummer' : null, ean ? 'EAN' : null].filter(Boolean).join(' en ');
      await this.notes.addDealNote(q.deal_id, `🔎 Keuring: klant vulde ${what} aan via het formulier (staat op de klantfiche).${note ? `\nOpmerking klant: ${note}` : ''}`).catch(() => {});
    }
    return { ok: true };
  }

  /* ---------- Teamleader: eigen velden op de klantfiche ---------- */
  async _fieldIds() {
    const r = await this.pool.query('SELECT value FROM settings WHERE key = $1', [FIELDS_KEY]).catch(() => ({ rows: [] }));
    const saved = (r.rows[0] && r.rows[0].value) || {};
    if (saved.contact && saved.contact.rrn && saved.contact.ean && saved.at && Date.now() - Date.parse(saved.at) < 7 * 864e5) return saved;
    const defs = await this.client.listAll('customFieldDefinitions', { maxPages: 10 });
    const find = (ctx, re) => (defs.find((x) => x.context === ctx && re.test(String(x.label || ''))) || {}).id || null;
    const next = {
      at: new Date().toISOString(),
      contact: { rrn: find('contact', /rijksregister/i), ean: find('contact', /^\s*ean\b/i) },
      company: { rrn: find('company', /rijksregister/i), ean: find('company', /^\s*ean\b/i) },
    };
    await this.pool.query('INSERT INTO settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [FIELDS_KEY, JSON.stringify(next)]);
    return next;
  }

  async fieldStatus() {
    try { const f = await this._fieldIds(); return { ok: !!(f.contact.rrn && f.contact.ean), fields: f }; } catch (e) { return { ok: false, error: e.message }; }
  }

  /**
   * Staan rijksregisternummer/EAN al op de klantfiche in Teamleader? Dan als gekend markeren, zodat we er
   * niet (meer) naar vragen. Fouten zijn stil: dan vragen we gewoon (zoals vroeger).
   */
  async checkKnown(projectId) {
    try {
      const q = (await this.pool.query(`SELECT q.*, ${COLS_SQL} FROM inspection_requests q ${JOIN_SQL} WHERE q.project_id = $1`, [projectId])).rows[0];
      if (!q || (q.rrn_ok && q.ean_ok) || !this.client || !q.customer_tl_id) return q ? { rrn: !!q.rrn_ok, ean: !!q.ean_ok } : null;
      const type = q.customer_tl_type === 'company' ? 'company' : 'contact';
      const ids = (await this._fieldIds())[type];
      const info = (await this.client.call(type === 'company' ? 'companies.info' : 'contacts.info', { id: q.customer_tl_id })).data || {};
      const has = (fid) => !!fid && (info.custom_fields || []).some((f) => f && f.definition && f.definition.id === fid && f.value != null && String(f.value).trim() !== '');
      const rrn = !!q.rrn_ok || type === 'company' || (!!ids.rrn && (info.custom_fields || []).some((f) => f && f.definition && f.definition.id === ids.rrn && hasRrn(f.value))); // bedrijf: geen rijksregisternummer nodig
      const ean = !!q.ean_ok || has(ids.ean);
      if (rrn !== !!q.rrn_ok || ean !== !!q.ean_ok) {
        await this.pool.query('UPDATE inspection_requests SET rrn_ok = rrn_ok OR $2, ean_ok = ean_ok OR $3 WHERE project_id = $1', [projectId, rrn, ean]);
      }
      return { rrn, ean };
    } catch (e) {
      return null;
    }
  }

  /** Waarden op de klantfiche in Teamleader (enkel lezen; niets wordt bewaard of gelogd). */
  async readCustomer(type, id) {
    if (!this.client || !id) return null;
    const t = type === 'company' ? 'company' : 'contact';
    const ids = (await this._fieldIds())[t];
    const info = (await this.client.call(t === 'company' ? 'companies.info' : 'contacts.info', { id })).data || {};
    const val = (fid) => { const f = fid && (info.custom_fields || []).find((x) => x && x.definition && x.definition.id === fid); return f && f.value != null && String(f.value).trim() ? String(f.value).trim() : null; };
    const name = t === 'company' ? info.name : [info.first_name, info.last_name].filter(Boolean).join(' ');
    return { name: name || null, rrn: val(ids.rrn), ean: val(ids.ean), vat: info.vat_number || null, eanField: ids.ean };
  }

  /*
   * Let op: zonder custom_fields_update_strategy 'partial' vervangt Teamleader ALLE eigen velden van de klant
   * en wist het de velden die niet meegestuurd zijn (bv. het rijksregisternummer).
   */
  /** EAN op de klantfiche zetten (na controle op het verslag of een keuze van de gebruiker). */
  async writeEan(type, id, ean) {
    const t = type === 'company' ? 'company' : 'contact';
    const fid = (await this._fieldIds())[t].ean;
    if (!fid) throw fail(409, `veld "EAN" niet gevonden bij ${t === 'company' ? 'bedrijven' : 'contacten'}`);
    await this.client.call(t === 'company' ? 'companies.update' : 'contacts.update', { id, custom_fields: [{ id: fid, value: ean }], custom_fields_update_strategy: 'partial' });
  }

  /** De keuring is gebeurd (conform verslag): aanvraag bestaat en staat op bevestigd, zodat het formulier enkel nog gegevens vraagt. */
  async ensureInspected(projectId, day) {
    const token = crypto.randomBytes(24).toString('base64url');
    await this.pool.query(
      `INSERT INTO inspection_requests (project_id, token, proposed_day, chosen_day, status) VALUES ($1,$2,$3,$3,'confirmed') ON CONFLICT (project_id) DO UPDATE
         SET chosen_day = CASE WHEN inspection_requests.status = 'confirmed' THEN inspection_requests.chosen_day ELSE COALESCE($3, inspection_requests.chosen_day, inspection_requests.proposed_day) END, status = 'confirmed'`,
      [projectId, token, day]);
  }

  /** Persoonlijke link om gegevens na te vragen; een oude link krijgt opnieuw 4 maanden. */
  async askLink(projectId) {
    const q = await this.get(projectId);
    if (!q) throw fail(404, 'Geen keuringsaanvraag bij dit project.');
    await this.pool.query("UPDATE inspection_requests SET created_at = now() WHERE project_id = $1 AND created_at < now() - interval '60 days'", [projectId]);
    return this.link(q.token);
  }

  /** Wat moet de klant nog doorgeven (voor de uitnodigingsmail)? */
  async missing(projectId) {
    const k = await this.checkKnown(projectId);
    const q = await this.get(projectId);
    if (!q) return { rrn: true, ean: true };
    return { rrn: !(q.rrn_ok || q.rrn_pending || (k && k.rrn)), ean: !(q.ean_ok || q.ean_pending || (k && k.ean)) };
  }

  /** Zoals missing(), maar null als Teamleader niet nagekeken kon worden (voor automatische mails). */
  async _missingChecked(projectId) {
    const k = await this.checkKnown(projectId);
    const q = (await this.pool.query(`SELECT q.rrn_ok, q.ean_ok, q.rrn_pending, q.ean_pending, ${COLS_SQL} FROM inspection_requests q ${JOIN_SQL} WHERE q.project_id = $1`, [projectId])).rows[0];
    if (!k || !q || !this.client || !q.customer_tl_id) return null;
    return { rrn: !(q.rrn_ok || q.rrn_pending || k.rrn), ean: !(q.ean_ok || q.ean_pending || k.ean) };
  }

  /** RRN/EAN die nog niet in Teamleader staan, wegschrijven; daarna uit de cockpit-database wissen. */
  async pushToTeamleader(projectId) {
    const q = (await this.pool.query(
      `SELECT q.*, ${COLS_SQL} FROM inspection_requests q ${JOIN_SQL} WHERE q.project_id = $1`, [projectId])).rows[0];
    if (!q || (!q.rrn_pending && !q.ean_pending)) return { ok: true, nothing: true };
    try {
      if (!this.client) throw new Error('geen Teamleader-koppeling');
      const type = q.customer_tl_type === 'company' ? 'company' : 'contact';
      if (!q.customer_tl_id) throw new Error(q.standalone ? 'klant niet gekoppeld aan Teamleader' : 'klant van de deal onbekend');
      const ids = (await this._fieldIds())[type];
      const custom = [];
      if (q.rrn_pending) { if (!ids.rrn) throw new Error(`veld "Rijksregister nummer" niet gevonden bij ${type === 'company' ? 'bedrijven' : 'contacten'}`); custom.push({ id: ids.rrn, value: q.rrn_pending }); }
      if (q.ean_pending) { if (!ids.ean) throw new Error(`veld "EAN" niet gevonden bij ${type === 'company' ? 'bedrijven' : 'contacten'}`); custom.push({ id: ids.ean, value: q.ean_pending }); }
      await this.client.call(type === 'company' ? 'companies.update' : 'contacts.update', { id: q.customer_tl_id, custom_fields: custom, custom_fields_update_strategy: 'partial' });
      await this.pool.query(
        `UPDATE inspection_requests SET rrn_ok = rrn_ok OR rrn_pending IS NOT NULL, ean_ok = ean_ok OR ean_pending IS NOT NULL,
           rrn_pending = NULL, ean_pending = NULL, tl_error = NULL WHERE project_id = $1`, [projectId]);
      return { ok: true };
    } catch (e) {
      await this.pool.query('UPDATE inspection_requests SET tl_error = $2 WHERE project_id = $1', [projectId, e.message.slice(0, 300)]);
      throw e;
    }
  }

  /**
   * Bevestigde keuring → kaart van "Keuring in te plannen" (06a) automatisch naar "Keuring ingepland" (06b).
   * Zonder projectId: alle bevestigde aanvragen die nog op 06a staan (achtergrondronde, vangt ook oude op).
   */
  async advanceConfirmed(projectId = null, author = 'keuring bevestigd') {
    const r = await this.pool.query(
      `UPDATE projects p SET cockpit_phase_code = '06b', cockpit_phase_since = now(), cockpit_phase_by = $2
       FROM inspection_requests q
       WHERE q.project_id = p.project_id AND q.status = 'confirmed' AND p.cockpit_phase_code = '06a' AND NOT p.closed
         AND ($1::text IS NULL OR p.project_id = $1)
       RETURNING p.project_id`, [projectId, author]).catch((e) => { console.warn('[keuring] doorschuiven:', e.message); return { rows: [] }; });
    for (const x of r.rows) {
      // eslint-disable-next-line no-await-in-loop
      await this.pool.query('INSERT INTO phase_writes (project_id, legacy_milestone_id, phase_code, author) VALUES ($1,$2,$3,$4)',
        [x.project_id, 'cockpit:set', '06b', author]).catch(() => {});
      console.log(`[keuring] ${x.project_id}: bevestigd → Keuring ingepland`);
    }
    return r.rows.map((x) => x.project_id);
  }

  /** Opnieuw proberen voor alle aanvragen waar Teamleader nog niet lukte (achtergrondronde). */
  async retryPending() {
    const r = await this.pool.query('SELECT project_id FROM inspection_requests WHERE rrn_pending IS NOT NULL OR ean_pending IS NOT NULL LIMIT 10').catch(() => ({ rows: [] }));
    for (const x of r.rows) {
      // eslint-disable-next-line no-await-in-loop
      await this.pushToTeamleader(x.project_id).catch(() => {});
    }
  }

  /* ---------- losse keuring (zonder project, wel met klant) ---------- */
  /**
   * Losse keuring op een voorziene keuringsdag: meteen bevestigd, komt op de dagfiche zoals de andere.
   * customer = { type: 'contact'|'company'|null, id, name, address }. RRN/EAN optioneel (gaan naar Teamleader).
   */
  async createStandalone({ day, customer, description, rrn, ean, pref, officeNote, author, force = false } = {}) {
    if (!DATE_RE.test(String(day || ''))) throw fail(400, 'Kies een keuringsdag.');
    if (day < todayIso()) throw fail(400, 'Die keuringsdag ligt in het verleden.');
    const c = customer || {};
    const name = String(c.name || '').trim().slice(0, 200);
    if (!name) throw fail(400, 'Een losse keuring hoort altijd bij een klant. Kies de klant.');
    const tlType = ['contact', 'company'].includes(c.type) && c.id && c.id !== 'demo' ? c.type : null;
    const tlId = tlType ? String(c.id).slice(0, 64) : null;
    const d = (await this.pool.query('SELECT day, capacity FROM inspection_days WHERE day = $1', [day])).rows[0];
    if (!d) throw fail(400, 'Dit is geen voorziene keuringsdag. Voeg hem eerst toe in Instellingen → Keuringen.');
    const used = (await this.pool.query(
      "SELECT count(*)::int AS n FROM inspection_requests WHERE COALESCE(chosen_day, proposed_day) = $1 AND status IN ('sent','confirmed')", [day])).rows[0].n;
    if (used >= d.capacity && !force) throw fail(409, `Deze keuringsdag is volzet (${used}/${d.capacity}). Verhoog het maximum of kies een andere dag.`);
    const rrnV = rrn ? validRrn(rrn) : null; const eanV = ean ? validEan(ean) : null;
    if (rrn && !rrnV) throw fail(400, 'Het rijksregisternummer klopt niet (11 cijfers).');
    if (ean && !eanV) throw fail(400, 'De EAN-code klopt niet: 18 cijfers, begint met 54.');
    if ((rrnV || eanV) && !tlId) throw fail(400, 'Rijksregisternummer/EAN kunnen enkel bewaard worden voor een klant uit Teamleader.');
    const p = parsePref({ pref: pref && pref.kind, prefTime: pref && pref.time });
    const id = `los-${crypto.randomBytes(8).toString('hex')}`;
    const token = crypto.randomBytes(24).toString('base64url');
    const address = c.address ? String(c.address).trim().slice(0, 300) : null;
    await this.pool.query(
      `INSERT INTO inspection_requests (project_id, token, proposed_day, chosen_day, status, standalone, customer_name, customer_tl_id, customer_tl_type,
         description, created_by, rrn_pending, ean_pending, pref_kind, pref_time, office_note, address)
       VALUES ($1,$2,$3,$3,'confirmed',TRUE,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [id, token, day, name, tlId, tlType, description ? String(description).trim().slice(0, 300) : null, author || null,
        rrnV, eanV, p.kind, p.time, officeNote ? String(officeNote).trim().slice(0, 500) : null, address]);
    console.log(`[keuring] losse keuring ${id} voor ${name} op ${day}`);
    let tlError = null;
    if (rrnV || eanV) await this.pushToTeamleader(id).catch((e) => { tlError = e.message; });
    return { ok: true, id, day, tlError };
  }

  /** Verslag van een klant zonder project in de cockpit: losse, reeds uitgevoerde keuring bij die Teamleader-klant. */
  async createInspected({ type, id, day, description, author }) {
    const tl = await this.readCustomer(type, id);
    if (!tl || !tl.name) throw fail(404, 'Klant niet gevonden in Teamleader.');
    const pid = `los-${crypto.randomBytes(8).toString('hex')}`;
    await this.pool.query(
      `INSERT INTO inspection_requests (project_id, token, proposed_day, chosen_day, status, standalone, customer_name, customer_tl_id, customer_tl_type, description, created_by)
       VALUES ($1,$2,$3,$3,'confirmed',TRUE,$4,$5,$6,$7,$8)`,
      [pid, crypto.randomBytes(24).toString('base64url'), day || todayIso(), tl.name.slice(0, 200), id, type, description, author || null]);
    return pid;
  }

  /** Lijst van losse keuringen (vanaf vandaag, of alles). */
  async listStandalone({ from = todayIso() } = {}) {
    const r = await this.pool.query(
      `SELECT * FROM inspection_requests WHERE standalone AND COALESCE(chosen_day, proposed_day) >= $1
       ORDER BY COALESCE(chosen_day, proposed_day), planned_order NULLS LAST, customer_name`, [from]);
    return r.rows.map((x) => ({ id: x.project_id, customer: x.customer_name, customerTlId: x.customer_tl_id, customerTlType: x.customer_tl_type,
      description: x.description || null, createdBy: x.created_by || null, ...view(x) }));
  }

  /** Losse keuring aanpassen: klantgegevens/omschrijving (dag wijzigen gaat via setStatus). */
  async updateStandalone(id, { description, customer } = {}) {
    const q = await this.get(id);
    if (!q || !q.standalone) throw fail(404, 'Losse keuring niet gevonden.');
    if (description !== undefined) await this.pool.query('UPDATE inspection_requests SET description = $2 WHERE project_id = $1', [id, description ? String(description).trim().slice(0, 300) : null]);
    if (customer && String(customer.name || '').trim()) {
      const tlType = ['contact', 'company'].includes(customer.type) && customer.id && customer.id !== 'demo' ? customer.type : null;
      await this.pool.query(
        `UPDATE inspection_requests SET customer_name = $2, customer_tl_id = $3, customer_tl_type = $4,
           address = COALESCE($5, address), address_manual = FALSE, lat = NULL, lng = NULL, geo_error = NULL WHERE project_id = $1`,
        [id, String(customer.name).trim().slice(0, 200), tlType ? String(customer.id) : null, tlType, customer.address ? String(customer.address).slice(0, 300) : null]);
    }
    return { ok: true };
  }

  /** Losse keuring schrappen (enkel losse; keuringen van een project volgen de Kanban). */
  async deleteStandalone(id) {
    const q = await this.get(id);
    if (!q || !q.standalone) throw fail(404, 'Losse keuring niet gevonden.');
    await this.pool.query('DELETE FROM inspection_requests WHERE project_id = $1 AND standalone', [id]);
    return { ok: true };
  }

  /** Cockpit: aanvraag terugzetten (bv. klant belde) of als bevestigd markeren. */
  async setStatus(projectId, { status, day }, author = null) {
    if (!['confirmed', 'review', 'sent'].includes(status)) throw fail(400, 'Ongeldige status.');
    if (status === 'confirmed' && !DATE_RE.test(String(day || ''))) throw fail(400, 'Kies de keuringsdag.');
    // nog geen voorstel (bv. kaart rechtstreeks naar "Keuring ingepland" gesleept): aanvraag aanmaken
    if (status === 'confirmed' && !(await this.get(projectId))) {
      const token = crypto.randomBytes(24).toString('base64url');
      await this.pool.query(
        `INSERT INTO inspection_requests (project_id, token, proposed_day, status) VALUES ($1,$2,$3,'confirmed') ON CONFLICT (project_id) DO NOTHING`,
        [projectId, token, day]);
    }
    // andere dag of terug op wachten: uur en volgorde van de vorige dagfiche vervallen
    await this.pool.query(
      `UPDATE inspection_requests SET planned_time = NULL, planned_order = NULL, fixed_time = FALSE
       WHERE project_id = $1 AND (status <> 'confirmed' OR $2 <> 'confirmed' OR COALESCE(chosen_day, proposed_day) IS DISTINCT FROM $3::date)`,
      [projectId, status, status === 'confirmed' ? day : null]);
    const before = await this.get(projectId);
    // niet (meer) bevestigd: de aanvraag blijft bij de dag die op tafel lag, zodat ze op die dagfiche bij "nog geen (positief) antwoord" blijft staan
    await this.pool.query(
      `UPDATE inspection_requests SET status = $2, chosen_day = $3,
         proposed_day = CASE WHEN $2 = 'confirmed' THEN proposed_day ELSE COALESCE(chosen_day, proposed_day) END
       WHERE project_id = $1`, [projectId, status, status === 'confirmed' ? day : null]);
    if (status === 'confirmed') await this.advanceConfirmed(projectId, author || 'cockpit');
    else await this.revertUnconfirmed(projectId, author || 'cockpit');
    if (before && before.status !== status && this.notes) {
      const dl = (await this.pool.query('SELECT deal_id FROM projects WHERE project_id = $1', [projectId]).catch(() => ({ rows: [] }))).rows[0];
      const txt = status === 'confirmed' ? `🔎 Keuring: klant bevestigde ${longDate(day)} telefonisch (ingegeven in de cockpit${author ? ' door ' + author : ''}).`
        : status === 'review' ? `🔎 Keuring: de voorgestelde dag past niet voor de klant (telefonisch, ingegeven in de cockpit${author ? ' door ' + author : ''}).` : null;
      if (dl && dl.deal_id && txt) await this.notes.addDealNote(dl.deal_id, txt).catch(() => {});
    }
    return view(await this.get(projectId));
  }

  /** Bevestiging ingetrokken (klant belde dat het niet past): kaart terug van "Keuring ingepland" naar "Keuring in te plannen". */
  async revertUnconfirmed(projectId, author = 'cockpit') {
    const r = await this.pool.query(
      `UPDATE projects SET cockpit_phase_code = '06a', cockpit_phase_since = now(), cockpit_phase_by = $2
       WHERE project_id = $1 AND cockpit_phase_code = '06b' AND NOT closed RETURNING project_id`, [projectId, author])
      .catch((e) => { console.warn('[keuring] terugzetten:', e.message); return { rows: [] }; });
    if (r.rows.length) {
      await this.pool.query('INSERT INTO phase_writes (project_id, legacy_milestone_id, phase_code, author) VALUES ($1,$2,$3,$4)',
        [projectId, 'cockpit:set', '06a', author]).catch(() => {});
      console.log(`[keuring] ${projectId}: niet meer bevestigd → Keuring in te plannen`);
    }
  }
}

/** Voorkeur voor het tijdstip uit het formulier: geen | vm | nm | na | voor (+ uur). */
function parsePref(b) {
  const kind = ['geen', 'vm', 'nm', 'na', 'voor'].includes(b.pref) ? b.pref : 'geen';
  const raw = kind === 'na' ? (b.prefTimeNa || b.prefTime) : kind === 'voor' ? (b.prefTimeVoor || b.prefTime) : null;
  const t = /^([01]?\d|2[0-3]):[0-5]\d$/.test(String(raw || '')) ? String(raw).padStart(5, '0') : null;
  if ((kind === 'na' || kind === 'voor') && !t) return { kind: 'geen', time: null };
  return { kind, time: kind === 'na' || kind === 'voor' ? t : null };
}

function view(x) {
  if (!x) return null;
  return {
    status: x.status, proposedDay: iso(x.proposed_day), chosenDay: iso(x.chosen_day), rrnOk: !!x.rrn_ok, eanOk: !!x.ean_ok,
    respondedAt: x.responded_at || null, tlError: x.tl_error || null, note: x.customer_note || null,
    plannedTime: x.planned_time || null, pref: x.pref_kind ? { kind: x.pref_kind, time: x.pref_time || null } : null,
  };
}

/** Zin voor de uitnodigingsmail: wat moet de klant nog doorgeven (leeg als alles gekend is). */
function askText(m) {
  const items = [];
  if (!m || m.rrn) items.push('- uw rijksregisternummer: nodig om uw installatie na de keuring aan te melden;');
  if (!m || m.ean) items.push('- de EAN-code van uw elektriciteitsaansluiting (op uw energiefactuur, begint met 54): de keurder heeft die nodig voor het keuringsverslag.');
  return items.length ? ` Daar vragen we ook:\n${items.join('\n')}` : '';
}

module.exports = { hasRrn, askText, InspectionService, validRrn, validEan, longDate, parsePref };
