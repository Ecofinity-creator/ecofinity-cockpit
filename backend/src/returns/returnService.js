const T = require('../mail/mailTemplates');
const CustomerMailService = require('../mail/customerMailService');
const { inOfficeHours } = require('../mail/loanReminderService');

/**
 * Retours naar leveranciers: aanmaken → aanmelden bij de leverancier (retournummer/RMA) → label met
 * barcode → ophaling (retourbon) → afhandeling met creditnota, vervangtoestel of weigering.
 * Leveranciers komen uit Materiaal & leveranciers (tabel suppliers). Elke stap komt in
 * supplier_return_events (met datum en wie). Automatische rappel als er na de ophaling te lang
 * geen creditnota of vervanging komt.
 */
const EMAIL_RE = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;
const SETTINGS_KEY = 'supplier_returns';
const FMT_BE_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Brussels', year: 'numeric', month: '2-digit', day: '2-digit' });
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const STATUS = ['aangemaakt', 'aangemeld', 'opgehaald', 'afgehandeld', 'geannuleerd'];
const OPEN_STATUS = ['aangemaakt', 'aangemeld', 'opgehaald'];
const REASONS = { defect: 'Defect', verkeerd: 'Verkeerd geleverd', teveel: 'Te veel besteld', beschadigd: 'Beschadigd geleverd', andere: 'Andere' };
const OUTCOMES = { creditnota: 'Creditnota', vervanging: 'Vervangtoestel', geweigerd: 'Geweigerd door leverancier' };
const DESIRED = { creditnota: 'Creditnota', vervanging: 'Vervangtoestel', onbekend: 'Nog te bepalen' };

const PLACEHOLDERS = [
  { key: 'ref', help: 'onze retourreferentie (RET-…), staat ook als barcode op het label' },
  { key: 'leverancier', help: 'naam van de leverancier' },
  { key: 'artikel', help: 'omschrijving van het artikel' },
  { key: 'artikelnr', help: 'artikelnummer van de leverancier' },
  { key: 'aantal', help: 'aantal stuks' },
  { key: 'serienummer', help: 'serienummer (indien ingevuld)' },
  { key: 'reden', help: 'reden van de retour + toelichting' },
  { key: 'gewenst', help: 'creditnota of vervangtoestel' },
  { key: 'bestelref', help: 'bestel-, leverings- of factuurnummer van de oorspronkelijke levering' },
  { key: 'retournr', help: 'retournummer (RMA) van de leverancier' },
  { key: 'retourbon', help: 'nummer van de retourbon' },
  { key: 'opgehaaldop', help: 'datum van de ophaling' },
  { key: 'dagen', help: 'aantal dagen sinds de ophaling' },
];

const DEFAULTS = {
  reminderEnabled: true,
  reminderAfterDays: 21, // eerste rappel x dagen na de ophaling zonder creditnota/vervanging
  repeatEveryDays: 7,
  maxReminders: 3,
  pickupWarnDays: 7, // waarschuwing in de lijst: aangemeld maar na x dagen nog niet opgehaald
  requestSubject: 'Retouraanvraag {ref} – {artikel}',
  requestBody: 'Beste,\n\nGraag melden we onderstaande retour aan:\n\n'
    + 'Onze referentie: {ref}\nArtikel: {artikel}\nArtikelnummer: {artikelnr}\nAantal: {aantal}\nSerienummer: {serienummer}\n'
    + 'Oorspronkelijke levering: {bestelref}\n\nReden:\n{reden}\n\nGewenste afhandeling: {gewenst}\n\n'
    + 'Kunt u ons een retournummer bezorgen en laten weten wanneer het materiaal opgehaald kan worden? '
    + 'Het pakket wordt gelabeld met onze referentie {ref}.\n\nAlvast bedankt!',
  reminderSubject: 'Rappel retour {ref} – {artikel}',
  reminderBody: 'Beste,\n\nOp {opgehaaldop} werd onderstaande retour bij ons opgehaald ({dagen} dagen geleden). We ontvingen nog geen creditnota of vervangtoestel.\n\n'
    + 'Onze referentie: {ref}\nUw retournummer: {retournr}\nRetourbon: {retourbon}\nArtikel: {artikel}\nArtikelnummer: {artikelnr}\nAantal: {aantal}\nSerienummer: {serienummer}\n'
    + 'Gewenste afhandeling: {gewenst}\n\nKunt u ons laten weten wanneer we de creditnota of het vervangtoestel mogen verwachten?\n\nAlvast bedankt!',
};

const intIn = (v, min, max, def) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def; };
const isoDay = (d) => (d ? FMT_BE_DATE.format(d instanceof Date ? d : new Date(d)) : null);
const daysBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 864e5);
const fail = (status, message) => Object.assign(new Error(message), { status });
const text = (v, max = 500) => (v == null ? null : String(v).trim().slice(0, max) || null);
const refFor = (id, createdAt) => `RET-${String(isoDay(createdAt || new Date())).slice(0, 4)}-${String(id).padStart(4, '0')}`;

function render(tpl, vars) {
  return String(tpl || '').replace(/\{([a-z]+)\}/gi, (m, key) => {
    const k = key.toLowerCase();
    if (!PLACEHOLDERS.some((p) => p.key === k)) return m;
    const v = vars[k];
    return v == null || v === '' ? `[${k} invullen]` : String(v);
  });
}

/** Moet deze retour nu een rappel naar de leverancier krijgen? Pure functie, getest. */
function isReminderDue(r, cfg, today) {
  if (!cfg.reminderEnabled || r.status !== 'opgehaald' || !r.picked_up_at || !r.supplier_email) return false;
  const count = Number(r.reminder_count) || 0;
  if (count >= cfg.maxReminders) return false;
  if (daysBetween(isoDay(r.picked_up_at), today) < cfg.reminderAfterDays) return false;
  if (!r.last_reminder_at) return true;
  return daysBetween(isoDay(r.last_reminder_at), today) >= cfg.repeatEveryDays;
}

/** Bedrag uit "123,45" of "1.234,50" of 123.45. null als leeg. Pure functie, getest. */
function parseAmount(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v * 100) / 100 : NaN;
  let s = String(v).trim().replace(/[€\s]/g, '');
  if (!s) return null;
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  if (!/^-?\d+(\.\d{1,2})?$/.test(s)) return NaN;
  return Math.round(parseFloat(s) * 100) / 100;
}

class ReturnService {
  constructor({ pool, mailService = null }) {
    this.pool = pool;
    this.mailService = mailService;
    this.running = false;
  }

  get configured() { return !!(this.mailService && this.mailService.configured); }

  // ---------- instellingen ----------
  async getConfig() {
    const r = await this.pool.query('SELECT value FROM settings WHERE key = $1', [SETTINGS_KEY]);
    const v = (r.rows[0] && r.rows[0].value) || {};
    return {
      reminderEnabled: v.reminderEnabled === undefined ? DEFAULTS.reminderEnabled : !!v.reminderEnabled,
      reminderAfterDays: intIn(v.reminderAfterDays, 1, 180, DEFAULTS.reminderAfterDays),
      repeatEveryDays: intIn(v.repeatEveryDays, 1, 90, DEFAULTS.repeatEveryDays),
      maxReminders: intIn(v.maxReminders, 0, 10, DEFAULTS.maxReminders),
      pickupWarnDays: intIn(v.pickupWarnDays, 1, 90, DEFAULTS.pickupWarnDays),
      requestSubject: v.requestSubject || DEFAULTS.requestSubject,
      requestBody: v.requestBody || DEFAULTS.requestBody,
      reminderSubject: v.reminderSubject || DEFAULTS.reminderSubject,
      reminderBody: v.reminderBody || DEFAULTS.reminderBody,
    };
  }

  async saveConfig(b = {}) {
    const cur = await this.getConfig();
    const t = (k, max) => (b[k] === undefined ? cur[k] : String(b[k] || '').trim().slice(0, max));
    const clean = {
      reminderEnabled: b.reminderEnabled === undefined ? cur.reminderEnabled : !!b.reminderEnabled,
      reminderAfterDays: intIn(b.reminderAfterDays, 1, 180, cur.reminderAfterDays),
      repeatEveryDays: intIn(b.repeatEveryDays, 1, 90, cur.repeatEveryDays),
      maxReminders: intIn(b.maxReminders, 0, 10, cur.maxReminders),
      pickupWarnDays: intIn(b.pickupWarnDays, 1, 90, cur.pickupWarnDays),
      requestSubject: t('requestSubject', 200), requestBody: t('requestBody', 8000),
      reminderSubject: t('reminderSubject', 200), reminderBody: t('reminderBody', 8000),
    };
    if (!clean.requestSubject || !clean.requestBody || !clean.reminderSubject || !clean.reminderBody) throw fail(400, 'Onderwerp en tekst zijn verplicht.');
    await this.pool.query('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
      [SETTINGS_KEY, JSON.stringify(clean)]);
    return clean;
  }

  // ---------- leveranciers (uit Materiaal & leveranciers) ----------
  async listSuppliers() {
    return (await this.pool.query(
      `SELECT id, name, kind, email, reminder_email, phone, contact_name, customer_number FROM suppliers ORDER BY lower(name)`)).rows;
  }

  async _supplier(id) {
    if (id == null || id === '') return null;
    const r = await this.pool.query('SELECT * FROM suppliers WHERE id = $1', [parseInt(id, 10) || 0]);
    if (!r.rows.length) throw fail(400, 'Onbekende leverancier.');
    return r.rows[0];
  }

  // ---------- retours ----------
  async _event(id, event, detail, author) {
    await this.pool.query('INSERT INTO supplier_return_events (return_id, event, detail, author) VALUES ($1,$2,$3,$4)', [id, event, detail || null, author || null]);
  }

  static SELECT() {
    return `SELECT r.*, coalesce(nullif(s.reminder_email,''), s.email) AS supplier_email, s.phone AS supplier_phone,
      s.contact_name AS supplier_contact, s.customer_number AS supplier_customer_number,
      -- DATE-kolommen als tekst (yyyy-mm-dd), los van de tijdzone van de server
      to_char(r.pickup_planned_on, 'YYYY-MM-DD') AS pickup_planned_on, to_char(r.credit_date, 'YYYY-MM-DD') AS credit_date,
      to_char(r.replacement_delivered_on, 'YYYY-MM-DD') AS replacement_delivered_on
      FROM supplier_returns r LEFT JOIN suppliers s ON s.id = r.supplier_id`;
  }

  async list({ all = false, q = null } = {}) {
    const vals = []; const where = [];
    if (!all) where.push(`r.status IN ('aangemaakt','aangemeld','opgehaald')`);
    const term = text(q, 80);
    if (term) {
      vals.push(`%${term.toLowerCase()}%`);
      where.push(`(lower(r.ref) LIKE $1 OR lower(coalesce(r.supplier_rma,'')) LIKE $1 OR lower(coalesce(r.supplier_name,'')) LIKE $1
        OR lower(r.item) LIKE $1 OR lower(coalesce(r.article_no,'')) LIKE $1 OR lower(coalesce(r.serial,'')) LIKE $1
        OR lower(coalesce(r.order_ref,'')) LIKE $1 OR lower(coalesce(r.customer,'')) LIKE $1 OR lower(coalesce(r.return_note_no,'')) LIKE $1
        OR lower(coalesce(r.credit_note_no,'')) LIKE $1)`);
    }
    return (await this.pool.query(
      `${ReturnService.SELECT()} ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY CASE r.status WHEN 'aangemaakt' THEN 0 WHEN 'aangemeld' THEN 1 WHEN 'opgehaald' THEN 2 ELSE 3 END, r.created_at ASC LIMIT 500`, vals)).rows;
  }

  async get(id) {
    const r = await this.pool.query(`${ReturnService.SELECT()} WHERE r.id = $1`, [id]);
    if (!r.rows.length) throw fail(404, 'Retour niet gevonden.');
    const events = (await this.pool.query('SELECT event, detail, author, at FROM supplier_return_events WHERE return_id = $1 ORDER BY at ASC, id ASC', [id])).rows;
    return { ...r.rows[0], events };
  }

  /** Opzoeken via de barcode/referentie (RET-…) of het retournummer van de leverancier. */
  async findByCode(code) {
    const c = text(code, 120);
    if (!c) throw fail(400, 'Geen code.');
    const r = await this.pool.query('SELECT id FROM supplier_returns WHERE upper(ref) = upper($1) OR upper(coalesce(supplier_rma,\'\')) = upper($1) ORDER BY id DESC LIMIT 1', [c]);
    if (!r.rows.length) throw fail(404, `Geen retour gevonden voor "${c}".`);
    return this.get(r.rows[0].id);
  }

  _fields(b) {
    const reasonType = b.reasonType == null ? undefined : String(b.reasonType);
    if (reasonType !== undefined && !REASONS[reasonType]) throw fail(400, 'Onbekende reden.');
    const desired = b.desiredOutcome == null ? undefined : String(b.desiredOutcome);
    if (desired !== undefined && !DESIRED[desired]) throw fail(400, 'Onbekende gewenste afhandeling.');
    let quantity;
    if (b.quantity !== undefined) {
      quantity = parseAmount(b.quantity);
      if (quantity == null) quantity = 1;
      if (!Number.isFinite(quantity) || quantity <= 0 || quantity > 100000) throw fail(400, 'Ongeldig aantal.');
    }
    return { reasonType, desired, quantity };
  }

  async create(b = {}, author) {
    const item = text(b.item, 300);
    if (!item) throw fail(400, 'Welk artikel gaat terug?');
    const sup = await this._supplier(b.supplierId);
    const supplierName = sup ? sup.name : text(b.supplierName, 200);
    if (!supplierName) throw fail(400, 'Kies de leverancier.');
    const { reasonType, desired, quantity } = this._fields(b);
    const reason = text(b.reason, 2000);
    if ((reasonType || 'defect') === 'andere' && !reason) throw fail(400, 'Geef een toelichting bij de reden.');
    const ins = await this.pool.query(
      `INSERT INTO supplier_returns (supplier_id, supplier_name, item, article_no, quantity, serial, reason_type, reason, desired_outcome,
         order_ref, customer, note, created_by, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'aangemaakt') RETURNING *`,
      [sup ? sup.id : null, supplierName, item, text(b.articleNo, 120), quantity == null ? 1 : quantity, text(b.serial, 120),
        reasonType || 'defect', reason, desired || 'onbekend', text(b.orderRef, 120), text(b.customer, 200), text(b.note, 1000), author || null]);
    const row = ins.rows[0];
    const ref = refFor(row.id, row.created_at);
    await this.pool.query('UPDATE supplier_returns SET ref = $2 WHERE id = $1', [row.id, ref]);
    await this._event(row.id, 'aangemaakt', `${supplierName}: ${quantity == null ? 1 : quantity}× ${item} – ${REASONS[reasonType || 'defect']}${reason ? `: ${reason}` : ''}`, author);
    return this.get(row.id);
  }

  /** Wijzigen + statusovergangen. Elke wijziging met datum in de historiek. */
  async update(id, b = {}, author) {
    const cur = await this.get(id);
    const sets = []; const vals = [id]; const events = [];
    const set = (col, v, cast = '') => { vals.push(v); sets.push(`${col} = $${vals.length}${cast}`); };
    const atDate = (col, d) => { // datum (yyyy-mm-dd) als middag Brussel, of nu
      if (d) { vals.push(d); sets.push(`${col} = ($${vals.length}::date + time '12:00') AT TIME ZONE 'Europe/Brussels'`); } else sets.push(`${col} = now()`);
    };
    const day = (v, label) => {
      if (v == null || v === '') return null;
      if (!DATE_RE.test(String(v))) throw fail(400, `Ongeldige datum (${label}).`);
      return String(v);
    };
    const { reasonType, desired, quantity } = this._fields(b);
    const closed = !OPEN_STATUS.includes(cur.status);

    for (const [key, col, max, label] of [['item', 'item', 300, 'artikel'], ['articleNo', 'article_no', 120, 'artikelnr'], ['serial', 'serial', 120, 'serienr'],
      ['reason', 'reason', 2000, 'toelichting'], ['orderRef', 'order_ref', 120, 'oorspronkelijke levering'], ['customer', 'customer', 200, 'klant/project'],
      ['note', 'note', 1000, null], ['supplierRma', 'supplier_rma', 120, 'retournummer leverancier'], ['carrier', 'carrier', 120, 'vervoerder'],
      ['returnNoteNo', 'return_note_no', 120, 'retourbon']]) {
      if (key in b) {
        const v = text(b[key], max);
        if (key === 'item' && !v) throw fail(400, 'Welk artikel gaat terug?');
        if (v !== cur[col]) { set(col, v); if (label) events.push([key === 'supplierRma' ? 'retournummer leverancier' : 'gewijzigd', key === 'supplierRma' ? (v || '(gewist)') : `${label}: ${v || '—'}`]); }
      }
    }
    if (quantity !== undefined && Number(quantity) !== Number(cur.quantity)) { set('quantity', quantity); events.push(['gewijzigd', `aantal: ${quantity}`]); }
    if (reasonType !== undefined && reasonType !== cur.reason_type) { set('reason_type', reasonType); events.push(['gewijzigd', `reden: ${REASONS[reasonType]}`]); }
    if (desired !== undefined && desired !== cur.desired_outcome) { set('desired_outcome', desired); events.push(['gewijzigd', `gewenst: ${DESIRED[desired]}`]); }
    if ('supplierId' in b) {
      const sup = await this._supplier(b.supplierId);
      if (!sup) throw fail(400, 'Kies de leverancier.');
      if (sup.id !== cur.supplier_id) {
        if (cur.status !== 'aangemaakt') throw fail(400, 'De leverancier kan niet meer wijzigen: de retour is al aangemeld.');
        set('supplier_id', sup.id); set('supplier_name', sup.name); events.push(['leverancier', sup.name]);
      }
    }
    if ('pickupDate' in b) {
      const d = day(b.pickupDate, 'ophaling gepland op');
      const old = cur.pickup_planned_on ? isoDay(cur.pickup_planned_on) : null;
      if (d !== old) { set('pickup_planned_on', d, '::date'); events.push(['ophaling gepland', d ? `op ${T.fmtDate(d)}` : '(gewist)']); }
    }

    const a = b.action;
    if (a && closed && a !== 'reopen') throw fail(400, 'Deze retour is al afgesloten.');
    if (a === 'announced') {
      if (cur.status !== 'aangemaakt') throw fail(400, 'Deze retour is al aangemeld.');
      set('status', 'aangemeld'); sets.push('announced_at = now()');
      events.push(['aangemeld bij leverancier', text(b.detail, 300)]);
    } else if (a === 'pickedUp') {
      if (!['aangemaakt', 'aangemeld'].includes(cur.status)) throw fail(400, 'Deze retour is al opgehaald.');
      const d = day(b.date, 'opgehaald op');
      set('status', 'opgehaald'); atDate('picked_up_at', d);
      if (!cur.announced_at) sets.push('announced_at = now()');
      const bon = text(b.returnNoteNo, 120) || cur.return_note_no; // een nieuw nummer staat al via de veldenlus in sets
      events.push(['opgehaald', [d ? `op ${T.fmtDate(d)}` : null, bon ? `retourbon ${bon}` : null].filter(Boolean).join(' – ') || null]);
    } else if (a === 'credit') {
      const d = day(b.date, 'datum creditnota');
      const nr = text(b.creditNoteNo, 120);
      if (!nr) throw fail(400, 'Vul het nummer van de creditnota in.');
      const amount = parseAmount(b.creditAmount);
      if (Number.isNaN(amount)) throw fail(400, 'Ongeldig bedrag (bv. 1.234,50).');
      set('status', 'afgehandeld'); set('outcome', 'creditnota'); set('credit_note_no', nr); set('credit_amount', amount);
      set('credit_date', d || isoDay(new Date()), '::date'); sets.push('closed_at = now()');
      events.push(['creditnota ontvangen', `${nr}${d ? ` van ${T.fmtDate(d)}` : ''}`]);
    } else if (a === 'replaced') {
      const d = day(b.date, 'vervangtoestel geleverd op');
      set('status', 'afgehandeld'); set('outcome', 'vervanging');
      set('replacement_delivered_on', d || isoDay(new Date()), '::date');
      const sn = text(b.replacementSerial, 120); if (sn) set('replacement_serial', sn);
      const note = text(b.replacementNote, 500); if (note) set('outcome_note', note);
      sets.push('closed_at = now()');
      events.push(['vervangtoestel geleverd', [d ? `op ${T.fmtDate(d)}` : null, sn ? `SN ${sn}` : null, note].filter(Boolean).join(' – ') || null]);
    } else if (a === 'rejected') {
      const why = text(b.reason, 500);
      if (!why) throw fail(400, 'Waarom weigert de leverancier de retour?');
      set('status', 'afgehandeld'); set('outcome', 'geweigerd'); set('outcome_note', why); sets.push('closed_at = now()');
      events.push(['geweigerd door leverancier', why]);
    } else if (a === 'cancel') {
      set('status', 'geannuleerd'); sets.push('cancelled_at = now()');
      events.push(['geannuleerd', text(b.reason, 300)]);
    } else if (a === 'reopen') {
      if (!closed) throw fail(400, 'Deze retour staat nog open.');
      set('status', cur.picked_up_at ? 'opgehaald' : (cur.announced_at ? 'aangemeld' : 'aangemaakt'));
      sets.push('outcome = NULL', 'closed_at = NULL', 'cancelled_at = NULL');
      events.push(['heropend', cur.outcome ? `was: ${OUTCOMES[cur.outcome] || cur.outcome}` : null]);
    } else if (a) throw fail(400, 'Onbekende actie.');

    if (!sets.length) return cur;
    sets.push('updated_at = now()');
    await this.pool.query(`UPDATE supplier_returns SET ${sets.join(', ')} WHERE id = $1`, vals);
    for (const [ev, detail] of events) await this._event(id, ev, detail, author); // eslint-disable-line no-await-in-loop
    return this.get(id);
  }

  async logPrint(id, author) { await this.get(id); await this._event(id, 'label afgedrukt', null, author); }

  // ---------- mails naar de leverancier ----------
  _vars(r, today) {
    const qty = Number(r.quantity);
    return {
      ref: r.ref, leverancier: r.supplier_name, artikel: r.item, artikelnr: r.article_no || '—',
      aantal: Number.isFinite(qty) ? String(qty).replace('.', ',') : '1', serienummer: r.serial || '—',
      reden: `${REASONS[r.reason_type] || r.reason_type || ''}${r.reason ? `: ${r.reason}` : ''}`,
      gewenst: DESIRED[r.desired_outcome] || 'Nog te bepalen', bestelref: r.order_ref || '—',
      retournr: r.supplier_rma || '—', retourbon: r.return_note_no || '—',
      opgehaaldop: r.picked_up_at ? T.fmtDate(isoDay(r.picked_up_at)) : null,
      dagen: r.picked_up_at ? String(Math.max(0, daysBetween(isoDay(r.picked_up_at), today))) : null,
    };
  }

  /** kind: 'request' (aanmelden) | 'reminder' (rappel). Verstuurt niets. */
  async preview(id, kind) {
    const [r, cfg] = await Promise.all([this.get(id), this.getConfig()]);
    const vars = this._vars(r, FMT_BE_DATE.format(new Date()));
    const subj = kind === 'reminder' ? cfg.reminderSubject : cfg.requestSubject;
    const body = kind === 'reminder' ? cfg.reminderBody : cfg.requestBody;
    return { kind, configured: this.configured, to: r.supplier_email ? [r.supplier_email] : [], subject: render(subj, vars), body: render(body, vars), supplierName: r.supplier_name };
  }

  async _mail({ to, subject, body }) {
    if (!this.configured) throw fail(400, 'Mailen is nog niet ingesteld (Microsoft 365-koppeling ontbreekt).');
    const recipients = (Array.isArray(to) ? to : String(to || '').split(/[;,]/)).map((s) => String(s).trim()).filter(Boolean);
    if (!recipients.length) throw fail(400, 'Geen e-mailadres voor de leverancier.');
    if (recipients.length > 5 || recipients.some((x) => !EMAIL_RE.test(x))) throw fail(400, 'Ongeldig e-mailadres.');
    const s = String(subject || '').trim().slice(0, 200); const bd = String(body || '').trim().slice(0, 8000);
    if (!s || !bd) throw fail(400, 'Onderwerp en tekst zijn verplicht.');
    const missing = [...`${s}\n${bd}`.matchAll(/\[([a-z]+) invullen\]/g)].map((m) => m[1]);
    if (missing.length) throw fail(400, `Vul eerst in: ${[...new Set(missing)].join(', ')}.`);
    const settings = await this.mailService.getSettings();
    const bcc = CustomerMailService.bccList({ copyBcc: settings.copyBcc });
    await this.mailService.mailer.send({ to: recipients, bcc, subject: s, ...(await this.mailService._compose(bd)) });
    return recipients;
  }

  /** Retour aanmelden per mail; zet ze op "aangemeld" als dat nog niet zo was. */
  async sendRequest(id, { to, subject, body }, author) {
    const r = await this.get(id);
    if (!OPEN_STATUS.includes(r.status)) throw fail(400, 'Deze retour is afgesloten.');
    let recipients;
    try { recipients = await this._mail({ to, subject, body }); } catch (err) {
      await this._event(id, 'aanmelding mislukt', err.message, author); throw err;
    }
    await this._event(id, 'retouraanvraag verstuurd', `naar ${recipients.join(', ')}`, author);
    if (r.status === 'aangemaakt') await this.update(id, { action: 'announced', detail: 'per mail' }, author);
    return { sent: true, to: recipients };
  }

  async sendReminder(id, { to, subject, body }, author, auto = false) {
    const r = await this.get(id);
    if (r.status !== 'opgehaald') throw fail(400, 'Enkel voor een retour die opgehaald is en nog niet afgehandeld.');
    let recipients;
    try { recipients = await this._mail({ to, subject, body }); } catch (err) {
      await this._event(id, 'rappel mislukt', err.message, auto ? 'automatisch' : author); throw err;
    }
    await this.pool.query('UPDATE supplier_returns SET reminder_count = reminder_count + 1, last_reminder_at = now() WHERE id = $1', [id]);
    await this._event(id, 'rappel verstuurd', `naar ${recipients.join(', ')}`, auto ? 'automatisch' : author);
    return { sent: true, to: recipients };
  }

  /** Automatische rappels (vanuit de syncronde), enkel werkdagen 9–18u. */
  async runDue({ now = new Date(), force = false } = {}) {
    if (this.running || !this.configured) return { sent: 0, skipped: true };
    if (!force && !inOfficeHours(now)) return { sent: 0, skipped: true };
    this.running = true;
    let sent = 0; const errors = [];
    try {
      const cfg = await this.getConfig();
      if (!cfg.reminderEnabled || cfg.maxReminders === 0) return { sent: 0 };
      const today = FMT_BE_DATE.format(now);
      const rows = (await this.pool.query(
        `${ReturnService.SELECT()} WHERE r.status = 'opgehaald' AND r.picked_up_at IS NOT NULL AND r.reminder_count < $1
         ORDER BY r.picked_up_at ASC LIMIT 50`, [cfg.maxReminders])).rows;
      for (const r of rows.filter((x) => isReminderDue(x, cfg, today))) {
        // eslint-disable-next-line no-await-in-loop
        const claim = await this.pool.query(
          `UPDATE supplier_returns SET last_reminder_at = now() WHERE id = $1 AND (last_reminder_at IS NULL OR last_reminder_at < now() - interval '12 hours') RETURNING id`, [r.id]);
        if (!claim.rows.length) continue;
        try {
          const vars = this._vars(r, today);
          // eslint-disable-next-line no-await-in-loop
          await this.sendReminder(r.id, { to: [r.supplier_email], subject: render(cfg.reminderSubject, vars), body: render(cfg.reminderBody, vars) }, null, true);
          sent += 1;
        } catch (err) { errors.push(`${r.ref}: ${err.message}`); }
      }
    } finally { this.running = false; }
    if (sent || errors.length) console.log(`[retours] ${sent} rappel(s) verstuurd${errors.length ? `, fouten: ${errors.join('; ')}` : ''}`);
    return { sent, errors };
  }
}

module.exports = { ReturnService, isReminderDue, parseAmount, render, refFor, PLACEHOLDERS, DEFAULTS, STATUS, REASONS, OUTCOMES, DESIRED };
