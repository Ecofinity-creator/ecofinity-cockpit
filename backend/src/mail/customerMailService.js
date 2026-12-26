const T = require('./mailTemplates');
const Sig = require('./mailSignature');
const { extractContactInfo } = require('../quotes/quoteHelpers');

const EMAIL_RE = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;
const SETTINGS_KEY = 'customer_mail';

/**
 * Klantmails bij faseovergangen. Teksten staan in mail_templates (aanpasbaar in Instellingen),
 * elke verstuurde mail wordt bewaard in customer_mails.
 */
class CustomerMailService {
  constructor({ pool, client, projectsRepo, mailer }) {
    this.pool = pool;
    this.client = client;
    this.projectsRepo = projectsRepo;
    this.mailer = mailer;
  }

  get configured() { return !!(this.mailer && this.mailer.configured); }

  async getSettings() {
    const r = await this.pool.query('SELECT value FROM settings WHERE key = $1', [SETTINGS_KEY]);
    const v = (r.rows[0] && r.rows[0].value) || {};
    return { reviewUrl: v.reviewUrl || '', bcc: v.bcc || '', copyBcc: v.copyBcc || '', signature: Sig.normalizeSignature(v.signature) };
  }

  /** Alle bcc-adressen: Teamleader-trackingadres + extra kopie-adressen (zonder dubbels). */
  static bccList(settings) {
    const list = [settings.bcc, ...String(settings.copyBcc || '').split(/[,;\s]+/)].map((x) => String(x || '').trim().toLowerCase()).filter(Boolean);
    return [...new Set(list)];
  }

  async saveSettings({ reviewUrl, bcc, copyBcc, signature }) {
    const current = await this.getSettings();
    const clean = {
      reviewUrl: reviewUrl ? String(reviewUrl).trim().slice(0, 500) : '',
      bcc: bcc ? String(bcc).trim().slice(0, 200) : '',
      copyBcc: (copyBcc === undefined ? current.copyBcc : String(copyBcc || '')).split(/[,;\s]+/).map((x) => x.trim()).filter(Boolean).join(', ').slice(0, 500),
      signature: Sig.normalizeSignature(signature === undefined ? current.signature : signature),
    };
    if (clean.signature.email && !EMAIL_RE.test(clean.signature.email)) throw Object.assign(new Error('Ongeldig e-mailadres in de handtekening.'), { status: 400 });
    if (clean.reviewUrl && !/^https:\/\/\S+$/.test(clean.reviewUrl)) throw Object.assign(new Error('De reviewlink moet met https:// beginnen.'), { status: 400 });
    if (clean.bcc && !EMAIL_RE.test(clean.bcc)) throw Object.assign(new Error('Ongeldig bcc-adres.'), { status: 400 });
    const badCopy = clean.copyBcc ? clean.copyBcc.split(', ').filter((a) => !EMAIL_RE.test(a)) : [];
    if (badCopy.length) throw Object.assign(new Error(`Ongeldig kopie-adres: ${badCopy.join(', ')}`), { status: 400 });
    await this.pool.query(
      `INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [SETTINGS_KEY, JSON.stringify(clean)]);
    return clean;
  }

  /** HTML-inhoud + handtekening met logo, klaar voor de mailer. */
  async _compose(body) {
    const { signature } = await this.getSettings();
    return { html: T.toHtml(T.stripSignature(body), Sig.signatureHtml(signature)), attachments: [Sig.logoAttachment()] };
  }

  async listTemplates() {
    return (await this.pool.query('SELECT phase_code, type_key, enabled, subject, body, updated_by, updated_at FROM mail_templates ORDER BY phase_code, type_key')).rows;
  }

  async saveTemplate({ phaseCode, typeKey = '', enabled = true, subject, body, author }) {
    if (!T.MAIL_PHASES.some((p) => p.code === phaseCode)) throw Object.assign(new Error('Ongeldige fase.'), { status: 400 });
    if (typeKey && !T.TYPE_KEYS.includes(typeKey)) throw Object.assign(new Error('Ongeldig projecttype.'), { status: 400 });
    const s = String(subject || '').trim().slice(0, 200);
    const b = String(body || '').trim().slice(0, 8000);
    if (!s || !b) throw Object.assign(new Error('Onderwerp en tekst zijn verplicht.'), { status: 400 });
    await this.pool.query(
      `INSERT INTO mail_templates (phase_code, type_key, enabled, subject, body, updated_by, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6, now())
       ON CONFLICT (phase_code, type_key) DO UPDATE SET enabled = EXCLUDED.enabled, subject = EXCLUDED.subject,
         body = EXCLUDED.body, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [phaseCode, typeKey || '', enabled !== false, s, b, author || null]);
  }

  async deleteTemplate(phaseCode, typeKey = '') {
    await this.pool.query('DELETE FROM mail_templates WHERE phase_code = $1 AND type_key = $2', [phaseCode, typeKey || '']);
  }

  /** Klant + e-mailadressen uit Teamleader (contactpersoon van de deal gaat voor bij een bedrijf). */
  async _recipient(dealId) {
    const deal = (await this.client.call('deals.info', { id: dealId })).data || {};
    const lead = deal.lead || {};
    let customer = null; let emails = [];
    if (lead.customer && lead.customer.id) {
      const ep = lead.customer.type === 'company' ? 'companies.info' : 'contacts.info';
      customer = (await this.client.call(ep, { id: lead.customer.id })).data || null;
      emails = (extractContactInfo(customer) || { emails: [] }).emails;
    }
    let person = null;
    if (lead.contact_person && lead.contact_person.id) {
      try {
        person = (await this.client.call('contacts.info', { id: lead.contact_person.id })).data || null;
        const pe = (extractContactInfo(person) || { emails: [] }).emails;
        if (pe.length) emails = pe;
      } catch (e) { /* contactpersoon onbereikbaar: klantadres blijft */ }
    }
    const sal = T.salutationFor(person || customer);
    if (!sal.klant && customer) sal.klant = customer.name || null;
    return { deal, emails: [...new Set(emails)], ...sal };
  }

  /** Klant + e-mailadressen rechtstreeks van een Teamleader-klant (losse keuring zonder deal). */
  async _recipientCustomer(type, id, fallbackName) {
    let customer = null; let emails = [];
    if (id && this.client) {
      customer = (await this.client.call(type === 'company' ? 'companies.info' : 'contacts.info', { id })).data || null;
      emails = (extractContactInfo(customer) || { emails: [] }).emails;
    }
    const sal = T.salutationFor(customer);
    if (!sal.klant) sal.klant = (customer && customer.name) || fallbackName || null;
    return { deal: {}, emails: [...new Set(emails)], ...sal };
  }

  /** Projectrij, of voor een losse keuring ('los-…') een rij met de klant van de keuring. */
  async _row(projectId) {
    const row = await this.projectsRepo.getProjectRow(projectId);
    if (row) return row;
    if (!/^los-/.test(String(projectId))) return null;
    const q = (await this.pool.query('SELECT customer_name, customer_tl_id, customer_tl_type, description FROM inspection_requests WHERE project_id = $1 AND standalone', [projectId])).rows[0];
    return q ? { project_id: projectId, deal_id: null, project_title: q.description || 'Keuring', standalone: true,
      customer_name: q.customer_name, customer_tl_id: q.customer_tl_id, customer_tl_type: q.customer_tl_type } : null;
  }

  async _vars(projectId, phaseCode, extra = {}) {
    const row = await this._row(projectId);
    if (!row) throw Object.assign(new Error('Project niet gevonden.'), { status: 404 });
    const [rcpt, settings, inst] = await Promise.all([
      row.standalone ? this._recipientCustomer(row.customer_tl_type, row.customer_tl_id, row.customer_name) : this._recipient(row.deal_id),
      this.getSettings(),
      this.pool.query('SELECT install_date, start_time, end_time FROM project_installations WHERE project_id = $1', [projectId]).catch(() => ({ rows: [] })),
    ]);
    const ap = (await this.pool.query('SELECT install_date, end_date, start_time, end_time FROM project_appointments WHERE project_id = $1', [projectId]).catch(() => ({ rows: [] }))).rows[0];
    // uitvoeringsdatum: uit de popup (voorstel) > afspraak via de cockpit > agenda Teamleader
    const slot = extra.installDate ? { install_date: extra.installDate, end_date: extra.installEndDate || null, start_time: extra.start, end_time: extra.end } : (ap || inst.rows[0] || null);
    const hhmm = (t) => (t ? String(t).slice(0, 5).replace(/^0/, '') : null);
    const d10 = (v) => (v ? (v instanceof Date ? v.toISOString() : String(v)).slice(0, 10) : null);
    const multi = !!(slot && slot.end_date && d10(slot.end_date) !== d10(slot.install_date));
    const uur = slot && slot.start_time ? (slot.end_time ? `${multi ? ', telkens' : ''} van ${hhmm(slot.start_time)} tot ${hhmm(slot.end_time)}` : ` om ${hhmm(slot.start_time)}`) : '';
    // meerdaags: "8 december 2026 tot en met 10 december 2026"
    const uitvoeringsdatum = slot && slot.install_date
      ? (multi ? `${T.fmtDate(slot.install_date)} tot en met ${T.fmtDate(slot.end_date)}` : T.fmtDate(slot.install_date)) : null;
    const WAIT = { aannemer: 'de aannemer', klant: 'uw bevestiging dat alles klaar is', andere: null };
    const wachtenop = row.waiting_note ? row.waiting_note : (row.waiting_for ? WAIT[row.waiting_for] : null);
    const phase = T.MAIL_PHASES.find((p) => p.code === phaseCode);
    // één mail voor meerdere projecten van dezelfde klant (gezamenlijk voorstel): alle titels
    let projecttype = row.project_title || rcpt.deal.title || null;
    const also = (Array.isArray(extra.alsoProjects) ? extra.alsoProjects : []).filter((id) => id !== projectId).slice(0, 5);
    if (also.length) {
      const r = await this.pool.query('SELECT project_title FROM projects WHERE project_id = ANY($1)', [also]).catch(() => ({ rows: [] }));
      const titles = [projecttype, ...r.rows.map((x) => x.project_title)].filter(Boolean);
      const uniq = [...new Set(titles)];
      if (uniq.length > 1) projecttype = `${uniq.slice(0, -1).join(', ')} en ${uniq[uniq.length - 1]}`;
    }
    return {
      row,
      emails: rcpt.emails,
      vars: {
        aanspreking: rcpt.aanspreking,
        klant: rcpt.klant,
        voornaam: rcpt.voornaam,
        projecttype,
        fase: phase ? phase.label : null,
        leverdatum: T.fmtDate(extra.delivery || row.delivery_date), // popup 'Materiaal bestellen' -> klaar: datum uit de popup
        vorigeleverdatum: T.fmtDate(extra.prev),
        uitvoeringsdatum,
        keuringsdatum: extra.keuringsdatum || null,
        keuringslink: extra.keuringslink || null,
        keuringsuur: extra.keuringsuur || null,
        keuringsgegevens: extra.keuringsgegevens || null,
        keuringsvraag: extra.keuringsvraag != null ? extra.keuringsvraag : null,
        verslagnummer: extra.verslagnummer || null,
        fluviuszin: extra.fluviuszin || null,
        herinneringszin: extra.herinneringszin || null,
        ontbrekend: extra.ontbrekend || null,
        premietoestel: extra.premietoestel || null,
        facturenlijst: extra.facturenlijst || null,
        eanzin: extra.eanzin || null,
        fossielzin: extra.fossielzin || null,
        uiterstedatum: extra.uiterstedatum || null,
        uur,
        wachtenop,
        reviewlink: settings.reviewUrl || null,
      },
    };
  }

  /** Voorstel voor de popup: aan wie, welke tekst (ingevuld), wat ontbreekt nog. Verstuurt niets. */
  async preview(projectId, phaseCode, typeKeys = [], extra = {}) {
    if (!T.MAIL_PHASES.some((p) => p.code === phaseCode)) return { phaseCode, applicable: false };
    const tpl = T.resolveTemplate(await this.listTemplates(), phaseCode, typeKeys);
    if (!tpl) return { phaseCode, applicable: false };
    const { emails, vars } = await this._vars(projectId, phaseCode, extra);
    const subject = T.render(tpl.subject, vars);
    let tplBody = tpl.body;
    // opgeslagen kopie met de vroegere vaste vraag naar RRN/EAN: enkel vragen wat nog niet in Teamleader staat
    if (phaseCode === 'kp' && extra.keuringsvraag != null && !/\{keuringsvraag\}/i.test(tplBody) && tplBody.includes(T.OLD_KP_ASK)) tplBody = tplBody.replace(T.OLD_KP_ASK, '{keuringsvraag}');
    let rendered = T.render(tplBody, vars);
    // ontbrekend rijksregisternummer/EAN: altijd opnieuw vragen, ook als een aangepaste tekst {keuringsgegevens} niet bevat
    if (vars.keuringsgegevens && !/\{keuringsgegevens\}/i.test(tpl.body)) rendered = `${T.stripSignature(rendered).trimEnd()}\n\n${vars.keuringsgegevens}`;
    const body = T.stripSignature(rendered).replace(/\n{3,}/g, '\n\n');
    // leverdatum- en voorstelmails mogen meermaals (bij elke wijziging): geen waarschuwing 'al verstuurd'
    const sent = ['lev', 'levw', '05v', 'kp', 'ku'].includes(phaseCode) /* kr/kv: wel tonen wanneer al verstuurd */ ? null : (await this.pool.query(
      'SELECT sent_at, to_email FROM customer_mails WHERE project_id = $1 AND phase_code = $2 AND status = $3 ORDER BY sent_at DESC LIMIT 1',
      [projectId, phaseCode, 'sent'])).rows[0] || null;
    return {
      phaseCode, applicable: true, enabled: tpl.enabled, configured: this.configured, source: tpl.source,
      to: emails, subject, body, missing: [...new Set([...T.missingFields(subject), ...T.missingFields(body)])],
      alreadySent: sent ? { at: sent.sent_at, to: sent.to_email } : null,
    };
  }

  /** Versturen (tekst zoals in de popup goedgekeurd). Fout -> gelogd + doorgegeven. */
  async send(projectId, { phaseCode, to, subject, body, author, attachments = [] }) {
    if (!T.MAIL_PHASES.some((p) => p.code === phaseCode)) throw Object.assign(new Error('Voor deze fase is er geen klantmail.'), { status: 400 });
    const recipients = (Array.isArray(to) ? to : String(to || '').split(/[;,]/)).map((s) => String(s).trim()).filter(Boolean);
    if (!recipients.length) throw Object.assign(new Error('Geen e-mailadres voor de klant.'), { status: 400 });
    if (recipients.length > 5 || recipients.some((a) => !EMAIL_RE.test(a))) throw Object.assign(new Error('Ongeldig e-mailadres.'), { status: 400 });
    const s = String(subject || '').trim().slice(0, 200);
    const b = String(body || '').trim().slice(0, 8000);
    if (!s || !b) throw Object.assign(new Error('Onderwerp en tekst zijn verplicht.'), { status: 400 });
    const missing = [...T.missingFields(s), ...T.missingFields(b)];
    if (missing.length) throw Object.assign(new Error(`Vul eerst in: ${[...new Set(missing)].join(', ')}.`), { status: 400 });
    const row = await this._row(projectId);
    if (!row) throw Object.assign(new Error('Project niet gevonden.'), { status: 404 });
    const bccs = CustomerMailService.bccList(await this.getSettings());
    const log = async (status, error) => this.pool.query(
      `INSERT INTO customer_mails (project_id, deal_id, phase_code, to_email, subject, body, status, error, author)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [projectId, row.deal_id, phaseCode, recipients.join(', '), s, b, status, error, author || null]);
    try {
      const mail = await this._compose(b);
      await this.mailer.send({ to: recipients, bcc: bccs, subject: s, html: mail.html, attachments: [...mail.attachments, ...attachments] });
    } catch (err) {
      await log('failed', String(err.message).slice(0, 500));
      throw err;
    }
    await log('sent', null);
    return { sent: true, to: recipients };
  }

  /** Proefmail (Instellingen → Klantmails) om de Microsoft 365-koppeling te testen. */
  async sendTest(to, author) {
    const addr = String(to || '').trim();
    if (!EMAIL_RE.test(addr)) throw Object.assign(new Error('Ongeldig e-mailadres.'), { status: 400 });
    const settings = await this.getSettings();
    const bcc = settings.bcc;
    const extra = CustomerMailService.bccList({ copyBcc: settings.copyBcc });
    const body = `Dit is een testmail van de Ecofinity-cockpit${author ? `, verstuurd door ${author}` : ''}.\n\n`
      + `Komt deze mail aan, dan werkt de koppeling met Microsoft 365 en kunnen klantmails vertrekken vanaf ${this.mailer.from}.`
      + (bcc ? `\n\nEen kopie ging naar ${bcc} (Teamleader).` : '')
      + (extra.length ? `\n\nExtra kopie (bcc) naar: ${extra.join(', ')}.` : '');
    await this.mailer.send({ to: [addr], bcc: CustomerMailService.bccList(settings), subject: 'Testmail Ecofinity-cockpit', ...(await this._compose(body)) });
    return { sent: true, to: addr, from: this.mailer.from };
  }

  async listForProject(projectId) {
    return (await this.pool.query(
      'SELECT phase_code, to_email, subject, status, error, author, sent_at FROM customer_mails WHERE project_id = $1 ORDER BY sent_at DESC LIMIT 50',
      [projectId])).rows;
  }
}

module.exports = CustomerMailService;
