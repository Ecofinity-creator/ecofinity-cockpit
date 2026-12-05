const T = require('../mail/mailTemplates');
const CustomerMailService = require('../mail/customerMailService');
const { inOfficeHours } = require('../mail/loanReminderService');

const EMAIL_RE = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;
const SETTINGS_KEY = 'repairs';
const FMT_BE_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Brussels', year: 'numeric', month: '2-digit', day: '2-digit' });
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const STATUS = ['gemeld', 'te_verzenden', 'bij_hersteller', 'terug', 'geannuleerd'];
const OPEN_STATUS = ['gemeld', 'te_verzenden', 'bij_hersteller'];

const PLACEHOLDERS = [
  { key: 'ref', help: 'onze referentie (HST-…), staat ook op het label' },
  { key: 'merk', help: 'merk van het toestel' },
  { key: 'type', help: 'type / model' },
  { key: 'serienummer', help: 'serienummer (indien ingevuld)' },
  { key: 'defect', help: 'wat eraan scheelt' },
  { key: 'hersteller', help: 'naam van de hersteller' },
  { key: 'herstellerref', help: 'referentie van de hersteller' },
  { key: 'verzondenop', help: 'datum waarop het toestel vertrok' },
  { key: 'dagen', help: 'aantal dagen bij de hersteller' },
];

const DEFAULTS = {
  reminderEnabled: true,
  reminderAfterDays: 14, // eerste rappel x dagen nadat het toestel vertrokken is
  repeatEveryDays: 7,
  maxReminders: 3,
  requestSubject: 'Herstelaanvraag {ref} – {merk} {type}',
  requestBody: 'Beste,\n\nGraag vragen we een herstelling aan voor onderstaand toestel:\n\n'
    + 'Onze referentie: {ref}\nMerk: {merk}\nType: {type}\nSerienummer: {serienummer}\n\nProbleem:\n{defect}\n\n'
    + 'Het toestel is gelabeld met onze referentie {ref}. Wilt u deze referentie (en uw eigen referentie) vermelden in uw communicatie?\n\nAlvast bedankt!',
  reminderSubject: 'Rappel herstelling {ref} – {merk} {type}',
  reminderBody: 'Beste,\n\nOp {verzondenop} bezorgden we u onderstaand toestel voor herstelling. Het is nu {dagen} dagen bij u.\n\n'
    + 'Onze referentie: {ref}\nUw referentie: {herstellerref}\nMerk: {merk}\nType: {type}\nSerienummer: {serienummer}\nProbleem: {defect}\n\n'
    + 'Kunt u ons laten weten hoe ver de herstelling staat en wanneer we het toestel terug mogen verwachten?\n\nAlvast bedankt!',
};

const intIn = (v, min, max, def) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def; };
const isoDay = (d) => (d instanceof Date ? FMT_BE_DATE.format(d) : (d ? FMT_BE_DATE.format(new Date(d)) : null));
const daysBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 864e5);
const fail = (status, message) => Object.assign(new Error(message), { status });
const text = (v, max = 500) => (v == null ? null : String(v).trim().slice(0, max) || null);

function render(tpl, vars) {
  return String(tpl || '').replace(/\{([a-z]+)\}/gi, (m, key) => {
    const k = key.toLowerCase();
    if (!PLACEHOLDERS.some((p) => p.key === k)) return m;
    const v = vars[k];
    return v == null || v === '' ? `[${k} invullen]` : String(v);
  });
}

/** Moet deze herstelling nu een rappel naar de hersteller krijgen? Pure functie, getest. */
function isReminderDue(r, cfg, today) {
  if (!cfg.reminderEnabled || r.status !== 'bij_hersteller' || !r.sent_at || !r.repairer_email) return false;
  const count = Number(r.reminder_count) || 0;
  if (count >= cfg.maxReminders) return false;
  if (daysBetween(isoDay(r.sent_at), today) < cfg.reminderAfterDays) return false;
  if (!r.last_reminder_at) return true;
  return daysBetween(isoDay(r.last_reminder_at), today) >= cfg.repeatEveryDays;
}

const refFor = (id, createdAt) => `HST-${String(isoDay(createdAt || new Date())).slice(0, 4)}-${String(id).padStart(4, '0')}`;

/**
 * Herstellingen: ingeven, hersteller kiezen, label, aanvraag/rappel per mail, terugkomst.
 * Elke stap komt in repair_events (met datum en wie).
 */
class RepairService {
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
      requestSubject: t('requestSubject', 200), requestBody: t('requestBody', 8000),
      reminderSubject: t('reminderSubject', 200), reminderBody: t('reminderBody', 8000),
    };
    if (!clean.requestSubject || !clean.requestBody || !clean.reminderSubject || !clean.reminderBody) throw fail(400, 'Onderwerp en tekst zijn verplicht.');
    await this.pool.query('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
      [SETTINGS_KEY, JSON.stringify(clean)]);
    return clean;
  }

  // ---------- herstellers ----------
  async listRepairers(all = false) {
    return (await this.pool.query(`SELECT * FROM repairers ${all ? '' : 'WHERE active'} ORDER BY lower(name)`)).rows;
  }

  _repairerFields(b) {
    const email = text(b.email, 200);
    if (email && !EMAIL_RE.test(email)) throw fail(400, 'Ongeldig e-mailadres van de hersteller.');
    return { name: text(b.name, 200), email: email ? email.toLowerCase() : null, phone: text(b.phone, 60), address: text(b.address, 300), contact: text(b.contact, 120), note: text(b.note, 500) };
  }

  async saveRepairer(id, b = {}) {
    const f = this._repairerFields(b);
    if (!f.name) throw fail(400, 'Naam van de hersteller ontbreekt.');
    if (!id) {
      return (await this.pool.query(
        'INSERT INTO repairers (name, email, phone, address, contact, note) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *',
        [f.name, f.email, f.phone, f.address, f.contact, f.note])).rows[0];
    }
    const r = await this.pool.query(
      `UPDATE repairers SET name=$2, email=$3, phone=$4, address=$5, contact=$6, note=$7, active=$8, updated_at=now() WHERE id=$1 RETURNING *`,
      [id, f.name, f.email, f.phone, f.address, f.contact, f.note, b.active !== false]);
    if (!r.rows.length) throw fail(404, 'Hersteller niet gevonden.');
    return r.rows[0];
  }

  // ---------- herstellingen ----------
  async _event(id, event, detail, author) {
    await this.pool.query('INSERT INTO repair_events (repair_id, event, detail, author) VALUES ($1,$2,$3,$4)', [id, event, detail || null, author || null]);
  }

  async list({ all = false, q = null } = {}) {
    const vals = []; const where = [];
    if (!all) where.push(`r.status IN ('gemeld','te_verzenden','bij_hersteller')`);
    const term = text(q, 80);
    if (term) {
      vals.push(`%${term.toLowerCase()}%`);
      where.push(`(lower(r.ref) LIKE $1 OR lower(coalesce(r.repairer_ref,'')) LIKE $1 OR lower(r.brand) LIKE $1 OR lower(coalesce(r.model,'')) LIKE $1
        OR lower(coalesce(r.serial,'')) LIKE $1 OR lower(coalesce(r.owner,'')) LIKE $1 OR lower(coalesce(r.location,'')) LIKE $1 OR lower(coalesce(r.repairer_name,'')) LIKE $1)`);
    }
    return (await this.pool.query(
      `SELECT r.*, rp.email AS repairer_email FROM repairs r LEFT JOIN repairers rp ON rp.id = r.repairer_id
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY CASE r.status WHEN 'gemeld' THEN 0 WHEN 'te_verzenden' THEN 1 WHEN 'bij_hersteller' THEN 2 ELSE 3 END, r.created_at ASC LIMIT 500`, vals)).rows;
  }

  async get(id) {
    const r = await this.pool.query('SELECT r.*, rp.email AS repairer_email, rp.phone AS repairer_phone, rp.address AS repairer_address, rp.contact AS repairer_contact FROM repairs r LEFT JOIN repairers rp ON rp.id = r.repairer_id WHERE r.id = $1', [id]);
    if (!r.rows.length) throw fail(404, 'Herstelling niet gevonden.');
    const events = (await this.pool.query('SELECT event, detail, author, at FROM repair_events WHERE repair_id = $1 ORDER BY at ASC, id ASC', [id])).rows;
    return { ...r.rows[0], events };
  }

  async _repairer(repairerId) {
    if (repairerId == null || repairerId === '') return null;
    const r = await this.pool.query('SELECT * FROM repairers WHERE id = $1', [parseInt(repairerId, 10) || 0]);
    if (!r.rows.length) throw fail(400, 'Onbekende hersteller.');
    return r.rows[0];
  }

  async create(b = {}, author) {
    const brand = text(b.brand, 120); const defect = text(b.defect, 2000);
    if (!brand) throw fail(400, 'Merk ontbreekt.');
    if (!defect) throw fail(400, 'Wat scheelt er aan het toestel?');
    const rp = await this._repairer(b.repairerId);
    const ins = await this.pool.query(
      `INSERT INTO repairs (brand, model, serial, defect, owner, note, reported_by, status, repairer_id, repairer_name, assigned_at, location)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, CASE WHEN $9::int IS NULL THEN NULL ELSE now() END, $11) RETURNING *`,
      [brand, text(b.model, 120), text(b.serial, 120), defect, text(b.owner, 200), text(b.note, 500), author || null,
        rp ? 'te_verzenden' : 'gemeld', rp ? rp.id : null, rp ? rp.name : null, text(b.location, 120)]);
    const row = ins.rows[0];
    const ref = refFor(row.id, row.created_at);
    await this.pool.query('UPDATE repairs SET ref = $2 WHERE id = $1', [row.id, ref]);
    await this._event(row.id, 'ingegeven', `${brand}${row.model ? ` ${row.model}` : ''} – ${defect}${row.location ? ` (locatie: ${row.location})` : ''}`, author);
    if (rp) await this._event(row.id, 'hersteller gekozen', rp.name, author);
    return { ...row, ref };
  }

  /** Wijzigen + statusovergangen. Elke wijziging met datum in de historiek. */
  async update(id, b = {}, author) {
    const cur = await this.get(id);
    const sets = []; const vals = [id]; const events = [];
    const set = (col, v) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
    for (const [key, col, max] of [['brand', 'brand', 120], ['model', 'model', 120], ['serial', 'serial', 120], ['defect', 'defect', 2000], ['owner', 'owner', 200], ['note', 'note', 500], ['location', 'location', 120]]) {
      if (key in b) {
        const v = text(b[key], max);
        if ((key === 'brand' || key === 'defect') && !v) throw fail(400, key === 'brand' ? 'Merk ontbreekt.' : 'Wat scheelt er aan het toestel?');
        if (v !== cur[col]) { set(col, v); if (['brand', 'model', 'serial', 'defect'].includes(key)) events.push(['gewijzigd', `${key}: ${v || '—'}`]); if (key === 'location') events.push(['locatie', v || '(gewist)']); }
      }
    }
    if ('repairerId' in b) {
      const rp = await this._repairer(b.repairerId);
      if ((rp ? rp.id : null) !== cur.repairer_id) {
        set('repairer_id', rp ? rp.id : null); set('repairer_name', rp ? rp.name : null);
        sets.push('assigned_at = now()');
        if (cur.status === 'gemeld' && rp) set('status', 'te_verzenden');
        if (cur.status === 'te_verzenden' && !rp) set('status', 'gemeld');
        events.push(['hersteller gekozen', rp ? rp.name : '(geen)']);
      }
    }
    if ('repairerRef' in b) {
      const v = text(b.repairerRef, 120);
      if (v !== cur.repairer_ref) { set('repairer_ref', v); events.push(['referentie hersteller', v || '(gewist)']); }
    }
    const day = (v, label) => {
      if (v == null || v === '') return null;
      if (!DATE_RE.test(String(v))) throw fail(400, `Ongeldige datum (${label}).`);
      return String(v);
    };
    if (b.action === 'sent') {
      if (!cur.repairer_id && !('repairerId' in b && b.repairerId)) throw fail(400, 'Kies eerst een hersteller.');
      if (!['gemeld', 'te_verzenden'].includes(cur.status)) throw fail(400, 'Deze herstelling is al vertrokken of afgesloten.');
      const d = day(b.date, 'vertrokken op');
      set('status', 'bij_hersteller');
      if (d) { set('sent_at', d); sets[sets.length - 1] = `sent_at = ($${vals.length}::date + time '12:00') AT TIME ZONE 'Europe/Brussels'`; } else sets.push('sent_at = now()');
      events.push(['vertrokken naar hersteller', d ? `op ${T.fmtDate(d)}` : null]);
    } else if (b.action === 'returned') {
      if (cur.status !== 'bij_hersteller') throw fail(400, 'Enkel een toestel dat bij de hersteller is, kan terugkomen.');
      const d = day(b.date, 'teruggekomen op');
      set('status', 'terug');
      if (d) { set('returned_at', d); sets[sets.length - 1] = `returned_at = ($${vals.length}::date + time '12:00') AT TIME ZONE 'Europe/Brussels'`; } else sets.push('returned_at = now()');
      const note = text(b.returnNote, 500); if (note) set('return_note', note);
      events.push(['teruggekomen', [d ? `op ${T.fmtDate(d)}` : null, note].filter(Boolean).join(' – ') || null]);
    } else if (b.action === 'cancel') {
      if (!OPEN_STATUS.includes(cur.status)) throw fail(400, 'Deze herstelling is al afgesloten.');
      set('status', 'geannuleerd'); sets.push('cancelled_at = now()');
      events.push(['geannuleerd', text(b.reason, 300)]);
    } else if (b.action === 'reopen') {
      if (OPEN_STATUS.includes(cur.status)) throw fail(400, 'Deze herstelling staat nog open.');
      set('status', cur.sent_at ? 'bij_hersteller' : (cur.repairer_id ? 'te_verzenden' : 'gemeld'));
      sets.push('returned_at = NULL', 'cancelled_at = NULL');
      events.push(['heropend', null]);
    } else if (b.action) throw fail(400, 'Onbekende actie.');
    if (!sets.length) return this.get(id);
    sets.push('updated_at = now()');
    await this.pool.query(`UPDATE repairs SET ${sets.join(', ')} WHERE id = $1`, vals);
    for (const [ev, detail] of events) await this._event(id, ev, detail, author); // eslint-disable-line no-await-in-loop
    return this.get(id);
  }

  /** Vaste lijst locaties (bestelwagens, magazijn, …). */
  async listLocations(all = false) {
    return (await this.pool.query(`SELECT * FROM repair_locations ${all ? '' : 'WHERE active'} ORDER BY sort_order, lower(name)`)).rows;
  }

  async saveLocation(id, b = {}) {
    const name = text(b.name, 120); const note = text(b.note, 200);
    if (!name) throw fail(400, 'Naam van de locatie ontbreekt (bv. de nummerplaat).');
    try {
      if (!id) return (await this.pool.query('INSERT INTO repair_locations (name, note, sort_order) VALUES ($1,$2,$3) RETURNING *', [name, note, intIn(b.sortOrder, 0, 9999, 0)])).rows[0];
      const old = await this.pool.query('SELECT name FROM repair_locations WHERE id = $1', [id]);
      if (!old.rows.length) throw fail(404, 'Locatie niet gevonden.');
      const r = (await this.pool.query('UPDATE repair_locations SET name=$2, note=$3, active=$4, sort_order=$5 WHERE id=$1 RETURNING *',
        [id, name, note, b.active !== false, intIn(b.sortOrder, 0, 9999, 0)])).rows[0];
      // hernoemd: openstaande herstellingen volgen mee (afgesloten houden hun historiek)
      if (old.rows[0].name !== name) {
        await this.pool.query(`UPDATE repairs SET location = $2 WHERE location = $1 AND status IN ('gemeld','te_verzenden','bij_hersteller')`, [old.rows[0].name, name]);
      }
      return r;
    } catch (err) {
      if (err.code === '23505') throw fail(400, `Locatie "${name}" bestaat al.`);
      throw err;
    }
  }

  async logPrint(id, author) { await this._event(id, 'label afgedrukt', null, author); }

  // ---------- mails naar de hersteller ----------
  _vars(r, today) {
    return {
      ref: r.ref, merk: r.brand, type: r.model || '—', serienummer: r.serial || '—', defect: r.defect,
      hersteller: r.repairer_name, herstellerref: r.repairer_ref || '—',
      verzondenop: r.sent_at ? T.fmtDate(isoDay(r.sent_at)) : null,
      dagen: r.sent_at ? String(Math.max(0, daysBetween(isoDay(r.sent_at), today))) : null,
    };
  }

  /** kind: 'request' (aanvraag) | 'reminder' (rappel). Verstuurt niets. */
  async preview(id, kind) {
    const [r, cfg] = await Promise.all([this.get(id), this.getConfig()]);
    const vars = this._vars(r, FMT_BE_DATE.format(new Date()));
    if (kind === 'request') vars.verzondenop = vars.verzondenop || T.fmtDate(FMT_BE_DATE.format(new Date()));
    const subj = kind === 'reminder' ? cfg.reminderSubject : cfg.requestSubject;
    const body = kind === 'reminder' ? cfg.reminderBody : cfg.requestBody;
    return { kind, configured: this.configured, to: r.repairer_email ? [r.repairer_email] : [], subject: render(subj, vars), body: render(body, vars), repairerName: r.repairer_name };
  }

  async _mail(r, { to, subject, body }) {
    if (!this.configured) throw fail(400, 'Mailen is nog niet ingesteld (Microsoft 365-koppeling ontbreekt).');
    const recipients = (Array.isArray(to) ? to : String(to || '').split(/[;,]/)).map((s) => String(s).trim()).filter(Boolean);
    if (!recipients.length) throw fail(400, 'Geen e-mailadres voor de hersteller.');
    if (recipients.length > 5 || recipients.some((a) => !EMAIL_RE.test(a))) throw fail(400, 'Ongeldig e-mailadres.');
    const s = String(subject || '').trim().slice(0, 200); const bd = String(body || '').trim().slice(0, 8000);
    if (!s || !bd) throw fail(400, 'Onderwerp en tekst zijn verplicht.');
    const missing = [...`${s}\n${bd}`.matchAll(/\[([a-z]+) invullen\]/g)].map((m) => m[1]);
    if (missing.length) throw fail(400, `Vul eerst in: ${[...new Set(missing)].join(', ')}.`);
    // enkel de extra kopie-adressen (niet het Teamleader-trackingadres: de hersteller is geen klant)
    const settings = await this.mailService.getSettings();
    const bcc = CustomerMailService.bccList({ copyBcc: settings.copyBcc });
    await this.mailService.mailer.send({ to: recipients, bcc, subject: s, ...(await this.mailService._compose(bd)) });
    return recipients;
  }

  /** Herstelling aanvragen per mail; zet ze meteen op "bij hersteller" (als ze nog niet vertrokken was). */
  async sendRequest(id, { to, subject, body, date }, author) {
    const r = await this.get(id);
    if (!r.repairer_id) throw fail(400, 'Kies eerst een hersteller.');
    if (!OPEN_STATUS.includes(r.status)) throw fail(400, 'Deze herstelling is afgesloten.');
    let recipients;
    try { recipients = await this._mail(r, { to, subject, body }); } catch (err) {
      await this._event(id, 'aanvraag mislukt', err.message, author); throw err;
    }
    await this._event(id, 'herstelaanvraag verstuurd', `naar ${recipients.join(', ')}`, author);
    if (r.status !== 'bij_hersteller') await this.update(id, { action: 'sent', date: date || null }, author);
    return { sent: true, to: recipients };
  }

  async sendReminder(id, { to, subject, body }, author, auto = false) {
    const r = await this.get(id);
    if (r.status !== 'bij_hersteller') throw fail(400, 'Het toestel is niet bij de hersteller.');
    let recipients;
    try { recipients = await this._mail(r, { to, subject, body }); } catch (err) {
      await this._event(id, 'rappel mislukt', err.message, auto ? 'automatisch' : author); throw err;
    }
    await this.pool.query('UPDATE repairs SET reminder_count = reminder_count + 1, last_reminder_at = now() WHERE id = $1', [id]);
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
        `SELECT r.*, rp.email AS repairer_email FROM repairs r JOIN repairers rp ON rp.id = r.repairer_id
         WHERE r.status = 'bij_hersteller' AND r.sent_at IS NOT NULL AND rp.email IS NOT NULL AND r.reminder_count < $1
         ORDER BY r.sent_at ASC LIMIT 50`, [cfg.maxReminders])).rows;
      for (const r of rows.filter((x) => isReminderDue(x, cfg, today))) {
        // eslint-disable-next-line no-await-in-loop
        const claim = await this.pool.query(
          `UPDATE repairs SET last_reminder_at = now() WHERE id = $1 AND (last_reminder_at IS NULL OR last_reminder_at < now() - interval '12 hours') RETURNING id`, [r.id]);
        if (!claim.rows.length) continue;
        try {
          const vars = this._vars(r, today);
          // eslint-disable-next-line no-await-in-loop
          await this.sendReminder(r.id, { to: [r.repairer_email], subject: render(cfg.reminderSubject, vars), body: render(cfg.reminderBody, vars) }, null, true);
          sent += 1;
        } catch (err) { errors.push(`${r.ref}: ${err.message}`); }
      }
    } finally { this.running = false; }
    if (sent || errors.length) console.log(`[herstellingen] ${sent} rappel(s) verstuurd${errors.length ? `, fouten: ${errors.join('; ')}` : ''}`);
    return { sent, errors };
  }
}

module.exports = { RepairService, isReminderDue, render, refFor, PLACEHOLDERS, DEFAULTS, STATUS };
