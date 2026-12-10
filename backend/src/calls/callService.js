/**
 * Inkomende oproep -> juiste klant, open offertes en projecten. Enkel lezen, niets naar Teamleader.
 *
 * De nummers van alle Teamleader-klanten staan in customer_phones: een oproep wordt zo opgezocht
 * zonder op de (seriële, vertraagde) Teamleader-wachtrij te wachten. Die lijst wordt dagelijks
 * volledig en elk kwartier met de gewijzigde klanten bijgewerkt. Staat een nummer er niet in, dan
 * zoeken we nog één keer rechtstreeks in Teamleader (bv. een klant van vijf minuten geleden).
 */
const { phoneKey, phoneKeys } = require('./phoneNumber');
const { resolveCustomerName } = require('../quotes/quoteHelpers');

const FULL_EVERY_MS = 24 * 60 * 60 * 1000;
const PARTIAL_EVERY_MS = 15 * 60 * 1000;
const PARTIAL_OVERLAP_MS = 10 * 60 * 1000;
const PAGE = 100;
const MAX_PAGES = 300;
const LIVE_WAIT_MS = 12 * 1000;
const BACKFILL_PER_RUN = 20;
const LISTS = [['contacts.list', 'contact'], ['companies.list', 'company']];

const within = (promise, ms, fallback) => {
  let t;
  const timeout = new Promise((resolve) => { t = setTimeout(() => resolve(fallback), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
};
const nameOf = (type, c) => (type === 'company' ? c.name : [c.first_name, c.last_name].filter(Boolean).join(' ')) || null;
const keysOf = (c) => [...new Set((c.telephones || []).filter((t) => t && t.number && t.type !== 'fax').flatMap((t) => phoneKeys(t.number)))];

class CallService {
  constructor({ pool, client, quoteService, liveWaitMs = LIVE_WAIT_MS }) {
    Object.assign(this, { pool, client, quoteService, liveWaitMs });
    this._running = false;
    this._noCustomer = new Set(); // deals waarvan de klant niet op te halen was: niet elke ronde opnieuw
  }

  async state() {
    const r = (await this.pool.query('SELECT full_at, partial_at FROM customer_phones_state WHERE id = 1')).rows[0];
    return { fullAt: r ? r.full_at : null, partialAt: r ? r.partial_at : null };
  }

  /** Eén ronde (elke 5 min. vanuit server.js); doet enkel iets als het nodig is. */
  async run(now = Date.now()) {
    if (this._running) return { skipped: true };
    this._running = true;
    try {
      const st = await this.state();
      const age = (v) => (v ? now - new Date(v).getTime() : Infinity);
      let done = null;
      if (age(st.fullAt) >= FULL_EVERY_MS) { await this._index(new Date(now), null); done = 'full'; }
      else if (Math.min(age(st.fullAt), age(st.partialAt)) >= PARTIAL_EVERY_MS) {
        const last = Math.max(new Date(st.fullAt).getTime(), st.partialAt ? new Date(st.partialAt).getTime() : 0);
        await this._index(new Date(now), new Date(last - PARTIAL_OVERLAP_MS));
        done = 'partial';
      }
      const linked = await this._backfillCustomers();
      return { done, linked };
    } finally { this._running = false; }
  }

  async _index(startedAt, since) {
    let count = 0;
    for (const [endpoint, type] of LISTS) {
      for (let page = 1; page <= MAX_PAGES; page += 1) {
        // eslint-disable-next-line no-await-in-loop
        const res = await this.client.call(endpoint, {
          ...(since ? { filter: { updated_since: `${since.toISOString().slice(0, 19)}+00:00` } } : {}),
          page: { size: PAGE, number: page },
          sort: [{ field: since ? 'updated_at' : 'added_at', order: 'asc' }],
        });
        const items = res.data || [];
        // eslint-disable-next-line no-await-in-loop
        await this._store(type, items);
        count += items.length;
        if (items.length < PAGE) break;
      }
    }
    // klanten die intussen uit Teamleader verdwenen zijn (uur marge: seen_at is de klok van de database)
    if (!since) await this.pool.query('DELETE FROM customer_phones WHERE seen_at < $1', [new Date(startedAt.getTime() - 60 * 60 * 1000).toISOString()]);
    await this.pool.query(
      `INSERT INTO customer_phones_state (id, ${since ? 'partial_at' : 'full_at'}) VALUES (1, $1)
       ON CONFLICT (id) DO UPDATE SET ${since ? 'partial_at' : 'full_at'} = EXCLUDED.${since ? 'partial_at' : 'full_at'}`, [startedAt.toISOString()]);
    console.log(`[telefonie] nummers ${since ? 'bijgewerkt' : 'volledig ingelezen'}: ${count} klanten bekeken`);
  }

  /** Vervangt de nummers van deze klanten in één keer. */
  async _store(type, items) {
    if (!items.length) return;
    const rows = items.filter((c) => c.status !== 'deactivated').flatMap((c) => keysOf(c).map((k) => [c.id, k, nameOf(type, c), c.web_url || null]));
    const col = (i) => rows.map((r) => r[i]);
    await this.pool.query(
      `DELETE FROM customer_phones p WHERE p.customer_type = $1 AND p.customer_id = ANY($2::text[])
         AND NOT EXISTS (SELECT 1 FROM unnest($3::text[], $4::text[]) x(id, k) WHERE x.id = p.customer_id AND x.k = p.phone_key)`,
      [type, items.map((c) => c.id), col(0), col(1)]);
    if (!rows.length) return;
    await this.pool.query(
      `INSERT INTO customer_phones (customer_type, customer_id, phone_key, customer_name, web_url)
       SELECT $1, x.* FROM unnest($2::text[], $3::text[], $4::text[], $5::text[]) x
       ON CONFLICT (customer_type, customer_id, phone_key) DO UPDATE SET
         customer_name = EXCLUDED.customer_name, web_url = EXCLUDED.web_url, seen_at = now()`,
      [type, col(0), col(1), col(2), col(3)]);
  }

  /** Klant-ID aanvullen op deals met een lopend project (nodig om project en beller zeker te koppelen). */
  async _backfillCustomers() {
    const ids = (await this.pool.query(
      `SELECT d.deal_id FROM deals d JOIN projects p ON p.deal_id = d.deal_id
        WHERE NOT p.closed AND d.customer_tl_id IS NULL AND NOT (d.deal_id = ANY($1::text[]))
        ORDER BY d.deal_closed_at DESC LIMIT $2`, [[...this._noCustomer], BACKFILL_PER_RUN])).rows.map((r) => r.deal_id);
    let n = 0;
    for (const id of ids) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const deal = (await this.client.call('deals.info', { id })).data || {};
        const c = (deal.lead && deal.lead.customer) || {};
        if (!c.id) { this._noCustomer.add(id); continue; }
        // eslint-disable-next-line no-await-in-loop
        await this.pool.query('UPDATE deals SET customer_tl_id = $2, customer_tl_type = $3 WHERE deal_id = $1 AND customer_tl_id IS NULL', [id, c.id, c.type || null]);
        n += 1;
      } catch (err) { this._noCustomer.add(id); console.warn(`[telefonie] klant van deal ${id} niet opgehaald:`, err.message); }
    }
    return n;
  }

  async _fromIndex(key) {
    const r = await this.pool.query('SELECT customer_type AS type, customer_id AS id, customer_name AS name, web_url AS "webUrl" FROM customer_phones WHERE phone_key = $1 LIMIT 20', [key]);
    return r.rows;
  }

  /** Rechtstreeks in Teamleader; enkel treffers waarvan het nummer echt gelijk is. */
  async _fromTeamleader(key) {
    const term = key.startsWith('32') ? key.slice(2) : key;
    const out = [];
    for (const [endpoint, type] of LISTS) {
      // eslint-disable-next-line no-await-in-loop
      const res = await this.client.call(endpoint, { filter: { term }, page: { size: 20, number: 1 } });
      const hits = (res.data || []).filter((c) => keysOf(c).includes(key));
      // eslint-disable-next-line no-await-in-loop
      await this._store(type, hits);
      for (const c of hits) out.push({ type, id: c.id, name: nameOf(type, c), webUrl: c.web_url || null });
    }
    return out;
  }

  /** Bedrijven waar deze contacten bij horen (de offerte staat dan vaak op het bedrijf). */
  async _companiesOf(customers) {
    const out = [];
    for (const c of customers.filter((x) => x.type === 'contact').slice(0, 3)) {
      // eslint-disable-next-line no-await-in-loop
      const full = (await this.client.call('contacts.info', { id: c.id })).data || {};
      for (const l of full.companies || []) if (l.company && l.company.id) out.push({ type: 'company', id: l.company.id });
    }
    return out;
  }

  _quotesFor(list, ids) {
    return list.deals
      .filter((d) => d.lead && [d.lead.customer, d.lead.contact_person].some((x) => x && ids.has(x.id)))
      .map((d) => ({ dealId: d.id, title: d.title || '', reference: d.reference || null, customer: resolveCustomerName(d, Array.isArray(list.included) ? list.included : null) }));
  }

  async _projectsFor(ids, names) {
    const r = await this.pool.query(
      `SELECT d.deal_id AS "dealId", COALESCE(p.project_title, d.title) AS title, d.customer, COALESCE(p.closed, FALSE) AS closed,
              to_char(d.deal_closed_at, 'YYYY-MM-DD') AS "orderedAt", COALESCE(d.customer_tl_id = ANY($1::text[]), FALSE) AS sure
         FROM deals d LEFT JOIN projects p ON p.deal_id = d.deal_id
        WHERE (d.customer_tl_id = ANY($1::text[])
           OR (COALESCE(d.customer_tl_id, '') = '' AND lower(btrim(d.customer)) = ANY($2::text[])))
          AND (p.project_id IS NOT NULL OR d.deal_closed_at > now() - interval '60 days')
        ORDER BY COALESCE(p.closed, FALSE), d.deal_closed_at DESC LIMIT 30`, [[...ids], names]);
    // enkel dezelfde naam (klant-ID nog niet gekend): tonen, maar nooit automatisch openen
    return r.rows.map(({ sure, ...x }) => ({ ...x, byName: !sure }));
  }

  /** Laatst gekende lijst open deals; wacht niet op een verversing. */
  async _openDeals() {
    const q = this.quoteService;
    if (q._list) { q._getOpenDeals(false).catch(() => {}); return q._list; }
    return within(q._getOpenDeals(false).catch(() => null), this.liveWaitMs, null);
  }

  async lookup(raw) {
    const key = phoneKey(raw);
    const st = await this.state();
    const base = { number: key ? `+${key}` : null, customers: [], quotes: [], projects: [], indexReady: !!st.fullAt, quotesReady: true, searchFailed: false };
    if (!key) return base;
    let customers = await this._fromIndex(key);
    if (!customers.length) {
      const live = await within(this._fromTeamleader(key).catch((err) => { console.warn('[telefonie] zoeken in Teamleader mislukt:', err.message); return null; }), this.liveWaitMs, null);
      customers = live || [];
      base.searchFailed = live === null;
    }
    if (!customers.length) return base;
    const list = await this._openDeals();
    const names = customers.map((c) => String(c.name || '').trim().toLowerCase()).filter(Boolean);
    const collect = async (ids, nm) => ({ quotes: list ? this._quotesFor(list, ids) : [], projects: await this._projectsFor(ids, nm) });
    let found = await collect(new Set(customers.map((c) => c.id)), names);
    if (!found.quotes.length && !found.projects.length) {
      const extra = await within(this._companiesOf(customers).catch(() => []), this.liveWaitMs, []);
      if (extra.length) found = await collect(new Set(extra.map((c) => c.id)), []);
    }
    return { ...base, customers, ...found, quotesReady: !!list };
  }
}

module.exports = { CallService };
