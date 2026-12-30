/**
 * Mailbox meevolgen voor de offerte-opvolging (Microsoft Graph, app-only, enkel lezen).
 *
 * Elke ronde (planner, 5 min) haalt de cockpit met een delta-query enkel de NIEUWE mails op uit
 * "Postvak IN" en "Verzonden items" van één mailbox (MAIL_WATCH_MAILBOX, bv. steven@ecofinity.eu).
 * Is de afzender (inkomend) of een ontvanger (verzonden) een klant met een open offerte in Teamleader,
 * dan wordt de mail bij ALLE open deals van die klant:
 *   - als notitie in Teamleader gezet,
 *   - in de cockpit-opvolging gelogd (telt als "Bereikt"),
 *   - en de volgende opvolgdatum wordt mail-datum + 5 dagen (enkel als dat later is dan de huidige).
 * Andere mails worden niet bewaard. Oude mails (van vóór de eerste ronde) worden niet verwerkt.
 * Koppeling klant: exact e-mailadres (klant of contactpersoon in Teamleader); lukt dat niet, dan op het
 * domein van een bedrijfsadres/website (bv. joris@firma.be bij klant met info@firma.be) — nooit op
 * algemene domeinen (gmail, telenet, …). rescan() leest de laatste dagen opnieuw (gemiste mails).
 *
 * Daarnaast: Teamleader-meldingen "Je offerte … werd online bekeken door …" (CloudSign) worden aan
 * de open deal gekoppeld en als "bekeken" bewaard (quote_views) — zonder notitie, telt niet als opvolging.
 *
 * Toegang: in Exchange Online beperkt tot die ene mailbox (RBAC for Applications, zie README).
 */
const { addDaysIso } = require('../quotes/quoteHelpers');
const { isViewSubject, parseViewMail, matchViewToDeal } = require('../quotes/quoteViewMail');

const FOLDERS = [
  { key: 'inbox', direction: 'in' },
  { key: 'sentitems', direction: 'out' },
];
const SELECT = 'subject,from,toRecipients,ccRecipients,receivedDateTime,sentDateTime,internetMessageId,bodyPreview,isDraft,hasAttachments,webLink';
const MAX_TEXT = 2000;
const SHIFT_DAYS = 5;
// adressen die geen klant zijn (nieuwsbrieven, leveranciers): 7 dagen onthouden, zodat Teamleader niet telkens bevraagd wordt
const LOOKUP_TTL_MS = 7 * 24 * 3600 * 1000;

const AUTO_SUBJECT = /^(automatisch antwoord|automatic reply|auto(matic)?[- ]?reply|afwezig|out of office|niet aanwezig|abwesend|réponse automatique|absence|gelezen:|read:|undeliverable|onbestelbaar|niet afgeleverd|delivery status|mail delivery)/i;
const AUTO_SENDER = /^(no-?reply|noreply|mailer-daemon|postmaster|bounce|notifications?)@/i;

const norm = (a) => String(a || '').trim().toLowerCase();

// algemene mailproviders: daarop nooit op domein koppelen
const GENERIC_DOMAIN = /^(gmail|googlemail|hotmail|outlook|live|msn|icloud|me|mac|yahoo|ymail|aol|gmx|web|mail|proton|protonmail|telenet|skynet|proximus|belgacom|scarlet|base|pandora|orange|edpnet|voo|kpn|ziggo|planet|hetnet|home|online|free|wanadoo|laposte|t-online|zonnet|kabelfoon)\./i;
/** Domein van een adres of website, of null voor algemene providers. */
function companyDomain(v) {
  let d = norm(v);
  if (!d) return null;
  if (d.includes('@')) d = d.split('@').pop();
  else d = d.replace(/^[a-z]+:\/\//, '').split(/[/?#:]/)[0];
  d = d.replace(/^www\./, '');
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(d) || GENERIC_DOMAIN.test(d)) return null;
  return d;
}

/** Tekst van een mail inkorten: geen eerdere mails uit de draad, max. MAX_TEXT tekens. */
function cleanText(text) {
  let t = String(text || '').replace(/\r/g, '');
  // eerdere mails in de draad afknippen (Outlook/Gmail-markeringen)
  const cut = t.search(/\n(-{2,}\s*Oorspronkelijk bericht|-{2,}\s*Original Message|Van: .+\n(Verzonden|Datum|Gesprek|Sent)|From: .+\n(Sent|Date)|Op .{5,80} schreef .{1,120}:|[^\n]{1,120} schreef op [^\n]{5,60}:|On .{5,80} wrote:|[^\n]{1,120} wrote on [^\n]{5,60}:|Le .{5,80} a écrit ?:|Am .{5,80} schrieb .{1,120}:)/i);
  if (cut > 0) t = t.slice(0, cut);
  t = t.replace(/\n{3,}/g, '\n\n').trim();
  return t.length > MAX_TEXT ? `${t.slice(0, MAX_TEXT)}…` : t;
}

function isAutomatic(msg) {
  if (AUTO_SUBJECT.test(String(msg.subject || '').trim())) return true;
  const from = norm(msg.from && msg.from.emailAddress && msg.from.emailAddress.address);
  return AUTO_SENDER.test(from);
}

/** Adressen van de klant in deze mail: afzender (inkomend) of ontvangers (verzonden), zonder eigen domein. */
function counterparties(msg, direction, ownDomains) {
  const own = (a) => ownDomains.some((d) => a.endsWith(`@${d}`)) || /@track\.teamleader\./.test(a);
  const list = direction === 'in'
    ? [msg.from && msg.from.emailAddress && msg.from.emailAddress.address]
    : [...(msg.toRecipients || []), ...(msg.ccRecipients || [])].map((r) => r.emailAddress && r.emailAddress.address);
  return [...new Set(list.map(norm).filter((a) => a && a.includes('@') && !own(a)))];
}

/** Index e-mailadres -> deal-id's uit de open deals + sideloaded klanten (deals.list include lead.customer). */
function indexOpenDeals(deals, included) {
  const custEmails = new Map();
  const custDomains = new Map();
  const list = Array.isArray(included) ? included : [];
  for (const c of list) {
    const emails = (c.emails || []).map((e) => norm(e.email)).filter(Boolean);
    if (c.id && emails.length) custEmails.set(c.id, emails);
    const doms = [...new Set([...emails, c.website].map(companyDomain).filter(Boolean))];
    if (c.id && doms.length) custDomains.set(c.id, doms);
  }
  const byEmail = new Map();
  const byDomain = new Map();
  const byCustomer = new Map();
  const byContactPerson = new Map();
  const add = (map, key, dealId) => { if (!key) return; if (!map.has(key)) map.set(key, new Set()); map.get(key).add(dealId); };
  for (const d of deals || []) {
    const custId = d.lead && d.lead.customer && d.lead.customer.id;
    const personId = d.lead && d.lead.contact_person && d.lead.contact_person.id;
    add(byCustomer, custId, d.id);
    add(byContactPerson, personId, d.id);
    for (const e of custEmails.get(custId) || []) add(byEmail, e, d.id);
    for (const dom of custDomains.get(custId) || []) add(byDomain, dom, d.id);
  }
  return { byEmail, byCustomer, byContactPerson, byDomain };
}

class MailboxWatcher {
  constructor({ mailer, mailbox, pool, quoteService, client, ownDomains = ['ecofinity.eu'], fetchImpl, deliveries = null } = {}) {
    this.deliveries = deliveries; // leveringsmails van leveranciers (zie materials/deliveryMailService)
    this.mailer = mailer;
    this.mailbox = norm(mailbox);
    this.pool = pool;
    this.quoteService = quoteService;
    this.client = client;
    this.ownDomains = ownDomains;
    this.fetch = fetchImpl || globalThis.fetch;
    this._running = false;
    this.lastRun = null;
  }

  get configured() { return !!(this.mailbox && this.mailer && this.mailer.configured); }

  async _graph(url) {
    const token = await this.mailer._getToken();
    const res = await this.fetch(url, {
      headers: { Authorization: `Bearer ${token}`, Prefer: 'odata.maxpagesize=50, outlook.body-content-type="text"' },
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = (j.error && j.error.message) || `HTTP ${res.status}`;
      throw Object.assign(new Error(res.status === 403 ? `geen toegang tot de mailbox ${this.mailbox} (machtiging in Exchange ontbreekt?): ${msg}` : msg), { status: res.status });
    }
    return j;
  }

  async _getState(key) {
    const r = await this.pool.query('SELECT value FROM settings WHERE key = $1', [`${this.statePrefix || 'mailwatch'}:${this.mailbox}:${key}`]);
    return r.rows[0] ? r.rows[0].value : null;
  }

  async _setState(key, value) {
    await this.pool.query(
      `INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [`${this.statePrefix || 'mailwatch'}:${this.mailbox}:${key}`, JSON.stringify(value)]);
  }

  /** Nieuwe mails in een map sinds de vorige ronde. Eerste keer: enkel het startpunt vastleggen. */
  async _newMessages(folder) {
    const state = await this._getState(folder);
    const base = `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(this.mailbox)}/mailFolders/${folder}/messages/delta`;
    let url = state && state.deltaLink
      ? state.deltaLink
      : `${base}?changeType=created&$select=${SELECT}&$filter=receivedDateTime+ge+${new Date().toISOString()}`;
    const first = !(state && state.deltaLink);
    const out = [];
    for (let page = 0; page < 40 && url; page += 1) {
      // eslint-disable-next-line no-await-in-loop
      const j = await this._graph(url);
      if (!first) out.push(...(j.value || []).filter((m) => !m['@removed']));
      if (j['@odata.deltaLink']) { await this._setState(folder, { deltaLink: j['@odata.deltaLink'], at: new Date().toISOString() }); url = null; }
      else url = j['@odata.nextLink'] || null;
    }
    return out;
  }

  /** Klant(en) in Teamleader voor een adres dat niet in de sideloaded klanten stond (gecachet). */
  async _lookupAddress(address, fresh = false) {
    const cached = fresh ? null : (await this.pool.query('SELECT contact_ids, company_ids, checked_at FROM mail_address_lookup WHERE address = $1', [address])).rows[0];
    if (cached && Date.now() - new Date(cached.checked_at).getTime() < LOOKUP_TTL_MS) return { contacts: cached.contact_ids || [], companies: cached.company_ids || [] };
    const exact = (items) => (items || []).filter((c) => (c.emails || []).some((e) => norm(e.email) === address)).map((c) => c.id);
    const [contacts, companies] = await Promise.all([
      this.client.call('contacts.list', { filter: { term: address }, page: { size: 10, number: 1 } }).then((r) => exact(r.data)),
      this.client.call('companies.list', { filter: { term: address }, page: { size: 10, number: 1 } }).then((r) => exact(r.data)),
    ]);
    await this.pool.query(
      `INSERT INTO mail_address_lookup (address, contact_ids, company_ids, checked_at) VALUES ($1,$2,$3, now())
       ON CONFLICT (address) DO UPDATE SET contact_ids = EXCLUDED.contact_ids, company_ids = EXCLUDED.company_ids, checked_at = now()`,
      [address, contacts, companies]);
    return { contacts, companies };
  }

  async _dealsFor(addresses, index, { fresh = false } = {}) {
    const ids = new Set();
    let viaDomain = false;
    for (const a of addresses) {
      for (const id of index.byEmail.get(a) || []) ids.add(id);
      if (index.byEmail.has(a)) continue;
      // eslint-disable-next-line no-await-in-loop
      const found = await this._lookupAddress(a, fresh);
      const before = ids.size;
      for (const c of [...found.contacts, ...found.companies]) {
        for (const id of index.byCustomer.get(c) || []) ids.add(id);
        for (const id of index.byContactPerson.get(c) || []) ids.add(id);
      }
      if (ids.size > before) continue;
      // terugval: zelfde bedrijfsdomein als een klant met open offerte
      const dom = companyDomain(a);
      const viaDom = (dom && index.byDomain && index.byDomain.get(dom)) || [];
      for (const id of viaDom) { ids.add(id); viaDomain = true; }
    }
    return { dealIds: [...ids], viaDomain };
  }

  /** Tekst voor notities en opvolging: een rijksregisternummer wordt er altijd uitgehaald. */
  async _messageText(msg) { return require('../inspections/rrnMail').redactRrn(await this._rawText(msg)); }

  async _rawText(msg) {
    try {
      const j = await this._graph(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(this.mailbox)}/messages/${encodeURIComponent(msg.id)}?$select=uniqueBody`);
      const t = j.uniqueBody && j.uniqueBody.content;
      if (t) return cleanText(t);
    } catch (e) { /* val terug op het voorbeeld */ }
    return cleanText(msg.bodyPreview);
  }

  /** Volledige tekst (met links als <https://…>) van een mail; valt terug op het voorbeeld. */
  async _fullText(msg) {
    try {
      const j = await this._graph(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(this.mailbox)}/messages/${encodeURIComponent(msg.id)}?$select=body`);
      if (j.body && j.body.content) return j.body.content;
    } catch (e) { /* voorbeeld volstaat meestal */ }
    return msg.bodyPreview || '';
  }

  async _handleViewMail(m, open, stats) {
    const key = `view:${m.internetMessageId || m.id}`;
    if ((await this.pool.query('SELECT 1 FROM mail_followup_seen WHERE message_key = $1', [key])).rows.length) return;
    const parsed = parseViewMail({ subject: m.subject, body: await this._fullText(m) });
    if (!parsed) return;
    const match = matchViewToDeal(parsed, open.deals, open.included);
    if (!match.dealId) {
      stats.viewsUnmatched += 1;
      console.warn(`[mailbox] offerte bekeken niet gekoppeld ("${parsed.quoteTitle}" door ${parsed.viewer}): ${match.reason}`);
    } else {
      await this.quoteService.recordQuoteView(match.dealId, {
        quoteTitle: parsed.quoteTitle, viewer: parsed.viewer, count: parsed.count,
        at: m.receivedDateTime || new Date().toISOString(),
      });
      stats.views += 1;
    }
    await this.pool.query('INSERT INTO mail_followup_seen (message_key, deal_ids) VALUES ($1, $2) ON CONFLICT DO NOTHING', [key, match.dealId ? [match.dealId] : []]);
  }

  /** Verwerkt nieuwe mails: koppelen aan open offertes (fresh = adres-cache negeren, bij rescan). */
  async _process(batches, viewMails, stats, { fresh = false } = {}) {
    // open offertes enkel ophalen als er nieuwe mails zijn
    let index = null;
    let open = null;
    if (batches.length || viewMails.length) {
      open = await this.quoteService._getOpenDeals(false);
      index = indexOpenDeals(open.deals, open.included);
    }
    for (const m of viewMails) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await this._handleViewMail(m, open, stats);
      } catch (e) { stats.errors.push(`bekeken-melding: ${e.message}`); }
    }
    for (const { f, msgs } of batches) {
      for (const m of msgs) {
        const key = m.internetMessageId || m.id;
        // eslint-disable-next-line no-await-in-loop
        if ((await this.pool.query('SELECT 1 FROM mail_followup_seen WHERE message_key = $1', [key])).rows.length) continue;
        const addresses = counterparties(m, f.direction, this.ownDomains);
        if (!addresses.length) continue;
        let res;
        try {
          // eslint-disable-next-line no-await-in-loop
          res = await this._dealsFor(addresses, index, { fresh });
        } catch (e) { stats.errors.push(`opzoeken ${addresses[0]}: ${e.message}`); continue; }
        if (!res.dealIds.length) {
          // geen klant met open offerte: niets bewaren; persoonlijke inkomende mails tonen we wel (adres ontbreekt misschien in Teamleader)
          if (f.direction === 'in' && !/^(info|news|nieuwsbrief|newsletter|marketing|sales|support|service|hello|team)@/.test(addresses[0])) {
            stats.unmatched = stats.unmatched || [];
            if (stats.unmatched.length < 15 && !stats.unmatched.some((u) => u.address === addresses[0])) {
              stats.unmatched.push({ address: addresses[0], subject: String(m.subject || '').slice(0, 80), at: m.receivedDateTime || null });
            }
          }
          continue;
        }
        // verzonden mail van de offerte-mailreeks: geen opvolging (anders telt elke automatische mail als 'Bereikt')
        // eslint-disable-next-line no-await-in-loop
        if (f.direction === 'out' && this.funnel && await this.funnel.isFunnelMail(addresses, m.subject).catch(() => false)) {
          // eslint-disable-next-line no-await-in-loop
          await this.pool.query('INSERT INTO mail_followup_seen (message_key, deal_ids) VALUES ($1, $2) ON CONFLICT DO NOTHING', [key, []]);
          continue;
        }
        if (f.direction === 'in' && this.funnel) {
          // eslint-disable-next-line no-await-in-loop
          for (const a of addresses) await this.funnel.stopForReply(a).catch(() => 0);
        }
        // eslint-disable-next-line no-await-in-loop
        const text = await this._messageText(m);
        const when = m.receivedDateTime || m.sentDateTime || new Date().toISOString();
        stats.matched += 1;
        for (const dealId of res.dealIds) {
          try {
            // eslint-disable-next-line no-await-in-loop
            const r = await this.quoteService.addMailFollowup(dealId, {
              direction: f.direction, subject: m.subject || '', text, at: when, address: addresses.join(', '),
              nextDate: addDaysIso(String(when).slice(0, 10), SHIFT_DAYS),
            });
            stats.deals += 1;
            if (r && r.shifted) stats.shifted += 1;
          } catch (e) { stats.errors.push(`deal ${dealId}: ${e.message}`); }
        }
        // eslint-disable-next-line no-await-in-loop
        await this.pool.query('INSERT INTO mail_followup_seen (message_key, deal_ids) VALUES ($1, $2) ON CONFLICT DO NOTHING', [key, res.dealIds]);
      }
    }
  }

  async run() {
    if (!this.configured) return { skipped: true, reason: 'niet ingesteld' };
    if (this._running) return { skipped: true, reason: 'ronde loopt al' };
    this._running = true;
    const stats = { at: new Date().toISOString(), messages: 0, matched: 0, deals: 0, shifted: 0, views: 0, viewsUnmatched: 0, errors: [] };
    try {
      const batches = [];
      const viewMails = [];
      const inbox = [];
      for (const f of FOLDERS) {
        try {
          // eslint-disable-next-line no-await-in-loop
          const all = (await this._newMessages(f.key)).filter((m) => !m.isDraft);
          if (f.direction === 'in') viewMails.push(...all.filter((m) => isViewSubject(m.subject)));
          if (f.direction === 'in') inbox.push(...all);
          const msgs = all.filter((m) => !isViewSubject(m.subject) && !isAutomatic(m));
          stats.messages += msgs.length;
          if (msgs.length) batches.push({ f, msgs });
        } catch (e) { stats.errors.push(`${f.key}: ${e.message}`); }
      }
      // leveringsmails van leveranciers (ook van no-reply-adressen)
      if (this.deliveries && inbox.length) {
        try { stats.deliveries = await this.deliveries.handleInbox(inbox, { fullText: (m) => this._fullText(m) }); } catch (e) { stats.errors.push(`leveringen: ${e.message}`); }
      }
      if (this.deliveries && this.deliveries.repairAttachments) await this.deliveries.repairAttachments().catch((e) => stats.errors.push(`bijlagen leveringen: ${e.message}`));
      await this._process(batches, viewMails, stats);
      if (stats.views || stats.viewsUnmatched) console.log(`[mailbox] ${stats.views} offerte(s) bekeken gekoppeld${stats.viewsUnmatched ? `, ${stats.viewsUnmatched} niet gekoppeld` : ''}`);
      if (stats.matched || stats.errors.length) console.log(`[mailbox] ${this.mailbox}: ${stats.messages} nieuwe mails, ${stats.matched} van/aan klanten met open offerte (${stats.deals} deals, ${stats.shifted} opvolgdatums verschoven)${stats.errors.length ? ` · fouten: ${stats.errors.slice(0, 3).join(' | ')}` : ''}`);
      this.lastRun = stats;
      return stats;
    } catch (e) {
      stats.errors.push(e.message);
      this.lastRun = stats;
      console.warn('[mailbox] ronde mislukt:', e.message);
      return stats;
    } finally { this._running = false; }
  }
}

MailboxWatcher.prototype.rescan = async function rescan({ days = 3 } = {}) {
  if (!this.configured) return { skipped: true, reason: 'niet ingesteld' };
  if (this._running) return { skipped: true, reason: 'ronde loopt al, probeer zo dadelijk opnieuw' };
  this._running = true;
  const d = Math.min(Math.max(Number(days) || 3, 1), 30);
  const since = new Date(Date.now() - d * 24 * 3600 * 1000).toISOString();
  const stats = { at: new Date().toISOString(), rescan: true, days: d, messages: 0, matched: 0, deals: 0, shifted: 0, views: 0, viewsUnmatched: 0, errors: [] };
  try {
    const batches = [];
    const viewMails = [];
    for (const f of FOLDERS) {
      try {
        const all = [];
        let url = `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(this.mailbox)}/mailFolders/${f.key}/messages?$select=${SELECT}&$filter=receivedDateTime+ge+${since}&$top=50`;
        for (let page = 0; page < 20 && url; page += 1) {
          // eslint-disable-next-line no-await-in-loop
          const j = await this._graph(url);
          all.push(...(j.value || []).filter((m) => !m.isDraft));
          url = j['@odata.nextLink'] || null;
        }
        if (f.direction === 'in') viewMails.push(...all.filter((m) => isViewSubject(m.subject)));
        const msgs = all.filter((m) => !isViewSubject(m.subject) && !isAutomatic(m));
        stats.messages += msgs.length;
        if (msgs.length) batches.push({ f, msgs });
      } catch (e) { stats.errors.push(`${f.key}: ${e.message}`); }
    }
    await this._process(batches, viewMails, stats, { fresh: true });
    console.log(`[mailbox] herscan ${d} dagen: ${stats.messages} mails, ${stats.matched} nieuw gekoppeld (${stats.deals} deals)`);
    return stats;
  } catch (e) {
    stats.errors.push(e.message);
    return stats;
  } finally { this._running = false; }
};

module.exports = { MailboxWatcher, companyDomain, cleanText, isAutomatic, counterparties, indexOpenDeals };
