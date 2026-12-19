const assert = require('assert');
const { searchCustomers, similarity, fuzzyTerms } = require('../src/teamleader/customerSearch');

assert.ok(similarity('Chris van geetruyden', 'Chris Van geertruyden') >= 0.9);
assert.ok(similarity('Chris van geetruyden', 'Christof  Ransbeeck') < 0.75);
assert.ok(similarity('Chris van geetruyden', 'Geert Bauters') < 0.75);
assert.deepStrictEqual(fuzzyTerms('Chris van geetruyden'), ['uyden', 'geet', 'chris', 'chri']);

// nep-Teamleader: substring-zoeken zoals Teamleader, zonder tikfouttolerantie
const people = [
  { id: 'p1', first_name: 'Chris', last_name: 'Van geertruyden', emails: [], telephones: [], addresses: [] },
  { id: 'p2', first_name: 'Geert', last_name: 'Bauters', emails: [], telephones: [], addresses: [] },
];
const client = {
  async call(ep, body) {
    const t = body.filter.term.toLowerCase();
    if (ep === 'companies.list') return { data: [] };
    return { data: people.filter((p) => `${p.first_name} ${p.last_name}`.toLowerCase().includes(t)) };
  },
};
(async () => {
  let r = await searchCustomers(client, 'Chris Van geertruyden');
  assert.deepStrictEqual(r.results.map((x) => [x.id, !!x.suggested]), [['p1', false]]);
  r = await searchCustomers(client, 'Chris van geetruyden');
  assert.deepStrictEqual(r.results.map((x) => [x.id, x.suggested]), [['p1', true]], 'tikfout -> suggestie');
  r = await searchCustomers(client, 'Xyzabc Qwerty');
  assert.deepStrictEqual(r.results, []);
  console.log('CUSTOMER SEARCH OK');
})().catch((e) => { console.error(e); process.exit(1); });
