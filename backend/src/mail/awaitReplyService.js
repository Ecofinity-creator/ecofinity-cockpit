/**
 * "Wacht op antwoord": mails uit één mailbox (steven@) waarop binnen x dagen een antwoord moet komen.
 *  - Aanduiden: bij het versturen steven+5@… in BCC (5 = aantal kalenderdagen), of achteraf in de cockpit.
 *  - Antwoord in hetzelfde gesprek (of zelfde afzender en onderwerp) sluit de zaak. Een andere mail van dezelfde
 *    persoon (of een collega, of iemand die Steven aanduidde als antwoorder) zet ze op "nakijken": er vertrekt dan niets tot iemand gekeken heeft. Automatische antwoorden tellen niet.
 *  - Geen antwoord: 's ochtends een mail aan Steven met wat die dag vertrekt, vanaf 13 u de herinnering zelf, vanuit zijn
 *    mailbox en in hetzelfde gesprek. Na het maximum: enkel nog "bellen".
 * Leest met Mail.Read (Graph); wijzigt nooit iets aan de mails zelf.
 */
const { isAutomatic, cleanText, companyDomain } = require('./mailboxWatcher');
const T = require('./mailTemplates');
const Sig = require('./mailSignature');
const { isHoliday } = require('../planning/outOfOfficeService');

const fail = (status, message) => Object.assign(new Error(message), { status });
const KEY = 'await_reply'; const CURSOR = 'await_reply_cursor';
const DEFAULTS = {
  enabled: true, days: 5, max: 2, hold: true,
  first: 'Beste,\n\nOp {datum} stuurde ik u onderstaande mail over "{onderwerp}". Ik heb daar nog geen antwoord op gekregen.\n\nKan u dit even bekijken, of mij laten weten tegen wanneer ik een antwoord mag verwachten?\n\nAlvast bedankt.',
  next: 'Beste,\n\nGraag kom ik nog even terug op mijn mail van {datum} over "{onderwerp}". Hebt u dit al kunnen bekijken?\n\nEen korte reactie volstaat, dan weet ik waar ik aan toe ben. Bellen mag natuurlijk ook.\n\nAlvast bedankt.',
};
const SELECT = 'id,subject,from,toRecipients,ccRecipients,bccRecipients,receivedDateTime,sentDateTime,internetMessageId,conversationId,bodyPreview,isDraft,webLink';
const OPEN = ['wacht', 'nakijken', 'bellen', 'fout'];
const BOUNCE = /undeliverable|onbestelbaar|niet (af)?geleverd|delivery status|delivery has failed|mail delivery failed|returned mail/i;
const BULK = /^(news|nieuws|nieuwsbrief|newsletter|marketing|promo|mailing|facturen|invoice|invoices|boekhouding)[^@]*@/i;
const EMAIL_RE = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;
const FMT_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Brussels' });
const FMT_HM = new Intl.DateTimeFormat('nl-BE', { timeZone: 'Europe/Brussels', hour: '2-digit', minute: '2-digit', hour12: false });
const dayOf = (d) => FMT_DAY.format(new Date(d));
const addDays = (day, n) => { const d = new Date(`${day}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const fmt = (day) => String(day).slice(0, 10).split('-').reverse().join('/');
const low = (a) => String(a || '').trim().toLowerCase();
const adr = (r) => low(r && r.emailAddress && r.emailAddress.address);
const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
/** Onderwerp zonder RE:/FW:/Antw: vooraan. */
const bareSubject = (s) => { let t = String(s || '').trim(); for (let p = null; p !== t;) { p = t; t = t.replace(/^(re|fw|fwd|antw|aw|tr|doorst|betr)\s*(\[\d+\])?\s*:\s*/i, ''); } return low(t).replace(/\s+/g, ' '); };
const isWorkday = (day) => { const w = new Date(`${day}T12:00:00Z`).getUTCDay(); return w !== 0 && w !== 6 && !isHoliday(day); };

/** steven+5@ecofinity.eu in aan/cc/bcc -> 5 (pure functie). Null als het adres er niet bij staat. */
function tagDays(msg, mailbox) {
  const [user, domain] = low(mailbox).split('@');
  for (const r of [...(msg.toRecipients || []), ...(msg.ccRecipients || []), ...(msg.bccRecipients || [])]) {
    const m = /^(.+)\+(\d{1,2})@(.+)$/.exec(adr(r));
    if (m && m[1] === user && m[3] === domain && Number(m[2]) > 0) return Number(m[2]);
  }
  return null;
}

/** Wat betekent een inkomende mail voor een openstaande zaak? null | antwoord | nakijken | automatisch | bounce (pure functie). */
function classify(item, msg) {
  if (new Date(msg.receivedDateTime) <= new Date(item.sent_at)) return null;
  const from = adr(msg.from); const same = !!item.conversation_id && msg.conversationId === item.conversation_id; const topic = bareSubject(item.subject); const sameTopic = topic.length > 2 && bareSubject(msg.subject) === topic;
  const people = [...(item.to_emails || []), ...(item.cc_emails || [])];
  // answerers: zelf aangeduid wie er antwoordt voor een centraal adres (adres of @domein)
  const known = people.includes(from) || (item.answerers || []).some((x) => (x.startsWith('@') ? from.endsWith(x) || from.endsWith(`.${x.slice(1)}`) : x === from));
  if (BOUNCE.test(msg.subject || '') || /^(postmaster|mailer-daemon|microsoftexchange)/.test(from)) return same || (topic.length > 5 && low(msg.subject).includes(topic)) ? 'bounce' : null;
  const colleague = people.some((p) => companyDomain(p) && companyDomain(p) === companyDomain(from));
  if (isAutomatic(msg)) return same || known ? 'automatisch' : null;
  if (same || (sameTopic && (known || colleague))) return 'antwoord';
  return known || (colleague && !BULK.test(from)) ? 'nakijken' : null;
}

/** Persoonlijke handtekening: enkel gekende velden, ingekort; e-mailadres moet kloppen. Leeg veld = regel weglaten. */
function signatureOf(v, cur) {
  if (!v || typeof v !== 'object') return cur || null;
  const s = {}; for (const k of Sig.FIELDS) if (v[k] != null) s[k] = String(v[k]).trim().slice(0, 200);
  if (s.email && !EMAIL_RE.test(s.email)) throw fail(400, 'Ongeldig e-mailadres in de handtekening.');
  return s;
}

function cleanSettings(b = {}, cur = DEFAULTS) {
  const int = (v, min, max, d) => { const n = parseInt(v, 10); return Number.isInteger(n) && n >= min && n <= max ? n : d; };
  const text = (v, d) => { const t = String(v == null ? d : v).replace(/\r/g, '').trim().slice(0, 4000); if (!t) throw fail(400, 'De tekst van de herinnering mag niet leeg zijn.'); return t; };
  return { enabled: typeof b.enabled === 'boolean' ? b.enabled : cur.enabled, hold: typeof b.hold === 'boolean' ? b.hold : cur.hold, days: int(b.days, 1, 60, cur.days), max: int(b.max, 0, 5, cur.max), signature: signatureOf(b.signature, cur.signature), first: text(b.first, cur.first), next: text(b.next, cur.next) };
}

class AwaitReplyService {
  /** mailer: verstuurt vanuit de mailbox zelf; mailService: handtekening + ochtendmail vanaf het gewone adres. */
  constructor({ pool, mailbox, graph, mailer, mailService, quoteService = null, dealsFor = null, funnelActive = async () => false, closures = null, ownerName = 'Steven De Guchteneire', cockpitUrl = '', ownDomains = ['ecofinity.eu'] }) {
    Object.assign(this, { pool, graph, mailer, mailService, quoteService, dealsFor, funnelActive, closures, ownerName, cockpitUrl, ownDomains }); this.mailbox = low(mailbox); this._running = false; this.lastRun = null;
  }

  get configured() { return !!(this.mailbox && this.mailer && this.mailer.configured); }

  async _q(sql, p = []) { return (await this.pool.query(sql, p)).rows; }

  _own(a) { return this.ownDomains.some((d) => a.endsWith(`@${d}`)) || /@track\.teamleader\./.test(a); }

  _base() { return `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(this.mailbox)}`; }

  /** Handtekening van de eigenaar van de mailbox; tot ze ingevuld is: naam uit de mailbox, de rest zoals bij de cockpitmails. */
  async signature(s) {
    const base = this.mailService.getSettings ? (await this.mailService.getSettings()).signature : {};
    return Sig.normalizeSignature({ ...base, name: this.ownerName, title: '', email: this.mailbox, ...(s.signature || {}) });
  }

  async _compose(text, s) { return { html: T.toHtml(T.stripSignature(text), Sig.signatureHtml(await this.signature(s))), attachments: [Sig.logoAttachment()] }; }

  async settings() { const r = await this._q('SELECT value FROM settings WHERE key = $1', [KEY]); return cleanSettings((r[0] && r[0].value) || {}); }

  async saveSettings(body) {
    const s = cleanSettings(body, await this.settings());
    await this.pool.query('INSERT INTO settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [KEY, JSON.stringify(s)]); return s;
  }

  /** Wie er voor deze adressen kan antwoorden (answerers) bij de zaken zetten. */
  async _withFrom(items) {
    const all = [...new Set(items.flatMap((i) => [...i.to_emails, ...i.cc_emails]))]; const l = all.length ? await this._q('SELECT address, reply_from FROM awaited_reply_from WHERE address = ANY($1) ORDER BY reply_from', [all]) : [];
    for (const i of items) i.answerers = [...new Set(l.filter((x) => i.to_emails.includes(x.address) || i.cc_emails.includes(x.address)).map((x) => x.reply_from))];
    return items;
  }

  async _remember(it, from, author) {
    const v = low(from); const dom = v.startsWith('@') ? v.slice(1) : null;
    if (dom ? !companyDomain(dom) : !EMAIL_RE.test(v)) throw fail(400, dom ? 'Geef een bedrijfsdomein, bv. @leverancier.be. Een algemeen domein zoals gmail kan niet.' : 'Geef een geldig e-mailadres, of @domein.');
    if (this._own(dom ? `x@${dom}` : v)) throw fail(400, 'Dit is een eigen adres.');
    for (const a of it.to_emails) if (a !== v) await this.pool.query('INSERT INTO awaited_reply_from (address, reply_from, author) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [a, v, author]); // eslint-disable-line no-await-in-loop
  }

  /** Wat al binnenkwam opnieuw bekijken voor één zaak. */
  async _recheck(id) {
    const row = await this._withFrom(await this._q('SELECT * FROM awaited_mails WHERE id = $1', [id]));
    for (const x of await this._messages(row[0].sent_at)) if (adr(x.from) && adr(x.from) !== this.mailbox) await this._incoming(x, row); // eslint-disable-line no-await-in-loop
    return row[0].status;
  }

  /** Ontvangen mails sinds deze zaak: hieruit duidt Steven zelf het antwoord aan. */
  async received(id) {
    const it = await this._item(id); const l = (await this._messages(it.sent_at)).filter((m) => { const a = adr(m.from); return a && (!this._own(a) || it.to_emails.includes(a)) && a !== this.mailbox && !isAutomatic(m); });
    return { items: l.reverse().slice(0, 300).map((m) => ({ id: m.id, from: adr(m.from), name: (m.from.emailAddress.name || '').slice(0, 120), subject: m.subject || '(geen onderwerp)', preview: String(m.bodyPreview || '').slice(0, 140), at: m.receivedDateTime })) };
  }

  // ---------- lezen ----------
  async _messages(since) {
    const out = []; let url = `${this._base()}/messages?$select=${SELECT}&$filter=receivedDateTime+ge+${new Date(since).toISOString()}&$orderby=receivedDateTime&$top=50`;
    for (let page = 0; page < 40 && url; page += 1) { const j = await this.graph(url); out.push(...(j.value || []).filter((m) => !m.isDraft)); url = j['@odata.nextLink'] || null; } // eslint-disable-line no-await-in-loop
    if (url) throw new Error('te veel mails in één keer');
    return out;
  }

  _people(msg) {
    const all = [...(msg.toRecipients || []), ...(msg.ccRecipients || [])].map(adr); const outside = all.some((a) => EMAIL_RE.test(a) && !this._own(a)); const [user, domain] = this.mailbox.split('@');
    const self = (a) => a === this.mailbox || (a.startsWith(`${user}+`) && a.endsWith(`@${domain}`)) || /@track\.teamleader\./.test(a);
    // ging de mail enkel naar collega's, dan wachten we op een collega
    const ext = (l) => [...new Set((l || []).map(adr).filter((a) => EMAIL_RE.test(a) && (outside ? !this._own(a) : !self(a))))];
    const to = ext(msg.toRecipients); const cc = ext(msg.ccRecipients).filter((a) => !to.includes(a));
    const first = (msg.toRecipients || []).find((r) => to.includes(adr(r)));
    return { to: to.length ? to : cc, cc: to.length ? cc : [], name: (first && first.emailAddress.name && !first.emailAddress.name.includes('@') && first.emailAddress.name.slice(0, 120)) || null };
  }

  /** Deal bij de mail: dealnummer in onderwerp of tekst, anders de enige open offerte van deze klant. */
  async _deal(msg, people) {
    try {
      const m = /\b(20\d{2}\/\d{1,5})\b/.exec(`${msg.subject || ''} ${msg.bodyPreview || ''}`);
      if (m) { const l = await this.searchDeals(m[1]); const hit = l.filter((d) => d.reference === m[1]); if (hit.length === 1) return hit[0]; }
      if (this.dealsFor) { const ids = await this.dealsFor([...people.to, ...people.cc]); if (ids.length === 1) return (await this._openDeals()).find((d) => d.dealId === ids[0]) || null; }
    } catch (e) { console.warn('[wacht op antwoord] deal zoeken:', e.message); }
    return null;
  }

  async _openDeals() {
    if (!this.quoteService) return [];
    const { resolveCustomerName } = require('../quotes/quoteHelpers'); const o = await this.quoteService._getOpenDeals(false);
    return o.deals.map((d) => ({ dealId: d.id, reference: d.reference || null, title: d.title || '', customer: resolveCustomerName(d, o.included) || '' }));
  }

  /** Open offertes en gewonnen deals op nummer, titel of klant. */
  async searchDeals(q) {
    const words = low(q).normalize('NFD').replace(/[\u0300-\u036f]/g, '').split(/\s+/).filter(Boolean); if (!words.length || low(q).length < 2) throw fail(400, 'Typ minstens twee tekens.');
    const won = await this._q("SELECT deal_id AS \"dealId\", reference, title, customer FROM deals WHERE deal_id NOT LIKE 'regie-%' ORDER BY deal_closed_at DESC");
    const seen = new Set(); const out = [];
    for (const d of [...(await this._openDeals()), ...won]) {
      const t = `${d.reference || ''} ${d.title || ''} ${d.customer || ''}`.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      if (!seen.has(d.dealId) && words.every((w) => t.includes(w))) { seen.add(d.dealId); out.push({ ...d, reference: d.reference || null }); if (out.length >= 25) break; }
    }
    return out;
  }

  static label(d) { return [d.reference, d.customer, d.title].filter(Boolean).join(' · ').slice(0, 200); }

  /** Verzonden mail opvolgen. Loopt er al een zaak in dat gesprek, dan telt vanaf nu deze mail. */
  async _track(msg, days) {
    const people = this._people(msg); if (!people.to.length) return null;
    const at = msg.sentDateTime || msg.receivedDateTime; const key = msg.internetMessageId || msg.id;
    if ((await this._q('SELECT 1 FROM awaited_mails WHERE message_key = $1', [key])).length) return null;
    const v = [key, msg.id, msg.conversationId || null, String(msg.subject || '').slice(0, 300), people.to, people.cc, people.name, String(msg.bodyPreview || '').slice(0, 300), msg.webLink || null, at, days, addDays(dayOf(at), days)];
    const cur = msg.conversationId ? (await this._q('SELECT id FROM awaited_mails WHERE conversation_id = $1 AND status = ANY($2) ORDER BY id DESC LIMIT 1', [msg.conversationId, OPEN]))[0] : null;
    if (cur) {
      await this.pool.query(`UPDATE awaited_mails SET message_key=$1, graph_id=$2, conversation_id=$3, subject=$4, to_emails=$5, cc_emails=$6, to_name=$7, preview=$8, web_link=$9, sent_at=$10, days=$11, due_on=$12, status='wacht', reminders=0, announced_at=NULL, note=NULL, updated_at=now() WHERE id=$13`, [...v, cur.id]);
      await this.pool.query('DELETE FROM awaited_mail_reminders WHERE mail_id = $1', [cur.id]); return cur.id;
    }
    const funnel = await this.funnelActive([...people.to, ...people.cc]).catch(() => false); const deal = await this._deal(msg, people);
    const r = await this._q(`INSERT INTO awaited_mails (message_key, graph_id, conversation_id, subject, to_emails, cc_emails, to_name, preview, web_link, sent_at, days, due_on, auto_remind, note, deal_id, deal_label)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) ON CONFLICT (message_key) DO NOTHING RETURNING id`,
    [...v, !funnel, funnel ? 'Krijgt al automatische offertemails: geen extra herinnering.' : null, deal ? deal.dealId : null, deal ? AwaitReplyService.label(deal) : null]);
    return r[0] ? r[0].id : null;
  }

  async _incoming(msg, open) {
    const sender = adr(msg.from); const inside = this._own(sender) && !/^(postmaster|mailer-daemon|microsoftexchange)/.test(sender); // Exchange meldt 'onbestelbaar' vanaf een eigen adres
    // een collega telt enkel als antwoord op een mail die naar hem ging, niet als hij meeschrijft in een gesprek met een klant
    const hits = open.filter((it) => OPEN.includes(it.status) && (!inside || it.to_emails.includes(sender))).map((it) => [it, classify(it, msg)]).filter((x) => x[1] && !(inside && x[1] === 'nakijken'));
    const clear = hits.some((x) => x[1] === 'antwoord'); // duidelijk antwoord op één zaak: andere zaken bij dezelfde firma niet op "nakijken" zetten
    for (const [it, what] of hits) {
      if (clear && what === 'nakijken') continue;
      const from = adr(msg.from); const text = String(msg.bodyPreview || '').slice(0, 300);
      if (what === 'automatisch') { it.note = `Automatisch antwoord op ${fmt(dayOf(msg.receivedDateTime))}: ${text}`.slice(0, 300); await this.pool.query('UPDATE awaited_mails SET note = $2, updated_at = now() WHERE id = $1', [it.id, it.note]); continue; } // eslint-disable-line no-await-in-loop
      if (what === 'bounce') { it.status = 'fout'; await this.pool.query("UPDATE awaited_mails SET status = 'fout', note = $2, updated_at = now() WHERE id = $1", [it.id, 'De mail kon niet afgeleverd worden. Kijk het adres na.']); continue; } // eslint-disable-line no-await-in-loop
      if (what === 'nakijken' && it.status === 'nakijken') continue;
      it.status = what;
      await this.pool.query('UPDATE awaited_mails SET status = $2, reply_at = $3, reply_from = $4, reply_preview = $5, reply_link = $6, updated_at = now() WHERE id = $1', [it.id, what, msg.receivedDateTime, from, `${what === 'nakijken' ? `${msg.subject || ''}: ` : ''}${text}`.slice(0, 300), msg.webLink || null]); // eslint-disable-line no-await-in-loop
    }
  }

  /** Nieuwe mails sinds de vorige ronde (met wat overlap: alles is herhaalbaar). */
  async scan(now = new Date()) {
    const cur = (await this._q('SELECT value FROM settings WHERE key = $1', [CURSOR]))[0]; const since = cur && cur.value.at ? new Date(new Date(cur.value.at).getTime() - 10 * 60000) : new Date(now.getTime() - 10 * 60000);
    const msgs = await this._messages(since); let added = 0;
    const open = await this._withFrom(await this._q('SELECT * FROM awaited_mails WHERE status = ANY($1)', [OPEN]));
    for (const m of msgs) {
      const from = adr(m.from);
      if (from === this.mailbox) {
        const days = tagDays(m, this.mailbox);
        /* eslint-disable no-await-in-loop */
        if (days) { const id = await this._track(m, days); if (id) { added += 1; const row = (await this._withFrom(await this._q('SELECT * FROM awaited_mails WHERE id = $1', [id])))[0]; const i = open.findIndex((x) => x.id === id); if (i >= 0) open[i] = row; else open.push(row); } } else {
          // zelf nog iets gestuurd in dat gesprek: de termijn begint opnieuw (geldt ook voor onze eigen herinnering)
          const it = open.find((x) => x.conversation_id && x.conversation_id === m.conversationId && ['wacht', 'bellen'].includes(x.status) && new Date(m.sentDateTime) > new Date(x.sent_at));
          if (it) { const due = addDays(dayOf(m.sentDateTime), it.days); await this.pool.query('UPDATE awaited_mails SET due_on = GREATEST(due_on, $2::date), updated_at = now() WHERE id = $1 AND due_on < $2::date', [it.id, due]); }
        }
      } else if (from) await this._incoming(m, open);
      /* eslint-enable no-await-in-loop */
    }
    await this.pool.query('INSERT INTO settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [CURSOR, JSON.stringify({ at: now.toISOString() })]);
    return { read: msgs.length, added };
  }

  // ---------- herinneren ----------
  _text(it, s) {
    const tpl = it.custom_text || (it.reminders ? s.next : s.first);
    return tpl.replace(/\{datum\}/g, fmt(dayOf(it.sent_at))).replace(/\{onderwerp\}/g, String(it.subject || '').replace(/^((re|fw|fwd|antw)\s*:\s*)+/i, '') || 'mijn vraag');
  }

  async _quote(it) {
    let t = it.preview || '';
    try { const j = await this.graph(`${this._base()}/messages/${encodeURIComponent(it.graph_id)}?$select=uniqueBody`); if (j.uniqueBody && j.uniqueBody.content) t = cleanText(j.uniqueBody.content); } catch (e) { /* verplaatst of gewist: het begin volstaat */ }
    return `<div style="margin-top:22px;border-top:1px solid #ccc;padding-top:10px;font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#555"><b>Oorspronkelijke mail van ${fmt(dayOf(it.sent_at))}</b><br><b>Onderwerp:</b> ${esc(it.subject)}<br><br>${esc(t).replace(/\n/g, '<br>')}</div>`;
  }

  /** Eén herinnering, vanuit de mailbox zelf. Eerst reserveren: nooit twee keer dezelfde. */
  async _send(it, s, { by = 'automatisch', text = null, now = new Date() } = {}) {
    const n = it.reminders + 1; const body = text || this._text(it, s);
    const mail = await this._compose(body, s); const quote = await this._quote(it);
    if (!(await this._q('INSERT INTO awaited_mail_reminders (mail_id, n, sent_by) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING n', [it.id, n, by])).length) throw fail(409, 'Deze herinnering is al vertrokken.');
    try {
      await this.mailer.send({ to: it.to_emails, cc: it.cc_emails, subject: /^\s*(re|antw)\s*:/i.test(it.subject) ? it.subject : `RE: ${it.subject}`, html: mail.html + quote, attachments: mail.attachments, inReplyTo: it.message_key.includes('@') ? it.message_key : null });
    } catch (e) {
      // duidelijk geweigerd: er is niets vertrokken en het mag opnieuw. Bij een verbroken verbinding weten we dat niet.
      const refused = /weigerde|aanmelding mislukt|niet ingesteld/.test(e.message);
      if (refused) await this.pool.query('DELETE FROM awaited_mail_reminders WHERE mail_id = $1 AND n = $2', [it.id, n]);
      await this.pool.query("UPDATE awaited_mails SET status = 'fout', note = $2, updated_at = now() WHERE id = $1", [it.id, `${refused ? 'Herinnering niet verstuurd' : 'Onzeker of de herinnering vertrok, kijk in Verzonden items'}: ${e.message}`.slice(0, 300)]);
      throw fail(502, e.message);
    }
    await this.pool.query("UPDATE awaited_mails SET reminders = $2, last_reminder = $3, due_on = $4, announced_at = NULL, custom_text = NULL, status = 'wacht', note = NULL, updated_at = now() WHERE id = $1", [it.id, n, now, addDays(dayOf(now), it.days)]);
  }

  async _due(now) { return this._q("SELECT * FROM awaited_mails WHERE status = 'wacht' AND due_on <= $1::date ORDER BY due_on, id", [dayOf(now)]); }

  async _announce(items, bellen) {
    const li = (it) => `<li><b>${esc(it.to_name || it.to_emails.join(', '))}</b>: ${esc(it.subject)} (verstuurd ${fmt(dayOf(it.sent_at))}${it.reminders ? `, herinnering ${it.reminders + 1}` : ''}${it.deal_label ? `, ${esc(it.deal_label)}` : ''})</li>`;
    const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#222">${items.length ? `<p>Op deze mails kreeg je nog geen antwoord. <b>Vandaag vanaf 13 u</b> vertrekt een herinnering uit jouw naam:</p><ul>${items.map(li).join('')}</ul><p>Wil je er een tegenhouden? Stop of verzet ze voor 13 u in de cockpit.</p>` : ''}${bellen.length ? `<p><b>Tijd om te bellen</b>, de herinneringen zijn op:</p><ul>${bellen.map(li).join('')}</ul>` : ''}${this.cockpitUrl ? `<p><a href="${esc(this.cockpitUrl)}">Cockpit openen</a> (Commercieel → Wacht op antwoord)</p>` : ''}</div>`;
    await this.mailService.mailer.send({ to: [this.mailbox], subject: items.length ? `${items.length} herinnering${items.length === 1 ? '' : 'en'} ${items.length === 1 ? 'vertrekt' : 'vertrekken'} vandaag om 13 u` : `Geen antwoord gekregen: ${bellen.length} keer bellen`, html });
  }

  async run(now = new Date()) {
    if (!this.configured || this._running) return { skipped: true };
    this._running = true; const st = { at: now.toISOString(), sent: 0, errors: [] };
    try {
      const s = await this.settings(); if (!s.enabled) return { skipped: true };
      Object.assign(st, await this.scan(now)); // mislukt het lezen, dan vertrekt er ook geen herinnering
      const day = dayOf(now); const hm = FMT_HM.format(now);
      const closed = this.closures ? (await this.closures.active(now).catch(() => [])).some((c) => c.from <= day && c.to >= day) : false;
      if (!isWorkday(day) || closed || hm < '07:30' || hm >= '17:00') return st;
      const all = await this._due(now); const bellen = all.filter((i) => i.reminders >= s.max || !i.auto_remind);
      let todo = all.filter((i) => !bellen.includes(i));
      const fresh = s.hold ? todo.filter((i) => !i.announced_at || dayOf(i.announced_at) !== day) : [];
      if ((fresh.length || bellen.length) && hm < '15:00') {
        await this._announce(fresh, bellen); if (fresh.length) await this.pool.query('UPDATE awaited_mails SET announced_at = $2 WHERE id = ANY($1)', [fresh.map((i) => i.id), now]);
      }
      if (bellen.length) await this.pool.query("UPDATE awaited_mails SET status = 'bellen', updated_at = now() WHERE id = ANY($1)", [bellen.map((i) => i.id)]);
      // minstens twee uur tijd om er een tegen te houden
      todo = todo.filter((i) => (s.hold ? !fresh.includes(i) && hm >= '13:00' && now - new Date(i.announced_at) >= 2 * 3600000 : hm >= '09:00'));
      for (const it of todo.slice(0, 20)) { try { await this._send(it, s, { now }); st.sent += 1; } catch (e) { st.errors.push(`${it.subject}: ${e.message}`); } } // eslint-disable-line no-await-in-loop
      return st;
    } catch (e) { st.errors.push(e.message); return st; } finally { this._running = false; if (!st.skipped) this.lastRun = st; if (st.errors.length || st.sent || st.added) console.log(`[wacht op antwoord] ${st.added || 0} nieuw, ${st.sent} herinnerd${st.errors.length ? `, fouten: ${st.errors.join(' | ')}` : ''}`); }
  }

  // ---------- scherm ----------
  /** Knop "Nu controleren": enkel lezen, er vertrekt niets. */
  async checkNow(now = new Date()) {
    if (!this.configured) throw fail(503, 'De mailbox is nog niet gekoppeld.');
    if (this._running) throw fail(409, 'De cockpit is net aan het controleren. Probeer het over een halve minuut opnieuw.');
    this._running = true;
    try { const r = await this.scan(now); this.lastRun = { at: now.toISOString(), sent: 0, errors: [], ...r }; return { ok: true, ...r }; } finally { this._running = false; }
  }

  async list(now = new Date()) {
    const rows = await this._withFrom(await this._q(`SELECT *, due_on::text AS due FROM awaited_mails WHERE status = ANY($1) OR updated_at > now() - interval '14 days' ORDER BY due_on, id`, [OPEN])); const today = dayOf(now);
    const s = await this.settings(); const [u, d] = this.mailbox.split('@');
    s.signature = await this.signature(s); const closing = this.closures ? (await this.closures.active(now).catch(() => [])).find((c) => c.from <= today && c.to >= today) : null;
    return { configured: this.configured, mailbox: this.mailbox, tag: this.mailbox ? `${u}+${s.days}@${d}` : null, settings: s, closedUntil: closing ? closing.to : null, lastRun: this.lastRun, today,
      items: rows.map((r) => ({ id: r.id, status: r.status, subject: r.subject, to: r.to_emails, cc: r.cc_emails, name: r.to_name, preview: r.preview, link: r.web_link, sentAt: r.sent_at, days: r.days, dueOn: r.due, late: r.due < today, reminders: r.reminders, lastReminder: r.last_reminder, autoRemind: r.auto_remind,
        note: r.note, replyAt: r.reply_at, replyFrom: r.reply_from, replyPreview: r.reply_preview, replyLink: r.reply_link, dealId: r.deal_id, dealLabel: r.deal_label, answerers: r.answerers, text: this._text(r, s), custom: !!r.custom_text })) };
  }

  /** Recente verzonden mails die nog niet opgevolgd worden. */
  async recent({ days = 14 } = {}) {
    if (!this.configured) throw fail(503, 'De mailbox is nog niet gekoppeld.');
    const since = new Date(Date.now() - Math.min(Math.max(parseInt(days, 10) || 14, 1), 30) * 864e5).toISOString(); const out = []; let url = `${this._base()}/mailFolders/sentitems/messages?$select=${SELECT}&$filter=sentDateTime+ge+${since}&$orderby=sentDateTime+desc&$top=50`;
    for (let page = 0; page < 6 && url; page += 1) { const j = await this.graph(url); out.push(...(j.value || [])); url = j['@odata.nextLink'] || null; } // eslint-disable-line no-await-in-loop
    const have = new Set((await this._q('SELECT message_key FROM awaited_mails')).map((r) => r.message_key));
    return { items: out.filter((m) => !have.has(m.internetMessageId || m.id)).map((m) => { const p = this._people(m); return { id: m.id, to: p.to, name: p.name, subject: m.subject || '(geen onderwerp)', preview: String(m.bodyPreview || '').slice(0, 160), sentAt: m.sentDateTime }; }).filter((m) => m.to.length) };
  }

  /** Mail achteraf opvolgen. Wat intussen al binnenkwam, wordt meteen nagekeken. */
  async add({ graphId, days } = {}) {
    const n = parseInt(days, 10); if (!(n >= 1 && n <= 60)) throw fail(400, 'Geef een aantal dagen tussen 1 en 60.');
    if (!/^[A-Za-z0-9_\-=+/]{10,500}$/.test(String(graphId || ''))) throw fail(400, 'Ongeldige mail.');
    const m = await this.graph(`${this._base()}/messages/${encodeURIComponent(graphId)}?$select=${SELECT}`);
    if (adr(m.from) !== this.mailbox || m.isDraft) throw fail(400, 'Dit is geen verzonden mail.');
    const id = await this._track(m, n); if (!id) throw fail(409, 'Deze mail wordt al opgevolgd, of ging enkel naar jezelf.');
    return { ok: true, id, status: await this._recheck(id) };
  }

  async _item(id) { const n = Number(id); const r = Number.isInteger(n) && n > 0 ? (await this._q('SELECT * FROM awaited_mails WHERE id = $1', [n]))[0] : null; if (!r) throw fail(404, 'Niet gevonden.'); return r; }

  /** actie: klaar | uitstellen (dagen) | wachten (dagen, opnieuw beginnen) | nu (tekst) | tekst | deal | auto | van (wie antwoordt er) | nietvan | antwoord (deze ontvangen mail) */
  async act(id, { action, days, text, deal, on, from, graphId, remember } = {}, author = null, now = new Date()) {
    const it = await this._item(id); const d = parseInt(days, 10); const needDays = () => { if (!(d >= 1 && d <= 60)) throw fail(400, 'Geef een aantal dagen tussen 1 en 60.'); };
    const body = String(text == null ? '' : text).replace(/\r/g, '').trim().slice(0, 4000); const set = (sql, p = []) => this.pool.query(`UPDATE awaited_mails SET ${sql}, updated_at = now() WHERE id = $1`, [it.id, ...p]);
    if (action === 'klaar') await set("status = 'klaar'");
    else if (action === 'van') { await this._remember(it, from, author); if (OPEN.includes(it.status)) return { ok: true, status: await this._recheck(it.id) }; } else if (action === 'nietvan') await this.pool.query('DELETE FROM awaited_reply_from WHERE address = ANY($1) AND reply_from = $2', [[...it.to_emails, ...it.cc_emails], low(from)]);
    else if (action === 'antwoord') {
      if (!/^[A-Za-z0-9_\-=+/]{10,500}$/.test(String(graphId || ''))) throw fail(400, 'Ongeldige mail.');
      const m = await this.graph(`${this._base()}/messages/${encodeURIComponent(graphId)}?$select=${SELECT}`); const a = adr(m.from); if (!a || a === this.mailbox) throw fail(400, 'Dit is geen ontvangen mail.');
      if (remember !== false && !it.to_emails.includes(a) && !this._own(a)) await this._remember(it, a, author);
      await set("status = 'antwoord', reply_at = $2, reply_from = $3, reply_preview = $4, reply_link = $5", [m.receivedDateTime, a, String(m.bodyPreview || '').slice(0, 300), m.webLink || null]);
    }
    else if (action === 'uitstellen') { needDays(); await set("status = 'wacht', due_on = $2, announced_at = NULL", [addDays(dayOf(now), d)]); } else if (action === 'wachten') {
      needDays(); await set("status = 'wacht', days = $2, due_on = $3, reminders = 0, announced_at = NULL, note = NULL, reply_at = NULL, reply_from = NULL, reply_preview = NULL, reply_link = NULL, auto_remind = TRUE", [d, addDays(dayOf(now), d)]); await this.pool.query('DELETE FROM awaited_mail_reminders WHERE mail_id = $1', [it.id]);
    } else if (action === 'tekst') await set('custom_text = $2', [body || null]);
    else if (action === 'auto') await set("auto_remind = $2, status = CASE WHEN $2 AND status = 'bellen' THEN 'wacht' ELSE status END", [on === true]);
    else if (action === 'deal') await set('deal_id = $2, deal_label = $3', deal && deal.dealId ? [String(deal.dealId).slice(0, 64), AwaitReplyService.label({ reference: deal.reference, customer: String(deal.customer || ''), title: String(deal.title || '') })] : [null, null]);
    else if (action === 'nu') {
      if (!body) throw fail(400, 'De tekst is leeg.'); if (['antwoord', 'klaar'].includes(it.status)) throw fail(409, 'Deze zaak is al afgerond.');
      await this.scan(now); const cur = await this._item(it.id); if (cur.status === 'antwoord') throw fail(409, 'Er kwam net een antwoord binnen. Er is niets verstuurd.');
      await this._send(cur, await this.settings(), { by: author || 'handmatig', text: body, now });
    } else throw fail(400, 'Onbekende actie.');
    return { ok: true };
  }

  /** Testmail van de mailbox naar zichzelf: mag de cockpit vanaf dit adres versturen? */
  async test() {
    if (!this.configured) throw fail(503, 'De mailbox is nog niet gekoppeld.');
    const s = await this.settings();
    try { await this.mailer.send({ to: [this.mailbox], subject: 'Test: herinneringen vanuit de cockpit', ...(await this._compose(this._text({ subject: 'Prijsaanvraag (voorbeeld)', sent_at: new Date(), reminders: 0 }, s), s)) }); } catch (e) { throw fail(409, `Versturen vanaf ${this.mailbox} lukt niet: ${e.message}`); }
    return { ok: true, to: this.mailbox };
  }
}

module.exports = { AwaitReplyService, tagDays, classify, bareSubject, cleanSettings, DEFAULTS };
