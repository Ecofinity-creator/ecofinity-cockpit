/**
 * Antwoorden op het voorstel van uitvoeringsdatum lezen in de infobox (info@ecofinity.eu, het adres
 * waarvan de voorstelmail vertrekt).
 *
 * Een nieuwe mail in Postvak IN hoort bij een voorstel als:
 *   - de afzender een adres is waarnaar een voorstel (klantmail 05v) gestuurd werd, en
 *   - dat project nog op "Uitvoering ingepland" staat en niet bevestigd is, en
 *   - het onderwerp "uitvoeringsdatum" bevat of een antwoord is (RE:/Antw:/AW:).
 *
 * Dan:
 *   - ALTIJD: het antwoord komt als notitie op de deal in Teamleader (de mail blijft in de mailbox);
 *   - duidelijk akkoord (replyClassifier) -> afspraak op bevestigd + bevestigingsmail (klantmail 05);
 *   - anders -> kaart toont "antwoord klant — nakijken" met de tekst.
 * Enkel lezen in de mailbox (Application Mail.Read, beperkt tot die mailbox — zie README).
 */
const { MailboxWatcher, cleanText, isAutomatic } = require('../mail/mailboxWatcher');
const { classifyReply } = require('./replyClassifier');
const T = require('../mail/mailTemplates');

const FMT_STAMP = new Intl.DateTimeFormat('nl-BE', { timeZone: 'Europe/Brussels', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const REPLY_SUBJECT = /^\s*(re|antw|aw|sv|réf|ref)\s*:/i;
const norm = (a) => String(a || '').trim().toLowerCase();

class AppointmentReplyWatcher extends MailboxWatcher {
  constructor({ mailer, mailbox, pool, appointments, mailService, notes, fetchImpl }) {
    super({ mailer, mailbox, pool, quoteService: null, client: null, fetchImpl });
    this.statePrefix = 'apreply';
    this.appointments = appointments;
    this.mailService = mailService;
    this.notes = notes; // { addDealNote(dealId, text) }
  }

  /** Projecten met een openstaand voorstel naar dit adres (meest recente voorstel eerst). */
  async _pendingFor(address) {
    const r = await this.pool.query(
      `SELECT a.project_id, p.deal_id, p.project_title, d.title AS deal_title, d.customer, a.proposed_at, m.to_email
       FROM project_appointments a
       JOIN projects p ON p.project_id = a.project_id
       LEFT JOIN deals d ON d.deal_id = p.deal_id
       JOIN customer_mails m ON m.project_id = a.project_id AND m.phase_code = '05v' AND m.status = 'sent'
       WHERE a.confirmed_at IS NULL AND p.current_phase_code = '05' AND COALESCE(p.closed, FALSE) = FALSE
       ORDER BY a.proposed_at DESC NULLS LAST`);
    const seen = new Set();
    return r.rows.filter((x) => {
      const hit = String(x.to_email || '').split(/[;,]/).map(norm).includes(address);
      if (!hit || seen.has(x.project_id)) return false;
      seen.add(x.project_id);
      return true;
    });
  }

  async _handle(m, stats) {
    const key = `apreply:${m.internetMessageId || m.id}`;
    if ((await this.pool.query('SELECT 1 FROM mail_followup_seen WHERE message_key = $1', [key])).rows.length) return;
    const from = norm(m.from && m.from.emailAddress && m.from.emailAddress.address);
    const subject = String(m.subject || '');
    // offerte-mailreeks: antwoordt de klant (op wat dan ook), dan stoppen de opvolgmails
    if (from && this.funnel) {
      try { const n = await this.funnel.stopForReply(from); if (n) stats.funnelStopped = (stats.funnelStopped || 0) + n; } catch (e) { stats.errors.push(`offertemails: ${e.message}`); }
    }
    // rijksregisternummer in een antwoord op een keuringsmail → klantfiche in Teamleader
    if (from && this.rrn) {
      try { const x = await this.rrn.handle({ address: from, key: m.internetMessageId || m.id, at: m.receivedDateTime || null, getText: () => this._rawText(m) }); if (x && x.saved) stats.rrn = (stats.rrn || 0) + 1; } catch (e) { stats.errors.push(`rijksregisternummer: ${e.message}`); }
    }
    if (!from || !(/uitvoeringsdatum|afspraak/i.test(subject) || REPLY_SUBJECT.test(subject))) return;
    const pending = /uitvoeringsdatum/i.test(subject) || !/afspraak/i.test(subject) ? await this._pendingFor(from) : [];
    if (!pending.length) { await this._handleInvite(m, from, subject, key, stats); return; }
    // meerdere openstaande voorstellen voor dezelfde klant: enkel het meest recente, en altijd laten nakijken
    const ap = pending[0];
    const text = await this._messageText(m);
    const when = m.receivedDateTime || new Date().toISOString();
    const verdict = pending.length > 1 ? { decision: 'review', reason: 'meerdere voorstellen open voor deze klant' } : classifyReply(text);
    stats.replies += 1;

    // 1. mail bewaren bij de deal (Teamleader-notitie)
    try {
      const stamp = FMT_STAMP.format(new Date(when));
      await this.notes.addDealNote(ap.deal_id, `✉ Antwoord klant op voorstel uitvoeringsdatum (${from}) – ${stamp}\nOnderwerp: ${subject || '(geen onderwerp)'}\n\n${text}`.slice(0, 5000));
    } catch (e) { stats.errors.push(`notitie deal ${ap.deal_id}: ${e.message}`); }

    // 2. bevestigen of laten nakijken
    let status = 'review';
    if (verdict.decision === 'confirm') {
      await this.appointments.setConfirmed(ap.project_id, { confirmed: true, author: 'klant via mail' });
      status = 'auto-confirmed';
      stats.confirmed += 1;
      try {
        const pv = await this.mailService.preview(ap.project_id, '05', T.typeKeysFor(ap.project_title, ap.deal_title));
        if (pv.applicable && pv.enabled && pv.configured && !pv.alreadySent && pv.to.length && !pv.missing.length) {
          await this.mailService.send(ap.project_id, { phaseCode: '05', to: pv.to, subject: pv.subject, body: pv.body, author: 'automatisch (antwoord klant)' });
          status = 'auto-confirmed+mail';
          stats.mailed += 1;
        } else if (pv.applicable && pv.enabled && !pv.alreadySent) {
          status = 'auto-confirmed, bevestigingsmail niet verstuurd';
        }
      } catch (e) {
        status = 'auto-confirmed, bevestigingsmail mislukt';
        stats.errors.push(`bevestigingsmail ${ap.project_id}: ${e.message}`);
      }
    } else stats.review += 1;
    await this.pool.query(
      'UPDATE project_appointments SET reply_at = $2, reply_from = $3, reply_text = $4, reply_status = $5 WHERE project_id = $1',
      [ap.project_id, when, from, text.slice(0, 2000), status === 'review' ? `review: ${verdict.reason}` : status]);
    await this.pool.query('INSERT INTO mail_followup_seen (message_key, deal_ids) VALUES ($1, $2) ON CONFLICT DO NOTHING', [key, [ap.deal_id]]);
    console.log(`[afspraak] antwoord van ${from} voor project ${ap.project_id}: ${status === 'review' ? `nakijken (${verdict.reason})` : status}`);
  }

  /** Antwoord op een uitnodiging uit de Planning (klantmail afv). */
  async _handleInvite(m, from, subject, key, stats) {
    if (!this.notices) return;
    const pending = await this.notices.pendingInvitesFor(from);
    if (!pending.length) return;
    const inv = pending[0];
    const text = await this._messageText(m);
    const when = m.receivedDateTime || new Date().toISOString();
    const verdict = pending.length > 1 ? { decision: 'review', reason: 'meerdere uitnodigingen open voor deze klant' } : classifyReply(text);
    stats.replies += 1;
    if (inv.deal_id && this.notes) {
      try {
        const stamp = FMT_STAMP.format(new Date(when));
        await this.notes.addDealNote(inv.deal_id, `✉ Antwoord klant op voorstel afspraak (${from}) – ${stamp}\nOnderwerp: ${subject || '(geen onderwerp)'}\n\n${text}`.slice(0, 5000));
      } catch (e) { stats.errors.push(`notitie deal ${inv.deal_id}: ${e.message}`); }
    }
    let status = `review: ${verdict.reason}`;
    if (verdict.decision === 'confirm') {
      try {
        const out = await this.notices.confirm(inv.event_id, { confirmed: true, mail: true, author: 'klant via mail' });
        status = out.mail && out.mail.sent ? 'auto-confirmed+mail' : 'auto-confirmed, bevestigingsmail niet verstuurd';
        stats.confirmed += 1;
        if (out.mail && out.mail.sent) stats.mailed += 1;
      } catch (e) { status = 'auto-confirmed, bevestigingsmail mislukt'; stats.errors.push(`uitnodiging ${inv.event_id}: ${e.message}`); }
    } else stats.review += 1;
    await this.notices.setReply(inv.event_id, { at: when, from, text, status });
    await this.pool.query('INSERT INTO mail_followup_seen (message_key, deal_ids) VALUES ($1, $2) ON CONFLICT DO NOTHING', [key, inv.deal_id ? [inv.deal_id] : []]);
    console.log(`[afspraak] antwoord van ${from} op uitnodiging ${inv.event_id}: ${status}`);
  }

  async run() {
    if (!this.configured) return { skipped: true, reason: 'niet ingesteld' };
    if (this._running) return { skipped: true, reason: 'ronde loopt al' };
    this._running = true;
    const stats = { at: new Date().toISOString(), messages: 0, replies: 0, confirmed: 0, mailed: 0, review: 0, errors: [] };
    try {
      const all = (await this._newMessages('inbox')).filter((m) => !m.isDraft);
      // orderbevestigingen en leveringsmails van leveranciers (ook van no-reply-adressen)
      if (this.deliveries && all.length) {
        try { stats.deliveries = await this.deliveries.handleInbox(all, { fullText: (m) => this._fullText(m), mailbox: this.mailbox }); } catch (e) { stats.errors.push(`leveringen: ${e.message}`); }
      }
      const msgs = all.filter((m) => !isAutomatic(m));
      stats.messages = msgs.length;
      for (const m of msgs) {
        // eslint-disable-next-line no-await-in-loop
        try { await this._handle(m, stats); } catch (e) { stats.errors.push(e.message); }
      }
    } catch (e) {
      stats.errors.push(e.message);
      console.warn('[afspraak] infobox lezen mislukt:', e.message);
    } finally { this._running = false; }
    this.lastRun = stats;
    return stats;
  }
}

module.exports = { AppointmentReplyWatcher, cleanText };
