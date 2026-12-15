/**
 * Rappels naar leveranciers als de bevestigde leverdatum van een project verstreken is.
 *
 * - Per project: leverancier + (optioneel) bestelreferentie + leverdatum (📦-chip op de Kanban).
 * - Ook bestellingen uit "Te bestellen" (verbruiksmateriaal) met een verwachte leverdatum.
 * - Bij de leverancier: e-mailadres voor rappels (Materiaal & leveranciers).
 * - Automatisch, op werkdagen tijdens de kantooruren: één mail per leverancier met alle bestellingen
 *   die over tijd zijn, met de vraag om een update van de leverdatum. Daarna om de x dagen opnieuw,
 *   tot een maximum. Een nieuwe leverdatum (of andere leverancier) zet de teller terug op nul.
 */
const CustomerMailService = require('./customerMailService');
const T = require('./mailTemplates');
const { inOfficeHours } = require('./loanReminderService');

const SETTINGS_KEY = 'supplier_reminder';
const EMAIL_RE = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;
const FMT_BE_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Brussels', year: 'numeric', month: '2-digit', day: '2-digit' });
const WAITING_PHASES = ['02', '03']; // materiaal bestellen / in afwachting van levering

const PLACEHOLDERS = [
  { key: 'leverancier', help: 'naam van de leverancier' },
  { key: 'contact', help: 'Beste <contactpersoon>, of Beste' },
  { key: 'klantnummer', help: 'ons klantnummer bij de leverancier' },
  { key: 'bestellingen', help: 'lijst van de bestellingen die over tijd zijn (referentie, project, voorziene leverdatum)' },
];
const DEFAULTS = {
  enabled: true,
  firstAfterDays: 1,
  repeatEveryDays: 3,
  maxReminders: 4,
  subject: 'Vraag update leverdatum – Ecofinity{klantnummer}',
  body: '{contact},\n\nVoor onderstaande bestelling(en) is de bevestigde leverdatum intussen verstreken, '
    + 'maar we hebben het materiaal nog niet ontvangen:\n\n{bestellingen}\n\n'
    + 'Kunt u ons laten weten wanneer we de levering mogen verwachten? '
    + 'Is het intussen al verstuurd, dan horen we graag de nieuwe datum of de track & trace.\n\nAlvast bedankt!',
};

const intIn = (v, min, max, def) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def; };
const isoDay = (d) => (d instanceof Date ? FMT_BE_DATE.format(d) : (d ? String(d).slice(0, 10) : null));
const daysBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 864e5);
const fail = (status, message) => Object.assign(new Error(message), { status });

/** Moet deze bestelling uit "Te bestellen" nu een rappel krijgen? (pure functie, getest) */
function isDueReorder(r, cfg, today) {
  if (!cfg.enabled || r.status !== 'besteld' || !r.expected || !r.eff_supplier_id) return false;
  const count = Number(r.reminder_count) || 0;
  if (count >= cfg.maxReminders) return false;
  if (daysBetween(r.expected, today) < cfg.firstAfterDays) return false;
  if (!r.last_reminder_at) return true;
  return daysBetween(isoDay(new Date(r.last_reminder_at)), today) >= cfg.repeatEveryDays;
}

function reorderLine(r) {
  const ref = r.order_ref ? `Bestelling ${r.order_ref}` : 'Bestelling';
  const what = [r.description, r.quantity].filter(Boolean).join(' – ');
  return `- ${ref}${what ? ` (${what})` : ''}: voorziene levering ${T.fmtDate(r.expected)}`;
}

/** Moet dit project nu een rappel krijgen? (pure functie, getest) */
function isDue(p, cfg, today) {
  if (!cfg.enabled || p.closed || !p.delivery_date || !p.delivery_supplier_id) return false;
  if (p.delivery_status === 'geleverd') return false; // volgens de leveringsmail van de leverancier al geleverd
  if (!WAITING_PHASES.includes(p.current_phase_code) || p.cockpit_phase_code) return false;
  const count = Number(p.delivery_reminder_count) || 0;
  if (count >= cfg.maxReminders) return false;
  if (daysBetween(isoDay(p.delivery_date), today) < cfg.firstAfterDays) return false;
  if (!p.delivery_last_reminder_at) return true;
  return daysBetween(isoDay(new Date(p.delivery_last_reminder_at)), today) >= cfg.repeatEveryDays;
}

function orderLine(p) {
  const ref = p.delivery_order_ref ? `Bestelling ${p.delivery_order_ref}` : 'Bestelling';
  const what = [p.customer, p.project_title].filter(Boolean).join(' – ');
  return `- ${ref}${what ? ` (${what})` : ''}: voorziene levering ${T.fmtDate(isoDay(p.delivery_date))}`;
}

function render(text, vars) {
  return String(text || '').replace(/\{([a-z]+)\}/gi, (m, key) => {
    const k = key.toLowerCase();
    return PLACEHOLDERS.some((x) => x.key === k) ? String(vars[k] == null ? '' : vars[k]) : m;
  });
}

class SupplierReminderService {
  constructor({ pool, mailService }) {
    this.pool = pool;
    this.mailService = mailService;
    this.running = false;
  }

  get configured() { return !!(this.mailService && this.mailService.configured); }

  async getConfig() {
    const r = await this.pool.query('SELECT value FROM settings WHERE key = $1', [SETTINGS_KEY]);
    const v = (r.rows[0] && r.rows[0].value) || {};
    return {
      enabled: v.enabled === undefined ? DEFAULTS.enabled : !!v.enabled,
      firstAfterDays: intIn(v.firstAfterDays, 0, 30, DEFAULTS.firstAfterDays),
      repeatEveryDays: intIn(v.repeatEveryDays, 1, 30, DEFAULTS.repeatEveryDays),
      maxReminders: intIn(v.maxReminders, 0, 10, DEFAULTS.maxReminders),
      subject: v.subject || DEFAULTS.subject,
      body: v.body || DEFAULTS.body,
    };
  }

  async saveConfig(b = {}) {
    const cur = await this.getConfig();
    const subject = b.subject === undefined ? cur.subject : String(b.subject || '').trim().slice(0, 200);
    const body = b.body === undefined ? cur.body : String(b.body || '').trim().slice(0, 8000);
    if (!subject || !body) throw fail(400, 'Onderwerp en tekst zijn verplicht.');
    if (!body.includes('{bestellingen}')) throw fail(400, 'De tekst moet {bestellingen} bevatten (de lijst van de bestellingen).');
    const clean = {
      enabled: b.enabled === undefined ? cur.enabled : !!b.enabled,
      firstAfterDays: intIn(b.firstAfterDays, 0, 30, cur.firstAfterDays),
      repeatEveryDays: intIn(b.repeatEveryDays, 1, 30, cur.repeatEveryDays),
      maxReminders: intIn(b.maxReminders, 0, 10, cur.maxReminders),
      subject, body,
    };
    await this.pool.query('INSERT INTO settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [SETTINGS_KEY, JSON.stringify(clean)]);
    return clean;
  }

  async _rows(where = '', params = []) {
    return (await this.pool.query(
      `SELECT p.project_id, p.project_title, p.current_phase_code, p.cockpit_phase_code, p.closed, p.delivery_date, p.delivery_supplier_id, p.delivery_status,
              p.delivery_order_ref, p.delivery_reminder_count, p.delivery_last_reminder_at, d.customer
       FROM projects p JOIN deals d ON d.deal_id = p.deal_id
       WHERE p.delivery_date IS NOT NULL AND p.delivery_supplier_id IS NOT NULL AND NOT p.closed ${where}
       ORDER BY p.delivery_date`, params)).rows;
  }

  /** Bestelde verbruiksmaterialen (Te bestellen) met een verwachte leverdatum en een leverancier. */
  async _reorderRows(where = '', params = []) {
    return (await this.pool.query(
      `SELECT r.id, r.description, r.quantity, r.order_ref, r.status, to_char(r.expected_date, 'YYYY-MM-DD') AS expected,
              r.reminder_count, r.last_reminder_at, COALESCE(r.supplier_id, m.supplier_id, m.wholesaler_id) AS eff_supplier_id
       FROM reorder_requests r LEFT JOIN material_items m ON m.id = r.material_item_id
       WHERE r.status = 'besteld' AND r.expected_date IS NOT NULL AND COALESCE(r.supplier_id, m.supplier_id, m.wholesaler_id) IS NOT NULL ${where}
       ORDER BY r.expected_date`, params)).rows;
  }

  async _supplier(id) {
    const s = (await this.pool.query('SELECT * FROM suppliers WHERE id = $1', [id])).rows[0];
    if (!s) throw fail(404, 'Leverancier niet gevonden.');
    return s;
  }

  compose(supplier, projects, cfg, reorders = []) {
    const vars = {
      leverancier: supplier.name,
      contact: supplier.contact_name ? `Beste ${String(supplier.contact_name).trim().split(/\s+/)[0]}` : 'Beste',
      klantnummer: supplier.customer_number ? ` (klantnr. ${supplier.customer_number})` : '',
      bestellingen: [...projects.map(orderLine), ...reorders.map(reorderLine)].join('\n'),
    };
    return { subject: render(cfg.subject, vars).replace(/\s+/g, ' ').trim(), body: render(cfg.body, vars) };
  }

  /** Overzicht voor Instellingen: wat staat over tijd, per leverancier, en wat werd al verstuurd. */
  async overview() {
    const cfg = await this.getConfig();
    const today = FMT_BE_DATE.format(new Date());
    const rows = (await this._rows()).filter((p) => WAITING_PHASES.includes(p.current_phase_code) && isoDay(p.delivery_date) < today);
    const sup = new Map((await this.pool.query('SELECT id, name, reminder_email FROM suppliers')).rows.map((s) => [s.id, s]));
    const overdue = rows.map((p) => {
      const s = sup.get(p.delivery_supplier_id) || {};
      return {
        projectId: p.project_id, customer: p.customer, project: p.project_title, supplier: s.name || null, supplierId: p.delivery_supplier_id,
        reminderEmail: s.reminder_email || null, deliveryDate: isoDay(p.delivery_date), ref: p.delivery_order_ref || null,
        daysLate: daysBetween(isoDay(p.delivery_date), today), count: Number(p.delivery_reminder_count) || 0,
        last: p.delivery_last_reminder_at || null, due: isDue(p, cfg, today),
      };
    });
    for (const x of (await this._reorderRows()).filter((x) => x.expected < today)) {
      const s = sup.get(x.eff_supplier_id) || {};
      overdue.push({
        reorderId: x.id, customer: 'Te bestellen', project: [x.description, x.quantity].filter(Boolean).join(' – '), supplier: s.name || null, supplierId: x.eff_supplier_id,
        reminderEmail: s.reminder_email || null, deliveryDate: x.expected, ref: x.order_ref || null,
        daysLate: daysBetween(x.expected, today), count: Number(x.reminder_count) || 0, last: x.last_reminder_at || null, due: isDueReorder(x, cfg, today),
      });
    }
    const log = (await this.pool.query(
      `SELECT r.id, r.to_email, r.subject, r.status, r.error, r.auto, r.author, r.sent_at, cardinality(r.project_ids) + COALESCE(cardinality(r.reorder_ids), 0) AS n, s.name AS supplier
       FROM supplier_reminders r LEFT JOIN suppliers s ON s.id = r.supplier_id ORDER BY r.sent_at DESC LIMIT 30`)).rows;
    return { configured: this.configured, config: cfg, placeholders: PLACEHOLDERS, overdue, log };
  }

  async _send(supplier, projects, { to, subject, body, auto, author, reorders = [] }) {
    const recipients = (Array.isArray(to) ? to : String(to || '').split(/[;,]/)).map((x) => String(x).trim()).filter(Boolean);
    if (!recipients.length) throw fail(400, `Geen e-mailadres voor rappels bij ${supplier.name}. Vul het in bij Materiaal & leveranciers.`);
    if (recipients.length > 5 || recipients.some((a) => !EMAIL_RE.test(a))) throw fail(400, 'Ongeldig e-mailadres.');
    const s = String(subject || '').trim().slice(0, 200); const b = String(body || '').trim().slice(0, 8000);
    if (!s || !b) throw fail(400, 'Onderwerp en tekst zijn verplicht.');
    const ids = projects.map((p) => p.project_id);
    const rids = reorders.map((r) => r.id);
    const log = (status, error) => this.pool.query(
      `INSERT INTO supplier_reminders (supplier_id, project_ids, to_email, subject, body, status, error, auto, author, reorder_ids) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [supplier.id, ids, recipients.join(', '), s, b, status, error, !!auto, author || null, rids]);
    const bcc = CustomerMailService.bccList(await this.mailService.getSettings());
    try {
      await this.mailService.mailer.send({ to: recipients, bcc, subject: s, ...(await this.mailService._compose(b)) });
    } catch (err) { await log('failed', String(err.message).slice(0, 500)); throw err; }
    await log('sent', null);
    if (ids.length) await this.pool.query(
      'UPDATE projects SET delivery_reminder_count = delivery_reminder_count + 1, delivery_last_reminder_at = now() WHERE project_id = ANY($1::text[])', [ids]);
    if (rids.length) await this.pool.query(
      'UPDATE reorder_requests SET reminder_count = reminder_count + 1, last_reminder_at = now() WHERE id = ANY($1::int[])', [rids]);
    return { sent: true, to: recipients, projects: ids.length, reorders: rids.length };
  }

  /** Popup "Rappel nu" vanuit de leverdatum: alle bestellingen over tijd bij die leverancier. */
  async preview(projectId) {
    const [p] = await this._rows('AND p.project_id = $1', [projectId]);
    if (!p) throw fail(400, 'Vul eerst de leverancier en de leverdatum in.');
    const supplier = await this._supplier(p.delivery_supplier_id);
    const today = FMT_BE_DATE.format(new Date());
    const others = (await this._rows('AND p.delivery_supplier_id = $1', [supplier.id]))
      .filter((x) => x.project_id !== projectId && WAITING_PHASES.includes(x.current_phase_code) && isoDay(x.delivery_date) < today);
    const projects = [p, ...others];
    const { subject, body } = this.compose(supplier, projects, await this.getConfig());
    return { configured: this.configured, supplier: supplier.name, to: supplier.reminder_email ? [supplier.reminder_email] : [], subject, body, projectIds: projects.map((x) => x.project_id) };
  }

  async sendNow(projectId, { to, subject, body, projectIds, author }) {
    if (!this.configured) throw fail(400, 'Mailen is nog niet ingesteld (Microsoft 365-koppeling ontbreekt).');
    const [p] = await this._rows('AND p.project_id = $1', [projectId]);
    if (!p) throw fail(400, 'Vul eerst de leverancier en de leverdatum in.');
    const supplier = await this._supplier(p.delivery_supplier_id);
    const ids = Array.isArray(projectIds) && projectIds.length ? projectIds.map(String) : [projectId];
    const projects = await this._rows('AND p.delivery_supplier_id = $1 AND p.project_id = ANY($2::text[])', [supplier.id, ids]);
    return this._send(supplier, projects.length ? projects : [p], { to, subject, body, auto: false, author });
  }

  /** Automatische ronde (vanuit de syncronde). */
  async runDue({ now = new Date(), force = false } = {}) {
    if (this.running || !this.configured) return { sent: 0, skipped: true };
    if (!force && !inOfficeHours(now)) return { sent: 0, skipped: true };
    this.running = true;
    let sent = 0; const errors = [];
    try {
      const cfg = await this.getConfig();
      if (!cfg.enabled || cfg.maxReminders === 0) return { sent: 0 };
      const today = FMT_BE_DATE.format(now);
      const due = (await this._rows()).filter((p) => isDue(p, cfg, today));
      const dueReorders = (await this._reorderRows()).filter((r) => isDueReorder(r, cfg, today));
      const bySupplier = new Map();
      const slot = (sid) => { if (!bySupplier.has(sid)) bySupplier.set(sid, { projects: [], reorders: [] }); return bySupplier.get(sid); };
      for (const p of due) slot(p.delivery_supplier_id).projects.push(p);
      for (const r of dueReorders) slot(r.eff_supplier_id).reorders.push(r);
      for (const [sid, { projects, reorders }] of bySupplier) {
        // eslint-disable-next-line no-await-in-loop
        const supplier = await this._supplier(sid).catch(() => null);
        if (!supplier || !supplier.reminder_email) continue; // geen rappeladres: niets automatisch
        // claim tegen dubbel versturen bij twee gelijktijdige rondes
        // eslint-disable-next-line no-await-in-loop
        const claim = projects.length ? await this.pool.query(
          `UPDATE projects SET delivery_last_reminder_at = now() WHERE project_id = ANY($1::text[])
             AND (delivery_last_reminder_at IS NULL OR delivery_last_reminder_at < now() - interval '12 hours') RETURNING project_id`,
          [projects.map((p) => p.project_id)]) : { rows: [] };
        const claimed = new Set(claim.rows.map((r) => r.project_id));
        const list = projects.filter((p) => claimed.has(p.project_id));
        // eslint-disable-next-line no-await-in-loop
        const rclaim = reorders.length ? await this.pool.query(
          `UPDATE reorder_requests SET last_reminder_at = now() WHERE id = ANY($1::int[])
             AND (last_reminder_at IS NULL OR last_reminder_at < now() - interval '12 hours') RETURNING id`,
          [reorders.map((r) => r.id)]) : { rows: [] };
        const rclaimed = new Set(rclaim.rows.map((r) => Number(r.id)));
        const rlist = reorders.filter((r) => rclaimed.has(Number(r.id)));
        if (!list.length && !rlist.length) continue;
        try {
          const { subject, body } = this.compose(supplier, list, cfg, rlist);
          // eslint-disable-next-line no-await-in-loop
          await this._send(supplier, list, { to: [supplier.reminder_email], subject, body, auto: true, author: 'automatisch', reorders: rlist });
          sent += 1;
        } catch (err) { errors.push(`${supplier.name}: ${err.message}`); }
      }
    } finally { this.running = false; }
    if (sent || errors.length) console.log(`[leveranciers] ${sent} rappel(s) verstuurd${errors.length ? `, fouten: ${errors.join('; ')}` : ''}`);
    return { sent, errors };
  }
}

module.exports = { SupplierReminderService, isDue, isDueReorder, orderLine, reorderLine, render, PLACEHOLDERS, DEFAULTS };
