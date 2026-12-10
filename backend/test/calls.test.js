// Telefonie: nummers normaliseren + beller -> klant, offertes, projecten (met Teamleader- en db-dubbels).
const assert = require('assert');
const { phoneKey, phoneKeys } = require('../src/calls/phoneNumber');
const { CallService } = require('../src/calls/callService');

for (const v of ['0475/12.34.56', '0475 12 34 56', '+32 475 12 34 56', '0032475123456', '+32 (0)475 12 34 56', '32475123456', '475123456', 'tel:+32475123456', '+320475123456']) assert.strictEqual(phoneKey(v), '32475123456', v);
assert.strictEqual(phoneKey('055/49 58 65'), '3255495865');
assert.strictEqual(phoneKey('+31 6 12345678'), '31612345678');
for (const v of ['', null, undefined, 'anonymous', '201', '${number_E164}', '{32475123456}', '0000']) assert.strictEqual(phoneKey(v), null, String(v));
assert.deepStrictEqual(phoneKeys('0475 12 34 56 of 055 49 58 65'), ['32475123456', '3255495865']);

(async () => {
  const deals = [
    { id: 'q1', title: 'Warmtepomp', lead: { customer: { type: 'contact', id: 'c1' } } },
    { id: 'q2', title: 'PV', lead: { customer: { type: 'company', id: 'b1' }, contact_person: { type: 'contact', id: 'c2' } } },
    { id: 'q3', title: 'Batterij', lead: { customer: { type: 'company', id: 'b9' } } },
    { id: 'q4', title: 'zonder klant' },
  ];
  const calls = [];
  const mk = ({ index = {}, projects = [], live = {}, companies = [], fail = false, hang = false } = {}) => new CallService({
    liveWaitMs: 50,
    quoteService: { _list: { deals, included: [{ type: 'contact', id: 'c1', first_name: 'Jan', last_name: 'De Smet' }] }, _getOpenDeals: async () => ({}) },
    pool: { query: async (sql, p) => {
      if (/FROM customer_phones_state/.test(sql)) return { rows: [{ full_at: new Date(), partial_at: null }] };
      if (/FROM customer_phones WHERE phone_key/.test(sql)) return { rows: index[p[0]] || [] };
      if (/FROM deals d LEFT JOIN/.test(sql)) return { rows: projects.filter((x) => p[0].includes(x.c)).map(({ c, ...x }) => x) };
      return { rows: [], rowCount: 0 };
    } },
    client: { call: async (ep, body) => {
      calls.push(ep);
      if (hang) return new Promise(() => {});
      if (fail) throw new Error('stuk');
      if (ep === 'contacts.info') return { data: { companies: companies.map((id) => ({ company: { type: 'company', id } })) } };
      return { data: live[ep] || [] };
    } },
  });

  // gekende klant: geen enkele Teamleader-aanroep, offerte + project
  let r = await mk({ index: { 32475123456: [{ type: 'contact', id: 'c1', name: 'Jan De Smet' }] }, projects: [{ c: 'c1', dealId: 'd1', sure: true }] }).lookup('0475 12 34 56');
  assert.deepStrictEqual(r.quotes.map((q) => [q.dealId, q.customer]), [['q1', 'Jan De Smet']]);
  assert.strictEqual(r.projects[0].byName, false);
  assert.strictEqual(r.number, '+32475123456');
  assert.strictEqual(calls.length, 0);

  // contactpersoon van een bedrijf
  r = await mk({ index: { 32475123456: [{ type: 'contact', id: 'c2', name: 'An' }] } }).lookup('+32475123456');
  assert.deepStrictEqual(r.quotes.map((q) => q.dealId), ['q2']);

  // contact zonder eigen dossier -> dossier van het gekoppelde bedrijf
  r = await mk({ index: { 32475123456: [{ type: 'contact', id: 'cx', name: 'Piet' }] }, companies: ['b9'] }).lookup('0475123456');
  assert.deepStrictEqual(r.quotes.map((q) => q.dealId), ['q3']);

  // zelfde naam zonder klant-ID = onzeker
  r = await mk({ index: { 32475123456: [{ type: 'contact', id: 'c1', name: 'Jan' }] }, projects: [{ c: 'c1', dealId: 'd1', sure: false }] }).lookup('0475123456');
  assert.strictEqual(r.projects[0].byName, true);

  // niet in de lijst: Teamleader, maar enkel een exact gelijk nummer telt
  r = await mk({ live: { 'contacts.list': [
    { id: 'c1', first_name: 'Jan', telephones: [{ type: 'mobile', number: '0475/12.34.56' }] },
    { id: 'c7', first_name: 'Fout', telephones: [{ type: 'mobile', number: '0475/12.34.567' }] }] } }).lookup('0475123456');
  assert.deepStrictEqual(r.customers.map((c) => c.id), ['c1']);

  // Teamleader stuk of te traag: netjes antwoorden
  for (const o of [{ fail: true }, { hang: true }]) {
    r = await mk(o).lookup('0475123456');
    assert.deepStrictEqual([r.customers.length, r.searchFailed], [0, true]);
  }
  r = await mk().lookup('anonymous');
  assert.strictEqual(r.number, null);
  console.log('calls.test.js OK');
})().catch((e) => { console.error(e); process.exit(1); });
