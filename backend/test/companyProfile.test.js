const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { CompanyProfileService, salesOf, activityOf, cleanGroup } = require('../src/billing/companyProfile');

for (const [t, a] of [['Zonnepanelen + batterij', 'Zonnepanelen en batterij samen'], ['Thuisbatterij', 'Batterijen'], ['Lucht/lucht warmtepomp', 'Warmtepompen en airco'], ['Warmtepompboiler', 'Warmtepompboilers'], ['Laadpunt', 'Laadpunten'], ['Iets', 'Overige']]) assert.strictEqual(activityOf(t), a, t);
const deals = [
  { id: 1, customer: 'Jan', title: 'Zonnepanelen', date: '2025-03-01', value: 1000 }, { id: 2, customer: 'jan ', title: 'Laadpunt', date: '2026-02-10', value: 500 },
  { id: 3, customer: 'An', title: 'Laadpunt', date: '2026-01-05', value: 1000 }, { id: 4, customer: 'An', title: 'Batterij', date: '2026-01-20', value: 3000 }, { id: 5, customer: 'An', title: 'Keuring', date: '2026-06-01', value: null }];
const s = salesOf(deals, 2026, '2026-07-01');
assert.deepStrictEqual([s.orders, s.value, s.valueKnown, s.customers, s.avgOrder, s.avgCustomer], [4, 4500, 3, 2, 1500, 2250]);
assert.deepStrictEqual([s.fresh.customers, s.fresh.orders, s.fresh.value], [1, 2, 4000], 'binnen 30 dagen: nog dezelfde nieuwe klant');
assert.deepStrictEqual([s.returning.customers, s.returning.orders, s.returning.value], [2, 2, 500]);
assert.ok(s.months > 5.9 && s.months < 6.1); assert.strictEqual(s.activities[0].name, 'Batterijen'); assert.strictEqual(salesOf(deals, 2025, '2026-07-01').months, 12);
assert.deepStrictEqual(cleanGroup({ name: ' X ', years: { 2026: { net: '10', hack: 1, cash: 'abc', tantiemesAsCost: true }, foo: { net: 1 } } }), { name: 'X', years: { 2026: { net: 10, tantiemesAsCost: true } } });

// samentelling van beide vennootschappen (functie uit de cockpit zelf)
const html = fs.readFileSync(path.join(__dirname, '../../frontend/ecofinity-cockpit.html'), 'utf8');
const src = /function cpConsolidate\(E, I\)\{[\s\S]*?\n\}/.exec(html)[0]; const cons = new Function(`${src}; return cpConsolidate;`)(); // eslint-disable-line no-new-func
const E = { revenue: 1000, gross: 400, ebitda: 150, net: 100, cash: 50, debt: 20, equity: 300, assets: 600 };
const I = { revenue: 80, gross: 80, ebitda: 70, net: 60, cash: 40, debt: 100, equity: 200, assets: 350, tantiemes: 80, participation: 30, interco: 10 };
assert.deepStrictEqual(cons(E, I), { revenue: 1000, gross: 400, ebitda: 140, net: 80, cash: 90, debt: 120, equity: 470, assets: 910 }, 'tantièmes via resultaatverwerking: niet dubbel als winst');
assert.deepStrictEqual([cons(E, { ...I, tantiemesAsCost: true }).net, cons(E, { ...I, tantiemesAsCost: true }).ebitda], [160, 220], 'als kost geboekt: winst van beide klopt al');
assert.strictEqual(cons(E, { ...I, dividends: 25 }).net, 55); assert.strictEqual(cons(E, { net: 5 }).revenue, null, 'niet ingevuld: niet optellen');

(async () => {
  const acc = (o) => Object.entries(o).map(([code, [description, amount]]) => ({ code, description, amount }));
  const bal = { '2025-12-31': acc({ 700000: ['Omzet', -900], 620000: ['Lonen', 100], 300000: ['Voorraad', 50] }), '2026-01-01': acc({ 700000: ['Omzet', -900], 620000: ['Lonen', 100] }) };
  const cur = acc({ 700000: ['Omzet', -2100], 600000: ['Aankopen', 500], 620000: ['Lonen', 400], 613000: ['Publiciteit en reclame', 60], 618000: ['Bezoldiging bestuurder', 30], 550000: ['Bank', 200], 174000: ['Lening', -120], 230000: ['Machines', 80], 440000: ['Leveranciers', -90], 100000: ['Kapitaal', -70] });
  const saved = {}; const pool = { query: async (q, p) => { if (/INSERT INTO settings/.test(q)) saved.v = JSON.parse(p[0]); return { rows: /FROM settings/.test(q) && saved.v ? [{ value: saved.v }] : [] }; } };
  const svc = new CompanyProfileService({ pool, yuki: { configured: true, cached: async () => new Map(), client: { balances: async (d) => bal[d] || cur } } });
  const b = await svc.books(2026);
  assert.deepStrictEqual([b.pnl.revenue, b.pnl.wages, b.pnl.purchases], [1200, 300, 500], 'cumulatief resultaat vorig jaar eraf');
  assert.deepStrictEqual(b.marketing.map((x) => x.amount), [60]); assert.deepStrictEqual(b.director.map((x) => x.amount), [30]); assert.deepStrictEqual(b.fixed.map((x) => x.name), ['Installaties, machines en gereedschap']);
  assert.strictEqual(b.financialDebt, 120); assert.strictEqual(b.netDebt, -80); assert.strictEqual(b.totalDebts, 210);
  await svc.save({ texts: { goals: 'groeien', 'x-y': 'nee', a: 5 }, team: [{ name: 'Jan', role: 'Technieker', extra: 1 }, {}], group: { name: 'B', years: {} } });
  const a = await svc.answers(); assert.deepStrictEqual(a.texts, { goals: 'groeien' }); assert.deepStrictEqual(a.team, [{ name: 'Jan', role: 'Technieker', form: '', time: '' }]);
  console.log('companyProfile.test.js OK');
})().catch((e) => { console.error(e); process.exit(1); });
