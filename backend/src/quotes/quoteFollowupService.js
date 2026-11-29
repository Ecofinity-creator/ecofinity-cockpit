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
const { buildListItem, sanitizeText, isIsoDate, findIncludedCustomer, extractContactInfo } = require('./quoteHelpers');

const LIST_TTL_MS = 2 * 60 * 1000;
const REFRESH_WAIT_MS = 45 * 1000; // langer wachten we niet op Teamleader; daarna lijst tonen en verder verversen op de achtergrond
const STUCK_FETCH_MS = 5 * 60 * 1000; // een ophaling die zo lang hangt, laten we vallen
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

  _startFetch() {
    const stuck = this._listPromise && Date.now() - this._listPromiseAt > STUCK_FETCH_MS;
    if (this._listPromise && !stuck) return this._listPromise;
    if (stuck) console.warn('[offertes] vorige ophaling hing >5 min — nieuwe gestart');
    const startedAt = Date.now();
    const promise = this.api
      .listOpenDeals()
      .then((r) => {
        this._list = { ...r, at: Date.now() };
        this._lastError = null;
        console.log(`[offertes] ${r.deals.length} open deals opgehaald in ${Math.round((Date.now() - startedAt) / 1000)}s`);
        return this._list;
      })
      .catch((err) => { this._lastError = err.message; console.error('[offertes] ophalen mislukt:', err.message); throw err; })
      .finally(() => { if (this._listPromise === promise) this._listPromise = null; });
    this._listPromise = promise;
    this._listPromiseAt = startedAt;
    return promise;
  }

  /**
   * Stale-while-revalidate: is de lijst ouder dan LIST_TTL_MS (of wordt vernieuwen gevraagd), dan
   * halen we opnieuw op. Hebben we al een (oudere) lijst, dan wachten we max. REFRESH_WAIT_MS en
   * geven anders de vorige lijst terug met `refreshing: true` — de frontend vraagt dan later opnieuw.
   */
  async _getOpenDeals(force) {
    const fresh = this._list && Date.now() - this._list.at < LIST_TTL_MS;
    if (!force && fresh) return { ...this._list, refreshing: false };
    const fetching = this._startFetch();
    if (!this._list) return { ...(await fetching), refreshing: false };
    fetching.catch(() => {}); // fout wordt gelogd en als lastError gerapporteerd
    const timeout = new Promise((resolve) => setTimeout(() => resolve(null), REFRESH_WAIT_MS));
    const result = await Promise.race([fetching.catch(() => null), timeout]);
    return result ? { ...result, refreshing: false } : { ...this._list, refreshing: true };
  }

  /** Haalt één deal uit de gecachete lijst (bv. intussen gewonnen/verloren in Teamleader). */
  _dropFromList(dealId) {
    if (this._list) this._list.deals = this._list.deals.filter((x) => x.id !== dealId);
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
    const [{ deals, included, at, refreshing }, lookups, feedback] = await Promise.all([
      this._getOpenDeals(refresh),
      this._getLookups(),
      this._lastFeedbackByDeal(),
    ]);
    const items = deals.map((d) => buildListItem(d, { included, lookups, feedback: feedback.get(d.id) || null, now }));
    return {
      items,
      fetchedAt: new Date(at).toISOString(),
      refreshing: !!refreshing,
      lastError: this._lastError || null,
      lostReasons: lookups.lostReasons,
    };
  }

  async getQuoteDetail(dealId) {
    const [{ deal, included }, lookups] = await Promise.all([this.api.getDealWithCustomer(dealId), this._getLookups()]);
    const { contact, contactError } = await this._contactFor(deal, included);
    // Intussen in Teamleader gewonnen of verloren? Dan hoort hij niet meer in de opvolglijst.
    if (deal.status && deal.status !== 'open') this._dropFromList(dealId);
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
      contact,
      contactError,
      quotations,
      notes,
      notesError,
      cockpitLog: log.rows.map((r) => ({ action: r.action, content: r.content, author: r.author, at: r.created_at })),
    };
  }

  async _contactFor(deal, included) {
    let contact = extractContactInfo(findIncludedCustomer(deal, included));
    if (contact) return { contact, contactError: null };
    const ref = deal.lead && deal.lead.customer;
    if (!ref) return { contact: null, contactError: null };
    try {
      contact = extractContactInfo(await this.api.getCustomer(ref.type, ref.id));
      return { contact, contactError: null };
    } catch (err) {
      return { contact: null, contactError: 'Contactgegevens konden niet uit Teamleader gehaald worden (' + err.message + ')' };
    }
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
    this._dropFromList(dealId);
    return { ok: true };
  }
}

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}

module.exports = QuoteFollowupService;
