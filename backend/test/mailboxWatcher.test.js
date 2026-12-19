const assert = require('assert');
const { MailboxWatcher, cleanText, isAutomatic, counterparties, indexOpenDeals, companyDomain } = require('../src/mail/mailboxWatcher');

// --- hulpfuncties ---
assert.ok(isAutomatic({ subject: 'Automatisch antwoord: offerte' }));
assert.ok(isAutomatic({ subject: 'Re: offerte', from: { emailAddress: { address: 'noreply@shop.be' } } }));
assert.ok(!isAutomatic({ subject: 'Re: offerte warmtepomp', from: { emailAddress: { address: 'jan@telenet.be' } } }));
assert.deepStrictEqual(counterparties({ toRecipients: [{ emailAddress: { address: 'Jan@Telenet.be' } }, { emailAddress: { address: 'x@track.teamleader.eu' } }], ccRecipients: [{ emailAddress: { address: 'isabel@ecofinity.eu' } }] }, 'out', ['ecofinity.eu']), ['jan@telenet.be']);
assert.strictEqual(cleanText('Prima, akkoord.\n\nOp 3 dec. 2026 om 10:00 schreef Steven <steven@ecofinity.eu>:\n> oude tekst'), 'Prima, akkoord.');
// andere mailprogramma's: "X schreef op <datum>:" (vraag in de geciteerde mail mag niet meetellen)
assert.strictEqual(cleanText('woensdag 23 december om 15u lukt zeker\n\nTot dan\n\nInfobox Ecofinity schreef op 18-12-2026 15:13:\n\nPast dit niet?'), 'woensdag 23 december om 15u lukt zeker\n\nTot dan');
assert.strictEqual(require('../src/planning/replyClassifier').classifyReply('woensdag 23 december om 15u lukt zeker\n\nTot dan').decision, 'confirm');
assert.strictEqual(require('../src/planning/replyClassifier').classifyReply('dat lukt niet, liever 7 januari').decision, 'review');
const idx = indexOpenDeals(
  [{ id: 'd1', lead: { customer: { id: 'c1' } } }, { id: 'd2', lead: { customer: { id: 'c1' } } }, { id: 'd3', lead: { customer: { id: 'c2' }, contact_person: { id: 'p9' } } }],
  [{ id: 'c1', emails: [{ email: 'Jan@telenet.be' }] }]);
assert.deepStrictEqual([...idx.byEmail.get('jan@telenet.be')], ['d1', 'd2']);
assert.deepStrictEqual([...idx.byContactPerson.get('p9')], ['d3']);

// --- domeinkoppeling ---
assert.strictEqual(companyDomain('joris@Schrijnwerkerij-Mincke.be'), 'schrijnwerkerij-mincke.be');
assert.strictEqual(companyDomain('https://www.mincke.be/contact'), 'mincke.be');
assert.strictEqual(companyDomain('jan@telenet.be'), null);
assert.strictEqual(companyDomain('x@gmail.com'), null);
assert.strictEqual(companyDomain(''), null);
const idxD = indexOpenDeals([{ id: 'dm1', lead: { customer: { id: 'cm' } } }, { id: 'dm2', lead: { customer: { id: 'cm' } } }, { id: 'dj', lead: { customer: { id: 'cj' } } }],
  [{ id: 'cm', emails: [{ email: 'info@schrijnwerkerij-mincke.be' }] }, { id: 'cj', emails: [{ email: 'jan@telenet.be' }], website: 'www.jan-bouw.be' }]);
assert.deepStrictEqual([...idxD.byDomain.get('schrijnwerkerij-mincke.be')].sort(), ['dm1', 'dm2']);
assert.deepStrictEqual([...idxD.byDomain.get('jan-bouw.be')], ['dj']);
assert.ok(!idxD.byDomain.has('telenet.be'), 'algemene provider niet als domein');

// --- volledige ronde met nep-Graph, nep-Teamleader en nep-database ---
(async () => {
  const settings = new Map();
  const seen = new Set();
  const lookups = new Map();
  const pool = {
    async query(sql, params) {
      if (/FROM settings/.test(sql)) return { rows: settings.has(params[0]) ? [{ value: settings.get(params[0]) }] : [] };
      if (/INTO settings/.test(sql)) { settings.set(params[0], JSON.parse(params[1])); return { rows: [] }; }
      if (/FROM mail_followup_seen/.test(sql)) return { rows: seen.has(params[0]) ? [{}] : [] };
      if (/INTO mail_followup_seen/.test(sql)) { seen.add(params[0]); return { rows: [] }; }
      if (/FROM mail_address_lookup/.test(sql)) return { rows: lookups.has(params[0]) ? [lookups.get(params[0])] : [] };
      if (/INTO mail_address_lookup/.test(sql)) { lookups.set(params[0], { contact_ids: params[1], company_ids: params[2], checked_at: new Date() }); return { rows: [] }; }
      throw new Error('onverwachte query ' + sql);
    },
  };
  const calls = [];
  const quoteService = {
    async _getOpenDeals() {
      return {
        deals: [{ id: 'd1', lead: { customer: { id: 'c1' } } }, { id: 'd2', lead: { customer: { id: 'c1' } } }, { id: 'd3', lead: { customer: { id: 'c2' }, contact_person: { id: 'p9' } } }],
        included: [{ id: 'c1', emails: [{ email: 'jan@telenet.be' }] }],
      };
    },
    async addMailFollowup(dealId, info) { calls.push({ dealId, ...info }); return { shifted: true }; },
  };
  const tlCalls = [];
  const client = {
    async call(ep, body) {
      tlCalls.push(ep);
      if (ep === 'contacts.list' && body.filter.term === 'piet@gmail.com') return { data: [{ id: 'p9', emails: [{ email: 'Piet@gmail.com' }] }] };
      return { data: [] };
    },
  };
  let round = 0;
  const pages = {
    inbox: [
      { value: [], '@odata.deltaLink': 'DL-inbox-1' },
      { value: [
        { id: 'm1', internetMessageId: '<m1>', subject: 'Re: offerte', from: { emailAddress: { address: 'jan@telenet.be' } }, receivedDateTime: '2026-12-04T09:00:00Z', bodyPreview: 'ok' },
        { id: 'm2', internetMessageId: '<m2>', subject: 'Nieuwsbrief', from: { emailAddress: { address: 'news@winkel.be' } }, receivedDateTime: '2026-12-04T09:05:00Z', bodyPreview: 'promo' },
        { id: 'm3', internetMessageId: '<m3>', subject: 'Automatisch antwoord', from: { emailAddress: { address: 'jan@telenet.be' } }, receivedDateTime: '2026-12-04T09:06:00Z' },
      ], '@odata.deltaLink': 'DL-inbox-2' },
    ],
    sentitems: [
      { value: [], '@odata.deltaLink': 'DL-sent-1' },
      { value: [
        { id: 'm4', internetMessageId: '<m4>', subject: 'Uw offerte', toRecipients: [{ emailAddress: { address: 'piet@gmail.com' } }], sentDateTime: '2026-12-04T10:00:00Z', bodyPreview: 'hierbij' },
      ], '@odata.deltaLink': 'DL-sent-2' },
    ],
  };
  const fetchImpl = async (url) => {
    let body;
    if (/uniqueBody/.test(url)) body = { uniqueBody: { content: 'Akkoord met de offerte.\n\nOp 3 dec. 2026 om 10:00 schreef Steven:\n> oud' } };
    else {
      const folder = /mailFolders\/inbox|DL-inbox/.test(url) ? 'inbox' : 'sentitems';
      body = pages[folder][round];
    }
    return { ok: true, status: 200, json: async () => body };
  };
  const w = new MailboxWatcher({ mailer: { configured: true, _getToken: async () => 'tok' }, mailbox: 'steven@ecofinity.eu', pool, quoteService, client, fetchImpl });

  // ronde 1: enkel startpunt, niets verwerkt
  let r = await w.run();
  assert.strictEqual(r.messages, 0);
  assert.strictEqual(calls.length, 0);
  assert.strictEqual(settings.get('mailwatch:steven@ecofinity.eu:inbox').deltaLink, 'DL-inbox-1');

  // ronde 2: mail van Jan -> d1 + d2; nieuwsbrief en auto-antwoord genegeerd; mail aan Piet (contactpersoon) -> d3
  round = 1;
  r = await w.run();
  assert.deepStrictEqual(r.errors, []);
  assert.deepStrictEqual(calls.map((c) => c.dealId).sort(), ['d1', 'd2', 'd3']);
  const jan = calls.find((c) => c.dealId === 'd1');
  assert.strictEqual(jan.direction, 'in');
  assert.strictEqual(jan.text, 'Akkoord met de offerte.');
  assert.strictEqual(jan.nextDate, '2026-12-09', 'mail-datum + 5 dagen');
  assert.strictEqual(calls.find((c) => c.dealId === 'd3').direction, 'out');
  assert.ok(lookups.has('news@winkel.be'), 'onbekend adres onthouden (geen klant)');
  assert.ok(!seen.has('<m2>'), 'mail van niet-klant wordt niet bewaard');

  // ronde 3: dezelfde mails nog eens (bv. opnieuw geleverd) -> niet dubbel
  const before = calls.length;
  const tlBefore = tlCalls.length;
  await w.run();
  assert.strictEqual(calls.length, before, 'geen dubbele verwerking');
  assert.strictEqual(tlCalls.length, tlBefore, 'gecachete adressen niet opnieuw opgezocht');

  // herscan: mail van joris@ (adres niet in Teamleader, wel bedrijfsdomein) wordt alsnog gekoppeld
  quoteService._getOpenDeals = async () => ({
    deals: [{ id: 'dm1', lead: { customer: { id: 'cm' } } }, { id: 'dm2', lead: { customer: { id: 'cm' } } }],
    included: [{ id: 'cm', emails: [{ email: 'info@schrijnwerkerij-mincke.be' }] }],
  });
  const rescanFetch = async (url) => {
    let body;
    if (/uniqueBody/.test(url)) body = { uniqueBody: { content: 'Ik had nog enkele vragen.' } };
    else if (/mailFolders\/inbox\/messages\?/.test(url)) body = { value: [
      { id: 'j1', internetMessageId: '<j1>', subject: 'Offerte', from: { emailAddress: { address: 'joris@schrijnwerkerij-mincke.be' } }, receivedDateTime: '2026-12-19T08:50:00Z', bodyPreview: 'vragen' },
      { id: 'u1', internetMessageId: '<u1>', subject: 'Vraag', from: { emailAddress: { address: 'onbekend@telenet.be' } }, receivedDateTime: '2026-12-19T08:55:00Z', bodyPreview: '?' },
    ] };
    else body = { value: [] };
    return { ok: true, status: 200, json: async () => body };
  };
  const w2 = new MailboxWatcher({ mailer: { configured: true, _getToken: async () => 'tok' }, mailbox: 'steven@ecofinity.eu', pool, quoteService, client, fetchImpl: rescanFetch });
  calls.length = 0;
  const rs = await w2.rescan({ days: 3 });
  assert.deepStrictEqual(rs.errors, []);
  assert.deepStrictEqual(calls.map((c) => c.dealId).sort(), ['dm1', 'dm2']);
  assert.ok(rs.unmatched.some((u) => u.address === 'onbekend@telenet.be'), 'niet-gekoppelde mail gemeld');
  calls.length = 0;
  await w2.rescan({ days: 3 });
  assert.strictEqual(calls.length, 0, 'herscan verwerkt niets dubbel');

  // niet ingesteld -> niets
  const off = new MailboxWatcher({ mailer: { configured: true }, mailbox: '', pool, quoteService, client });
  assert.strictEqual((await off.run()).skipped, true);
  console.log('MAILBOX WATCHER OK');
})().catch((e) => { console.error(e); process.exit(1); });

// addMailFollowup: notitie + log + opvolgdatum enkel later zetten
(async () => {
  const QuoteFollowupService = require('../src/quotes/quoteFollowupService');
  const notes = []; const dates = []; const logs = [];
  const svc = new QuoteFollowupService({
    quotesApi: { addDealNote: async (id, t) => notes.push([id, t]), setEstimatedClosingDate: async (id, d) => dates.push([id, d]) },
    pool: { query: async (sql, p) => { logs.push(p); return { rows: [] }; } },
  });
  svc._list = { at: Date.now(), deals: [{ id: 'a', estimated_closing_date: '2026-12-01' }, { id: 'b', estimated_closing_date: '2026-12-20' }] };
  const ra = await svc.addMailFollowup('a', { direction: 'in', subject: 'Re: offerte', text: 'ok', at: '2026-12-04T09:00:00Z', address: 'jan@x.be', nextDate: '2026-12-09' });
  const rb = await svc.addMailFollowup('b', { direction: 'out', subject: 'Uw offerte', text: 'hierbij', at: '2026-12-04T09:00:00Z', address: 'jan@x.be', nextDate: '2026-12-09' });
  assert.strictEqual(ra.shifted, true);
  assert.strictEqual(rb.shifted, false, 'latere bestaande datum niet vervroegen');
  assert.deepStrictEqual(dates, [['a', '2026-12-09']]);
  assert.ok(/✉ Mail van klant \(jan@x\.be\)/.test(notes[0][1]) && /Onderwerp: Re: offerte/.test(notes[0][1]));
  assert.ok(logs.some((p) => p && p[1] === 'note' && p[3] === 'mailbox'), 'gelogd als notitie (telt als Bereikt)');
  console.log('MAIL FOLLOWUP OK');
})().catch((e) => { console.error(e); process.exit(1); });
