/**
 * Offerte-opvolging via een bezoek: afgelopen afspraken uit de agenda (Teamleader of cockpit) bij een
 * klant met openstaande offertes worden als voorstel getoond in Offertes. Eén klik registreert het
 * bezoek als opvolging op ALLE openstaande offertes van die klant (notitie in Teamleader, telt mee
 * in het scorebord). Enkel bezoeken van ná de offerte: het plaatsbezoek waarna de offerte gemaakt werd
 * is geen opvolging. Nooit automatisch: een bezoek kan over iets anders gaan ("niet over de offerte").
 */
const { brusselsToUtc } = require('../planning/appointmentService');

const LOOKBACK_DAYS = 14;
const NO_QUOTE_TTL_MS = 10 * 60 * 1000;
const FMT_BE = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Brussels' });
const FMT_BE_TIME = new Intl.DateTimeFormat('nl-BE', { timeZone: 'Europe/Brussels', hour: '2-digit', minute: '2-digit', hour12: false });
const addDays = (d, n) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const fail = (status, message) => Object.assign(new Error(message), { status });
const ID_RE = /^[A-Za-z0-9-]{1,64}$/;

/**
 * Voorstellen opbouwen (pure functie, getest).
 * quoteDates: Map dealId -> datum van de eerste offerte (null = nog geen offerte). Staat een deal er
 * niet in, dan geldt de aanmaakdatum van de deal.
 */
function buildSuggestions({ events, quotes, handled, users, now, quoteDates = new Map() }) {
  const today = FMT_BE.format(now);
  const nowHm = FMT_BE_TIME.format(now);
  const byCustomer = new Map();
  for (const q of quotes) {
    if (!q.customerRef || !q.customerRef.id) continue;
    if (!byCustomer.has(q.customerRef.id)) byCustomer.set(q.customerRef.id, []);
    byCustomer.get(q.customerRef.id).push(q);
  }
  const names = new Map((users || []).map((u) => [u.id, u.name]));
  const out = [];
  for (const e of events) {
    if (!e.customer || !e.customer.id || handled.has(String(e.id))) continue;
    const visitAt = new Date(brusselsToUtc(e.date, e.start));
    const quotedBefore = (q) => {
      const at = quoteDates.has(q.dealId) ? quoteDates.get(q.dealId) : (q.createdAt || 0);
      return at !== null && new Date(at) <= visitAt;
    };
    const open = (byCustomer.get(e.customer.id) || []).filter(quotedBefore);
    if (!open.length) continue;
    // enkel afgelopen afspraken (vandaag: als het einduur voorbij is)
    if (e.endDate > today || (e.endDate === today && e.end > nowHm)) continue;
    // al opgevolgd na het bezoek (bv. met de hand)? Dan niet meer voorstellen.
    const notYet = open.filter((q) => !(q.lastFeedback && q.lastFeedback.at && new Date(q.lastFeedback.at) >= visitAt));
    if (!notYet.length) continue;
    out.push({
      eventId: String(e.id), date: e.date, start: e.start, end: e.end, title: e.title,
      who: (e.userIds || []).map((id) => names.get(id)).filter(Boolean),
      customer: { type: e.customer.type, id: e.customer.id, name: e.customer.name || open[0].customer },
      deals: open.map((q) => ({ dealId: q.dealId, title: q.title, reference: q.reference || null, alreadyFollowed: !notYet.includes(q) })),
    });
  }
  // één voorstel per klant: het meest recente bezoek
  const seen = new Set();
  return out.sort((a, b) => `${b.date}${b.start}`.localeCompare(`${a.date}${a.start}`))
    .filter((s) => (seen.has(s.customer.id) ? false : (seen.add(s.customer.id), true)));
}

class QuoteVisitService {
  constructor({ pool, quoteService, agenda }) { this.pool = pool; this.quotes = quoteService; this.agenda = agenda; this._dates = new Map(); }

  async _handled() {
    const r = await this.pool.query(`SELECT event_id FROM quote_visit_handled WHERE handled_at > now() - interval '60 days'`);
    return new Set(r.rows.map((x) => x.event_id));
  }

  /** Datum van de eerste offerte; null = geen offerte, undefined = datum onbekend. */
  async _firstQuoteDate(dealId) {
    const c = this._dates.get(dealId);
    if (c && (c.at || Date.now() - c.checked < NO_QUOTE_TTL_MS)) return c.at;
    const at = await this.quotes.firstQuoteDate(dealId);
    this._dates.set(dealId, { at, checked: Date.now() });
    return at;
  }

  async list({ now = new Date(), viewer = null } = {}) {
    const today = FMT_BE.format(now);
    const [week, open, handled] = await Promise.all([
      this.agenda.week(addDays(today, -LOOKBACK_DAYS), today, { viewer }),
      this.quotes.listOpenQuotes(),
      this._handled(),
    ]);
    const args = { events: week.events || [], quotes: open.items || [], handled, users: week.users, now };
    // enkel voor de kandidaten de offertedatum opzoeken in Teamleader (daarna onthouden)
    const quoteDates = new Map();
    for (const id of new Set(buildSuggestions(args).flatMap((s) => s.deals.map((d) => d.dealId)))) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const at = await this._firstQuoteDate(id);
        if (at !== undefined) quoteDates.set(id, at);
      } catch (err) { console.warn(`[offertes] offertedatum van deal ${id} niet opgehaald:`, err.message); }
    }
    return { items: buildSuggestions({ ...args, quoteDates }) };
  }

  async register(eventId, body, author) {
    eventId = String(eventId || '');
    if (!ID_RE.test(eventId)) throw fail(400, 'Ongeldige afspraak.');
    const dealIds = [...new Set(((body && body.dealIds) || []).map(String))].filter((id) => ID_RE.test(id)).slice(0, 20);
    if (!dealIds.length) throw fail(400, 'Kies minstens één offerte.');
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(body.date || '')) ? String(body.date) : null;
    const when = date ? date.split('-').reverse().join('/') : '';
    const text = String((body && body.content) || '').trim().slice(0, 4000);
    const content = `🚗 Bezoek${when ? ` ${when}` : ''}${text ? `: ${text}` : ''}`;
    const followDate = /^\d{4}-\d{2}-\d{2}$/.test(String(body.followDate || '')) ? String(body.followDate) : null;
    const done = []; const errors = [];
    for (const id of dealIds) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await this.quotes.addFeedback(id, { content, author, mood: body.mood || null });
        // eslint-disable-next-line no-await-in-loop
        if (followDate) await this.quotes.setFollowUpDate(id, { date: followDate, author });
        done.push(id);
      } catch (err) { errors.push({ dealId: id, error: err.message }); }
    }
    if (done.length) {
      await this.pool.query(`INSERT INTO quote_visit_handled (event_id, status, deal_ids, author) VALUES ($1,'registered',$2,$3)
        ON CONFLICT (event_id) DO UPDATE SET status = 'registered', deal_ids = EXCLUDED.deal_ids, author = EXCLUDED.author, handled_at = now()`, [eventId, done, author || null]);
    }
    console.log(`[offertes] bezoek ${eventId} geregistreerd op ${done.length} offerte(s) (${author || 'onbekend'})`);
    return { ok: !errors.length, done, errors };
  }

  async dismiss(eventId, author) {
    eventId = String(eventId || '');
    if (!ID_RE.test(eventId)) throw fail(400, 'Ongeldige afspraak.');
    await this.pool.query(`INSERT INTO quote_visit_handled (event_id, status, author) VALUES ($1,'dismissed',$2)
      ON CONFLICT (event_id) DO UPDATE SET status = 'dismissed', author = EXCLUDED.author, handled_at = now()`, [eventId, author || null]);
    return { ok: true };
  }
}

module.exports = { QuoteVisitService, buildSuggestions };
