const T = require('./mailTemplates');
const { extractContactInfo } = require('../quotes/quoteHelpers');
const CustomerMailService = require('./customerMailService');

const EMAIL_RE = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;
const SETTINGS_KEY = 'loan_reminder';
const FMT_BE_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Brussels', year: 'numeric', month: '2-digit', day: '2-digit' });
const FMT_BE_PARTS = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Brussels', weekday: 'short', hour: '2-digit', hourCycle: 'h23' });

const PLACEHOLDERS = [
  { key: 'aanspreking', help: 'Beste Jan (voornaam), of Beste klant' },
  { key: 'klant', help: 'volledige klantnaam' },
  { key: 'item', help: 'wat werd uitgeleend' },
  { key: 'uitgeleendop', help: 'datum van uitlenen' },
  { key: 'verwachtterug', help: 'datum waarop het terug moest zijn' },
  { key: 'dagentelaat', help: 'aantal dagen te laat' },
];

const DEFAULTS = {
  enabled: true,
  firstAfterDays: 1, // eerste herinnering x dagen na "verwacht terug"
  repeatEveryDays: 7, // daarna om de x dagen
  maxReminders: 3, // nooit meer dan x automatische herinneringen per uitlening
  subject: 'Herinnering: uitgeleend materiaal – {item}',
  body: '{aanspreking},\n\nOp {uitgeleendop} hebben we u "{item}" uitgeleend. We hadden het graag terug ontvangen op {verwachtterug}, '
    + 'maar volgens onze gegevens is het nog niet teruggebracht.\n\n'
    + 'Mogen we u vragen om het zo snel mogelijk terug te bezorgen, of ons te laten weten wanneer dat past? '
    + 'Heeft u het intussen al teruggebracht, dan mag u deze mail als niet verzonden beschouwen.\n\nAlvast bedankt!',
  // bevestigingsmail bij het ingeven van een uitlening
  confirmEnabled: true,
  confirmSubject: 'Bevestiging uitlening – {item}',
  confirmBody: '{aanspreking},\n\nHierbij bevestigen we wat we u uitgeleend hebben:\n\n'
    + 'Uitgeleend: {item}\nUitgeleend op: {uitgeleendop}\nTerug te bezorgen: {verwachtterug}\n\n'
    + 'Wilt u het tegen die datum terugbrengen? Lukt dat niet, laat het ons dan gerust even weten.\n\nAlvast bedankt!',
};

const intIn = (v, min, max, def) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def; };
const isoDay = (d) => (d instanceof Date ? FMT_BE_DATE.format(d) : (d ? String(d).slice(0, 10) : null));
const daysBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 864e5);

function render(text, vars) {
  return String(text || '').replace(/\{([a-z]+)\}/gi, (m, key) => {
    const k = key.toLowerCase();
    if (!PLACEHOLDERS.some((p) => p.key === k)) return m;
    const v = vars[k];
    return v == null || v === '' ? `[${k} invullen]` : String(v);
  });
}

/** Moet deze uitlening nu (automatisch) een herinnering krijgen? Pure functie, getest. */
function isDue(loan, cfg, today) {
  if (!cfg.enabled || loan.returned_on || loan.reminders_enabled === false) return false;
  if (!loan.expected_back || !loan.customer_email) return false;
  const count = Number(loan.reminder_count) || 0;
  if (count >= cfg.maxReminders) return false;
  const late = daysBetween(isoDay(loan.expected_back), today);
  if (late < cfg.firstAfterDays) return false;
  if (!loan.last_reminder_at) return true;
  return daysBetween(isoDay(new Date(loan.last_reminder_at)), today) >= cfg.repeatEveryDays;
}

/** Enkel op werkdagen tussen 9 en 18 uur (Brussel) automatisch mailen. */
function inOfficeHours(now = new Date()) {
  const parts = Object.fromEntries(FMT_BE_PARTS.formatToParts(now).map((p) => [p.type, p.value]));
  const h = parseInt(parts.hour, 10);
  return !['Sat', 'Sun'].includes(parts.weekday) && h >= 9 && h < 18;
}

/**
 * Herinneringsmails voor uitgeleend materiaal dat niet tijdig terug is.
 * Automatisch (vanuit de syncronde) en manueel ("Herinner nu"). Elke mail wordt bewaard in loan_reminders.
 */
class LoanReminderService {
  constructor({ pool, client, mailService }) {
    this.pool = pool;
    this.client = client;
    this.mailService = mailService;
    this.running = false;
  }

  get configured() { return this.mailService.configured; }

  async getConfig() {
    const r = await this.pool.query('SELECT value FROM settings WHERE key = $1', [SETTINGS_KEY]);
    const v = (r.rows[0] && r.rows[0].value) || {};
    return {
      enabled: v.enabled === undefined ? DEFAULTS.enabled : !!v.enabled,
      firstAfterDays: intIn(v.firstAfterDays, 0, 60, DEFAULTS.firstAfterDays),
      repeatEveryDays: intIn(v.repeatEveryDays, 1, 60, DEFAULTS.repeatEveryDays),
      maxReminders: intIn(v.maxReminders, 0, 10, DEFAULTS.maxReminders),
      subject: v.subject || DEFAULTS.subject,
      body: v.body || DEFAULTS.body,
      confirmEnabled: v.confirmEnabled === undefined ? DEFAULTS.confirmEnabled : !!v.confirmEnabled,
      confirmSubject: v.confirmSubject || DEFAULTS.confirmSubject,
      confirmBody: v.confirmBody || DEFAULTS.confirmBody,
    };
  }

  async saveConfig(b = {}) {
    const cur = await this.getConfig();
    const subject = b.subject === undefined ? cur.subject : String(b.subject || '').trim().slice(0, 200);
    const body = b.body === undefined ? cur.body : String(b.body || '').trim().slice(0, 8000);
    const confirmSubject = b.confirmSubject === undefined ? cur.confirmSubject : String(b.confirmSubject || '').trim().slice(0, 200);
    const confirmBody = b.confirmBody === undefined ? cur.confirmBody : String(b.confirmBody || '').trim().slice(0, 8000);
    if (!subject || !body || !confirmSubject || !confirmBody) throw Object.assign(new Error('Onderwerp en tekst zijn verplicht.'), { status: 400 });
    const clean = {
      enabled: b.enabled === undefined ? cur.enabled : !!b.enabled,
      firstAfterDays: intIn(b.firstAfterDays, 0, 60, cur.firstAfterDays),
      repeatEveryDays: intIn(b.repeatEveryDays, 1, 60, cur.repeatEveryDays),
      maxReminders: intIn(b.maxReminders, 0, 10, cur.maxReminders),
      subject, body,
      confirmEnabled: b.confirmEnabled === undefined ? cur.confirmEnabled : !!b.confirmEnabled,
      confirmSubject, confirmBody,
    };
    await this.pool.query(
      'INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
      [SETTINGS_KEY, JSON.stringify(clean)]);
    return clean;
  }

  async _loan(id) {
    const r = await this.pool.query('SELECT * FROM loans WHERE id = $1', [id]);
    if (!r.rows.length) throw Object.assign(new Error('Uitlening niet gevonden.'), { status: 404 });
    return r.rows[0];
  }

  /**
   * Geen e-mailadres bij de uitlening (bv. ingegeven vóór de mailfunctie bestond, of klant later
   * aangevuld in Teamleader)? Dan opzoeken in Teamleader (contacts.info / companies.info) en bewaren.
   * Hoogstens één keer per dag per uitlening opnieuw proberen.
   */
  async _ensureEmail(loan, { force = false } = {}) {
    if (loan.customer_email || !loan.customer_id || !this.client || !['contact', 'company'].includes(loan.customer_type)) return loan;
    if (!force && loan.email_checked_at && Date.now() - new Date(loan.email_checked_at).getTime() < 24 * 3600 * 1000) return loan;
    let found = null;
    try {
      const c = (await this.client.call(loan.customer_type === 'company' ? 'companies.info' : 'contacts.info', { id: loan.customer_id })).data;
      const info = extractContactInfo(c) || { emails: [] };
      found = (info.emails || []).map((e) => String(e).trim().toLowerCase()).find((e) => EMAIL_RE.test(e)) || null;
    } catch (e) {
      console.warn(`[uitleningen] e-mail opzoeken voor #${loan.id} mislukt:`, e.message);
      return loan;
    }
    await this.pool.query('UPDATE loans SET customer_email = COALESCE(customer_email, $2), email_checked_at = now() WHERE id = $1', [loan.id, found]);
    if (found) console.log(`[uitleningen] e-mailadres voor #${loan.id} aangevuld uit Teamleader`);
    return { ...loan, customer_email: loan.customer_email || found, email_checked_at: new Date() };
  }

  /** Open uitleningen zonder e-mailadres aanvullen (enkele per keer: Teamleader-client is gethrottled). */
  async fillMissingEmails(limit = 5) {
    const rows = (await this.pool.query(
      `SELECT * FROM loans WHERE returned_on IS NULL AND customer_email IS NULL AND customer_id IS NOT NULL
         AND (email_checked_at IS NULL OR email_checked_at < now() - interval '1 day') ORDER BY loaned_on DESC LIMIT $1`, [limit])).rows;
    let filled = 0;
    for (const l of rows) {
      // eslint-disable-next-line no-await-in-loop
      const r = await this._ensureEmail(l);
      if (r.customer_email) filled += 1;
    }
    return { checked: rows.length, filled };
  }

  /** Aanspreking: voornaam uit Teamleader als de klant daar gekend is, anders "Beste klant". */
  async _salutation(loan) {
    if (loan.customer_type === 'contact' && loan.customer_id && this.client) {
      try {
        const c = (await this.client.call('contacts.info', { id: loan.customer_id })).data;
        if (c) return T.salutationFor(c).aanspreking;
      } catch (e) { /* Teamleader onbereikbaar: algemene aanspreking */ }
    }
    return 'Beste klant';
  }

  async _compose(loan, cfg, today, kind = 'reminder') {
    const vars = {
      aanspreking: await this._salutation(loan),
      klant: loan.customer_name,
      item: loan.item,
      uitgeleendop: T.fmtDate(isoDay(loan.loaned_on)),
      verwachtterug: T.fmtDate(isoDay(loan.expected_back)) || (kind === 'confirm' ? 'nog af te spreken' : null),
      dagentelaat: loan.expected_back ? String(Math.max(0, daysBetween(isoDay(loan.expected_back), today))) : null,
    };
    if (kind === 'confirm') return { subject: render(cfg.confirmSubject, vars), body: render(cfg.confirmBody, vars) };
    return { subject: render(cfg.subject, vars), body: render(cfg.body, vars) };
  }

  /** Voorstel voor de popup "Herinner nu". Verstuurt niets. */
  async preview(id) {
    const [raw, cfg] = await Promise.all([this._loan(id), this.getConfig()]);
    const loan = await this._ensureEmail(raw, { force: true });
    const { subject, body } = await this._compose(loan, cfg, FMT_BE_DATE.format(new Date()));
    return { configured: this.configured, to: loan.customer_email ? [loan.customer_email] : [], subject, body, reminderCount: Number(loan.reminder_count) || 0, lastReminderAt: loan.last_reminder_at };
  }

  async _send(loan, { to, subject, body, auto, author, kind = 'reminder' }) {
    const recipients = (Array.isArray(to) ? to : String(to || '').split(/[;,]/)).map((s) => String(s).trim()).filter(Boolean);
    if (!recipients.length) throw Object.assign(new Error('Geen e-mailadres voor de klant.'), { status: 400 });
    if (recipients.length > 5 || recipients.some((a) => !EMAIL_RE.test(a))) throw Object.assign(new Error('Ongeldig e-mailadres.'), { status: 400 });
    const s = String(subject || '').trim().slice(0, 200);
    const b = String(body || '').trim().slice(0, 8000);
    if (!s || !b) throw Object.assign(new Error('Onderwerp en tekst zijn verplicht.'), { status: 400 });
    const missing = [...`${s}\n${b}`.matchAll(/\[([a-z]+) invullen\]/g)].map((m) => m[1]);
    if (missing.length) throw Object.assign(new Error(`Vul eerst in: ${[...new Set(missing)].join(', ')}.`), { status: 400 });
    const log = (status, error) => this.pool.query(
      `INSERT INTO loan_reminders (loan_id, to_email, subject, body, status, error, auto, author, kind)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [loan.id, recipients.join(', '), s, b, status, error, !!auto, author || null, kind]);
    const bcc = CustomerMailService.bccList(await this.mailService.getSettings());
    try {
      await this.mailService.mailer.send({ to: recipients, bcc, subject: s, ...(await this.mailService._compose(b)) });
    } catch (err) {
      await log('failed', String(err.message).slice(0, 500));
      throw err;
    }
    await log('sent', null);
    if (kind === 'reminder') await this.pool.query('UPDATE loans SET reminder_count = reminder_count + 1, last_reminder_at = now() WHERE id = $1', [loan.id]);
    return { sent: true, to: recipients };
  }

  /** Manueel versturen vanuit de cockpit (tekst zoals in de popup goedgekeurd). */
  async sendNow(id, { to, subject, body, author }) {
    const loan = await this._loan(id);
    if (loan.returned_on) throw Object.assign(new Error('Deze uitlening is al teruggebracht.'), { status: 400 });
    return this._send(loan, { to, subject, body, auto: false, author });
  }

  /** Bevestigingsmail bij een nieuwe uitlening (of opnieuw versturen). Geen e-mail of uitgeschakeld -> niets. */
  async sendConfirmation(loanOrId, { author, force = false } = {}) {
    const loan = await this._ensureEmail(typeof loanOrId === 'object' ? loanOrId : await this._loan(loanOrId), { force: true });
    const cfg = await this.getConfig();
    if (!force && !cfg.confirmEnabled) return { sent: false, reason: 'uitgeschakeld' };
    if (!loan.customer_email) return { sent: false, reason: 'geen e-mailadres' };
    if (!this.configured) throw Object.assign(new Error('Mailen is nog niet ingesteld (Microsoft 365-koppeling ontbreekt).'), { status: 400 });
    const { subject, body } = await this._compose(loan, cfg, FMT_BE_DATE.format(new Date()), 'confirm');
    return this._send(loan, { to: [loan.customer_email], subject, body, auto: false, author, kind: 'confirm' });
  }

  /** Automatische ronde: alle uitleningen die een herinnering moeten krijgen. */
  async runDue({ now = new Date(), force = false } = {}) {
    if (this.running || !this.configured) return { sent: 0, skipped: true };
    if (!force && !inOfficeHours(now)) return { sent: 0, skipped: true };
    this.running = true;
    let sent = 0; const errors = [];
    try {
      const cfg = await this.getConfig();
      if (!cfg.enabled || cfg.maxReminders === 0) return { sent: 0 };
      try { await this.fillMissingEmails(5); } catch (e) { errors.push(`e-mail aanvullen: ${e.message}`); }
      const today = FMT_BE_DATE.format(now);
      const rows = (await this.pool.query(
        `SELECT * FROM loans WHERE returned_on IS NULL AND expected_back IS NOT NULL AND reminders_enabled
           AND customer_email IS NOT NULL AND reminder_count < $1 ORDER BY expected_back ASC LIMIT 50`, [cfg.maxReminders])).rows;
      for (const loan of rows.filter((l) => isDue(l, cfg, today))) {
        // claim: voorkomt een dubbele mail als twee rondes tegelijk lopen; bij een fout pas na de herhaalperiode opnieuw
        // eslint-disable-next-line no-await-in-loop
        const claim = await this.pool.query(
          `UPDATE loans SET last_reminder_at = now() WHERE id = $1 AND (last_reminder_at IS NULL OR last_reminder_at < now() - interval '12 hours') RETURNING id`,
          [loan.id]);
        if (!claim.rows.length) continue;
        try {
          // eslint-disable-next-line no-await-in-loop
          const { subject, body } = await this._compose(loan, cfg, today);
          // eslint-disable-next-line no-await-in-loop
          await this._send(loan, { to: [loan.customer_email], subject, body, auto: true, author: 'automatisch' });
          sent += 1;
        } catch (err) { errors.push(`#${loan.id}: ${err.message}`); }
      }
    } finally { this.running = false; }
    if (sent || errors.length) console.log(`[uitleningen] ${sent} herinnering(en) verstuurd${errors.length ? `, fouten: ${errors.join('; ')}` : ''}`);
    return { sent, errors };
  }

  async listForLoan(id) {
    return (await this.pool.query(
      'SELECT to_email, subject, status, error, auto, author, kind, sent_at FROM loan_reminders WHERE loan_id = $1 ORDER BY sent_at DESC LIMIT 20', [id])).rows;
  }
}

module.exports = { LoanReminderService, isDue, inOfficeHours, render, PLACEHOLDERS, DEFAULTS };
