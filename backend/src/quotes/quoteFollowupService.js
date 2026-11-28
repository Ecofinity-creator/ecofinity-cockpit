/**
 * Offerte-opvolging (live). Teamleader blijft de source of truth:
 *  - de lijst = open deals uit Teamleader (kort gecachet in geheugen, want de client is
 *    globaal gethrottled op 1 call / 2s en deelt die wachtrij met de projectsync);
 *  - feedback = een notitie op de deal in Teamleader (notes.create);
 *  - "elders besteld" = deals.lose met reden + toelichting;
 *  - volgende opvolgdatum = deals.update estimated_closing_date.
 * Lokaal bewaren we enkel een log van wat via de cockpit gebeurde (wie/wanneer/wat), zodat de
 * lijst "laatste feedback" kan tonen zonder per deal de notities op te halen.
 */
const { buildListItem, sanitizeText, isIsoDate } = require('./quoteHelpers');

const LIST_TTL_MS = 5 * 60 * 1000;
const LOOKUP_TTL_MS = 60 * 60 * 1000;

class QuoteFollowupService {
  constructor({ quotesApi, pool }) {
    this.api = quotesApi;
    this.pool = pool;
    this._list = null; // { at, deals, included }
    this._lookups = null; // { at, phases: Map, users: Map, lostReasons: [] }
    this._listPromise = null;
  }

  async _getLookups() {
    if (this._lookups && Date.now() - this._lookups.at < LOOKUP_TTL_MS) return this._lookups;
    const safe = (p) => p.catch((err) => { console.warn('[offertes] lookup mislukt (niet-kritiek):', err.message); return []; });
    const [phases, users, lostReasons] = await Promise.all([
      safe(this.api.listDealPhases()),
      safe(this.api.listUsers()),
      safe(this.api.listLostReasons()),
    ]);
    this._lookups = {
      at: Date.now(),
      phases: new Map(phases.map((p) => [p.id, p.name])),
      users: new Map(users.map((u) => [u.id, [u.first_name, u.last_name].filter(Boolean).join(' ')])),
      lostReasons: lostReasons.map((r) => ({ id: r.id, name: r.name })),
    };
    return this._lookups;
  }

  async _getOpenDeals(force) {
    if (!force && this._list && Date.now() - this._list.at < LIST_TTL_MS) return this._list;
    if (!this._listPromise) {
      this._listPromise = this.api
        .listOpenDeals()
        .then((r) => { this._list = { at: Date.now(), ...r }; return this._list; })
        .finally(() => { this._listPromise = null; });
    }
    return this._listPromise;
  }

  async _lastFeedbackByDeal() {
    const res = await this.pool.query(`
      SELECT DISTINCT ON (deal_id) deal_id, action, content, author, created_at
      FROM quote_followup_log
      WHERE action IN ('note','follow_up')
      ORDER BY deal_id, created_at DESC`);
    return new Map(res.rows.map((r) => [r.deal_id, { action: r.action, content: r.content, author: r.author, at: r.created_at }]));
  }

  async _log(dealId, action, content, author, extra = null) {
    await this.pool.query(
      `INSERT INTO quote_followup_log (deal_id, action, content, author, extra) VALUES ($1,$2,$3,$4,$5)`,
      [dealId, action, content, author || null, extra ? JSON.stringify(extra) : null]
    );
  }

  async listOpenQuotes({ refresh = false, now = new Date() } = {}) {
    const [{ deals, included, at }, lookups, feedback] = await Promise.all([
      this._getOpenDeals(refresh),
      this._getLookups(),
      this._lastFeedbackByDeal(),
    ]);
    const items = deals.map((d) => buildListItem(d, { included, lookups, feedback: feedback.get(d.id) || null, now }));
    return { items, fetchedAt: new Date(at).toISOString(), lostReasons: lookups.lostReasons };
  }

  async getQuoteDetail(dealId) {
    const [deal, lookups] = await Promise.all([this.api.getDeal(dealId), this._getLookups()]);
    const quotationRefs = deal.quotations || [];
    const quotations = [];
    for (const ref of quotationRefs.slice(0, 10)) {
      try {
        const q = await this.api.getQuotation(ref.id);
        quotations.push({
          id: q.id,
          name: q.name || null,
          status: q.status || null,
          createdAt: q.created_at || null,
          total: q.total || null,
        });
      } catch (err) {
        quotations.push({ id: ref.id, error: 'Kon offerte niet ophalen' });
      }
    }
    let notes = [];
    let notesError = null;
    try {
      const raw = await this.api.listDealNotes(dealId);
      notes = raw
        .map((n) => ({
          id: n.id,
          content: n.content,
          addedAt: n.added_at || n.created_at || null,
          author: (n.author && lookups.users.get(n.author.id)) || null,
        }))
        .sort((a, b) => String(b.addedAt).localeCompare(String(a.addedAt)));
    } catch (err) {
      notesError = 'Notities konden niet uit Teamleader gehaald worden (' + err.message + ')';
    }
    const log = await this.pool.query(
      `SELECT action, content, author, created_at FROM quote_followup_log WHERE deal_id = $1 ORDER BY created_at DESC LIMIT 50`,
      [dealId]
    );
    return {
      dealId,
      status: deal.status,
      quotations,
      notes,
      notesError,
      cockpitLog: log.rows.map((r) => ({ action: r.action, content: r.content, author: r.author, at: r.created_at })),
    };
  }

  async addFeedback(dealId, { content, author }) {
    const text = sanitizeText(content, 5000);
    if (!text) throw badRequest('Feedback mag niet leeg zijn.');
    const who = sanitizeText(author, 80);
    await this.api.addDealNote(dealId, `Opvolging offerte${who ? ` (${who})` : ''} via cockpit:\n${text}`);
    await this._log(dealId, 'note', text, who);
    return { ok: true };
  }

  async setFollowUpDate(dealId, { date, author }) {
    if (!isIsoDate(date)) throw badRequest('Ongeldige datum (verwacht JJJJ-MM-DD).');
    await this.api.setEstimatedClosingDate(dealId, date);
    await this._log(dealId, 'follow_up', `Volgende opvolging: ${date}`, sanitizeText(author, 80), { date });
    if (this._list) {
      const d = this._list.deals.find((x) => x.id === dealId);
      if (d) d.estimated_closing_date = date;
    }
    return { ok: true };
  }

  async markLost(dealId, { reasonId, extraInfo, author, confirm }) {
    if (confirm !== true) throw badRequest('Bevestiging ontbreekt — een deal verloren zetten moet expliciet bevestigd worden.');
    const lookups = await this._getLookups();
    if (reasonId && lookups.lostReasons.length && !lookups.lostReasons.some((r) => r.id === reasonId)) {
      throw badRequest('Onbekende verliesreden.');
    }
    const who = sanitizeText(author, 80);
    const info = sanitizeText(extraInfo, 2000);
    const extra = [info, who ? `(via cockpit, ${who})` : '(via cockpit)'].filter(Boolean).join(' ');
    await this.api.loseDeal(dealId, { reasonId, extraInfo: extra });
    const reasonName = (lookups.lostReasons.find((r) => r.id === reasonId) || {}).name || null;
    await this._log(dealId, 'lost', [reasonName, info].filter(Boolean).join(' — '), who, { reasonId });
    if (this._list) this._list.deals = this._list.deals.filter((x) => x.id !== dealId);
    return { ok: true };
  }
}

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}

module.exports = QuoteFollowupService;
