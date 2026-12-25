/**
 * Automatische herinnering aan klanten van wie het rijksregisternummer en/of de EAN nog ontbreekt.
 *  - vóór de keuring (voorgestelde of bevestigde dag in de toekomst): RRN en EAN, zodat de keurder de EAN op tijd heeft;
 *  - na de keuring (verslag nog aan te melden bij Fluvius): enkel het rijksregisternummer (particulieren).
 * Vertrekt N dagen (standaard 4, 0 = uit) na onze laatste vraag of het laatste antwoord van de klant, op werkdagen 9–17 u,
 * hoogstens 2 keer per vraag en één mail per klant. Vlak voor het versturen wordt nagekeken in Teamleader.
 * De tekst staat in Instellingen → Klantmails (code 'kh'); die mail uitzetten stopt ook de herinneringen.
 */
const { longDate } = require('./inspectionService');
const { isHoliday } = require('../planning/outOfOfficeService');
const T = require('../mail/mailTemplates');

const MAX_REMINDERS = 2;
const PER_RUN = 10;
const FMT = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Brussels', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
const local = (now) => { const [day, time] = FMT.format(now).split(' '); return { day, hour: Number(time.slice(0, 2)), week: new Date(`${day}T12:00:00Z`).getUTCDay() }; };

/** Werkdag tussen 9 en 17 u, Brusselse tijd (pure functie, getest). */
function mailTime(now = new Date()) {
  const { day, hour, week } = local(now);
  return week >= 1 && week <= 5 && !isHoliday(day) && hour >= 9 && hour < 17;
}

/** Zinnen voor de mail (pure functie, getest). */
function reminderText({ stage, status, day, need }) {
  const items = [];
  if (need.rrn) items.push('- uw rijksregisternummer (achterkant van uw identiteitskaart): nodig om uw installatie na de keuring aan te melden bij Fluvius;');
  if (need.ean) items.push('- de EAN-code van uw elektriciteitsaansluiting (op uw energiefactuur, 18 cijfers, begint met 54): de keurder heeft die nodig voor het keuringsverslag;');
  const last = items.length - 1; items[last] = items[last].replace(/;$/, '.');
  const d = day ? longDate(day) : null;
  return {
    herinneringszin: stage === 'na' ? 'Uw installatie is gekeurd en in orde. Wij melden ze graag in uw naam aan bij netbeheerder Fluvius, zodat u daar zelf niets voor hoeft te doen.'
      : status === 'sent' ? `Enkele dagen geleden stelden wij voor om uw installatie te laten keuren op ${d}. Via onderstaande link laat u ons ook weten of die dag past.`
        : `De keuring van uw installatie staat gepland op ${d}. Graag bezorgen wij de keurder vooraf alle gegevens.`,
    ontbrekend: items.join('\n'),
  };
}

class DataReminders {
  constructor({ pool, inspections, mailService, ensureCustomer = null }) {
    Object.assign(this, { pool, inspections, mailService, ensureCustomer }); this._running = false;
  }

  async days() {
    const n = Number((await this.inspections.days.defaults()).reminderDays);
    return Number.isInteger(n) && n >= 0 ? n : 4;
  }

  /** Aanvragen met ontbrekende gegevens waar al naar gevraagd is, met de laatste vraag en het aantal herinneringen sindsdien. */
  async _open(day) {
    return (await this.pool.query(
      `SELECT x.*, (SELECT count(*)::int FROM customer_mails m WHERE m.project_id = x.project_id AND m.phase_code = 'kh' AND m.status = 'sent' AND m.sent_at > x.asked_at) AS reminders,
              (SELECT max(m.sent_at) FROM customer_mails m WHERE m.project_id = x.project_id AND m.phase_code = 'kh') AS tried_at
         FROM (SELECT q.project_id, q.status, COALESCE(p.project_title, q.description, 'Losse keuring') AS project_title,
                 to_char(COALESCE(q.chosen_day, q.proposed_day), 'YYYY-MM-DD') AS day, q.data_reply_at,
                 COALESCE(d.customer_tl_id, q.customer_tl_id) AS customer_tl_id, COALESCE(d.customer_tl_type, q.customer_tl_type) AS customer_tl_type, COALESCE(p.closed, FALSE) AS closed,
                 EXISTS (SELECT 1 FROM inspection_reports r WHERE r.project_id = q.project_id AND r.fluvius_status = 'todo' AND r.result = 'conform') AS to_register,
                 (SELECT max(m.sent_at) FROM customer_mails m WHERE m.project_id = q.project_id AND m.phase_code IN ('kp','ku','kr') AND m.status = 'sent') AS asked_at
               FROM inspection_requests q LEFT JOIN projects p ON p.project_id = q.project_id LEFT JOIN deals d ON d.deal_id = p.deal_id
              WHERE q.status IN ('sent','confirmed') AND q.rrn_issue IS NULL
                AND ((NOT q.rrn_ok AND q.rrn_pending IS NULL) OR (NOT q.ean_ok AND q.ean_pending IS NULL))) x
        WHERE x.asked_at IS NOT NULL AND (x.to_register OR (NOT x.closed AND x.day > $1))
        ORDER BY x.day`, [day])).rows;
  }

  async run(now = new Date()) {
    if (this._running || !mailTime(now) || !this.mailService || !this.mailService.configured) return { sent: 0 };
    this._running = true;
    try {
      const wait = await this.days();
      if (!wait) return { sent: 0 };
      const rows = await this._open(local(now).day);
      // klant met meerdere projecten: één mail, en een recente mail voor het ene project telt ook voor het andere
      const groups = new Map();
      for (const r of rows) { const k = r.customer_tl_id || r.project_id; groups.set(k, [...(groups.get(k) || []), r]); }
      const ms = (v) => (v ? new Date(v).getTime() : 0);
      let sent = 0; let tried = 0;
      for (const list of groups.values()) {
        const last = Math.max(...list.flatMap((r) => [ms(r.asked_at), ms(r.tried_at), ms(r.data_reply_at)]));
        if (now.getTime() - last < wait * 864e5 || Math.max(...list.map((r) => r.reminders)) >= MAX_REMINDERS) continue;
        if (tried >= PER_RUN) break;
        tried += 1;
        for (const r of list) {
          // eslint-disable-next-line no-await-in-loop
          const ok = await this._remind(r).catch((e) => { console.warn(`[keuring] herinnering gegevens ${r.project_id}:`, e.message); return e.tried ? 'stop' : false; });
          if (ok === true) sent += 1;
          if (ok) break;
        }
      }
      if (sent) console.log(`[keuring] ${sent} herinnering(en) voor ontbrekende gegevens verstuurd`);
      return { sent };
    } finally { this._running = false; }
  }

  async _remind(r) {
    if (!r.customer_tl_id && this.ensureCustomer) await this.ensureCustomer(r.project_id);
    // niet kunnen nakijken in Teamleader = niets versturen: misschien staat het er al
    const m = await this.inspections._missingChecked(r.project_id);
    if (!m) return false;
    const company = r.customer_tl_type === 'company';
    const need = { rrn: m.rrn && !company, ean: m.ean && !r.to_register };
    if (!need.rrn && !need.ean) return false;
    const extra = { ...reminderText({ stage: r.to_register ? 'na' : 'voor', status: r.status, day: r.day, need }), keuringslink: await this.inspections.askLink(r.project_id) };
    const pv = await this.mailService.preview(r.project_id, 'kh', T.typeKeysFor(r.project_title), extra);
    if (!pv.applicable || pv.enabled === false || !(pv.to || []).length || (pv.missing || []).length) return false;
    try { await this.mailService.send(r.project_id, { phaseCode: 'kh', to: pv.to, subject: pv.subject, body: pv.body, author: 'automatische herinnering' }); } catch (e) { e.tried = true; throw e; }
    return true;
  }
}

module.exports = { DataReminders, mailTime, reminderText };
