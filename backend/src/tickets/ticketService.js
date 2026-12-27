/**
 * Tickets (vervangt de tickets in Teamleader): klantvragen via service@/support@ (gedeelde mailbox).
 *
 *  - Nieuwe mail zonder ticketnummer -> nieuw ticket T-JJJJ-NNNN + ontvangstmail aan de klant met het nummer.
 *  - Doorgestuurd door een collega (FW:/Doorst:) -> ticket op naam van de oorspronkelijke afzender, die ook de
 *    ontvangstmail krijgt. Niet te bepalen (of leverancier/automatisch) -> "Klant nog koppelen", geen mail.
 *  - Mail met [T-JJJJ-NNNN] in het onderwerp -> bij dat ticket. Antwoord van de klant heropent een gesloten ticket
 *    en haalt het uit "wacht op klant". Antwoord van een leverancier/groothandel -> die partij wacht niet meer.
 *  - Een supervisor wijst toe; de behandelaar krijgt een mail (en bij elk nieuw antwoord van klant of partij).
 *  - Vanuit het ticket: mail naar de klant (eventueel als vraag: na 3 d rappel, na 7 d sluiten met uitleg),
 *    mail naar leverancier/groothandel (wacht op update: automatisch rappel om de 3 d, max. 3 keer), interne notities.
 *  - Interventies kunnen vanuit het ticket aangemaakt en ingepland worden (interventions.ticket_id).
 *  - Dubbele tickets (klant mailde opnieuw zonder ticketnummer) kunnen samengevoegd worden: berichten,
 *    partijen en interventies verhuizen; mails met het oude nummer komen daarna bij het overblijvende ticket.
 * Alle mails vertrekken vanaf de ticketmailbox, met het ticketnummer in het onderwerp, zodat antwoorden terugkomen.
 */
const GraphMailer = require('../mail/graphMailer');
const CustomerMailService = require('../mail/customerMailService');
const { MailboxWatcher, cleanText, isAutomatic } = require('../mail/mailboxWatcher');
const T = require('../mail/mailTemplates');
const Sig = require('../mail/mailSignature');

const SETTINGS_KEY = 'ticket_settings';
const EMAIL_RE = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;
const NUMBER_RE = /\[?#?\s*(T-\d{4}-\d{3,6})\s*\]?/i;
const REPLY_PREFIX = /^\s*((re|antw|aw|sv|réf|ref|fw|fwd|tr|wg|doorst)\s*:\s*)+/i;
const FREEMAIL = /^(gmail|googlemail|hotmail|outlook|live|msn|yahoo|icloud|me|telenet|skynet|proximus|scarlet|gmx|web|orange)\./i;
const STATUSES = ['open', 'wacht_klant', 'wacht_partij', 'gesloten'];
const FMT_HOUR = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Brussels', weekday: 'short', hour: '2-digit', hourCycle: 'h23' });
const fail = (status, message) => Object.assign(new Error(message), { status });
const norm = (a) => String(a || '').trim().toLowerCase();
const num = (v, min, max, def) => { const n = Number(v); return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : def; };

const DEFAULTS = {
  mailbox: '',
  autoReply: true,
  notifyAssignee: true,
  customerReminderDays: 3,
  customerCloseDays: 7,
  partyReminderDays: 3,
  partyMaxReminders: 3,
  templates: {
    ontvangst: {
      subject: '[{nummer}] {onderwerp}',
      body: '{aanspreking},\n\nBedankt voor je bericht. We hebben je vraag goed ontvangen onder ticketnummer **{nummer}**.\n\n'
        + 'Onderwerp: **{onderwerp}**\n\n'
        + 'We bekijken ze zo snel mogelijk en houden je op de hoogte. Wil je nog iets toevoegen? Antwoord dan gewoon op deze mail (laat het ticketnummer in het onderwerp staan).',
    },
    rappelKlant: {
      subject: '[{nummer}] Herinnering: we wachten nog op je antwoord',
      body: '{aanspreking},\n\nEnkele dagen geleden stelden we je een vraag over ticket **{nummer}** ({onderwerp}):\n\n"{vraag}"\n\n'
        + 'Zonder je antwoord kunnen we niet verder. Antwoord gerust op deze mail. Horen we binnen {dagen} dagen niets, dan sluiten we het ticket.',
    },
    sluitingKlant: {
      subject: '[{nummer}] Je ticket werd gesloten',
      body: '{aanspreking},\n\nWe sloten ticket **{nummer}** ({onderwerp}) omdat we geen antwoord kregen op onze vraag:\n\n"{vraag}"\n\n'
        + 'Is je vraag toch nog niet opgelost? Antwoord dan gewoon op deze mail: het ticket gaat dan automatisch terug open.',
    },
    doorgestuurd: {
      subject: '[{nummer}] Update over je vraag',
      body: '{aanspreking},\n\nEven een update over je ticket **{nummer}** ({onderwerp}): we hebben je vraag doorgegeven aan {partij}. '
        + 'Zodra we van hen antwoord krijgen, laten we je iets weten.\n\nHeb je intussen nog een vraag? Antwoord gewoon op deze mail.',
    },
    inBehandeling: {
      subject: '[{nummer}] We zijn ermee bezig',
      body: '{aanspreking},\n\nEven een update over je ticket **{nummer}** ({onderwerp}): we zijn ermee bezig. '
        + 'Zodra we meer weten, laten we je iets weten.\n\nWil je intussen nog iets toevoegen? Antwoord dan gewoon op deze mail.',
    },
    nietBereikt: {
      subject: '[{nummer}] We probeerden je te bereiken',
      body: '{aanspreking},\n\nWe probeerden je telefonisch te bereiken over je ticket **{nummer}** ({onderwerp}), maar dat lukte niet.\n\n'
        + 'Wanneer kunnen we je best terugbellen? Antwoord gewoon op deze mail, of bel ons op 055 49 58 65.',
    },
    opgelost: {
      subject: '[{nummer}] Opgelost: {onderwerp}',
      body: '{aanspreking},\n\nWe hebben de werking opgevolgd en het probleem is opgelost. We sluiten daarom je ticket **{nummer}** ({onderwerp}).\n\n'
        + 'Merk je toch nog iets? Antwoord dan gewoon op deze mail: het ticket gaat dan automatisch terug open.',
    },
    rappelPartij: {
      subject: '[{nummer}] Herinnering: graag een update',
      body: 'Beste,\n\nOp {datum} vroegen we jullie een update over het volgende (ons ticket **{nummer}**, klant {klant}):\n\n"{vraag}"\n\n'
        + 'We hebben nog geen antwoord ontvangen. Kunnen jullie ons laten weten hoe het ervoor staat? Antwoord gerust op deze mail.',
    },
  },
};
/** De vroegere standaard-ontvangstmail (vermeldde het onderwerp niet). */
const OLD_ACK_BODY = /^\{aanspreking\},\n\nBedankt voor je bericht\. We hebben je vraag goed ontvangen onder ticketnummer \*\*\{nummer\}\*\*\.\n\nWe bekijken ze zo snel mogelijk en houden je op de hoogte\. Wil je nog iets toevoegen\? Antwoord dan gewoon op deze mail \(laat het ticketnummer in het onderwerp staan\)\.\s*$/;
const PLACEHOLDERS = {
  ontvangst: ['aanspreking', 'nummer', 'onderwerp'],
  rappelKlant: ['aanspreking', 'nummer', 'onderwerp', 'vraag', 'dagen'],
  sluitingKlant: ['aanspreking', 'nummer', 'onderwerp', 'vraag'],
  doorgestuurd: ['aanspreking', 'nummer', 'onderwerp', 'partij'],
  inBehandeling: ['aanspreking', 'nummer', 'onderwerp'],
  nietBereikt: ['aanspreking', 'nummer', 'onderwerp'],
  opgelost: ['aanspreking', 'nummer', 'onderwerp'],
  rappelPartij: ['nummer', 'onderwerp', 'klant', 'vraag', 'datum'],
};

/** Standaardmails die je in het ticket zelf kan kiezen (tekst uit Instellingen -> Tickets). */
const QUICK_MAILS = [
  { key: 'ontvangst', label: 'Ticket aangemaakt (ontvangstmail)' },
  { key: 'inBehandeling', label: 'We zijn ermee bezig' },
  { key: 'nietBereikt', label: 'We konden je telefonisch niet bereiken' },
  { key: 'opgelost', label: 'Probleem opgelost, ticket gesloten', close: true },
];
/** Standaardmails ingevuld voor één ticket (pure functie, getest). */
function quickMailsFor(t, templates, aanspreking) {
  const vars = { aanspreking, nummer: t.number, onderwerp: t.subject };
  return QUICK_MAILS.map((q) => ({ key: q.key, label: q.label, close: !!q.close, subject: render(templates[q.key].subject, vars), body: render(templates[q.key].body, vars) }));
}

/** Ticketnummer uit een onderwerp (pure functie, getest). */
function numberFromSubject(subject) {
  const m = NUMBER_RE.exec(String(subject || ''));
  return m ? m[1].toUpperCase() : null;
}
/** Onderwerp zonder RE:/Antw: en zonder ticketnummer (pure functie, getest). */
/** Ticketnummer in de tekst (bv. bevestigingsmail van een webformulier bij een leverancier). */
function numberFromText(text) {
  const m = /\b(T-\d{4}-\d{3,6})\b/i.exec(String(text || '').slice(0, 20000));
  return m ? m[1].toUpperCase() : null;
}
const FORWARD_PREFIX = /^\s*((re|antw|aw)\s*:\s*)*(fw|fwd|tr|wg|doorst)\s*:/i;
/** Door een collega doorgestuurd (afzender op het eigen domein, onderwerp begint met FW:/Doorst:)? */
function isInternalForward(fromEmail, subject, ownDomain) {
  return !!ownDomain && String(fromEmail || '').toLowerCase().endsWith(`@${ownDomain}`) && FORWARD_PREFIX.test(String(subject || ''));
}

const FWD_FROM = /^[\s>*_]*(?:van|from|de|von)\s*:[\s*_]*(.*)$/i;
const FWD_OTHER = /^[\s>*_]*(?:verzonden|datum|aan|onderwerp|sent|date|to|subject|envoyé|à|objet|gesendet|an|betreff)\s*:/i;
const ADDRESS_RE = /[^\s@<>,;:"'()[\]]+@[^\s@<>,;:"'()[\]]+\.[a-z]{2,}/i;
/**
 * Oorspronkelijke afzender van een doorgestuurde mail (pure functie, getest): { email, name } of null.
 * Bovenste kop "Van: …" telt; koppen van eigen collega's worden overgeslagen (mail die intern al doorging).
 * Staat er een kop zonder e-mailadres, dan stoppen we: niet gokken op een oudere mail in de draad.
 */
function originalSender(text, ownDomain) {
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const m = FWD_FROM.exec(lines[i]);
    // een echte mailkop heeft vlak eronder ook Verzonden/Aan/Onderwerp
    if (!m || !lines.slice(i + 1, i + 7).some((l) => FWD_OTHER.test(l))) continue;
    // lang adres kan op de volgende regel staan
    const next = lines[i + 1] && !FWD_OTHER.test(lines[i + 1]) ? ` ${lines[i + 1]}` : '';
    const line = ADDRESS_RE.test(m[1]) ? m[1] : m[1] + next;
    const a = ADDRESS_RE.exec(line);
    if (!a) return null;
    const email = norm(a[0]);
    if (ownDomain && email.endsWith(`@${ownDomain}`)) continue;
    const name = line.slice(0, a.index).replace(/mailto:/gi, '').replace(/[<>[\]("*]/g, ' ').replace(/\s+/g, ' ').trim().replace(/^'|'$/g, '');
    return { email, name: name || null };
  }
  return null;
}
/** Volledige tekst van een doorgestuurde mail: de draad niet afknippen, want daar staat de vraag van de klant. */
function forwardText(text) {
  const t = String(text || '').replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim();
  return t.length > 8000 ? `${t.slice(0, 8000)}…` : t;
}

function cleanSubject(subject) {
  return String(subject || '').replace(NUMBER_RE, ' ').replace(REPLY_PREFIX, '').replace(/\s+/g, ' ').trim() || '(geen onderwerp)';
}
function render(text, vars) {
  return String(text || '').replace(/\{([a-z]+)\}/gi, (m, k) => (Object.prototype.hasOwnProperty.call(vars, k.toLowerCase()) ? String(vars[k.toLowerCase()] == null ? '' : vars[k.toLowerCase()]) : m));
}
/** Werkdag tussen 8 en 18 u (Brussel) — rappels enkel dan. */
function inOfficeHours(now = new Date()) {
  const p = Object.fromEntries(FMT_HOUR.formatToParts(now).map((x) => [x.type, x.value]));
  const h = parseInt(p.hour, 10);
  return !['Sat', 'Sun'].includes(p.weekday) && h >= 8 && h < 18;
}
const daysSince = (d, now = Date.now()) => (d ? (now - new Date(d).getTime()) / 864e5 : 0);

/**
 * Wat moet er gebeuren met een ticket dat op de klant wacht? (pure functie, getest)
 * -> 'remind' | 'close' | null
 */
function customerWaitAction(t, s, now = Date.now()) {
  if (t.status !== 'wacht_klant' || !t.waiting_since) return null;
  const d = daysSince(t.waiting_since, now);
  if (d >= s.customerCloseDays) return 'close';
  if (d >= s.customerReminderDays && !t.customer_reminded_at && s.customerReminderDays < s.customerCloseDays) return 'remind';
  return null;
}
/** Wat met een partij die op antwoord laat wachten? -> 'remind' | 'giveup' | null (pure functie, getest) */
function partyWaitAction(p, s, now = Date.now()) {
  if (!p.waiting || p.gave_up_at) return null;
  const last = p.last_reminder_at || p.waiting_since;
  if (daysSince(last, now) < s.partyReminderDays) return null;
  return p.reminder_count >= s.partyMaxReminders ? 'giveup' : 'remind';
}

class TicketService {
  constructor({ pool, client, mailService, mailConfig, defaultMailbox = 'tickets@ecofinity.eu', fetchImpl }) {
    this.pool = pool;
    this.client = client;
    this.mailService = mailService; // voor de handtekening (_compose) en bcc-instellingen
    this.mailConfig = mailConfig || {};
    this.defaultMailbox = defaultMailbox;
    this.fetchImpl = fetchImpl;
    this._mb = null;
    this.running = false;
    this.lastRun = null;
    this.interventions = null; // gezet in server.js
  }

  // ---------- instellingen ----------
  async getSettings() {
    const r = await this.pool.query('SELECT value FROM settings WHERE key = $1', [SETTINGS_KEY]).catch(() => ({ rows: [] }));
    const v = (r.rows[0] && r.rows[0].value) || {};
    const templates = {};
    for (const k of Object.keys(DEFAULTS.templates)) {
      templates[k] = { ...DEFAULTS.templates[k], ...((v.templates || {})[k] || {}) };
      // opgeslagen kopie van de vroegere standaardtekst (zonder onderwerp) -> nieuwe standaardtekst
      if (k === 'ontvangst' && OLD_ACK_BODY.test(String(templates[k].body || ''))) templates[k].body = DEFAULTS.templates.ontvangst.body;
      templates[k].body = String(templates[k].body).replace(/\n+(Met vriendelijke groeten,?\n)?Het Ecofinity[ -][Tt]eam\s*$/, '');
    }
    return {
      mailbox: norm(v.mailbox) || this.defaultMailbox,
      autoReply: v.autoReply === undefined ? DEFAULTS.autoReply : !!v.autoReply,
      notifyAssignee: v.notifyAssignee === undefined ? DEFAULTS.notifyAssignee : !!v.notifyAssignee,
      customerReminderDays: num(v.customerReminderDays, 1, 60, DEFAULTS.customerReminderDays),
      customerCloseDays: num(v.customerCloseDays, 1, 90, DEFAULTS.customerCloseDays),
      partyReminderDays: num(v.partyReminderDays, 1, 30, DEFAULTS.partyReminderDays),
      partyMaxReminders: num(v.partyMaxReminders, 0, 10, DEFAULTS.partyMaxReminders),
      templates,
    };
  }

  async saveSettings(b = {}) {
    const cur = await this.getSettings();
    const mailbox = b.mailbox === undefined ? cur.mailbox : norm(b.mailbox);
    if (mailbox && !EMAIL_RE.test(mailbox)) throw fail(400, 'Ongeldig adres van de ticketmailbox.');
    const templates = { ...cur.templates };
    for (const k of Object.keys(DEFAULTS.templates)) {
      const t = b.templates && b.templates[k];
      if (!t) continue;
      const subject = String(t.subject || '').trim().slice(0, 200); const body = String(t.body || '').trim().slice(0, 6000);
      if (!subject || !body) throw fail(400, 'Onderwerp en tekst zijn verplicht.');
      templates[k] = { subject, body };
    }
    const next = {
      mailbox,
      autoReply: b.autoReply === undefined ? cur.autoReply : !!b.autoReply,
      notifyAssignee: b.notifyAssignee === undefined ? cur.notifyAssignee : !!b.notifyAssignee,
      customerReminderDays: num(b.customerReminderDays, 1, 60, cur.customerReminderDays),
      customerCloseDays: num(b.customerCloseDays, 1, 90, cur.customerCloseDays),
      partyReminderDays: num(b.partyReminderDays, 1, 30, cur.partyReminderDays),
      partyMaxReminders: num(b.partyMaxReminders, 0, 10, cur.partyMaxReminders),
      templates,
    };
    await this.pool.query('INSERT INTO settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [SETTINGS_KEY, JSON.stringify(next)]);
    this._mb = null;
    return next;
  }

  async settingsView() {
    const s = await this.getSettings();
    return { settings: s, defaults: DEFAULTS.templates, placeholders: PLACEHOLDERS, configured: this.mailConfigured, lastRun: this.lastRun };
  }

  get mailConfigured() { return !!(this.mailConfig.tenantId && this.mailConfig.clientId && this.mailConfig.clientSecret); }

  /** Mailer + lezer voor de ticketmailbox (opnieuw gemaakt als het adres wijzigt). */
  async _mailbox() {
    const s = await this.getSettings();
    if (!this._mb || this._mb.address !== s.mailbox) {
      const mailer = new GraphMailer({ ...this.mailConfig, from: s.mailbox, fetchImpl: this.fetchImpl });
      const watcher = new MailboxWatcher({ mailer, mailbox: s.mailbox, pool: this.pool, fetchImpl: this.fetchImpl });
      watcher.statePrefix = 'tickets';
      this._mb = { address: s.mailbox, mailer, watcher };
    }
    return this._mb;
  }

  // ---------- gegevens ----------
  async _nextNumber(now = new Date()) {
    const year = Number(new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Brussels', year: 'numeric' }).format(now));
    const r = await this.pool.query(
      `INSERT INTO ticket_counters (year, n) VALUES ($1, 1) ON CONFLICT (year) DO UPDATE SET n = ticket_counters.n + 1 RETURNING n`, [year]);
    return `T-${year}-${String(r.rows[0].n).padStart(4, '0')}`;
  }

  async _ticket(id) {
    const n = parseInt(id, 10);
    if (!(n > 0)) throw fail(400, 'Ongeldig ticket.');
    const r = await this.pool.query('SELECT * FROM tickets WHERE id = $1', [n]);
    if (!r.rows.length) throw fail(404, 'Ticket niet gevonden.');
    return r.rows[0];
  }

  async list({ filter = 'open', q = '', userId = null } = {}) {
    const where = []; const vals = [];
    const add = (sql, v) => { vals.push(v); where.push(sql.split('$$').join(`$${vals.length}`)); };
    if (filter === 'gesloten') where.push(`t.status = 'gesloten'`);
    else if (filter === 'alle') { /* niets */ } else where.push(`t.status <> 'gesloten'`);
    if (filter === 'mijn' && userId) add('t.assignee_id = $$', Number(userId));
    if (filter === 'niet_toegewezen') where.push('t.assignee_id IS NULL');
    if (filter === 'wacht_klant') where.push(`t.status = 'wacht_klant'`);
    if (filter === 'wacht_partij') where.push(`EXISTS (SELECT 1 FROM ticket_parties p WHERE p.ticket_id = t.id AND p.waiting)`);
    if (filter === 'ongelezen') where.push('t.unread');
    if (q && String(q).trim()) add(`(t.number ILIKE $$ OR t.subject ILIKE $$ OR t.customer_name ILIKE $$ OR t.customer_email ILIKE $$)`, `%${String(q).trim().slice(0, 80)}%`);
    const r = await this.pool.query(
      `SELECT t.*,
         (SELECT json_agg(json_build_object('id', p.id, 'name', p.name, 'waiting', p.waiting, 'since', p.waiting_since, 'reminders', p.reminder_count, 'gaveUp', p.gave_up_at IS NOT NULL) ORDER BY p.id)
            FROM ticket_parties p WHERE p.ticket_id = t.id) AS parties,
         (SELECT count(*)::int FROM ticket_messages m WHERE m.ticket_id = t.id AND m.kind IN ('mail_in','mail_out')) AS mail_count,
         (SELECT count(*)::int FROM interventions i WHERE i.ticket_id = t.id) AS intervention_count
       FROM tickets t ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY CASE WHEN t.status = 'gesloten' THEN 1 ELSE 0 END, t.priority = 'dringend' DESC, COALESCE(t.last_in_at, t.created_at) DESC LIMIT 400`, vals);
    return r.rows;
  }

  async stats(userId) {
    const r = await this.pool.query(
      `SELECT count(*) FILTER (WHERE status <> 'gesloten')::int AS open,
              count(*) FILTER (WHERE status <> 'gesloten' AND assignee_id IS NULL)::int AS unassigned,
              count(*) FILTER (WHERE status <> 'gesloten' AND unread)::int AS unread,
              count(*) FILTER (WHERE status <> 'gesloten' AND assignee_id = $1)::int AS mine,
              count(*) FILTER (WHERE status <> 'gesloten' AND assignee_id = $1 AND unread)::int AS mine_unread
         FROM tickets`, [userId ? Number(userId) : null]);
    const g = await this.pool.query(`SELECT count(DISTINCT ticket_id)::int AS n FROM ticket_parties p JOIN tickets t ON t.id = p.ticket_id WHERE p.gave_up_at IS NOT NULL AND p.waiting AND t.status <> 'gesloten'`);
    return { ...r.rows[0], partiesNoAnswer: g.rows[0].n };
  }

  async detail(id, { markRead = true } = {}) {
    const t = await this._ticket(id);
    if (markRead && t.unread) await this.pool.query('UPDATE tickets SET unread = FALSE WHERE id = $1', [t.id]);
    const [messages, parties, ivs, looseOrders] = await Promise.all([
      this.pool.query('SELECT * FROM ticket_messages WHERE ticket_id = $1 ORDER BY created_at, id', [t.id]),
      this.pool.query('SELECT * FROM ticket_parties WHERE ticket_id = $1 ORDER BY id', [t.id]),
      this.pool.query(`SELECT id, description, status, urgency, planned_date, planned_start, assigned_names, billing, workorder IS NOT NULL AS has_workorder FROM interventions WHERE ticket_id = $1 ORDER BY id`, [t.id]).catch(() => ({ rows: [] })),
      this.pool.query(`SELECT o.id, o.number, o.title, o.status, COALESCE((SELECT sum(l.quantity * COALESCE(l.unit_price, 0)) FROM loose_order_lines l WHERE l.order_id = o.id), 0) AS total
        FROM loose_orders o WHERE o.ticket_id = $1 ORDER BY o.id`, [t.id]).catch(() => ({ rows: [] })),
    ]);
    const s = await this.getSettings();
    const deadlines = t.status === 'wacht_klant' && t.waiting_since ? {
      remindAt: t.customer_reminded_at ? null : new Date(new Date(t.waiting_since).getTime() + s.customerReminderDays * 864e5).toISOString(),
      closeAt: new Date(new Date(t.waiting_since).getTime() + s.customerCloseDays * 864e5).toISOString(),
    } : null;
    const salutation = t.customer_email ? await this._salutation(t) : 'Beste klant';
    const [duplicates, mergedFrom, mergedInto] = await Promise.all([
      this._duplicates(t),
      this.pool.query('SELECT id, number, subject, created_at, merged_at, merged_by FROM tickets WHERE merged_into_id = $1 ORDER BY id', [t.id]).then((r) => r.rows).catch(() => []),
      t.merged_into_id ? this.pool.query('SELECT id, number, subject FROM tickets WHERE id = $1', [t.merged_into_id]).then((r) => r.rows[0] || null).catch(() => null) : null,
    ]);
    const regie = this.ticketBilling ? await this.ticketBilling.projects(t.id).catch((e) => { console.warn('[tickets] regieprojecten:', e.message); return null; }) : null;
    return { ...t, regie, salutation, quickMails: t.customer_email ? quickMailsFor(t, s.templates, salutation) : [], duplicates, mergedFrom, mergedInto, messages: messages.rows, parties: parties.rows.map((p) => ({ ...p, nextReminderAt: p.waiting && !p.gave_up_at ? new Date(new Date(p.last_reminder_at || p.waiting_since).getTime() + s.partyReminderDays * 864e5).toISOString() : null })), interventions: ivs.rows, looseOrders: looseOrders.rows.map((o) => ({ ...o, total: Number(o.total) })), deadlines, mailbox: s.mailbox };
  }

  async _log(ticketId, m) {
    const r = await this.pool.query(
      `INSERT INTO ticket_messages (ticket_id, kind, party, party_id, from_email, from_name, to_emails, subject, body, attachments, graph_id, internet_message_id, author, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13, COALESCE($14, now())) ON CONFLICT DO NOTHING RETURNING id`,
      [ticketId, m.kind, m.party || null, m.partyId || null, m.fromEmail || null, m.fromName || null, m.to || null, m.subject || null, m.body || null,
        m.attachments ? JSON.stringify(m.attachments) : null, m.graphId || null, m.internetMessageId || null, m.author || null, m.at || null]);
    return r.rows.length ? r.rows[0].id : null;
  }
  _system(ticketId, text, author = null) { return this._log(ticketId, { kind: 'system', party: 'intern', body: text, author }); }

  // ---------- klant ----------
  async _findCustomer(email) {
    if (!email || !this.client) return null;
    for (const [ep, type] of [['contacts.list', 'contact'], ['companies.list', 'company']]) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const r = await this.client.call(ep, { filter: { term: email }, page: { size: 5, number: 1 } });
        const c = (r.data || []).find((x) => (x.emails || []).some((e) => norm(e.email) === norm(email)));
        if (c) {
          const phone = (c.telephones || [])[0];
          return { type, id: c.id, name: type === 'company' ? c.name : [c.first_name, c.last_name].filter(Boolean).join(' '), phone: phone ? phone.number : null };
        }
      } catch (e) { /* zoeken mislukt: klant later manueel koppelen */ }
    }
    return null;
  }

  async _salutation(t) {
    if (t.customer_type === 'contact' && t.customer_id && this.client) {
      try { return T.salutationFor((await this.client.call('contacts.info', { id: t.customer_id })).data).aanspreking; } catch (e) { /* standaard */ }
    }
    return 'Beste klant';
  }

  // ---------- versturen ----------
  async _send(t, { to, cc = [], subject, body, party = 'klant', partyId = null, author = null, kind = 'mail_out' }) {
    const { mailer } = await this._mailbox();
    if (!mailer.configured) throw fail(400, 'Mailen is nog niet ingesteld (Microsoft 365).');
    const subj = numberFromSubject(subject) ? subject : `[${t.number}] ${subject}`;
    const settings = this.mailService ? await this.mailService.getSettings().catch(() => ({})) : {};
    const signer = await this._signer(t);
    const sig = { ...Sig.normalizeSignature(settings.signature), ...(signer ? { name: signer } : {}) };
    const composed = { html: T.toHtml(T.stripSignature(body), Sig.signatureHtml(sig)), attachments: [Sig.logoAttachment()] };
    const bcc = party === 'klant' ? CustomerMailService.bccList(settings).filter((a) => /teamleader/.test(a)) : [];
    await mailer.send({ to, cc, bcc, subject: subj, ...composed });
    await this._log(t.id, { kind, party, partyId, fromEmail: mailer.from, to: [...to, ...cc].join(', '), subject: subj, body, author });
    await this.pool.query('UPDATE tickets SET last_out_at = now(), updated_at = now() WHERE id = $1', [t.id]);
    return { sent: true, to };
  }

  /** Naam onder de mail: de behandelaar van het ticket (anders de standaardnaam uit de handtekening). */
  async _signer(t) {
    if (t.assignee_name !== undefined && t.assignee_id !== undefined) return t.assignee_id ? t.assignee_name : null;
    const r = await this.pool.query('SELECT assignee_id, assignee_name FROM tickets WHERE id = $1', [t.id]).catch(() => ({ rows: [] }));
    return r.rows[0] && r.rows[0].assignee_id ? r.rows[0].assignee_name : null;
  }

  async _ack(t) {
    const s = await this.getSettings();
    if (!s.autoReply || !t.customer_email) return null;
    // geen ontvangstmail-lus: max. 3 per adres per uur
    const recent = await this.pool.query(
      `SELECT count(*)::int AS n FROM ticket_messages m JOIN tickets x ON x.id = m.ticket_id
        WHERE m.kind = 'mail_out' AND m.author = 'automatisch' AND lower(x.customer_email) = lower($1) AND m.created_at > now() - interval '1 hour'`, [t.customer_email]);
    if (recent.rows[0].n >= 3) return null;
    const vars = { aanspreking: await this._salutation(t), nummer: t.number, onderwerp: t.subject };
    const tpl = s.templates.ontvangst;
    return this._send(t, { to: [t.customer_email], subject: render(tpl.subject, vars), body: render(tpl.body, vars), author: 'automatisch' });
  }

  async _notifyAssignee(t, text) {
    const s = await this.getSettings();
    if (!s.notifyAssignee || !t.assignee_id || !this.mailService || !this.mailService.configured) return;
    const u = (await this.pool.query('SELECT email, name FROM users WHERE id = $1 AND active', [t.assignee_id]).catch(() => ({ rows: [] }))).rows[0];
    if (!u || !EMAIL_RE.test(u.email)) return;
    try {
      await this.mailService.mailer.send({ to: [u.email], subject: `[${t.number}] ${text}`,
        ...(await this.mailService._compose(`${u.name ? `Dag ${u.name.split(' ')[0]}` : 'Dag'},\n\n${text}\n\nTicket ${t.number}: ${t.subject}\nKlant: ${t.customer_name || t.customer_email || '—'}\n\nOpen het ticket in de cockpit (Service → Tickets).`)) });
    } catch (e) { console.warn('[tickets] melding behandelaar mislukt:', e.message); }
  }

  // ---------- binnenkomende mail ----------
  async _process(m, s) {
    const fromEmail = norm(m.from && m.from.emailAddress && m.from.emailAddress.address);
    const fromName = (m.from && m.from.emailAddress && m.from.emailAddress.name) || null;
    if (!fromEmail || fromEmail === s.mailbox) return 'eigen';
    if ((await this.pool.query('SELECT 1 FROM ticket_messages WHERE internet_message_id = $1', [m.internetMessageId || `graph:${m.id}`])).rows.length) return 'dubbel';
    const auto = isAutomatic(m);
    const { watcher } = await this._mailbox();
    // doorgestuurd door een collega (bv. bevestiging van een webformulier van een leverancier): volledige tekst bewaren
    const forward = isInternalForward(fromEmail, m.subject, norm(s.mailbox).split('@')[1]);
    let body = cleanText(m.bodyPreview);
    let attachments = null;
    try {
      const j = await watcher._graph(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(s.mailbox)}/messages/${encodeURIComponent(m.id)}?$select=uniqueBody,body,hasAttachments`);
      const src = forward && j.body && j.body.content ? j.body : j.uniqueBody;
      if (src && src.content) body = forward ? forwardText(src.content) : cleanText(src.content);
      if (j.hasAttachments) {
        const a = await watcher._graph(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(s.mailbox)}/messages/${encodeURIComponent(m.id)}/attachments?$select=name,size,isInline`);
        attachments = (a.value || []).filter((x) => !x.isInline).map((x) => ({ name: x.name, size: x.size }));
        if (!attachments.length) attachments = null;
      }
    } catch (e) { /* voorbeeldtekst volstaat */ }
    const base = { kind: 'mail_in', fromEmail, fromName, subject: m.subject, body, attachments, graphId: m.id, internetMessageId: m.internetMessageId || `graph:${m.id}`, at: m.receivedDateTime };

    // doorgestuurd door een collega: de klant is de oorspronkelijke afzender, niet de collega
    let original = forward ? originalSender(body, norm(s.mailbox).split('@')[1]) : null;
    let noCustomer = forward && !original ? 'geen oorspronkelijke afzender gevonden' : null;
    if (original && isAutomatic({ from: { emailAddress: { address: original.email } } })) { noCustomer = `${original.email} is een automatische afzender`; original = null; }
    if (original && (await this.suppliers()).some((x) => norm(x.email) === original.email)) { noCustomer = `${original.email} is een leverancier`; original = null; }
    const senderEmail = forward ? original && original.email : fromEmail;

    // 1. bij een bestaand ticket?
    let t = null;
    const nr = numberFromSubject(m.subject) || numberFromText(body);
    if (nr) t = (await this.pool.query('SELECT * FROM tickets WHERE number = $1', [nr])).rows[0] || null;
    if (!t && senderEmail && REPLY_PREFIX.test(String(m.subject || ''))) {
      t = (await this.pool.query(`SELECT * FROM tickets WHERE lower(customer_email) = $1 AND lower(subject) = lower($2) AND created_at > now() - interval '60 days' ORDER BY id DESC LIMIT 1`,
        [senderEmail, cleanSubject(m.subject)])).rows[0] || null;
    }
    t = await this._followMerge(t);
    if (t && forward) {
      // enkel bijvoegen ter info: geen statuswijziging, de collega is geen klant of leverancier
      await this._log(t.id, { ...base, party: 'andere' });
      await this.pool.query('UPDATE tickets SET unread = TRUE, updated_at = now() WHERE id = $1', [t.id]);
      return 'doorgestuurd';
    }
    if (t) {
      if (auto) { await this._log(t.id, { ...base, party: 'andere' }); return 'automatisch'; }
      const domain = fromEmail.split('@')[1];
      const parties = (await this.pool.query('SELECT * FROM ticket_parties WHERE ticket_id = $1 ORDER BY id', [t.id])).rows;
      const party = parties.find((p) => norm(p.email) === fromEmail)
        || (norm(t.customer_email) !== fromEmail && !FREEMAIL.test(domain) ? parties.find((p) => norm(p.email).split('@')[1] === domain) : null);
      const isCustomer = !party && (norm(t.customer_email) === fromEmail || !t.customer_email);
      await this._log(t.id, { ...base, party: party ? 'partij' : isCustomer ? 'klant' : 'andere', partyId: party ? party.id : null });
      if (party) {
        await this.pool.query('UPDATE ticket_parties SET waiting = FALSE, gave_up_at = NULL WHERE id = $1', [party.id]);
      }
      let reopened = false;
      if (isCustomer || !party) {
        if (t.status === 'gesloten') { reopened = true; await this._system(t.id, `Heropend: nieuw antwoord van ${fromName || fromEmail}.`); }
      }
      const waitingParties = (await this.pool.query('SELECT count(*)::int AS n FROM ticket_parties WHERE ticket_id = $1 AND waiting', [t.id])).rows[0].n;
      const nextStatus = isCustomer && ['wacht_klant', 'gesloten'].includes(t.status) ? (waitingParties ? 'wacht_partij' : 'open')
        : party && t.status === 'wacht_partij' && !waitingParties ? 'open'
          : t.status === 'gesloten' ? 'open' : t.status;
      await this.pool.query(
        `UPDATE tickets SET status = $2, unread = TRUE, last_in_at = now(), updated_at = now(),
           waiting_since = CASE WHEN $2 = 'wacht_klant' THEN waiting_since ELSE NULL END,
           customer_reminded_at = CASE WHEN $2 = 'wacht_klant' THEN customer_reminded_at ELSE NULL END,
           closed_at = CASE WHEN $2 = 'gesloten' THEN closed_at ELSE NULL END, closed_reason = CASE WHEN $2 = 'gesloten' THEN closed_reason ELSE NULL END,
           customer_email = COALESCE(customer_email, $3)
         WHERE id = $1`, [t.id, nextStatus, isCustomer ? fromEmail : null]);
      await this._notifyAssignee({ ...t, status: nextStatus }, `${reopened ? 'Heropend — ' : ''}nieuw antwoord van ${party ? party.name : fromName || fromEmail}`);
      return reopened ? 'heropend' : 'antwoord';
    }

    // 2. nieuw ticket (geen automatische mails of eigen collega's die doorsturen zonder klant)
    if (auto) return 'automatisch';
    const customer = await this._findCustomer(senderEmail);
    const senderName = forward ? original && (original.name || original.email) : fromName || fromEmail;
    const number = await this._nextNumber(new Date(m.receivedDateTime || Date.now()));
    const ins = await this.pool.query(
      `INSERT INTO tickets (number, subject, status, source, customer_type, customer_id, customer_name, customer_email, customer_phone, last_in_at, created_by)
       VALUES ($1,$2,'open','mail',$3,$4,$5,$6,$7, now(), $8) RETURNING *`,
      [number, cleanSubject(m.subject).slice(0, 300), customer ? customer.type : null, customer ? customer.id : null,
        (customer && customer.name) || senderName || 'Klant nog koppelen', senderEmail, customer ? customer.phone : null, 'mail']);
    t = ins.rows[0];
    await this._log(t.id, { ...base, party: 'klant' });
    if (forward) {
      await this._system(t.id, original
        ? `Doorgestuurd door ${fromName || fromEmail}. Klant uit de doorgestuurde mail: ${original.name ? `${original.name} (${original.email})` : original.email}.`
        : `Doorgestuurd door ${fromName || fromEmail}, maar ${noCustomer}. Koppel de klant nog zelf; er vertrok geen ontvangstmail.`);
    }
    try { await this._ack(t); } catch (e) { await this._system(t.id, `Ontvangstmail niet verstuurd: ${e.message}`); }
    return 'nieuw';
  }

  /** Elke ronde: nieuwe mails inlezen, rappels en automatisch sluiten. */
  async runDue({ now = new Date(), force = false } = {}) {
    if (!this.mailConfigured) return { skipped: true, reason: 'Microsoft 365 niet ingesteld' };
    if (this.running) return { skipped: true, reason: 'ronde loopt al' };
    this.running = true;
    const stats = { at: now.toISOString(), mails: 0, nieuw: 0, antwoord: 0, heropend: 0, rappelKlant: 0, gesloten: 0, rappelPartij: 0, errors: [] };
    try {
      const s = await this.getSettings();
      const { watcher } = await this._mailbox();
      try {
        const msgs = (await watcher._newMessages('inbox')).filter((m) => !m.isDraft);
        stats.mails = msgs.length;
        for (const m of msgs) {
          try {
            // eslint-disable-next-line no-await-in-loop
            const r = await this._process(m, s);
            if (stats[r] !== undefined) stats[r] += 1;
          } catch (e) { stats.errors.push(`mail "${m.subject}": ${e.message}`); }
        }
      } catch (e) { stats.errors.push(`mailbox ${s.mailbox}: ${e.message}`); }
      if (force || inOfficeHours(now)) await this._runWaits(s, now, stats);
    } finally {
      this.running = false;
      this.lastRun = stats;
    }
    if (stats.nieuw || stats.antwoord || stats.heropend || stats.rappelKlant || stats.gesloten || stats.rappelPartij || stats.errors.length) {
      console.log(`[tickets] ${stats.nieuw} nieuw, ${stats.antwoord + stats.heropend} antwoord(en), ${stats.rappelKlant + stats.rappelPartij} rappel(s), ${stats.gesloten} gesloten${stats.errors.length ? ` · fouten: ${stats.errors.slice(0, 3).join(' | ')}` : ''}`);
    }
    return stats;
  }

  async _lastQuestion(ticketId, party = 'klant', partyId = null) {
    const r = await this.pool.query(
      `SELECT body, created_at FROM ticket_messages WHERE ticket_id = $1 AND kind = 'mail_out' AND party = $2 AND ($3::int IS NULL OR party_id = $3) AND author <> 'automatisch'
        ORDER BY created_at DESC LIMIT 1`, [ticketId, party, partyId]);
    const b = r.rows[0] ? String(r.rows[0].body || '') : '';
    return b.replace(/\s+/g, ' ').trim().slice(0, 600);
  }

  async _runWaits(s, now, stats) {
    // klant
    const waiting = (await this.pool.query(`SELECT * FROM tickets WHERE status = 'wacht_klant' AND waiting_since IS NOT NULL`)).rows;
    for (const t of waiting) {
      const act = customerWaitAction(t, s, now.getTime());
      if (!act || !t.customer_email) continue;
      try {
        const vars = { aanspreking: await this._salutation(t), nummer: t.number, onderwerp: t.subject, vraag: await this._lastQuestion(t.id), dagen: Math.max(1, Math.round(s.customerCloseDays - s.customerReminderDays)) };
        const tpl = s.templates[act === 'remind' ? 'rappelKlant' : 'sluitingKlant'];
        await this._send(t, { to: [t.customer_email], subject: render(tpl.subject, vars), body: render(tpl.body, vars), author: 'automatisch' });
        if (act === 'remind') {
          await this.pool.query('UPDATE tickets SET customer_reminded_at = now() WHERE id = $1', [t.id]);
          stats.rappelKlant += 1;
        } else {
          await this.pool.query(`UPDATE tickets SET status = 'gesloten', closed_at = now(), closed_reason = 'geen antwoord van de klant', closed_by = 'automatisch', waiting_since = NULL WHERE id = $1`, [t.id]);
          await this._system(t.id, `Automatisch gesloten: geen antwoord van de klant na ${s.customerCloseDays} dagen. Antwoordt de klant nog, dan gaat het ticket vanzelf terug open.`);
          stats.gesloten += 1;
        }
      } catch (e) { stats.errors.push(`${t.number}: ${e.message}`); }
    }
    // leveranciers / groothandels
    const parties = (await this.pool.query(`SELECT p.*, t.number, t.subject, t.customer_name, t.status AS ticket_status FROM ticket_parties p JOIN tickets t ON t.id = p.ticket_id WHERE p.waiting AND p.gave_up_at IS NULL AND t.status <> 'gesloten'`)).rows;
    for (const p of parties) {
      const act = partyWaitAction(p, s, now.getTime());
      if (!act) continue;
      try {
        const t = { id: p.ticket_id, number: p.number, subject: p.subject, customer_name: p.customer_name };
        if (act === 'giveup') {
          await this.pool.query('UPDATE ticket_parties SET gave_up_at = now() WHERE id = $1', [p.id]);
          await this._system(p.ticket_id, `${p.name} antwoordde niet na ${p.reminder_count} rappel(s). Bel ze best even op.`);
          await this.pool.query('UPDATE tickets SET unread = TRUE, updated_at = now() WHERE id = $1', [p.ticket_id]);
          continue;
        }
        const vars = { nummer: p.number, onderwerp: p.subject, klant: p.customer_name || '—', vraag: p.last_question || await this._lastQuestion(p.ticket_id, 'partij', p.id),
          datum: new Intl.DateTimeFormat('nl-BE', { timeZone: 'Europe/Brussels', day: 'numeric', month: 'long' }).format(new Date(p.waiting_since)) };
        const tpl = s.templates.rappelPartij;
        await this._send(t, { to: [p.email], subject: render(tpl.subject, vars), body: render(tpl.body, vars), party: 'partij', partyId: p.id, author: 'automatisch' });
        await this.pool.query('UPDATE ticket_parties SET reminder_count = reminder_count + 1, last_reminder_at = now() WHERE id = $1', [p.id]);
        stats.rappelPartij += 1;
      } catch (e) { stats.errors.push(`${p.number} ${p.name}: ${e.message}`); }
    }
  }

  // ---------- acties vanuit de cockpit ----------
  async create(b = {}, author) {
    const subject = String(b.subject || '').trim().slice(0, 300);
    const text = String(b.text || '').trim().slice(0, 8000);
    if (!subject) throw fail(400, 'Geef het ticket een onderwerp.');
    const c = { ...(b.customer || {}) };
    const email = norm(b.customerEmail || c.email);
    if (email && !EMAIL_RE.test(email)) throw fail(400, 'Ongeldig e-mailadres.');
    if (!c.id && email) { const f = await this._findCustomer(email); if (f) Object.assign(c, { ...f, name: c.name || f.name, phone: c.phone || f.phone }); }
    const number = await this._nextNumber();
    const t = (await this.pool.query(
      `INSERT INTO tickets (number, subject, status, priority, source, customer_type, customer_id, customer_name, customer_email, customer_phone, created_by, unread, last_in_at)
       VALUES ($1,$2,'open',$3,$4,$5,$6,$7,$8,$9,$10, FALSE, now()) RETURNING *`,
      [number, subject, b.priority === 'dringend' ? 'dringend' : 'normaal', ['telefoon', 'cockpit'].includes(b.source) ? b.source : 'telefoon',
        ['contact', 'company'].includes(c.type) ? c.type : null, c.id || null, String(c.name || email || 'Onbekende klant').slice(0, 200), email || null, c.phone || null, author])).rows[0];
    if (text) await this._log(t.id, { kind: 'note', party: 'intern', body: `${b.source === 'telefoon' || !b.source ? '📞 Telefonisch gemeld' : 'Gemeld'}${author ? ` (genoteerd door ${author})` : ''}:\n${text}`, author });
    let ack = null;
    if (b.sendAck && email) { try { ack = await this._ack(t); } catch (e) { ack = { error: e.message }; } }
    if (b.assigneeId) await this.assign(t.id, b.assigneeId, author);
    return { ...t, ack };
  }

  async reply(id, b = {}, author) {
    const t = await this._ticket(id);
    const text = String(b.text || '').trim().slice(0, 10000);
    if (!text) throw fail(400, 'Schrijf een bericht.');
    const cc = String(b.cc || '').split(/[,;\s]+/).map(norm).filter(Boolean);
    if (cc.some((a) => !EMAIL_RE.test(a))) throw fail(400, 'Ongeldig cc-adres.');
    if (b.to === 'partij') {
      let party = null;
      if (b.partyId) party = (await this.pool.query('SELECT * FROM ticket_parties WHERE id = $1 AND ticket_id = $2', [Number(b.partyId), t.id])).rows[0];
      if (!party) {
        const np = b.newParty || {};
        const email = norm(np.email);
        if (!EMAIL_RE.test(email)) throw fail(400, 'Geef een geldig e-mailadres van de leverancier/groothandel.');
        party = (await this.pool.query(
          `INSERT INTO ticket_parties (ticket_id, kind, supplier_id, name, email) VALUES ($1,$2,$3,$4,$5)
           ON CONFLICT (ticket_id, email) DO UPDATE SET name = EXCLUDED.name RETURNING *`,
          [t.id, ['leverancier', 'groothandel', 'andere'].includes(np.kind) ? np.kind : 'leverancier', np.supplierId ? Number(np.supplierId) : null, String(np.name || email).slice(0, 200), email])).rows[0];
      }
      const subject = b.subject ? String(b.subject).slice(0, 200) : t.subject;
      const out = await this._send(t, { to: [party.email], cc, subject, body: text, party: 'partij', partyId: party.id, author });
      // de klant krijgt één keer bericht dat zijn vraag doorgegeven is
      if (b.notifyCustomer !== false && t.customer_email && !t.forwarded_notice_at) {
        try {
          const s = await this.getSettings();
          const vars = { aanspreking: await this._salutation(t), nummer: t.number, onderwerp: t.subject, partij: party.kind === 'groothandel' ? 'onze groothandel' : party.name };
          await this._send(t, { to: [t.customer_email], subject: render(s.templates.doorgestuurd.subject, vars), body: render(s.templates.doorgestuurd.body, vars), author: 'automatisch' });
          await this.pool.query('UPDATE tickets SET forwarded_notice_at = now() WHERE id = $1', [t.id]);
          out.customerNotified = true;
        } catch (e) { await this._system(t.id, `Bericht aan de klant (doorgestuurd) mislukt: ${e.message}`); }
      }
      if (b.waitForAnswer !== false) {
        await this.pool.query('UPDATE ticket_parties SET waiting = TRUE, waiting_since = now(), last_question = $2, reminder_count = 0, last_reminder_at = NULL, gave_up_at = NULL WHERE id = $1', [party.id, text.replace(/\s+/g, ' ').slice(0, 600)]);
        if (t.status === 'open') await this.pool.query(`UPDATE tickets SET status = 'wacht_partij' WHERE id = $1`, [t.id]);
      }
      return { ...out, partyId: party.id };
    }
    // klant
    if (!t.customer_email) throw fail(400, 'Dit ticket heeft geen e-mailadres van de klant.');
    let subject = t.subject;
    if (QUICK_MAILS.some((q) => q.key === b.template)) {
      subject = render((await this.getSettings()).templates[b.template].subject, { nummer: t.number, onderwerp: t.subject, aanspreking: '' });
    }
    const out = await this._send(t, { to: [t.customer_email], cc, subject, body: text, author });
    if (b.waitForAnswer) {
      await this.pool.query(`UPDATE tickets SET status = 'wacht_klant', waiting_since = now(), customer_reminded_at = NULL, closed_at = NULL, closed_reason = NULL WHERE id = $1`, [t.id]);
    } else if (b.close) {
      await this.setStatus(t.id, { status: 'gesloten', reason: 'opgelost' }, author);
    } else if (t.status === 'gesloten') {
      await this.pool.query(`UPDATE tickets SET status = 'open', closed_at = NULL, closed_reason = NULL WHERE id = $1`, [t.id]);
    }
    return out;
  }

  async note(id, text, author) {
    const t = await this._ticket(id);
    const body = String(text || '').trim().slice(0, 8000);
    if (!body) throw fail(400, 'Lege notitie.');
    await this._log(t.id, { kind: 'note', party: 'intern', body, author });
    await this.pool.query('UPDATE tickets SET updated_at = now() WHERE id = $1', [t.id]);
    return { ok: true };
  }

  async assign(id, userId, author) {
    const t = await this._ticket(id);
    let u = null;
    if (userId) {
      u = (await this.pool.query('SELECT id, name, email FROM users WHERE id = $1 AND active', [Number(userId)])).rows[0];
      if (!u) throw fail(400, 'Onbekende gebruiker.');
    }
    await this.pool.query('UPDATE tickets SET assignee_id = $2, assignee_name = $3, assigned_at = now(), assigned_by = $4, updated_at = now() WHERE id = $1', [t.id, u ? u.id : null, u ? u.name : null, author]);
    await this._system(t.id, u ? `Toegewezen aan ${u.name}${author ? ` door ${author}` : ''}.` : `Toewijzing verwijderd${author ? ` door ${author}` : ''}.`, author);
    if (u) await this._notifyAssignee({ ...t, assignee_id: u.id }, `Ticket aan jou toegewezen${author ? ` door ${author}` : ''}`);
    return { ok: true, assignee: u ? { id: u.id, name: u.name } : null };
  }

  async setStatus(id, { status, reason = null, priority = null } = {}, author) {
    const t = await this._ticket(id);
    if (priority) {
      if (!['normaal', 'dringend'].includes(priority)) throw fail(400, 'Ongeldige prioriteit.');
      await this.pool.query('UPDATE tickets SET priority = $2, updated_at = now() WHERE id = $1', [t.id, priority]);
    }
    if (status) {
      if (!STATUSES.includes(status)) throw fail(400, 'Ongeldige status.');
      await this.pool.query(
        `UPDATE tickets SET status = $2, updated_at = now(),
           closed_at = CASE WHEN $2 = 'gesloten' THEN now() ELSE NULL END, closed_reason = CASE WHEN $2 = 'gesloten' THEN $3 ELSE NULL END,
           closed_by = CASE WHEN $2 = 'gesloten' THEN $4 ELSE NULL END,
           waiting_since = CASE WHEN $2 = 'wacht_klant' THEN COALESCE(waiting_since, now()) ELSE NULL END
         WHERE id = $1`, [t.id, status, reason ? String(reason).slice(0, 200) : null, author]);
      if (status === 'gesloten') await this.pool.query('UPDATE ticket_parties SET waiting = FALSE WHERE ticket_id = $1', [t.id]);
      await this._system(t.id, status === 'gesloten' ? `Gesloten${reason ? ` (${reason})` : ''}${author ? ` door ${author}` : ''}.` : `Status: ${status.replace('_', ' ')}${author ? ` (${author})` : ''}.`, author);
    }
    return { ok: true };
  }

  /** Onderwerp aanpassen (bv. bij een doorgestuurde mail). Volgende mails vertrekken met het nieuwe onderwerp. */
  async setSubject(id, subject, author) {
    const t = await this._ticket(id);
    const next = String(subject || '').replace(/\s+/g, ' ').trim().slice(0, 300);
    if (!next) throw fail(400, 'Vul een onderwerp in.');
    if (next === t.subject) return { ok: true };
    await this.pool.query('UPDATE tickets SET subject = $2, updated_at = now() WHERE id = $1', [t.id, next]);
    await this._system(t.id, `Onderwerp gewijzigd van "${t.subject}" naar "${next}"${author ? ` (${author})` : ''}.`, author);
    return { ok: true };
  }

  async stopParty(id, partyId, author) {
    const t = await this._ticket(id);
    const r = await this.pool.query('UPDATE ticket_parties SET waiting = FALSE WHERE id = $1 AND ticket_id = $2 RETURNING name', [Number(partyId), t.id]);
    if (!r.rows.length) throw fail(404, 'Partij niet gevonden.');
    await this._system(t.id, `Wachten op ${r.rows[0].name} gestopt${author ? ` door ${author}` : ''}.`, author);
    const left = (await this.pool.query('SELECT count(*)::int AS n FROM ticket_parties WHERE ticket_id = $1 AND waiting', [t.id])).rows[0].n;
    if (!left && t.status === 'wacht_partij') await this.pool.query(`UPDATE tickets SET status = 'open' WHERE id = $1`, [t.id]);
    return { ok: true };
  }

  async setCustomer(id, c = {}, author) {
    const t = await this._ticket(id);
    const email = c.email === undefined ? t.customer_email : norm(c.email) || null;
    if (email && !EMAIL_RE.test(email)) throw fail(400, 'Ongeldig e-mailadres.');
    await this.pool.query(
      `UPDATE tickets SET customer_type = $2, customer_id = $3, customer_name = COALESCE($4, customer_name), customer_email = $5, customer_phone = $6, updated_at = now() WHERE id = $1`,
      [t.id, ['contact', 'company'].includes(c.type) ? c.type : null, c.id || null, c.name || null, email, c.phone === undefined ? t.customer_phone : String(c.phone || '').trim() || null]);
    await this._system(t.id, `Klant gekoppeld: ${c.name || email || '—'}${author ? ` (${author})` : ''}.`, author);
    return { ok: true };
  }

  // ---------- samenvoegen ----------
  /** Volg de keten van samengevoegde tickets tot het ticket dat overblijft. */
  async _followMerge(t) {
    for (let i = 0; t && t.merged_into_id && i < 10; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const next = (await this.pool.query('SELECT * FROM tickets WHERE id = $1', [t.merged_into_id])).rows[0];
      if (!next) break;
      t = next;
    }
    return t;
  }

  /** Andere tickets van dezelfde klant (zelfde Teamleader-klant of zelfde e-mailadres) — mogelijk dubbel. */
  async _duplicates(t) {
    if (t.merged_into_id || (!t.customer_email && !t.customer_id)) return [];
    const r = await this.pool.query(
      `SELECT id, number, subject, status, created_at, last_in_at FROM tickets
        WHERE id <> $1 AND merged_into_id IS NULL
          AND ((($2::text IS NOT NULL AND lower(customer_email) = lower($2)) OR ($3::text IS NOT NULL AND customer_id = $3)))
          AND (status <> 'gesloten' OR closed_at > now() - interval '30 days')
        ORDER BY created_at DESC LIMIT 10`, [t.id, t.customer_email || null, t.customer_id || null]).catch(() => ({ rows: [] }));
    return r.rows;
  }

  /**
   * Ticket `sourceRef` (id of nummer) opgaan in ticket `id`: berichten, partijen en interventies verhuizen,
   * het oude ticket wordt gesloten met een verwijzing. Mails met het oude nummer komen daarna hier terecht.
   */
  async merge(id, { source } = {}, author) {
    const target = await this._ticket(id);
    if (target.merged_into_id) throw fail(400, 'Dit ticket is zelf al samengevoegd met een ander ticket.');
    const ref = String(source == null ? '' : source).trim();
    if (!ref) throw fail(400, 'Kies het ticket dat je wil samenvoegen.');
    const nr = numberFromSubject(ref);
    const src = (nr
      ? await this.pool.query('SELECT * FROM tickets WHERE number = $1', [nr])
      : /^\d+$/.test(ref) ? await this.pool.query('SELECT * FROM tickets WHERE id = $1', [Number(ref)]) : { rows: [] }).rows[0];
    if (!src) throw fail(404, `Ticket ${ref} niet gevonden.`);
    if (src.id === target.id) throw fail(400, 'Een ticket kan niet met zichzelf samengevoegd worden.');
    if (src.merged_into_id) throw fail(400, `${src.number} is al samengevoegd met een ander ticket.`);

    const db = this.pool.connect ? await this.pool.connect() : this.pool;
    try {
      await db.query('BEGIN');
      // partijen: zelfde adres in beide tickets -> één partij houden (wachten blijft als één van beide wachtte)
      const tParties = (await db.query('SELECT * FROM ticket_parties WHERE ticket_id = $1', [target.id])).rows;
      const sParties = (await db.query('SELECT * FROM ticket_parties WHERE ticket_id = $1', [src.id])).rows;
      for (const p of sParties) {
        const same = tParties.find((x) => norm(x.email) === norm(p.email));
        if (!same) {
          await db.query('UPDATE ticket_parties SET ticket_id = $2 WHERE id = $1', [p.id, target.id]); // eslint-disable-line no-await-in-loop
          continue;
        }
        await db.query('UPDATE ticket_messages SET party_id = $2 WHERE party_id = $1', [p.id, same.id]); // eslint-disable-line no-await-in-loop
        if (p.waiting && !same.waiting) {
          // eslint-disable-next-line no-await-in-loop
          await db.query(`UPDATE ticket_parties SET waiting = TRUE, waiting_since = $2, last_question = $3, reminder_count = $4, last_reminder_at = $5, gave_up_at = $6 WHERE id = $1`,
            [same.id, p.waiting_since, p.last_question, p.reminder_count, p.last_reminder_at, p.gave_up_at]);
        }
        await db.query('DELETE FROM ticket_parties WHERE id = $1', [p.id]); // eslint-disable-line no-await-in-loop
      }
      await db.query('UPDATE ticket_messages SET ticket_id = $2 WHERE ticket_id = $1', [src.id, target.id]);
      await db.query('UPDATE interventions SET ticket_id = $2 WHERE ticket_id = $1', [src.id, target.id]);
      await db.query('UPDATE loose_orders SET ticket_id = $2 WHERE ticket_id = $1', [src.id, target.id]);
      await db.query('UPDATE projects SET ticket_id = $2 WHERE ticket_id = $1', [src.id, target.id]);
      // ontbrekende klantgegevens overnemen, dringend blijft dringend, recentste activiteit telt
      const reopen = target.status === 'gesloten' && src.status !== 'gesloten';
      await db.query(
        `UPDATE tickets t SET
           customer_type = COALESCE(t.customer_type, s.customer_type), customer_id = COALESCE(t.customer_id, s.customer_id),
           customer_name = COALESCE(t.customer_name, s.customer_name), customer_email = COALESCE(t.customer_email, s.customer_email),
           customer_phone = COALESCE(t.customer_phone, s.customer_phone),
           assignee_id = COALESCE(t.assignee_id, s.assignee_id), assignee_name = CASE WHEN t.assignee_id IS NULL THEN s.assignee_name ELSE t.assignee_name END,
           priority = CASE WHEN s.priority = 'dringend' THEN 'dringend' ELSE t.priority END,
           last_in_at = GREATEST(t.last_in_at, s.last_in_at), last_out_at = GREATEST(t.last_out_at, s.last_out_at),
           unread = t.unread OR s.unread, forwarded_notice_at = COALESCE(t.forwarded_notice_at, s.forwarded_notice_at),
           status = CASE WHEN $3 THEN 'open' ELSE t.status END,
           closed_at = CASE WHEN $3 THEN NULL ELSE t.closed_at END, closed_reason = CASE WHEN $3 THEN NULL ELSE t.closed_reason END,
           updated_at = now()
         FROM tickets s WHERE t.id = $1 AND s.id = $2`, [target.id, src.id, reopen]);
      // als er nu een partij wacht en het ticket stond gewoon open -> wacht op partij
      await db.query(`UPDATE tickets SET status = 'wacht_partij' WHERE id = $1 AND status = 'open' AND EXISTS (SELECT 1 FROM ticket_parties WHERE ticket_id = $1 AND waiting)`, [target.id]);
      await db.query(
        `UPDATE tickets SET status = 'gesloten', closed_at = now(), closed_reason = $2, closed_by = $3, waiting_since = NULL, customer_reminded_at = NULL,
           unread = FALSE, merged_into_id = $4, merged_at = now(), merged_by = $3, updated_at = now() WHERE id = $1`,
        [src.id, `samengevoegd met ${target.number}`, author || null, target.id]);
      await db.query('COMMIT');
    } catch (e) {
      await db.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      if (db !== this.pool && db.release) db.release();
    }
    await this._system(target.id, `Ticket ${src.number} (${src.subject}) samengevoegd in dit ticket${author ? ` door ${author}` : ''}. Mails met ${src.number} komen voortaan hier terecht.`, author);
    await this._log(src.id, { kind: 'system', party: 'intern', body: `Samengevoegd met ${target.number}${author ? ` door ${author}` : ''}. Alle berichten staan nu bij ${target.number}.`, author });
    return { ok: true, target: target.number, merged: src.number };
  }

  async users() {
    return (await this.pool.query('SELECT id, name, role FROM users WHERE active ORDER BY name').catch(() => ({ rows: [] }))).rows;
  }

  async suppliers() {
    return (await this.pool.query(`SELECT id, name, kind, COALESCE(NULLIF(reminder_email, ''), email) AS email FROM suppliers ORDER BY name`).catch(() => ({ rows: [] }))).rows
      .filter((x) => x.email);
  }

  /** Interventie vanuit het ticket (klant + vraag overgenomen). */
  async createIntervention(id, b = {}, author) {
    const t = await this._ticket(id);
    const desc = String(b.description || '').trim() || t.subject;
    const r = await this.pool.query(
      `INSERT INTO interventions (customer_type, customer_id, customer_name, customer_phone, customer_email, description, urgency, status, kind, ticket_id, source, billing, created_by, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'open','interventie',$8,'ticket',$9,$10,$10) RETURNING *`,
      [t.customer_type, t.customer_id, t.customer_name || t.customer_email || 'Onbekende klant', t.customer_phone, t.customer_email,
        `${desc.slice(0, 900)}\n(ticket ${t.number})`, b.urgency === 'normaal' ? 'normaal' : (t.priority === 'dringend' ? 'dringend' : 'normaal'), t.id,
        ['garantie', 'betalend'].includes(b.billing) ? b.billing : 'te_bepalen', author]);
    await this._system(t.id, `Interventie INT-${String(r.rows[0].id).padStart(4, '0')} aangemaakt${author ? ` door ${author}` : ''}.`, author);
    return r.rows[0];
  }
}

module.exports = { TicketService, numberFromSubject, numberFromText, isInternalForward, originalSender, forwardText, quickMailsFor, cleanSubject, customerWaitAction, partyWaitAction, inOfficeHours, render, DEFAULTS };
