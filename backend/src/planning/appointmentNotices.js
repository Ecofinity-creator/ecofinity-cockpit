/**
 * Planning -> klant: bevestigingsmail bij het inplannen (vinkje, standaard aan) en een
 * WhatsApp-herinnering de avond voor de afspraak (vinkje, standaard aan).
 *
 *  - Mailtekst: Instellingen → Klantmails → "Bevestiging afspraak (Planning)".
 *  - Uitnodiging ("past dit?", klantmail afv): de afspraak wacht op bevestiging. Bevestigt de klant per
 *    mail (antwoord in info@, zie appointmentReplyWatcher) of telefonisch (knop in de Planning), dan
 *    volgt de bevestigingsmail. De WhatsApp-herinnering vertrekt enkel voor een bevestigde afspraak.
 *  - WhatsApp: een door Meta goedgekeurd sjabloon (naam + taal in Instellingen), met
 *    {{1}} aanspreking, {{2}} datum, {{3}} uur. Vertrekt tussen 18:00 en 21:00 de dag ervoor;
 *    is de afspraak intussen verzet of geannuleerd, dan gaat er niets.
 */
const T = require('../mail/mailTemplates');
const { cleanTariffs, tariffText } = require('../regie/tariffs');
const { isRegieDeal } = require('../regie/regieDeal');
const { DEFAULT_REMINDER_TEXT, REMINDER_FIELDS } = require('../whatsapp/whatsappClient');
const { extractContactInfo } = require('../quotes/quoteHelpers');
const { phoneKey } = require('../calls/phoneNumber');

const WA_KEY = 'whatsapp';
/** Enkel deze voornamen komen in {technieker}: wie mee gaat helpen wisselt soms nog last minute. */
const DEFAULT_NAMES = ['Arne', 'Jeffrey', 'Steven', 'Matthias', 'Peter'];
const FALLBACK_TECH = 'een van onze techniekers';
const WA_FROM_HOUR = 18;
const WA_UNTIL_HOUR = 21;
const DAYS = ['zondag', 'maandag', 'dinsdag', 'woensdag', 'donderdag', 'vrijdag', 'zaterdag'];
const fail = (status, message) => Object.assign(new Error(message), { status });
const hhmm = (t) => (t ? String(t).slice(0, 5).replace(/^0/, '') : null);
// pg geeft een DATE terug als lokale middernacht: lokale onderdelen gebruiken (niet toISOString)
const d10 = (v) => {
  if (!v) return null;
  if (v instanceof Date) return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
  return String(v).slice(0, 10);
};

function brusselsNow(now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Brussels', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hour12: false })
    .formatToParts(now).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) % 24 };
}
const addDay = (s, n) => { const d = new Date(`${s}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const dayName = (s) => DAYS[new Date(`${s}T12:00:00Z`).getUTCDay()];
/** "Voorheen: dinsdag 16 december 2026 om 8:00." — leeg als het vroegere tijdstip niet gekend is of gelijk is (pure functie, getest). */
function previousText(before, ev) {
  if (!before || !before.date) return null;
  if (before.date === ev.date && String(before.start || '') === String(ev.start || '') && String(before.end || '') === String(ev.end || '')) return null;
  const uur = before.start ? ` om ${hhmm(before.start)}` : '';
  return `Voorheen: ${dayName(before.date)} ${T.fmtDate(before.date)}${uur}.`;
}
/**
 * Waarvoor komen we? Voor de klant, dus niet gewoon zijn eigen naam (de titel is vaak de klantnaam).
 * Volgorde: titel zonder klantnaam > titel van de deal/het project (zonder klantnaam) > "een bezoek ter plaatse".
 * De beschrijving wordt bewust niet gebruikt: daar staan soms interne notities.
 */
function purposeOf(ev, who = {}) {
  const fold = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const names = [...new Set([...(who.names || []), ev && ev.customer && ev.customer.name].filter(Boolean).map((n) => String(n).trim()))];
  const variants = [];
  for (const n of names) {
    variants.push(n);
    const parts = n.split(/\s+/);
    if (parts.length > 1) variants.push(parts.slice().reverse().join(' '), parts[parts.length - 1], parts[0]);
  }
  variants.push('familie', 'fam.', 'fam', 'dhr.', 'dhr', 'mevr.', 'mevr', 'mevrouw', 'meneer');
  const clean = (s) => {
    let t = ` ${String(s || '').trim()} `;
    for (const v of variants.sort((a, b) => b.length - a.length)) {
      const esc = fold(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`(^|[\\s,;:/()\\-–—])${esc}(?=$|[\\s,;:/()\\-–—])`, 'gi');
      // vergelijken zonder accenten, maar knippen in de originele tekst (zelfde lengte na NFD-fold op tekens zonder accent)
      let m; const folded = fold(t); const cuts = [];
      while ((m = re.exec(folded))) cuts.push([m.index + m[1].length, m.index + m[0].length]);
      for (const [a, b] of cuts.reverse()) t = t.slice(0, a) + t.slice(b);
    }
    return t.replace(/\s+/g, ' ').replace(/^[\s,;:/\-–—]+|[\s,;:/\-–—]+$/g, '').replace(/\(\s*\)/g, '').trim();
  };
  const ok = (s) => s && /[a-z]{3,}/i.test(s);
  const fromTitle = clean(ev && ev.title);
  if (ok(fromTitle)) return lowerFirst(fromTitle);
  const fromDeal = clean(who.dealTitle);
  if (ok(fromDeal)) return lowerFirst(fromDeal);
  return 'een bezoek ter plaatse';
}
/** Mailtekst invullen; bij regiewerk komen de tarieven op {tarieven} of anders onderaan. Pure functie, getest. */
function mailText(tpl, vars, tariffs = null) {
  const own = /\{tarieven\}/.test(tpl.body || ''); const text = tariffs ? tariffText(tariffs) : '';
  const v = vars; const put = (t) => String(t || '').replace(/\{tarieven\}/g, () => text); // leeg mag: geen regiewerk
  const body = T.stripSignature(T.render(put(tpl.body), v)) + (text && !own ? `\n\n${text}` : '');
  return { subject: T.render(put(tpl.subject), v), body: body.replace(/\n{3,}/g, '\n\n') };
}
const lowerFirst = (s) => (/^[A-Z][a-z]/.test(s) ? s[0].toLowerCase() + s.slice(1) : s);

/** Sleutel van het tijdstip dat met de klant vastligt (zelfde vorm als in schema.sql). */
const slotKey = (date, start) => `${d10(date)}|${start ? String(start).slice(0, 5).padStart(5, '0') : ''}`;

/** Uitnodigingsstatus (null = geen uitnodiging verstuurd). */
function inviteOf(r) {
  if (!r || !r.invite_at) return null;
  return { at: r.invite_at, confirmed: !!r.confirmed_at, confirmedAt: r.confirmed_at || null, confirmedBy: r.confirmed_by || null,
    reply: r.reply_at ? { at: r.reply_at, from: r.reply_from || null, text: r.reply_text || '', status: r.reply_status || null } : null };
}
const uurText = (start, end) => (start ? (end ? ` van ${hhmm(start)} tot ${hhmm(end)}` : ` om ${hhmm(start)}`) : '');

/** Gsm-nummer (E.164 zonder +) uit een Teamleader-klant: mobiel eerst, anders een Belgisch 04-nummer. */
function mobileOf(...people) {
  for (const pass of ['mobile', 'any']) {
    for (const p of people) {
      for (const t of (p && p.telephones) || []) {
        if (!t || !t.number || t.type === 'fax') continue;
        const k = phoneKey(t.number);
        if (!k) continue;
        if (pass === 'mobile' ? t.type === 'mobile' : /^324\d{8}$/.test(k)) return k;
      }
    }
  }
  return null;
}

class AppointmentNotices {
  constructor({ pool, client, mailService, whatsapp, agendaSource, agenda = null, regie = null }) {
    Object.assign(this, { pool, client, mailService, whatsapp, agendaSource, agenda, regie });
    this._running = false;
  }

  async waSettings() {
    const r = (await this.pool.query('SELECT value FROM settings WHERE key = $1', [WA_KEY])).rows[0];
    const v = (r && r.value) || {};
    return { enabled: v.enabled !== false, template: v.template || 'herinnering_afspraak', language: v.language || 'nl',
      names: Array.isArray(v.names) ? v.names : DEFAULT_NAMES,
      text: v.text || null, vars: Array.isArray(v.vars) && v.vars.length ? v.vars : ['aanspreking', 'datum', 'uur'], pending: v.pending || null };
  }

  async _writeWa(value) {
    await this.pool.query('INSERT INTO settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [WA_KEY, JSON.stringify(value)]);
    return value;
  }

  async saveWaSettings({ enabled, template, language, names }) {
    const t = String(template || '').trim();
    if (!/^[a-z0-9_]{1,512}$/.test(t)) throw fail(400, 'De sjabloonnaam bestaat enkel uit kleine letters, cijfers en _ (zoals bij Meta).');
    const l = String(language || 'nl').trim();
    if (!/^[a-z]{2}(_[A-Z]{2})?$/.test(l)) throw fail(400, 'Taalcode zoals bij Meta, bv. nl of nl_BE.');
    const cur = await this.waSettings();
    const nm = Array.isArray(names) ? [...new Set(names.map((x) => String(x).trim()).filter(Boolean).map((x) => x.slice(0, 40)))].slice(0, 30) : cur.names;
    return this._writeWa({ ...cur, enabled: enabled !== false, template: t, language: l, names: nm });
  }

  async config() {
    const wa = await this._resolvePending();
    const provider = this.whatsapp ? this.whatsapp.provider || null : null;
    const template = provider === 'telnyx' && this.whatsapp.templateStatus ? await this.whatsapp.templateStatus(wa.template, wa.language) : null;
    return { mail: !!(this.mailService && this.mailService.configured), whatsapp: !!(this.whatsapp && this.whatsapp.configured), provider, template,
      wa: { ...wa, text: wa.text || DEFAULT_REMINDER_TEXT, isDefault: !wa.text }, fields: Object.keys(REMINDER_FIELDS) };
  }

  /**
   * Nieuwe tekst voor de herinnering: velden {aanspreking} {datum} {uur} worden {{1}}, {{2}}, …
   * en gaan als nieuw sjabloon ter goedkeuring naar Meta. Tot de goedkeuring blijft de vorige tekst vertrekken.
   */
  async submitWaText(text, author = null) {
    const t = String(text || '').replace(/\r\n/g, '\n').trim();
    if (t.length < 20) throw fail(400, 'De tekst is te kort.');
    if (t.length > 900) throw fail(400, 'De tekst is te lang (max. 900 tekens).');
    const unknown = [...t.matchAll(/\{([^{}]*)\}/g)].map((m) => m[1]).filter((f) => !(f in REMINDER_FIELDS));
    if (unknown.length) throw fail(400, `Onbekend veld: {${unknown[0]}}. Mogelijk: ${Object.keys(REMINDER_FIELDS).map((f) => `{${f}}`).join(', ')}.`);
    if (/^\{/.test(t) || /\}[\s.!?]*$/.test(t)) throw fail(400, 'WhatsApp laat geen veld toe helemaal aan het begin of einde van de tekst. Zet er een woord voor of na.');
    const vars = [];
    const body = t.replace(/\{(\w+)\}/g, (m, f) => { if (!vars.includes(f)) vars.push(f); return `{{${vars.indexOf(f) + 1}}}`; });
    const cur = await this.waSettings();
    const stamp = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Brussels', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
      .format(new Date()).replace(/\D/g, '').slice(0, 12);
    const name = `herinnering_afspraak_${stamp}`;
    await this.whatsapp.createTemplate({ name, language: cur.language, body, example: vars.map((f) => REMINDER_FIELDS[f]) });
    return this._writeWa({ ...cur, pending: { name, text: t, vars, at: new Date().toISOString(), by: author } });
  }

  /** Is de nieuwe tekst goedgekeurd? Dan wordt ze de actieve. */
  async _resolvePending() {
    const s = await this.waSettings();
    if (!s.pending || !this.whatsapp || !this.whatsapp.templateStatus) return s;
    const st = await this.whatsapp.templateStatus(s.pending.name, s.language);
    if (st && st.status === 'APPROVED') {
      return this._writeWa({ ...s, template: s.pending.name, text: s.pending.text, vars: s.pending.vars, pending: null });
    }
    return { ...s, pending: { ...s.pending, status: st ? st.status : null, reason: st ? st.reason : null } };
  }

  _params(s, v) {
    return s.vars.map((f) => v[f]);
  }

  /** Eén voornaam voor {technieker}: de eerste ingeplande persoon die op de lijst in Instellingen staat. */
  async _whoNames(ev) {
    if (!this.agenda) return null;
    try {
      const allowed = new Map((await this.waSettings()).names.map((n) => [n.toLowerCase(), n]));
      const { users } = await this.agenda.lookups();
      const byId = new Map((users || []).map((u) => [String(u.id), u.name]));
      const names = (ev.tlUserIds || ev.userIds || []).map((id) => byId.get(String(id))).filter(Boolean);
      const extra = ev.extraIds && ev.extraIds.length ? await this.agenda._memberNames(ev.extraIds) : new Map();
      for (const n of [...names, ...extra.values()]) {
        const first = String(n).trim().split(/\s+/)[0].toLowerCase();
        if (allowed.has(first)) return allowed.get(first);
      }
      return null;
    } catch (e) {
      return null;
    }
  }

  /** Klant + contactgegevens: contactpersoon van de deal gaat voor bij een bedrijf. */
  async _who(customer, dealId) {
    if (dealId) {
      const r = await this.mailService._recipient(dealId);
      const lead = r.deal.lead || {};
      const ids = [lead.contact_person, lead.customer].filter((x) => x && x.id);
      const people = [];
      for (const x of ids) {
        // eslint-disable-next-line no-await-in-loop
        try { people.push((await this.client.call(x.type === 'company' ? 'companies.info' : 'contacts.info', { id: x.id })).data); } catch (e) { /* niet bereikbaar */ }
      }
      return { emails: r.emails, aanspreking: r.aanspreking, phone: mobileOf(...people), dealTitle: (r.deal && r.deal.title) || null,
        names: people.map((x) => x && (x.name || [x.first_name, x.last_name].filter(Boolean).join(' '))).filter(Boolean) };
    }
    if (!customer || !customer.id) return { emails: [], aanspreking: 'Beste klant', phone: null };
    const c = (await this.client.call(customer.type === 'company' ? 'companies.info' : 'contacts.info', { id: customer.id })).data || {};
    const info = extractContactInfo(c) || { emails: [] };
    return { emails: [...new Set(info.emails)], aanspreking: T.salutationFor(c).aanspreking, phone: mobileOf(c),
      names: [c.name || [c.first_name, c.last_name].filter(Boolean).join(' ')].filter(Boolean) };
  }

  async get(eventId) {
    const r = (await this.pool.query('SELECT * FROM appointment_notices WHERE event_id = $1', [eventId])).rows[0];
    if (!r) return null;
    return { mailTo: r.mail_to, mailAt: r.mail_at, mailError: r.mail_error, waWanted: r.wa_wanted, waTo: r.wa_to, waStatus: r.wa_status, waAt: r.wa_at, waError: r.wa_error, date: d10(r.date),
      invite: inviteOf(r) };
  }

  /** Uitnodigingsstatus per afspraak (voor de weekweergave). */
  async invites(eventIds) {
    if (!eventIds || !eventIds.length) return new Map();
    const r = await this.pool.query('SELECT event_id, invite_at, confirmed_at, confirmed_by, reply_at, reply_from, reply_text, reply_status FROM appointment_notices WHERE event_id = ANY($1) AND invite_at IS NOT NULL', [eventIds]);
    return new Map(r.rows.map((x) => [x.event_id, inviteOf(x)]));
  }

  /**
   * Afspraken waarvan dag en uur met de klant vastliggen (bevestigingsmail verstuurd of klant akkoord).
   * Is de afspraak intussen verzet zonder nieuwe bevestiging, dan telt ze niet mee.
   */
  async agreed(events) {
    if (!events || !events.length) return new Map();
    const r = await this.pool.query('SELECT event_id, agreed_for, agreed_at FROM appointment_notices WHERE event_id = ANY($1) AND agreed_for IS NOT NULL', [events.map((e) => e.id)]);
    const by = new Map(r.rows.map((x) => [x.event_id, x]));
    return new Map(events.filter((e) => by.has(e.id) && by.get(e.id).agreed_for === slotKey(e.date, e.start)).map((e) => [e.id, { at: by.get(e.id).agreed_at || null }]));
  }

  async _setAgreed(eventId, key) {
    await this.pool.query('UPDATE appointment_notices SET agreed_for = $2, agreed_at = CASE WHEN $2::text IS NULL THEN NULL ELSE now() END WHERE event_id = $1', [eventId, key]);
  }

  /** Openstaande uitnodigingen (nog niet bevestigd, nog niet voorbij) die naar dit adres gemaild werden. */
  async pendingInvitesFor(address, today = brusselsNow().date) {
    const r = await this.pool.query(
      `SELECT n.*, m.to_email FROM appointment_notices n
       JOIN customer_mails m ON m.project_id = 'agenda:' || n.event_id AND m.phase_code = 'afv' AND m.status = 'sent'
       WHERE n.invite_at IS NOT NULL AND n.confirmed_at IS NULL AND n.date >= $1
       ORDER BY n.invite_at DESC`, [today]);
    const seen = new Set();
    return r.rows.filter((x) => {
      const hit = String(x.to_email || '').split(/[;,]/).map((a) => a.trim().toLowerCase()).includes(address);
      if (!hit || seen.has(x.event_id)) return false;
      seen.add(x.event_id);
      return true;
    });
  }

  /** Antwoord van de klant dat nagekeken moet worden. */
  async setReply(eventId, { at, from, text, status }) {
    await this.pool.query('UPDATE appointment_notices SET reply_at = $2, reply_from = $3, reply_text = $4, reply_status = $5 WHERE event_id = $1',
      [eventId, at || new Date().toISOString(), from || null, String(text || '').slice(0, 2000), status || null]);
  }

  /**
   * Klant gaat akkoord met de uitnodiging (per mail of telefonisch): bevestigd + bevestigingsmail (afs).
   * confirmed=false trekt de bevestiging in (terug "wacht op bevestiging").
   */
  async confirm(eventId, { confirmed = true, mail = true, author = null } = {}) {
    const r = (await this.pool.query('SELECT * FROM appointment_notices WHERE event_id = $1', [eventId])).rows[0];
    if (!r || !r.invite_at) throw fail(404, 'Voor deze afspraak werd geen uitnodiging verstuurd.');
    if (!confirmed) {
      await this.pool.query('UPDATE appointment_notices SET confirmed_at = NULL, confirmed_by = NULL WHERE event_id = $1', [eventId]);
      await this._setAgreed(eventId, null);
      return { ok: true, confirmed: false };
    }
    await this.pool.query('UPDATE appointment_notices SET confirmed_at = now(), confirmed_by = $2 WHERE event_id = $1', [eventId, author]);
    await this._setAgreed(eventId, slotKey(r.date, r.start_time));
    const out = { ok: true, confirmed: true, mail: null };
    if (mail) {
      const date = d10(r.date);
      const ev = { title: r.title, date, endDate: d10(r.end_date) || date, start: r.start_time, end: r.end_time, customer: r.customer, dealId: r.deal_id };
      try { out.mail = await this._sendMail(eventId, ev, await this._who(ev.customer, ev.dealId), author, null); } catch (e) { out.mail = { error: e.message }; }
    }
    return out;
  }

  /**
   * Na het bewaren van een afspraak. ev: {title, date, start, end, customer, dealId}.
   * mail: nu een bevestiging sturen; whatsapp: herinnering de avond ervoor (of niet meer).
   */
  async notify(eventId, ev, { mail = false, invite = false, whatsapp = false, author = null, changed = false, previous = null } = {}) {
    if (!eventId || !ev || !ev.date) throw fail(400, 'Afspraak ontbreekt.');
    if (!ev.customer && !ev.dealId) {
      if (mail || invite || whatsapp) throw fail(400, 'Kies eerst een klant: zonder klant kan er geen bevestiging vertrekken.');
      return { mail: null, whatsapp: null };
    }
    const prev = (await this.pool.query('SELECT date, start_time, end_time, wa_status FROM appointment_notices WHERE event_id = $1', [eventId])).rows[0];
    // vroeger tijdstip voor de mail "Afspraak gewijzigd": wat de Planning doorgaf, anders wat we eerder bewaarden
    const before = previous && previous.date ? { date: String(previous.date).slice(0, 10), start: previous.start || null, end: previous.end || null }
      : prev ? { date: d10(prev.date), start: prev.start_time || null, end: prev.end_time || null } : null;
    const moved = prev && (d10(prev.date) !== ev.date || String(prev.start_time || '') !== String(ev.start || ''));
    await this.pool.query(
      `INSERT INTO appointment_notices (event_id, customer, deal_id, title, date, start_time, end_time, wa_wanted, author, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, now())
       ON CONFLICT (event_id) DO UPDATE SET customer = EXCLUDED.customer, deal_id = EXCLUDED.deal_id, title = EXCLUDED.title, date = EXCLUDED.date,
         start_time = EXCLUDED.start_time, end_time = EXCLUDED.end_time, wa_wanted = EXCLUDED.wa_wanted, author = EXCLUDED.author, updated_at = now(),
         wa_status = CASE WHEN $10 THEN NULL ELSE appointment_notices.wa_status END,
         wa_error = CASE WHEN $10 THEN NULL ELSE appointment_notices.wa_error END`,
      [eventId, ev.customer ? JSON.stringify(ev.customer) : null, ev.dealId || null, ev.title || null, ev.date, ev.start || null, ev.end || null, !!whatsapp, author, !!moved]);
    const whoNames = await this._whoNames(ev);
    await this.pool.query('UPDATE appointment_notices SET who_names = $2, end_date = $3 WHERE event_id = $1', [eventId, whoNames, ev.endDate || ev.date]);
    const out = { mail: null, whatsapp: whatsapp ? { planned: `${addDay(ev.date, -1)} ${WA_FROM_HOUR}:00` } : null };
    let who = null;
    if (mail || invite || whatsapp) who = await this._who(ev.customer, ev.dealId);
    if (whatsapp && !who.phone) out.whatsapp = { error: 'Geen gsm-nummer bij de klant in Teamleader.' };
    if (invite) {
      // uitnodiging: wacht (opnieuw) op bevestiging van de klant
      out.mail = await this._sendMail(eventId, ev, who, author, null, 'afv');
      if (out.mail && out.mail.sent) {
        await this.pool.query('UPDATE appointment_notices SET invite_at = now(), confirmed_at = NULL, confirmed_by = NULL, reply_at = NULL, reply_from = NULL, reply_text = NULL, reply_status = NULL WHERE event_id = $1', [eventId]);
        await this._setAgreed(eventId, null);
        out.invite = { pending: true };
        if (whatsapp && out.whatsapp && !out.whatsapp.error) out.whatsapp = { planned: 'na bevestiging door de klant' };
      }
    } else if (mail) {
      out.mail = await this._sendMail(eventId, ev, who, author, changed ? { before } : null);
      if (out.mail && out.mail.sent) await this._setAgreed(eventId, slotKey(ev.date, ev.start));
      // een (nieuwe) bevestiging maakt een openstaande uitnodiging bevestigd
      if (out.mail && out.mail.sent) await this.pool.query('UPDATE appointment_notices SET confirmed_at = COALESCE(confirmed_at, now()), confirmed_by = COALESCE(confirmed_by, $2) WHERE event_id = $1 AND invite_at IS NOT NULL', [eventId, author]);
    }
    return out;
  }

  /** Mail zoals ze zou vertrekken, zonder iets te versturen. mode: confirm | invite | changed; rates: tarieven uit het venster. */
  async preview(ev, { mode = 'confirm', previous = null, rates = null } = {}) {
    if (!ev.customer && !ev.dealId) throw fail(400, 'Kies eerst een klant.');
    const code = { invite: 'afv', changed: 'afsw' }[mode] || 'afs';
    const who = await this._who(ev.customer, isRegieDeal(ev.dealId) && ev.customer ? null : ev.dealId);
    const tpl = T.resolveTemplate(await this.mailService.listTemplates(), code, []);
    if (!tpl || !tpl.enabled) throw fail(409, 'Deze mail staat uit in Instellingen → Klantmails.');
    const own = !rates && this.regie ? await this.regie.tariffsFor(ev.dealId) : null;
    return { to: who.emails.slice(0, 2), ...mailText(tpl, this._vars(ev, who, previous), rates ? cleanTariffs(rates) : own && own.rates) };
  }

  _vars(ev, who, before) {
    const multi = ev.endDate && ev.endDate !== ev.date;
    return {
      aanspreking: who.aanspreking, afspraak: purposeOf(ev, who),
      afspraakdatum: multi ? `${dayName(ev.date)} ${T.fmtDate(ev.date)} tot en met ${dayName(ev.endDate)} ${T.fmtDate(ev.endDate)}` : `${dayName(ev.date)} ${T.fmtDate(ev.date)}`,
      uur: (multi ? ', telkens' : '') + uurText(ev.start, ev.end),
      vorigeafspraak: previousText(before, ev),
    };
  }

  async _sendMail(eventId, ev, who, author, change = null, forceCode = null) {
    const ms = this.mailService;
    if (!ms || !ms.configured) return { error: 'Mailen is niet ingesteld (Microsoft 365).' };
    if (!who.emails.length) {
      await this.pool.query('UPDATE appointment_notices SET mail_error = $2 WHERE event_id = $1', [eventId, 'geen e-mailadres']);
      return { error: 'Geen e-mailadres bij de klant in Teamleader.' };
    }
    const code = forceCode || (change ? 'afsw' : 'afs');
    const tpl = T.resolveTemplate(await ms.listTemplates(), code, []);
    const label = { afsw: 'Afspraak gewijzigd', afs: 'Bevestiging afspraak', afv: 'Uitnodiging afspraak' }[code];
    if (!tpl || !tpl.enabled) return { error: `De mail "${label}" staat uit in Instellingen.` };
    // regiewerk: de tarieven die op het project staan gaan mee, zo factureren we wat de klant gelezen heeft
    const rg = this.regie ? await this.regie.tariffsFor(ev.dealId) : null;
    const { subject, body } = mailText(tpl, this._vars(ev, who, change && change.before), rg && rg.rates);
    const missing = [...new Set([...T.missingFields(subject), ...T.missingFields(body)])];
    if (missing.length) return { error: `De mailtekst gebruikt velden die hier niet bestaan: ${missing.join(', ')}.` };
    const bcc = ms.constructor.bccList(await ms.getSettings());
    const to = who.emails.slice(0, 2);
    const log = (status, error) => this.pool.query(
      `INSERT INTO customer_mails (project_id, deal_id, phase_code, to_email, subject, body, status, error, author) VALUES ($1,$2,$9,$3,$4,$5,$6,$7,$8)`,
      [`agenda:${eventId}`, ev.dealId || null, to.join(', '), subject, body, status, error, author, code]).catch(() => {});
    try {
      await ms.mailer.send({ to, bcc, subject, ...(await ms._compose(body)) });
    } catch (err) {
      await log('failed', String(err.message).slice(0, 500));
      await this.pool.query('UPDATE appointment_notices SET mail_error = $2 WHERE event_id = $1', [eventId, String(err.message).slice(0, 300)]);
      return { error: err.message };
    }
    await log('sent', null);
    if (rg) await this.regie.markTold(ev.dealId, { to: to.join(', '), rates: rg.rates }).catch((e) => console.warn('[agenda] tarieven meegedeeld:', e.message));
    await this.pool.query('UPDATE appointment_notices SET mail_to = $2, mail_at = now(), mail_error = NULL WHERE event_id = $1', [eventId, to.join(', ')]);
    return { sent: true, to };
  }

  /** Afspraak geannuleerd: geen herinnering meer. */
  async cancel(eventId) {
    await this.pool.query("UPDATE appointment_notices SET wa_status = 'skipped', wa_error = 'afspraak geannuleerd' WHERE event_id = $1 AND wa_status IS NULL", [eventId]);
  }

  /** Klopt de afspraak nog? (Teamleader: niet geannuleerd en zelfde dag). Lokale afspraken: ja. */
  async _stillOn(n) {
    if (!/^[0-9a-f-]{36}$/i.test(n.event_id) || !this.client) return true;
    try {
      const e = (await this.client.call('events.info', { id: n.event_id })).data || {};
      if (e.cancelled || e.status === 'cancelled') return false;
      const start = e.starts_at ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Brussels' }).format(new Date(e.starts_at)) : null;
      return !start || start === d10(n.date);
    } catch (err) {
      return !(err.response && err.response.status === 404);
    }
  }

  /** Elke 5 minuten: herinneringen voor morgen, tussen 18:00 en 21:00. */
  async runReminders(now = new Date()) {
    if (this._running || !this.whatsapp || !this.whatsapp.configured) return { skipped: true };
    const bn = brusselsNow(now);
    if (bn.hour < WA_FROM_HOUR || bn.hour >= WA_UNTIL_HOUR) return { skipped: true };
    const s = await this._resolvePending().catch(() => this.waSettings());
    if (!s.enabled) return { skipped: true };
    this._running = true;
    let sent = 0;
    try {
      // uitnodiging nog niet bevestigd: geen herinnering "we komen zoals afgesproken"
      const due = (await this.pool.query('SELECT * FROM appointment_notices WHERE wa_wanted AND wa_status IS NULL AND date = $1 AND (invite_at IS NULL OR confirmed_at IS NOT NULL) LIMIT 50', [addDay(bn.date, 1)])).rows;
      for (const n of due) {
        // eslint-disable-next-line no-await-in-loop
        const mark = (status, error, to = null) => this.pool.query('UPDATE appointment_notices SET wa_status = $2, wa_error = $3, wa_to = COALESCE($4, wa_to), wa_at = now() WHERE event_id = $1', [n.event_id, status, error, to]);
        try {
          // eslint-disable-next-line no-await-in-loop
          if (!(await this._stillOn(n))) { await mark('skipped', 'afspraak verzet of geannuleerd'); continue; } // eslint-disable-line no-await-in-loop
          // eslint-disable-next-line no-await-in-loop
          const who = await this._who(n.customer, n.deal_id);
          if (!who.phone) { await mark('failed', 'geen gsm-nummer bij de klant'); continue; } // eslint-disable-line no-await-in-loop
          // eslint-disable-next-line no-await-in-loop
          await this.whatsapp.sendTemplate({ to: who.phone, template: s.template, language: s.language,
            params: this._params(s, { aanspreking: who.aanspreking, datum: `${dayName(d10(n.date))} ${T.fmtDate(d10(n.date))}`, uur: uurText(n.start_time, n.end_time).trim() || 'op het afgesproken uur',
              technieker: n.who_names || FALLBACK_TECH, afspraak: purposeOf({ title: n.title, customer: n.customer }, who) }) });
          await mark('sent', null, who.phone); // eslint-disable-line no-await-in-loop
          sent += 1;
        } catch (err) {
          console.warn(`[whatsapp] ${n.event_id}:`, err.message);
          await mark('failed', String(err.message).slice(0, 300)); // eslint-disable-line no-await-in-loop
        }
      }
      return { sent, due: due.length };
    } finally { this._running = false; }
  }

  /** Testbericht vanuit Instellingen. */
  async test(number) {
    const to = phoneKey(number);
    if (!to) throw fail(400, 'Ongeldig gsm-nummer.');
    const s = await this.waSettings();
    const morgen = addDay(brusselsNow().date, 1);
    await this.whatsapp.sendTemplate({ to, template: s.template, language: s.language, params: this._params(s, { aanspreking: 'Beste Steven', datum: `${dayName(morgen)} ${T.fmtDate(morgen)}`, uur: 'van 8:00 tot 12:00', technieker: 'Arne', afspraak: 'plaatsing warmtepomp' }) });
    return { sent: true, to: `+${to}` };
  }
}

module.exports = { mailText, purposeOf, AppointmentNotices, mobileOf, brusselsNow, previousText };
