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
const { mergeContact, buildListItem, resolveCustomerName, sanitizeText, isIsoDate, findIncludedCustomer, extractContactInfo, addDaysIso, isRealFollowUp, daysBetween } = require('./quoteHelpers');
const { buildMonths } = require('./quoteMonths');

const AUTO_FOLLOW_DAYS = 3; // opvolgdatum = offertedatum + 3 dagen
const AUTO_MAX_PER_RUN = 10; // Teamleader-client is gethrottled; nieuwe deals zijn er per ronde maar enkele
const AUTO_GIVE_UP_DAYS = 30; // deal zonder offerte na 30 dagen: niet meer proberen
const OUTCOME_MAX_PER_RUN = 15;

const LIST_TTL_MS = 2 * 60 * 1000;
const REFRESH_WAIT_MS = 45 * 1000; // langer wachten we niet op Teamleader; daarna lijst tonen en verder verversen op de achtergrond
const STUCK_FETCH_MS = 5 * 60 * 1000; // een ophaling die zo lang hangt, laten we vallen
const LOOKUP_TTL_MS = 60 * 60 * 1000;

// één keer aanmaken (Intl-objecten per aanroep laten het geheugen oplopen)
const FMT_STAMP = new Intl.DateTimeFormat('nl-BE', { timeZone: 'Europe/Brussels', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });


/** Gevoel bij een opvolggesprek (enkel in de cockpit-log + notitie; helpt de toon van de volgende opvolging). */
const MOODS = {
  enthousiast: { icon: '😄', label: 'Enthousiast' },
  positief: { icon: '🙂', label: 'Positief' },
  twijfel: { icon: '😐', label: 'Twijfelt' },
  afhoudend: { icon: '😕', label: 'Afhoudend' },
  geirriteerd: { icon: '😠', label: 'Geïrriteerd' },
};

/** Telefoontje in het cockpit-log; hetzelfde telefoontje op een andere offerte (sameCall) telt niet mee. */
function isCall(r) {
  if (r.action !== 'note' || !/^📞 Gebeld/.test(String(r.content || ''))) return false;
  return !(r.extra && (typeof r.extra === 'string' ? /"sameCall":\s*true/.test(r.extra) : r.extra.sameCall));
}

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
        this._autoFollowUp(r.deals).catch((err) => console.warn('[offertes] automatische opvolgdatum mislukt:', err.message));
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

  /** Per deal: totaal aantal keer bekeken (alle offertes samen) + laatste keer en welke offerte. */
  async _viewsByDeal(dealIds = null) {
    try {
      const res = await this.pool.query(
        `SELECT deal_id, quote_title, viewer, view_count, first_viewed_at, last_viewed_at FROM quote_views
         ${dealIds ? 'WHERE deal_id = ANY($1)' : ''} ORDER BY last_viewed_at DESC`, dealIds ? [dealIds] : undefined);
      const map = new Map();
      for (const r of res.rows || []) {
        const cur = map.get(r.deal_id);
        const lastAt = new Date(r.last_viewed_at).toISOString();
        if (!cur) map.set(r.deal_id, { count: Number(r.view_count) || 0, lastAt, quoteTitle: r.quote_title, viewer: r.viewer || null, quotes: [{ title: r.quote_title, count: Number(r.view_count) || 0, firstAt: new Date(r.first_viewed_at).toISOString(), lastAt }] });
        else {
          cur.count += Number(r.view_count) || 0;
          cur.quotes.push({ title: r.quote_title, count: Number(r.view_count) || 0, firstAt: new Date(r.first_viewed_at).toISOString(), lastAt });
        }
      }
      return map;
    } catch (err) {
      console.warn('[offertes] bekeken-info niet beschikbaar:', err.message);
      return new Map();
    }
  }

  /**
   * "Offerte online bekeken" (Teamleader-meldingsmail). De teller in de mail is cumulatief, dus we
   * bewaren de hoogste waarde. Geen notitie in Teamleader (zou per bekijken een notitie geven) en
   * telt niet als opvolging.
   */
  async recordQuoteView(dealId, { quoteTitle, viewer, count, at }) {
    const when = new Date(at);
    const ts = isNaN(when) ? new Date() : when;
    await this.pool.query(
      `INSERT INTO quote_views (deal_id, quote_title, viewer, view_count, first_viewed_at, last_viewed_at)
       VALUES ($1, $2, $3, $4, $5, $5)
       ON CONFLICT (deal_id, quote_title) DO UPDATE SET
         viewer = COALESCE(EXCLUDED.viewer, quote_views.viewer),
         view_count = GREATEST(quote_views.view_count + CASE WHEN $6 THEN 1 ELSE 0 END, EXCLUDED.view_count),
         first_viewed_at = LEAST(quote_views.first_viewed_at, EXCLUDED.first_viewed_at),
         last_viewed_at = GREATEST(quote_views.last_viewed_at, EXCLUDED.last_viewed_at)`,
      [dealId, sanitizeText(quoteTitle, 300) || '(offerte)', sanitizeText(viewer, 200) || null, Number(count) > 0 ? Number(count) : 1, ts.toISOString(), !(Number(count) > 0)]);
    return { ok: true };
  }

  async _log(dealId, action, content, author, extra = null) {
    const q = () => this.pool.query(
      `INSERT INTO quote_followup_log (deal_id, action, content, author, extra) VALUES ($1,$2,$3,$4,$5)`,
      [dealId, action, content, author || null, extra ? JSON.stringify(extra) : null]
    );
    // een korte hapering van de databank (bv. Neon die wakker wordt) mag een opvolging niet doen mislukken
    try { await q(); } catch (e) {
      await new Promise((r) => { setTimeout(r, 1500); });
      await q();
    }
  }

  /** Na een geslaagde schrijfactie in Teamleader: cockpit-log bijhouden zonder de actie te laten mislukken. */
  async _logAfterWrite(dealId, action, content, author, extra = null) {
    try { await this._log(dealId, action, content, author, extra); return null; } catch (e) {
      console.error(`[offertes] log ${action} voor deal ${dealId} mislukt (Teamleader is wel bijgewerkt):`, e.message);
      return 'Opgeslagen in Teamleader, maar niet in het cockpit-logboek (scorebord/laatste feedback).';
    }
  }

  async listOpenQuotes({ refresh = false, now = new Date() } = {}) {
    const [{ deals, included, at, refreshing }, lookups, feedback, views, moods, funnels] = await Promise.all([
      this._getOpenDeals(refresh),
      this._getLookups(),
      this._lastFeedbackByDeal(),
      this._viewsByDeal(),
      this._lastMoodByDeal(),
      this.funnel ? this.funnel.byDeal().catch(() => new Map()) : Promise.resolve(new Map()),
    ]);
    const items = deals.map((d) => {
      const it = buildListItem(d, { included, lookups, feedback: feedback.get(d.id) || null, views: views.get(d.id) || null, now });
      const m = moods.get(d.id);
      it.mood = m ? { ...m, ...MOODS[m.mood], key: m.mood } : null;
      it.funnel = funnels.get(d.id) || null;
      return it;
    });
    return {
      items,
      fetchedAt: new Date(at).toISOString(),
      refreshing: !!refreshing,
      lastError: this._lastError || null,
      lostReasons: lookups.lostReasons,
    };
  }

  /** Datum van de eerste offerte van een deal; null = geen offerte, undefined = datum onbekend. */
  async firstQuoteDate(dealId) {
    const { deal } = await this.api.getDealWithCustomer(dealId);
    const refs = (deal.quotations || []).slice(0, 10);
    if (!refs.length) return null;
    const dates = [];
    for (const ref of refs) {
      // eslint-disable-next-line no-await-in-loop
      const q = await this.api.getQuotation(ref.id);
      if (q && q.created_at) dates.push(new Date(q.created_at).toISOString());
    }
    return dates.sort()[0];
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
    const views = (await this._viewsByDeal([dealId])).get(dealId) || null;
    return {
      dealId,
      status: deal.status,
      contact,
      contactError,
      quotations,
      notes,
      notesError,
      cockpitLog: log.rows.map((r) => ({ action: r.action, content: r.content, author: r.author, at: r.created_at })),
      views,
    };
  }

  async _contactFor(deal, included) {
    const ref = deal.lead && deal.lead.customer;
    let contact = extractContactInfo(findIncludedCustomer(deal, included));
    let contactError = null;
    // onvolledig (geen adres, of geen telefoon én geen e-mail): volledige fiche ophalen
    if (ref && (!contact || !contact.addresses.length || (!contact.phones.length && !contact.emails.length))) {
      try {
        const full = extractContactInfo(await this.api.getCustomer(ref.type, ref.id));
        if (full) contact = mergeContact(contact, full);
      } catch (err) {
        if (!contact) contactError = 'Contactgegevens konden niet uit Teamleader gehaald worden (' + err.message + ')';
      }
    }
    // bedrijf: telefoon/e-mail van de contactpersoon van de deal erbij (staan vaak enkel daar)
    const cp = deal.lead && deal.lead.contact_person;
    if (ref && ref.type === 'company' && cp && cp.id) {
      try {
        const p = await this.api.getCustomer('contact', cp.id);
        const pc = extractContactInfo(p);
        if (pc) contact = mergeContact(contact, { phones: pc.phones, emails: pc.emails, addresses: [] });
        const name = p ? [p.first_name, p.last_name].filter(Boolean).join(' ') : '';
        if (contact && name) contact.person = name;
      } catch (err) { /* contactpersoon is een extraatje */ }
    }
    return { contact: contact || null, contactError };
  }

  /**
   * Nieuwe open deals krijgen automatisch een opvolgdatum = aanmaakdatum van de (eerste) offerte + 3
   * dagen (ligt die al in het verleden: vandaag). Bij de eerste keer worden alle bestaande open deals
   * enkel als 'baseline' genoteerd en niet aangeraakt.
   */
  async _autoFollowUp(deals) {
    if (this._autoRunning) return;
    this._autoRunning = true;
    try {
      const seen = new Set((await this.pool.query('SELECT deal_id FROM quote_auto_followup')).rows.map((r) => r.deal_id));
      if (!seen.size) {
        for (const d of deals) {
          // eslint-disable-next-line no-await-in-loop
          await this.pool.query(`INSERT INTO quote_auto_followup (deal_id, status) VALUES ($1,'baseline') ON CONFLICT DO NOTHING`, [d.id]);
        }
        console.log(`[offertes] automatische opvolgdatum: ${deals.length} bestaande deals als baseline genoteerd`);
        return;
      }
      const todo = deals.filter((d) => !seen.has(d.id)).slice(0, AUTO_MAX_PER_RUN);
      const today = addDaysIso(new Date(), 0);
      for (const d of todo) {
        // eslint-disable-next-line no-await-in-loop
        const { deal } = await this.api.getDealWithCustomer(d.id);
        const refs = (deal.quotations || []).slice(0, 3);
        const dates = [];
        for (const ref of refs) {
          // eslint-disable-next-line no-await-in-loop
          const q = await this.api.getQuotation(ref.id).catch(() => null);
          if (q && q.created_at) dates.push(q.created_at);
        }
        if (!dates.length) {
          const age = d.created_at ? daysBetween(new Date(d.created_at), new Date()) : 0;
          if (age > AUTO_GIVE_UP_DAYS) {
            // eslint-disable-next-line no-await-in-loop
            await this.pool.query(`INSERT INTO quote_auto_followup (deal_id, status) VALUES ($1,'skipped') ON CONFLICT DO NOTHING`, [d.id]);
          }
          continue; // nog geen offerte: volgende ronde opnieuw kijken
        }
        dates.sort();
        let date = addDaysIso(dates[0], AUTO_FOLLOW_DAYS);
        if (date < today) date = today;
        // eslint-disable-next-line no-await-in-loop
        await this.api.setEstimatedClosingDate(d.id, date);
        // eslint-disable-next-line no-await-in-loop
        await this.pool.query(
          `INSERT INTO quote_auto_followup (deal_id, status, follow_date) VALUES ($1,'set',$2) ON CONFLICT DO NOTHING`, [d.id, date]);
        if (this._list) {
          const cached = this._list.deals.find((x) => x.id === d.id);
          if (cached) cached.estimated_closing_date = date;
        }
        console.log(`[offertes] automatische opvolgdatum ${date} gezet op deal ${d.id}`);
      }
    } finally {
      this._autoRunning = false;
    }
  }

  /**
   * Scorebord. Te volgen = open offertes van >= callAfterDays dagen + deals die via de cockpit
   * opgevolgd werden en intussen niet meer open zijn. Opgevolgd = echte notitie (niet enkel
   * 'niet bereikt') of via de cockpit verloren gezet. Besteld na opvolging = opgevolgde deal die
   * daarna gewonnen werd (afloop één keer opgezocht in Teamleader en bewaard).
   */
  async getStats({ callAfterDays = 3, now = new Date() } = {}) {
    const openList = await this._getOpenDeals(false);
    const { deals } = openList;
    const openIds = new Set(deals.map((d) => d.id));
    const logRows = (await this.pool.query(
      `SELECT deal_id, action, content, extra, created_at FROM quote_followup_log ORDER BY created_at ASC`)).rows;
    const firstReal = new Map();
    const touched = new Set();
    const lostAt = new Map(); // verloren via de cockpit: wanneer
    const lostViaCockpit = new Set(); // afloop al gekend: niet opnieuw in Teamleader opzoeken
    const bulkLost = new Set(); // in bulk afgeschreven zonder contact: geen opvolging, en ook niet "te volgen"
    for (const r of logRows) {
      touched.add(r.deal_id);
      const bulk = r.action === 'lost' && isBulkLost(r);
      if (r.action === 'lost') { lostViaCockpit.add(r.deal_id); lostAt.set(r.deal_id, r.created_at); }
      if (bulk) bulkLost.add(r.deal_id);
      if (!bulk && isRealFollowUp(r.action, r.content) && !firstReal.has(r.deal_id)) firstReal.set(r.deal_id, r.created_at);
    }
    const due = new Set(deals.filter((d) => d.created_at && daysBetween(new Date(d.created_at), now) >= callAfterDays).map((d) => d.id));
    for (const id of touched) if (!openIds.has(id) && !(bulkLost.has(id) && !firstReal.has(id))) due.add(id);
    let followed = 0;
    for (const id of due) if (firstReal.has(id)) followed += 1;

    const outcomes = new Map((await this.pool.query('SELECT * FROM quote_outcomes')).rows.map((r) => [r.deal_id, r]));
    const unresolved = [...firstReal.keys()].filter((id) => !openIds.has(id) && !outcomes.has(id) && !lostViaCockpit.has(id));
    this._resolveOutcomes(unresolved).catch((err) => console.warn('[offertes] afloop opzoeken mislukt:', err.message));

    let wonCount = 0;
    let wonValue = 0;
    const wonList = []; // zelfde bestellingen als het scorebord, met datum (voor de cijfers per maand)
    for (const [id, first] of firstReal) {
      const o = outcomes.get(id);
      if (!o || o.status !== 'won') continue;
      if (o.closed_at && new Date(o.closed_at) < new Date(first)) continue; // al gewonnen vóór de opvolging
      wonCount += 1;
      wonValue += Number(o.value) || 0;
      wonList.push({ id, at: o.closed_at, value: o.value });
    }
    // Bestelling via een ándere deal van dezelfde klant (bv. offerte geactualiseerd in een nieuwe deal)
    // binnen 120 dagen na de eerste opvolging telt ook mee.
    const extra = await this._wonViaOtherDeal({ deals, firstReal, included: openList.included || null }).catch((err) => { console.warn('[offertes] bestellingen via andere deal:', err.message); return []; });
    for (const x of extra) { wonCount += 1; wonValue += Number(x.value) || 0; wonList.push({ id: x.dealId, at: x.closed, value: x.value }); }
    const funnel = this._funnel({ deals, openIds, firstReal, lostViaCockpit, outcomes, logRows, now });
    const day = addDaysIso(now, 0);
    await this.pool.query(
      `INSERT INTO quote_stats_daily (day, call_after_days, due, followed, won_count, won_value, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6, now())
       ON CONFLICT (day) DO UPDATE SET call_after_days = EXCLUDED.call_after_days, due = EXCLUDED.due,
         followed = EXCLUDED.followed, won_count = EXCLUDED.won_count, won_value = EXCLUDED.won_value, updated_at = now()`,
      [day, callAfterDays, due.size, followed, wonCount, Math.round(wonValue * 100) / 100]);
    const months = await this._months({ openIds, firstReal, lostAt, outcomes, logRows, wonList, now })
      .catch((err) => { console.warn('[offertes] cijfers per maand:', err.message); return null; });
    return {
      due: due.size,
      followed,
      followedPct: due.size ? Math.round((followed / due.size) * 100) : null,
      wonCount,
      wonValue: Math.round(wonValue * 100) / 100,
      currency: 'EUR',
      pendingOutcomes: unresolved.length,
      since: logRows.length ? logRows[0].created_at : null,
      funnel,
      months,
    };
  }

  /** Cijfers per maand (zie quoteMonths.js); na het bewaren van de dagstand, zodat de lopende maand actueel is. */
  async _months({ openIds, firstReal, lostAt, outcomes, logRows, wonList, now }) {
    const lost = [];
    for (const id of firstReal.keys()) {
      const o = outcomes.get(id);
      if (openIds.has(id) || (o && o.status === 'won')) continue;
      if (lostAt.has(id)) lost.push(lostAt.get(id));
      else if (o) lost.push(o.closed_at);
    }
    const snapshots = (await this.pool.query(
      `SELECT DISTINCT ON (date_trunc('month', day)) to_char(day, 'YYYY-MM-DD') AS day, due, followed
         FROM quote_stats_daily ORDER BY date_trunc('month', day), day DESC`)).rows;
    return buildMonths({
      firstReal, won: wonList, lost, snapshots, now,
      calls: logRows.filter(isCall).map((r) => ({ at: r.created_at, reached: /^📞 Gebeld — bereikt/.test(r.content) })),
    });
  }

  /**
   * Cijfers voor bovenaan de opvolging:
   *  - open offertes (aantal, waarde, hoe oud, nog nooit opgevolgd);
   *  - van alle opgevolgde klanten: hoeveel beslisten al (gewonnen/verloren), hoeveel staan nog open;
   *  - conversie na opvolging (gewonnen / beslist);
   *  - belroutine: telefoontjes en beldagen deze en vorige week.
   */
  _funnel({ deals, openIds, firstReal, lostViaCockpit, outcomes, logRows, now }) {
    const age = { lt30: 0, d30to90: 0, gt90: 0 };
    let totalValue = 0;
    let notFollowed = 0;
    for (const d of deals) {
      const days = d.created_at ? daysBetween(new Date(d.created_at), now) : 0;
      if (days < 30) age.lt30 += 1; else if (days <= 90) age.d30to90 += 1; else age.gt90 += 1;
      totalValue += Number((d.estimated_value || {}).amount) || 0;
      if (!firstReal.has(d.id)) notFollowed += 1;
    }
    let won = 0; let lost = 0; let stillOpen = 0; let pending = 0; let wonValue = 0;
    for (const id of firstReal.keys()) {
      if (openIds.has(id)) { stillOpen += 1; continue; }
      if (lostViaCockpit.has(id)) { lost += 1; continue; }
      const o = outcomes.get(id);
      if (!o) pending += 1;
      else if (o.status === 'won') { won += 1; wonValue += Number(o.value) || 0; } else lost += 1;
    }
    const decided = won + lost;
    // belroutine: telefoontjes (bereikt + niet bereikt) per week, maandag als start (Belgische datum)
    const today = addDaysIso(now, 0);
    const dow = (new Date(`${today}T12:00:00Z`).getUTCDay() + 6) % 7; // 0 = maandag
    const thisMon = addDaysIso(now, -dow);
    const lastMon = addDaysIso(now, -dow - 7);
    const DAYS = ['ma', 'di', 'wo', 'do', 'vr', 'za', 'zo'];
    const week = () => ({ calls: 0, reached: 0, days: new Set(), customers: new Set() });
    const w = { cur: week(), prev: week() };
    for (const r of logRows) {
      if (!isCall(r)) continue;
      const d = addDaysIso(r.created_at, 0);
      const bucket = d >= thisMon ? w.cur : d >= lastMon ? w.prev : null;
      if (!bucket) continue;
      bucket.calls += 1;
      if (/^📞 Gebeld — bereikt/.test(r.content)) bucket.reached += 1;
      bucket.days.add(d);
      bucket.customers.add(r.deal_id);
    }
    const out = (b) => ({
      calls: b.calls, reached: b.reached, customers: b.customers.size,
      days: [...b.days].sort().map((d) => DAYS[(new Date(`${d}T12:00:00Z`).getUTCDay() + 6) % 7]),
    });
    return {
      open: { count: deals.length, totalValue: Math.round(totalValue), age, notFollowed },
      followed: firstReal.size,
      decided, won, lost, stillOpen, pending,
      wonValue: Math.round(wonValue),
      decidedPct: firstReal.size ? Math.round((decided / firstReal.size) * 100) : null,
      conversionPct: decided ? Math.round((won / decided) * 100) : null,
      calls: { thisWeek: out(w.cur), lastWeek: out(w.prev) },
    };
  }

  /** Verloop van het scorebord: één punt per dag. */
  async getStatsHistory({ days = 365 } = {}) {
    const r = await this.pool.query(
      `SELECT to_char(day, 'YYYY-MM-DD') AS day, due, followed, won_count, won_value
         FROM quote_stats_daily WHERE day >= CURRENT_DATE - $1::int ORDER BY day`, [days]);
    return r.rows.map((x) => ({
      day: x.day,
      due: x.due,
      followed: x.followed,
      followedPct: x.due ? Math.round((x.followed / x.due) * 100) : null,
      wonCount: x.won_count,
      wonValue: Number(x.won_value) || 0,
    }));
  }

  /** Voor de externe pinger: zorgt dat er ook op dagen zonder bezoek een punt bewaard wordt (max. 1x per uur). */
  async snapshotIfDue(callAfterDays = 3) {
    if (this._lastSnapshot && Date.now() - this._lastSnapshot < 60 * 60 * 1000) return;
    this._lastSnapshot = Date.now();
    await this.getStats({ callAfterDays });
  }

  /**
   * Gewonnen deals (cockpit-tabel deals) van klanten die opgevolgd werden, maar op een andere deal
   * dan de opgevolgde offerte. Klant per opgevolgde deal wordt bewaard zolang de offerte open is.
   */
  async _wonViaOtherDeal({ deals, firstReal, included = null }) {
    const rows = deals.filter((d) => firstReal.has(d.id) && d.lead && d.lead.customer && d.lead.customer.id)
      .map((d) => [d.id, String(d.lead.customer.id), (resolveCustomerName(d, Array.isArray(included) ? included : null) || '').trim() || null]);
    if (rows.length) {
      await this.pool.query(
        `INSERT INTO quote_deal_customers (deal_id, customer_tl_id, customer_name)
         SELECT * FROM unnest($1::text[], $2::text[], $3::text[])
         ON CONFLICT (deal_id) DO UPDATE SET customer_tl_id = EXCLUDED.customer_tl_id,
           customer_name = COALESCE(EXCLUDED.customer_name, quote_deal_customers.customer_name), updated_at = now()`,
        [rows.map((r) => r[0]), rows.map((r) => r[1]), rows.map((r) => r[2])]);
    }
    const ids = [...firstReal.keys()];
    if (!ids.length) return [];
    const custOf = (await this.pool.query('SELECT deal_id, customer_tl_id, customer_name FROM quote_deal_customers WHERE deal_id = ANY($1::text[])', [ids])).rows;
    const firstByCust = new Map();
    const nameToCust = new Map();
    const norm = (v) => String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    for (const r of custOf) {
      const t = new Date(firstReal.get(r.deal_id)).getTime();
      if (!firstByCust.has(r.customer_tl_id) || t < firstByCust.get(r.customer_tl_id)) firstByCust.set(r.customer_tl_id, t);
      if (r.customer_name) nameToCust.set(norm(r.customer_name), r.customer_tl_id);
    }
    if (!firstByCust.size) return [];
    // de klant-ID staat niet altijd bij de gewonnen deal in de cockpit: dan op klantnaam
    const won = (await this.pool.query(
      `SELECT deal_id, customer_tl_id, customer, to_char(deal_closed_at, 'YYYY-MM-DD') AS closed, estimated_value
         FROM deals WHERE (customer_tl_id = ANY($1::text[]) OR COALESCE(customer_tl_id, '') = '')
          AND deal_closed_at >= $3::date AND deal_id NOT LIKE 'regie-%' AND NOT (deal_id = ANY($2::text[]))`,
      [[...firstByCust.keys()], ids, new Date(Math.min(...firstByCust.values())).toISOString().slice(0, 10)])).rows;
    const out = [];
    for (const w of won) {
      const cust = w.customer_tl_id || nameToCust.get(norm(w.customer));
      if (!cust) continue;
      w.customer_tl_id = cust;
      const first = firstByCust.get(w.customer_tl_id);
      const firstDay = new Date(first).toISOString().slice(0, 10);
      const limit = new Date(first + 120 * 864e5).toISOString().slice(0, 10);
      if (w.closed >= firstDay && w.closed <= limit) out.push({ dealId: w.deal_id, value: w.estimated_value, closed: w.closed });
    }
    return out;
  }

  async _resolveOutcomes(ids) {
    if (this._outcomeRunning || !ids.length) return;
    this._outcomeRunning = true;
    try {
      for (const id of ids.slice(0, OUTCOME_MAX_PER_RUN)) {
        // eslint-disable-next-line no-await-in-loop
        const { deal } = await this.api.getDealWithCustomer(id);
        if (!deal || deal.status === 'open') continue;
        const v = deal.estimated_value || {};
        // eslint-disable-next-line no-await-in-loop
        await this.pool.query(
          `INSERT INTO quote_outcomes (deal_id, status, value, currency, closed_at) VALUES ($1,$2,$3,$4,$5)
           ON CONFLICT (deal_id) DO UPDATE SET status = EXCLUDED.status, value = EXCLUDED.value, currency = EXCLUDED.currency,
             closed_at = EXCLUDED.closed_at, checked_at = now()`,
          [id, deal.status, v.amount != null ? v.amount : null, v.currency || null, deal.closed_at || null]);
      }
    } finally {
      this._outcomeRunning = false;
    }
  }

  async addFeedback(dealId, { content, author, mood = null, sameCall = false }) {
    const text = sanitizeText(content, 5000);
    if (!text) throw badRequest('Feedback mag niet leeg zijn.');
    const who = sanitizeText(author, 80);
    if (mood != null && !MOODS[mood]) throw badRequest('Onbekend gevoel.');
    const m = mood ? MOODS[mood] : null;
    await this.api.addDealNote(dealId, `Opvolging offerte${who ? ` (${who})` : ''} via cockpit:\n${text}${m ? `\n\nGevoel bij het gesprek: ${m.icon} ${m.label}` : ''}`);
    // sameCall: hetzelfde telefoontje, ook genoteerd op een andere offerte van dezelfde klant (telt niet als extra belpoging)
    const extra = { ...(mood ? { mood } : {}), ...(sameCall ? { sameCall: true } : {}) };
    const warning = await this._logAfterWrite(dealId, 'note', text, who, Object.keys(extra).length ? extra : null);
    return { ok: true, ...(warning ? { warning } : {}) };
  }

  /** Per deal het laatst aangeduide gevoel bij een gesprek (toon voor de volgende opvolging). */
  async _lastMoodByDeal() {
    try {
      const res = await this.pool.query(`
        SELECT DISTINCT ON (deal_id) deal_id, extra->>'mood' AS mood, author, created_at
        FROM quote_followup_log WHERE extra->>'mood' IS NOT NULL
        ORDER BY deal_id, created_at DESC`);
      return new Map(res.rows.filter((r) => MOODS[r.mood]).map((r) => [r.deal_id, { mood: r.mood, author: r.author, at: r.created_at }]));
    } catch (e) { return new Map(); }
  }

  /**
   * Mail van/aan de klant (meegelezen uit de mailbox): notitie in Teamleader + cockpit-log (telt als
   * opgevolgd/"Bereikt") en de volgende opvolging naar nextDate, enkel als die later is dan de huidige.
   */
  async addMailFollowup(dealId, { direction, subject, text, at, address, nextDate }) {
    const when = new Date(at);
    const stamp = isNaN(when) ? '' : FMT_STAMP.format(when);
    const head = direction === 'in' ? `✉ Mail van klant (${address})` : `✉ Mail aan klant (${address})`;
    const body = sanitizeText(`${head}${stamp ? ` – ${stamp}` : ''}\nOnderwerp: ${subject || '(geen onderwerp)'}\n\n${text || ''}`, 5000);
    await this.api.addDealNote(dealId, `Opvolging offerte via mailbox (cockpit):\n${body}`);
    await this._log(dealId, 'note', body, 'mailbox', { mail: { direction, address, at } });
    let shifted = false;
    if (isIsoDate(nextDate)) {
      const d = this._list && this._list.deals.find((x) => x.id === dealId);
      const current = d && d.estimated_closing_date ? String(d.estimated_closing_date).slice(0, 10) : null;
      if (!current || nextDate > current) {
        await this.setFollowUpDate(dealId, { date: nextDate, author: 'mailbox' });
        shifted = true;
      }
    }
    return { ok: true, shifted };
  }

  async setFollowUpDate(dealId, { date, author }) {
    if (!isIsoDate(date)) throw badRequest('Ongeldige datum (verwacht JJJJ-MM-DD).');
    await this.api.setEstimatedClosingDate(dealId, date);
    if (this._list) {
      const d = this._list.deals.find((x) => x.id === dealId);
      if (d) d.estimated_closing_date = date;
    }
    const warning = await this._logAfterWrite(dealId, 'follow_up', `Volgende opvolging: ${date}`, sanitizeText(author, 80), { date });
    return { ok: true, ...(warning ? { warning } : {}) };
  }

  async markLost(dealId, { reasonId, extraInfo, author, confirm, bulk = false }) {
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
    await this._log(dealId, 'lost', [reasonName, info].filter(Boolean).join(' — '), who, { reasonId, bulk: !!bulk });
    this._dropFromList(dealId);
    return { ok: true };
  }
}

/**
 * Afschrijving zonder klantcontact: bulk-afsluiting (extra.bulk, of de standaardtoelichting van de
 * bulkbalk) of verloren gezet met enkel een reden en geen eigen toelichting. De log-inhoud is
 * "<reden> — <toelichting>"; zonder " — " is er geen toelichting.
 */
function isBulkLost(row) {
  let extra = row.extra;
  if (typeof extra === 'string') { try { extra = JSON.parse(extra); } catch (e) { extra = null; } }
  if (extra && extra.bulk === true) return true;
  const content = String(row.content || '');
  if (/afgesloten via cockpit-opvolging/i.test(content)) return true;
  return !content.includes(' — ');
}

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}

module.exports = QuoteFollowupService;
