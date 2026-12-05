const assert = require('assert');
const { parseViewMail, isViewSubject, matchViewToDeal, normName } = require('../src/quotes/quoteViewMail');
const { MailboxWatcher } = require('../src/mail/mailboxWatcher');
const { buildListItem } = require('../src/quotes/quoteHelpers');

// --- ontleden (echte melding van 05/12/2026) ---
const subject = 'Je offerte "Offerte geothermische warmtepomp- Alternatief Nibe" werd online bekeken door Chloë en Jonas Dermul - De Beir';
const body = 'Je offerte "Offerte geothermische warmtepomp- Alternatief Nibe" werd online bekeken door Chloë en Jonas Dermul - De Beir\n'
  + 'Chloë en Jonas Dermul - De Beir<https://focus.teamleader.eu/contact_detail.php?id=123> bekeek (19x) de offerte Offerte geothermische warmtepomp- Alternatief Nibe van '
  + 'Geothermische warmtepomp<https://focus.teamleader.eu/deals/5d6c1f3a-1111-4222-8333-444455556666> in CloudSign.\n'
  + 'Je ontvangt deze e-mail omdat je e-mailmeldingen hebt ingeschakeld.';
assert.ok(isViewSubject(subject));
assert.ok(!isViewSubject('Re: offerte warmtepomp'));
const p = parseViewMail({ subject, body });
assert.strictEqual(p.quoteTitle, 'Offerte geothermische warmtepomp- Alternatief Nibe');
assert.strictEqual(p.viewer, 'Chloë en Jonas Dermul - De Beir');
assert.strictEqual(p.count, 19);
assert.strictEqual(p.dealTitle, 'Geothermische warmtepomp');
assert.strictEqual(p.dealId, '5d6c1f3a-1111-4222-8333-444455556666');
// enkel onderwerp (geen tekst): toch bruikbaar
const p2 = parseViewMail({ subject, body: '' });
assert.strictEqual(p2.count, null);
assert.strictEqual(p2.dealId, null);
assert.strictEqual(normName('Chloë  en Jonas'), 'chloe en jonas');

// --- koppelen ---
const deals = [
  { id: 'dA', title: 'Geothermische warmtepomp', lead: { customer: { id: 'c1' } } },
  { id: 'dB', title: 'Zonnepanelen', lead: { customer: { id: 'c1' } } },
  { id: 'dC', title: 'Airco', lead: { customer: { id: 'c2' } } },
];
const included = [{ id: 'c1', name: 'Chloe en Jonas Dermul - De Beir' }, { id: 'c2', first_name: 'Jan', last_name: 'Peeters' }];
assert.deepStrictEqual(matchViewToDeal({ ...p, dealId: null }, deals, included), { dealId: 'dA', how: 'klant+titel' });
assert.strictEqual(matchViewToDeal({ ...p, dealId: null, dealTitle: null }, deals, included).dealId, null); // 2 deals, twijfel
assert.deepStrictEqual(matchViewToDeal({ viewer: 'Jan Peeters', dealTitle: null }, deals, included), { dealId: 'dC', how: 'klant' });
assert.deepStrictEqual(matchViewToDeal({ ...p, dealId: 'dc' }, deals, included), { dealId: 'dC', how: 'link' });
assert.deepStrictEqual(matchViewToDeal({ viewer: 'Iemand anders', dealTitle: 'Airco' }, deals, included), { dealId: 'dC', how: 'titel' });

// --- lijstitem ---
const now = new Date('2026-12-06T09:00:00Z');
const item = buildListItem({ id: 'dA', created_at: '2026-11-20', lead: { customer: { id: 'c1' } } }, {
  included, lookups: { phases: new Map(), users: new Map() }, now,
  feedback: { action: 'note', content: 'x', at: '2026-12-01T10:00:00Z' },
  views: { count: 19, lastAt: '2026-12-05T09:37:00Z', quoteTitle: 'Offerte' },
});
assert.strictEqual(item.views.count, 19);
assert.strictEqual(item.views.daysAgo, 1);
assert.strictEqual(item.views.sinceFeedback, true);

// --- ronde in de mailbox-meelezer ---
(async () => {
  const settings = new Map();
  const seen = new Set();
  const pool = {
    async query(sql, params) {
      if (/FROM settings/.test(sql)) return { rows: settings.has(params[0]) ? [{ value: settings.get(params[0]) }] : [] };
      if (/INTO settings/.test(sql)) { settings.set(params[0], JSON.parse(params[1])); return { rows: [] }; }
      if (/FROM mail_followup_seen/.test(sql)) return { rows: seen.has(params[0]) ? [{}] : [] };
      if (/INTO mail_followup_seen/.test(sql)) { seen.add(params[0]); return { rows: [] }; }
      throw new Error('onverwachte query ' + sql);
    },
  };
  const recorded = [];
  const followups = [];
  const quoteService = {
    async _getOpenDeals() { return { deals, included }; },
    async recordQuoteView(dealId, info) { recorded.push({ dealId, ...info }); return { ok: true }; },
    async addMailFollowup(dealId) { followups.push(dealId); return {}; },
  };
  const msg = { id: 'v1', internetMessageId: '<v1>', subject, from: { emailAddress: { address: 'notifications@teamleader.eu' } }, receivedDateTime: '2026-12-05T09:37:00Z', bodyPreview: 'kort' };
  let round = 0;
  const fetchImpl = async (url) => {
    let j;
    if (/messages\/v1\?/.test(url)) j = { body: { content: body } };
    else if (/inbox/.test(url)) j = round === 0 ? { value: [], '@odata.deltaLink': 'https://g/inbox/DL1' } : { value: [msg], '@odata.deltaLink': 'https://g/inbox/DL2' };
    else j = { value: [], '@odata.deltaLink': 'DLs' };
    return { ok: true, status: 200, json: async () => j };
  };
  const w = new MailboxWatcher({ mailer: { configured: true, _getToken: async () => 't' }, mailbox: 'steven@ecofinity.eu', pool, quoteService, client: {}, fetchImpl });
  await w.run(); round = 1;
  const st = await w.run();
  assert.strictEqual(st.views, 1);
  assert.strictEqual(recorded.length, 1);
  assert.strictEqual(recorded[0].dealId, 'dA'); // link-UUID hoort niet bij open deal -> klant+titel
  assert.strictEqual(recorded[0].count, 19);
  assert.strictEqual(followups.length, 0); // telt niet als opvolging / geen notitie
  await w.run(); // zelfde mail opnieuw: niet dubbel
  assert.strictEqual(recorded.length, 1);
  console.log('QUOTE VIEWS TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });
