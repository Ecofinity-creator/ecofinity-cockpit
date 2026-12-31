/**
 * Interventies (dringende tussenkomsten bij klanten), bovenop de tabel interventions (kind = 'interventie').
 *
 *  - binnenkomst: telefoon (snel formulier in de cockpit) of een mail in info@ die met één klik een interventie wordt;
 *  - installatie: gekoppeld project van de klant + toestel (merk, type, serienummer, plaatsingsdatum) -> garantievoorstel;
 *  - facturatie: te bepalen / garantie / betalend; betalend + afgewerkt -> conceptfactuur in Teamleader (boekhouding kijkt na);
 *  - inplannen: via de gewone Planning (afspraak + bevestigingsmail + WhatsApp); de afspraak wordt aan de interventie gekoppeld;
 *  - werkbon: technieker vult in de app in wat er gedaan is (uren, materiaal, foto's, handtekening klant);
 *  - klantmails: ontvangstbevestiging bij registratie, verslag na afwerking (teksten in Instellingen);
 *  - alarm: dringende interventie die na X uur (standaard 48) nog niet ingepland is -> rood in de cockpit + mail naar de beheerders.
 */
const CustomerMailService = require('../mail/customerMailService');
const { MailboxWatcher, cleanText, isAutomatic } = require('../mail/mailboxWatcher');
const plan = require('../billing/billingPlan');
const T = require('../mail/mailTemplates');
const { isRegieDeal } = require('../regie/regieDeal');

const SETTINGS_KEY = 'intervention_settings';
const EMAIL_RE = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;
const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const MSG_ID_RE = /^[A-Za-z0-9=_\-+/]{10,400}$/;
const BILLING = ['te_bepalen', 'garantie', 'betalend', 'regie']; // regie = het werk wordt via een regieproject gefactureerd
const FMT_DATE = new Intl.DateTimeFormat('nl-BE', { timeZone: 'Europe/Brussels', day: 'numeric', month: 'long', year: 'numeric' });
const FMT_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Brussels' });

const DEFAULTS = {
  alertHours: 48,
  warrantyYears: 2,
  hourlyRate: 0, // € excl. btw per uur; 0 = prijs in te vullen door de boekhouding
  travelCost: 0, // € excl. btw per verplaatsing
  vatRate: 0.21,
  mailReceived: {
    enabled: true,
    subject: 'We hebben je melding goed ontvangen',
    body: '{aanspreking},\n\nBedankt voor je melding. We hebben ze goed ontvangen:\n\n"{probleem}"\n\n'
      + 'We nemen zo snel mogelijk contact met je op om een bezoek in te plannen. Is het dringend? Bel ons dan op **055 49 58 65**.\n\nHet Ecofinity Team',
  },
  mailReport: {
    enabled: true,
    subject: 'Verslag van ons bezoek',
    body: '{aanspreking},\n\nOp {datum} kwam {technieker} bij je langs voor: {probleem}\n\n**Wat we gedaan hebben:**\n{werk}\n\n{vervolg}'
      + 'Heb je nog vragen? Antwoord gerust op deze mail of bel ons op **055 49 58 65**.\n\nHet Ecofinity Team',
  },
};
const PLACEHOLDERS = {
  mailReceived: [['aanspreking', 'Beste Jan / Beste klant'], ['klant', 'naam van de klant'], ['probleem', 'omschrijving van de melding']],
  mailReport: [['aanspreking', 'Beste Jan / Beste klant'], ['klant', 'naam van de klant'], ['probleem', 'omschrijving van de melding'],
    ['datum', 'datum van het bezoek'], ['technieker', 'wie de werkbon invulde'], ['werk', 'wat er gedaan is (werkbon)'], ['vervolg', 'zin over een vervolgbezoek (leeg als alles af is)']],
};

const num = (v, min, max, def) => { const n = Number(String(v).replace(',', '.')); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def; };
const fail = (status, message) => Object.assign(new Error(message), { status });
const round2 = (n) => Math.round(n * 100) / 100;

/** {veld} invullen; onbekende velden blijven staan. Pure functie. */
function render(text, vars) {
  return String(text || '').replace(/\{([a-z]+)\}/gi, (m, k) => {
    const key = k.toLowerCase();
    return Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key] == null ? '' : vars[key]) : m;
  }).replace(/\n{3,}/g, '\n\n');
}

/** Garantievoorstel op basis van de plaatsingsdatum (pure functie, getest). */
function warrantyGuess(installDate, years, today = FMT_DAY.format(new Date())) {
  if (!installDate) return null;
  const d = String(installDate).slice(0, 10);
  const until = `${Number(d.slice(0, 4)) + years}${d.slice(4)}`;
  return { until, inWarranty: today <= until };
}

/** Werkbon uit de app -> nette structuur (pure functie, getest). */
function cleanWorkOrder(b = {}) {
  const text = String(b.text || '').trim().slice(0, 4000);
  if (!text) throw fail(400, 'Beschrijf wat er gedaan is.');
  const hours = num(b.hours, 0, 100, 0);
  const materials = (Array.isArray(b.materials) ? b.materials : []).slice(0, 30)
    .map((m) => ({ desc: String((m && m.desc) || '').trim().slice(0, 200), qty: num(m && m.qty, 0, 10000, 1) }))
    .filter((m) => m.desc);
  const sig = typeof b.signaturePng === 'string' && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(b.signaturePng) && b.signaturePng.length < 400000 ? b.signaturePng : null;
  return {
    text, hours, travel: b.travel !== false, materials,
    followUp: !!b.followUp,
    signatureName: String(b.signatureName || '').trim().slice(0, 120) || null,
    signaturePng: sig,
  };
}

/** Lijnen voor de conceptfactuur (pure functie, getest). Prijzen 0 = in te vullen door de boekhouding. */
function invoiceLines(iv, wo, s, dateLabel) {
  const lines = [];
  if (wo.travel) lines.push({ description: 'Verplaatsing', quantity: 1, amount: round2(s.travelCost || 0) });
  if (wo.hours > 0) lines.push({ description: `Arbeid interventie ${dateLabel}`, quantity: wo.hours, amount: round2(s.hourlyRate || 0) });
  for (const m of wo.materials || []) lines.push({ description: m.desc, quantity: m.qty || 1, amount: 0 });
  if (!lines.length) lines.push({ description: `Interventie ${dateLabel}`, quantity: 1, amount: 0 });
  lines[0].extendedDescription = `${iv.description}\n\nUitgevoerd: ${wo.text}`.slice(0, 2000);
  return lines;
}

class InterventionService {
  constructor({ pool, client, mailService, billing, replyMailbox }) {
    this.pool = pool;
    this.client = client;
    this.mailService = mailService;
    this.billing = billing;
    this.inbox = mailService && mailService.mailer && replyMailbox
      ? new MailboxWatcher({ mailer: mailService.mailer, mailbox: replyMailbox, pool }) : null;
  }

  get mailConfigured() { return !!(this.mailService && this.mailService.configured); }

  // ---------- instellingen ----------
  async getSettings() {
    const r = await this.pool.query('SELECT value FROM settings WHERE key = $1', [SETTINGS_KEY]).catch(() => ({ rows: [] }));
    const v = (r.rows[0] && r.rows[0].value) || {};
    const mail = (k) => ({ ...DEFAULTS[k], ...(v[k] || {}) });
    return {
      alertHours: num(v.alertHours, 1, 720, DEFAULTS.alertHours),
      warrantyYears: num(v.warrantyYears, 0, 20, DEFAULTS.warrantyYears),
      hourlyRate: num(v.hourlyRate, 0, 1000, DEFAULTS.hourlyRate),
      travelCost: num(v.travelCost, 0, 1000, DEFAULTS.travelCost),
      vatRate: [0.06, 0.21].includes(Number(v.vatRate)) ? Number(v.vatRate) : DEFAULTS.vatRate,
      mailReceived: mail('mailReceived'),
      mailReport: mail('mailReport'),
    };
  }

  async saveSettings(b = {}) {
    const cur = await this.getSettings();
    const mail = (k) => {
      if (!b[k]) return cur[k];
      const subject = String(b[k].subject || '').trim().slice(0, 200);
      const body = String(b[k].body || '').trim().slice(0, 6000);
      if (!subject || !body) throw fail(400, 'Onderwerp en tekst zijn verplicht.');
      return { enabled: b[k].enabled !== false, subject, body };
    };
    const next = {
      alertHours: num(b.alertHours, 1, 720, cur.alertHours),
      warrantyYears: num(b.warrantyYears, 0, 20, cur.warrantyYears),
      hourlyRate: num(b.hourlyRate, 0, 1000, cur.hourlyRate),
      travelCost: num(b.travelCost, 0, 1000, cur.travelCost),
      vatRate: [0.06, 0.21].includes(Number(b.vatRate)) ? Number(b.vatRate) : cur.vatRate,
      mailReceived: mail('mailReceived'),
      mailReport: mail('mailReport'),
    };
    await this.pool.query('INSERT INTO settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [SETTINGS_KEY, JSON.stringify(next)]);
    return next;
  }

  async settingsView() {
    return { settings: await this.getSettings(), defaults: { mailReceived: DEFAULTS.mailReceived, mailReport: DEFAULTS.mailReport }, placeholders: PLACEHOLDERS, mailConfigured: this.mailConfigured };
  }

  // ---------- gegevens ----------
  async get(id) {
    const n = parseInt(id, 10);
    if (!(n > 0)) throw fail(400, 'Ongeldig ID.');
    const r = await this.pool.query(
      `SELECT i.*, w.name AS work_type_name, p.project_title FROM interventions i
       LEFT JOIN work_types w ON w.id = i.work_type_id LEFT JOIN projects p ON p.project_id = i.project_id
       WHERE i.id = $1 AND i.kind = 'interventie'`, [n]);
    if (!r.rows.length) throw fail(404, 'Interventie niet gevonden.');
    const row = r.rows[0];
    const s = await this.getSettings();
    row.warranty = warrantyGuess(row.install_date ? FMT_DAY.format(new Date(row.install_date)) : null, s.warrantyYears);
    row.overdue = this._isOverdue(row, s);
    if (row.workorder && row.workorder.signaturePng) row.workorder = { ...row.workorder, hasSignature: true };
    return row;
  }

  _isOverdue(row, s) {
    return row.kind === 'interventie' && row.urgency === 'dringend' && row.status === 'open'
      && Date.now() - new Date(row.created_at).getTime() > s.alertHours * 3600 * 1000;
  }

  /** Projecten (installaties) van een Teamleader-klant, nieuwste eerst, met plaatsingsdatum. */
  async customerProjects(customerId) {
    if (!ID_RE.test(String(customerId || ''))) return [];
    const s = await this.getSettings();
    const r = await this.pool.query(
      `SELECT p.project_id, COALESCE(p.project_title, d.title) AS title, d.deal_closed_at, p.current_phase_code, p.closed,
              COALESCE(pi.install_date, pa.install_date) AS install_date
         FROM deals d JOIN projects p ON p.deal_id = d.deal_id
         LEFT JOIN project_installations pi ON pi.project_id = p.project_id
         LEFT JOIN project_appointments pa ON pa.project_id = p.project_id
        WHERE d.customer_tl_id = $1 ORDER BY d.deal_closed_at DESC LIMIT 30`, [String(customerId)]).catch(() => ({ rows: [] }));
    return r.rows.map((x) => {
      const inst = x.install_date ? FMT_DAY.format(new Date(x.install_date)) : null;
      return { projectId: x.project_id, title: x.title, orderedOn: x.deal_closed_at, installDate: inst, closed: x.closed, phase: x.current_phase_code, warranty: warrantyGuess(inst, s.warrantyYears) };
    });
  }

  /** Extra velden (installatie, facturatie, e-mail) bewaren; geeft de SET-delen terug (gebruikt door de routes). */
  static extraFields(b) {
    const out = {};
    const t = (v, max) => (v == null ? null : String(v).trim().slice(0, max) || null);
    if ('customerEmail' in b) {
      const e = t(b.customerEmail, 200);
      if (e && !EMAIL_RE.test(e)) throw fail(400, 'Ongeldig e-mailadres.');
      out.customer_email = e ? e.toLowerCase() : null;
    }
    if ('projectId' in b) out.project_id = b.projectId && ID_RE.test(String(b.projectId)) ? String(b.projectId) : null;
    if ('deviceBrand' in b) out.device_brand = t(b.deviceBrand, 100);
    if ('deviceModel' in b) out.device_model = t(b.deviceModel, 120);
    if ('deviceSerial' in b) out.device_serial = t(b.deviceSerial, 120);
    if ('installDate' in b) {
      const d = t(b.installDate, 10);
      if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) throw fail(400, 'Ongeldige plaatsingsdatum.');
      out.install_date = d;
    }
    if ('billing' in b) {
      if (!BILLING.includes(b.billing)) throw fail(400, 'Ongeldige facturatie.');
      out.billing = b.billing;
    }
    if ('source' in b) out.source = ['telefoon', 'mail', 'cockpit'].includes(b.source) ? b.source : 'cockpit';
    if ('sourceMessageId' in b) out.source_message_id = b.sourceMessageId && MSG_ID_RE.test(String(b.sourceMessageId)) ? String(b.sourceMessageId) : null;
    return out;
  }

  // ---------- klantmails ----------
  async _recipient(iv) {
    let emails = iv.customer_email ? [iv.customer_email] : [];
    let sal = { aanspreking: 'Beste klant', klant: iv.customer_name, voornaam: null };
    if (iv.customer_type && iv.customer_id && this.client) {
      try {
        const c = (await this.client.call(iv.customer_type === 'company' ? 'companies.info' : 'contacts.info', { id: iv.customer_id })).data;
        sal = T.salutationFor(c);
        if (!sal.klant) sal.klant = iv.customer_name;
        if (!emails.length) {
          const { extractContactInfo } = require('../quotes/quoteHelpers');
          emails = ((extractContactInfo(c) || { emails: [] }).emails || []).slice(0, 2);
        }
      } catch (e) { /* klant niet bereikbaar: e-mail van de interventie volstaat */ }
    }
    return { emails: emails.filter((a) => EMAIL_RE.test(a)), ...sal };
  }

  async _send(iv, which, extraVars, author) {
    if (!this.mailConfigured) return { sent: false, error: 'Mailen is nog niet ingesteld (Microsoft 365).' };
    const s = await this.getSettings();
    const tpl = s[which];
    if (!tpl.enabled) return { sent: false, skipped: 'uitgeschakeld in Instellingen' };
    const rcpt = await this._recipient(iv);
    if (!rcpt.emails.length) return { sent: false, error: 'Geen e-mailadres bij de klant.' };
    const vars = { aanspreking: rcpt.aanspreking, klant: rcpt.klant || iv.customer_name, probleem: iv.description, ...extraVars };
    const subject = render(tpl.subject, vars).replace(/\s+/g, ' ').trim();
    const body = render(tpl.body, vars);
    const bcc = CustomerMailService.bccList(await this.mailService.getSettings());
    await this.mailService.mailer.send({ to: rcpt.emails, bcc, subject, ...(await this.mailService._compose(body)) });
    const col = which === 'mailReceived' ? 'received_mail_at' : 'report_mail_at';
    await this.pool.query(`UPDATE interventions SET ${col} = now(), updated_at = now(), updated_by = COALESCE($2, updated_by) WHERE id = $1`, [iv.id, author || null]);
    console.log(`[interventie] ${which === 'mailReceived' ? 'ontvangstmail' : 'verslag'} #${iv.id} -> ${rcpt.emails.join(', ')}`);
    return { sent: true, to: rcpt.emails };
  }

  async sendReceived(id, author) {
    const iv = await this.get(id);
    try { return await this._send(iv, 'mailReceived', {}, author); } catch (e) { return { sent: false, error: e.message }; }
  }

  async sendReport(id, author) {
    const iv = await this.get(id);
    const wo = iv.workorder;
    if (!wo) return { sent: false, error: 'Er is nog geen werkbon.' };
    const vars = {
      datum: FMT_DATE.format(new Date(wo.at || Date.now())),
      technieker: wo.by || 'onze technieker',
      werk: wo.text,
      vervolg: wo.followUp ? 'Het werk is nog niet helemaal af: we komen nog eens terug en nemen contact met je op om een moment af te spreken.\n\n' : '',
    };
    try { return await this._send(iv, 'mailReport', vars, author); } catch (e) { return { sent: false, error: e.message }; }
  }

  // ---------- werkbon + afwerken ----------
  /**
   * Werkbon bewaren (app of cockpit). finish=true: interventie op afgewerkt (tenzij vervolgbezoek nodig),
   * verslagmail (sendReport) en conceptfactuur (invoice, enkel bij betalend).
   */
  async saveWorkOrder(id, body = {}, { user = null, finish = true, sendReport = true, invoice = true } = {}) {
    const iv = await this.get(id);
    const wo = { ...cleanWorkOrder(body), by: (user && user.name) || String(body.author || '').slice(0, 80) || null, at: new Date().toISOString() };
    const followUp = wo.followUp;
    const status = finish && !followUp ? 'afgewerkt' : (iv.status === 'geannuleerd' ? 'open' : iv.status);
    await this.pool.query(
      `UPDATE interventions SET workorder = $2, status = $3, updated_at = now(), updated_by = $4,
         done_at = CASE WHEN $3 = 'afgewerkt' THEN COALESCE(done_at, now()) ELSE NULL END,
         done_by = CASE WHEN $3 = 'afgewerkt' THEN COALESCE(done_by, $4) ELSE NULL END,
         planned_date = CASE WHEN $5 THEN NULL ELSE planned_date END,
         event_id = CASE WHEN $5 THEN NULL ELSE event_id END
       WHERE id = $1`,
      [iv.id, JSON.stringify(wo), status, wo.by, followUp && finish]);
    // ook in het werkbonnen-overzicht (elke werkbon apart, ook bij een vervolgbezoek)
    let nextError = null;
    try {
      // betalende interventie: de werkbon hoort op het regieproject van de afspraak, niet op het project van de installatie
      const rp = iv.event_id ? (await this.pool.query(`SELECT p.project_id FROM agenda_event_project a JOIN projects p ON p.deal_id = a.deal_id WHERE a.event_id = $1 AND a.deal_id LIKE 'regie-%'`, [String(iv.event_id)])).rows[0] : null;
      const planned = iv.planned_date instanceof Date ? FMT_DAY.format(iv.planned_date) : iv.planned_date ? String(iv.planned_date).slice(0, 10) : null;
      const ins = await this.pool.query(
        `INSERT INTO work_orders (source, intervention_id, event_id, work_date, start_time, end_time, customer_name, customer_type, customer_id, customer_email,
           customer_address, project_id, title, text, hours, travel, materials, follow_up, technicians, signature_name, signature_png, legacy_key, created_by, updated_by)
         VALUES ('interventie', $1, $2, LEAST(COALESCE($22::date, (now() AT TIME ZONE 'Europe/Brussels')::date), (now() AT TIME ZONE 'Europe/Brussels')::date), $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $21)
         ON CONFLICT (legacy_key) DO NOTHING RETURNING id`,
        [iv.id, iv.event_id || null, iv.planned_start || null, iv.planned_end || null, iv.customer_name, iv.customer_type || null, iv.customer_id || null,
          iv.customer_email || null, iv.customer_address || null, (rp && rp.project_id) || iv.project_id || null, String(iv.description || '').slice(0, 200),
          wo.text, wo.hours, wo.travel, JSON.stringify(wo.materials), wo.followUp, iv.assigned_names || null, wo.signatureName, wo.signaturePng,
          `iv-${iv.id}-${wo.at}`, wo.by, planned]);
      if (ins.rows && ins.rows[0]) {
        nextError = await require('../workorders/workOrderService').saveNextTime(this.openPoints, body.nextTime, {
          workOrderId: Number(ins.rows[0].id), projectId: iv.project_id || null, customer: { type: iv.customer_type, id: iv.customer_id, name: iv.customer_name },
        }, wo.by);
      }
    } catch (e) { console.warn('[interventies] werkbon in overzicht:', e.message); }
    const out = { ok: true, status, followUp, ...(nextError ? { nextError } : {}) };
    if (finish && sendReport) out.report = await this.sendReport(iv.id, wo.by);
    if (finish && invoice && iv.billing === 'betalend' && !followUp) {
      try { out.invoice = await this.createInvoice(iv.id, wo.by); } catch (e) { out.invoice = { created: false, error: e.message }; }
    }
    return out;
  }

  /** Conceptfactuur in Teamleader (enkel betalend, één keer per interventie). */
  async createInvoice(id, author) {
    const iv = await this.get(id);
    if (iv.billing !== 'betalend') throw fail(400, 'Deze interventie staat niet op "betalend".');
    if (!iv.workorder) throw fail(400, 'Er is nog geen werkbon.');
    if (!(iv.customer_type && iv.customer_id)) throw fail(400, 'De klant staat niet in Teamleader: maak de factuur manueel.');
    if (!this.billing) throw fail(400, 'Facturatie is niet beschikbaar.');
    if ((await require('../tickets/ticketBilling').pendingRegie(this.pool, iv.ticket_id)).length) return { created: false, reason: 'Wordt samen met het regieproject van het ticket gefactureerd, vanuit het ticket.' };
    // reserveren: nooit twee concepten (dubbelklik, app + cockpit)
    const res = await this.pool.query(`UPDATE interventions SET invoice_state = 'bezig' WHERE id = $1 AND invoice_id IS NULL AND (invoice_state IS NULL OR invoice_state = 'fout') RETURNING id`, [iv.id]);
    if (!res.rows.length) return { created: false, reason: iv.invoice_id ? 'Er werd al een conceptfactuur gemaakt.' : 'Er wordt al een conceptfactuur gemaakt.' };
    try {
      const s = await this.getSettings();
      const taxRates = await this.billing._taxRates();
      const tax = taxRates.find((t) => Math.abs(Number(t.rate) - s.vatRate) < 0.0001);
      if (!tax) throw new Error(`Geen btw-tarief van ${Math.round(s.vatRate * 100)}% gevonden in Teamleader.`);
      let paymentTerm = null;
      try {
        const c = (await this.client.call(iv.customer_type === 'company' ? 'companies.info' : 'contacts.info', { id: iv.customer_id })).data;
        paymentTerm = c && c.payment_term ? c.payment_term : null;
      } catch (e) { /* standaardtermijn */ }
      const today = FMT_DAY.format(new Date());
      const dateLabel = FMT_DATE.format(new Date(iv.workorder.at || Date.now()));
      const lines = invoiceLines(iv, iv.workorder, s, dateLabel).map((l) => ({ ...l, taxRateId: tax.id }));
      // losse bestellingen (materiaal) van hetzelfde ticket mee factureren
      const loose = iv.ticket_id ? await this._looseOrderLines(iv.ticket_id, taxRates, tax) : { lines: [], ids: [], numbers: [] };
      lines.push(...loose.lines);
      const body = plan.toDraftBody({
        customer: { type: iv.customer_type, id: iv.customer_id },
        departmentId: tax.department && tax.department.id,
        sectionTitle: `Interventie ${dateLabel}${iv.device_brand ? ` – ${[iv.device_brand, iv.device_model].filter(Boolean).join(' ')}` : ''}`,
        lines, paymentTerm, invoiceDate: today, deliveryDate: FMT_DAY.format(new Date(iv.workorder.at || Date.now())),
        productCategoryId: this.billing._ledgerCategoryId ? await this.billing._ledgerCategoryId(tax.department && tax.department.id) : null,
      });
      const draft = () => this.client.call('invoices.draft', body);
      // leveradres van het gekoppelde project; zonder project nooit dat van een ander project
      const r = this.billing.delivery ? (await this.billing.delivery.draftWith({ customer: { type: iv.customer_type, id: iv.customer_id }, projectId: iv.project_id ? String(iv.project_id) : null, strict: false }, draft)).result : await draft();
      const invoiceId = r.data && r.data.id;
      await this.pool.query(`UPDATE interventions SET invoice_id = $2, invoice_state = 'gemaakt', invoice_error = NULL, invoice_by = $3, invoice_at = now() WHERE id = $1`, [iv.id, invoiceId, author || null]);
      if (loose.ids.length) {
        await this.pool.query(`UPDATE loose_orders SET status = 'gefactureerd', invoice_id = $2, invoice_state = 'met interventie', invoice_error = NULL,
            invoiced_at = now(), invoiced_by = $3, ready_at = COALESCE(ready_at, now()), updated_at = now() WHERE id = ANY($1::int[])`, [loose.ids, invoiceId, author || null]).catch((e) => console.warn('[interventie] losse bestellingen:', e.message));
      }
      console.log(`[interventie] conceptfactuur #${iv.id} -> ${invoiceId}`);
      return { created: true, invoiceId, zeroPrices: lines.some((l) => !l.amount), looseOrders: loose.numbers };
    } catch (e) {
      await this.pool.query(`UPDATE interventions SET invoice_state = 'fout', invoice_error = $2 WHERE id = $1`, [iv.id, String(e.message).slice(0, 300)]);
      throw e;
    }
  }

  /** Lijnen van de losse bestellingen (open of klaar, nog niet gefactureerd) die aan dit ticket hangen. */
  async _looseOrderLines(ticketId, taxRates, defaultTax) {
    const orders = (await this.pool.query(`SELECT id, number, title, vat_rate FROM loose_orders WHERE ticket_id = $1 AND status IN ('open','klaar') AND invoice_id IS NULL ORDER BY id`, [ticketId]).catch(() => ({ rows: [] }))).rows;
    const out = { lines: [], ids: [], numbers: [] };
    for (const o of orders) {
      // eslint-disable-next-line no-await-in-loop
      const ls = (await this.pool.query('SELECT * FROM loose_order_lines WHERE order_id = $1 ORDER BY position, id', [o.id])).rows;
      if (!ls.length) continue;
      const rate = o.vat_rate == null ? null : Number(o.vat_rate);
      const dep = defaultTax.department && defaultTax.department.id;
      const tax = rate == null ? defaultTax : (taxRates.find((t) => Math.abs(Number(t.rate) - rate) < 0.0001 && (!dep || (t.department && t.department.id) === dep))
        || taxRates.find((t) => Math.abs(Number(t.rate) - rate) < 0.0001) || defaultTax);
      ls.forEach((l, i) => out.lines.push({
        description: l.description, quantity: Number(l.quantity), amount: l.unit_price == null ? 0 : Number(l.unit_price), taxRateId: tax.id,
        ...(l.product_id ? { productId: l.product_id } : {}),
        ...(i === 0 ? { extendedDescription: `Losse bestelling ${o.number}: ${o.title}`.slice(0, 500) } : {}),
      }));
      out.ids.push(o.id); out.numbers.push(o.number);
    }
    return out;
  }

  // ---------- inplannen ----------
  /** Afspraak uit de Planning koppelen (na agenda.create/update met interventionId). */
  async linkEvent(id, eventId, ev, author) {
    const n = parseInt(id, 10);
    if (!(n > 0)) return;
    const names = ev && ev.userNames ? ev.userNames.slice(0, 10).join(', ') : null;
    await this.pool.query(
      `UPDATE interventions SET event_id = $2, planned_date = $3, planned_start = $4, planned_end = $5, assigned_names = COALESCE($6, assigned_names),
         status = CASE WHEN status IN ('open','ingepland') THEN 'ingepland' ELSE status END, updated_at = now(), updated_by = $7
       WHERE id = $1 AND kind = 'interventie'`,
      [n, String(eventId || '') || null, ev.date, ev.start || null, ev.end || null, names, author || null]);
    // betalend = regieproject (uren, ritten en materiaal van de werkbon komen daarop); garantie = niet factureren
    const billing = isRegieDeal(ev.dealId) ? 'regie' : ev.warranty ? 'garantie' : null;
    if (billing) await this.pool.query("UPDATE interventions SET billing = $2 WHERE id = $1 AND kind = 'interventie' AND invoice_id IS NULL", [n, billing]);
  }

  /** Ticket van een interventie, enkel als het van dezelfde klant is (het regieproject hangt er dan ook aan). */
  async ticketOf(id, customerId) {
    const r = await this.pool.query('SELECT t.id FROM interventions i JOIN tickets t ON t.id = i.ticket_id WHERE i.id = $1 AND t.customer_id = $2 AND t.merged_into_id IS NULL', [parseInt(id, 10) || 0, customerId]);
    return r.rows[0] ? r.rows[0].id : null;
  }

  /** Afspraak geannuleerd in de Planning -> interventie terug op open. */
  async unlinkEvent(eventId) {
    await this.pool.query(`UPDATE interventions SET event_id = NULL, planned_date = NULL, planned_start = NULL, planned_end = NULL,
      status = CASE WHEN status = 'ingepland' THEN 'open' ELSE status END, updated_at = now() WHERE event_id = $1`, [String(eventId)]).catch(() => {});
  }

  // ---------- alarm ----------
  async alerts() {
    const s = await this.getSettings();
    const r = await this.pool.query(
      `SELECT id, customer_name, description, created_at FROM interventions
        WHERE kind = 'interventie' AND urgency = 'dringend' AND status = 'open' AND open_points_key IS NULL
          AND created_at < now() - ($1 || ' hours')::interval ORDER BY created_at`, [String(s.alertHours)]);
    return { alertHours: s.alertHours, overdue: r.rows };
  }

  /** Elke ronde: nieuw over tijd -> één mail naar de beheerders (per interventie één keer). */
  async runAlerts() {
    const { alertHours, overdue } = await this.alerts();
    const fresh = [];
    for (const x of overdue) {
      // eslint-disable-next-line no-await-in-loop
      const u = await this.pool.query('UPDATE interventions SET alert_sent_at = now() WHERE id = $1 AND alert_sent_at IS NULL RETURNING id', [x.id]);
      if (u.rows.length) fresh.push(x);
    }
    if (!fresh.length || !this.mailConfigured) return { overdue: overdue.length, mailed: 0 };
    const admins = (await this.pool.query(`SELECT email FROM users WHERE active AND role = 'admin'`).catch(() => ({ rows: [] }))).rows.map((r) => r.email).filter((a) => EMAIL_RE.test(a));
    const to = admins.length ? admins : [this.mailService.mailer.from];
    const lines = fresh.map((x) => `• ${x.customer_name}: ${String(x.description).slice(0, 140)} (gemeld ${FMT_DATE.format(new Date(x.created_at))})`).join('\n');
    try {
      await this.mailService.mailer.send({
        to, subject: `⚠ ${fresh.length} dringende interventie(s) nog niet ingepland`,
        ...(await this.mailService._compose(`Deze dringende interventies staan al meer dan ${alertHours} uur open zonder afspraak:\n\n${lines}\n\nPlan ze in via de cockpit (Service → Interventies).`)),
      });
    } catch (e) { console.warn('[interventie] alarmmail mislukt:', e.message); return { overdue: overdue.length, mailed: 0, error: e.message }; }
    return { overdue: overdue.length, mailed: fresh.length };
  }

  // ---------- info@ -> interventie ----------
  async inboxList() {
    if (!this.inbox || !this.inbox.configured) throw fail(400, 'De infobox is niet gekoppeld (Microsoft 365).');
    const j = await this.inbox._graph(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(this.inbox.mailbox)}/mailFolders/inbox/messages?$top=40&$orderby=receivedDateTime desc&$select=id,subject,from,receivedDateTime,bodyPreview,isDraft`);
    const msgs = (j.value || []).filter((m) => !m.isDraft && !isAutomatic(m));
    const used = new Map((await this.pool.query('SELECT source_message_id, id FROM interventions WHERE source_message_id = ANY($1)', [msgs.map((m) => m.id)])).rows.map((r) => [r.source_message_id, r.id]));
    return {
      mailbox: this.inbox.mailbox,
      messages: msgs.map((m) => ({
        id: m.id, subject: m.subject || '(geen onderwerp)', at: m.receivedDateTime,
        fromName: (m.from && m.from.emailAddress && m.from.emailAddress.name) || null,
        fromEmail: (m.from && m.from.emailAddress && m.from.emailAddress.address) || null,
        preview: cleanText(m.bodyPreview).slice(0, 220), interventionId: used.get(m.id) || null,
      })),
    };
  }

  /** Eén mail: tekst + voorstel voor de interventie (klant op e-mailadres gezocht in Teamleader). */
  async inboxMessage(msgId) {
    if (!this.inbox || !this.inbox.configured) throw fail(400, 'De infobox is niet gekoppeld (Microsoft 365).');
    if (!MSG_ID_RE.test(String(msgId || ''))) throw fail(400, 'Ongeldige mail.');
    const m = await this.inbox._graph(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(this.inbox.mailbox)}/messages/${encodeURIComponent(msgId)}?$select=id,subject,from,receivedDateTime,bodyPreview,uniqueBody`);
    const text = cleanText((m.uniqueBody && m.uniqueBody.content) || m.bodyPreview);
    const fromEmail = (m.from && m.from.emailAddress && m.from.emailAddress.address) || null;
    let customer = null;
    if (fromEmail && this.client) {
      for (const [ep, type] of [['contacts.list', 'contact'], ['companies.list', 'company']]) {
        try {
          // eslint-disable-next-line no-await-in-loop
          const r = await this.client.call(ep, { filter: { email: { type: 'primary', email: fromEmail } }, page: { size: 2, number: 1 } });
          const c = (r.data || [])[0];
          if (c) {
            const { extractContactInfo } = require('../quotes/quoteHelpers');
            const info = extractContactInfo(c) || { phones: [], addresses: [] };
            customer = { type, id: c.id, name: type === 'company' ? c.name : [c.first_name, c.last_name].filter(Boolean).join(' '),
              phone: info.phones && info.phones[0] ? info.phones[0].number : null, address: info.addresses && info.addresses[0] ? info.addresses[0].text : null, email: fromEmail };
            break;
          }
        } catch (e) { /* zoeken op e-mail niet gelukt: klant manueel kiezen */ }
      }
    }
    return {
      id: m.id, subject: m.subject || '', at: m.receivedDateTime, fromEmail,
      fromName: (m.from && m.from.emailAddress && m.from.emailAddress.name) || null,
      text, customer,
      suggestion: { description: [m.subject, text].filter(Boolean).join('\n\n').slice(0, 1000) },
    };
  }
}

module.exports = { InterventionService, render, warrantyGuess, cleanWorkOrder, invoiceLines, DEFAULTS, BILLING };
