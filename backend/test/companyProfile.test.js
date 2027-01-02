const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { CompanyProfileService, salesOf, historyYears, activityOf, cleanGroup } = require('../src/billing/companyProfile');

for (const [t, a] of [['Zonnepanelen + batterij', 'Zonnepanelen en batterij samen'], ['Thuisbatterij', 'Batterijen'], ['Lucht/lucht warmtepomp', 'Warmtepompen en airco'], ['Warmtepompboiler', 'Warmtepompboilers'], ['Laadpunt', 'Laadpunten'], ['Iets', 'Overige']]) assert.strictEqual(activityOf(t), a, t);
const deals = [
  { id: 1, customer: 'Jan', title: 'Zonnepanelen', date: '2025-03-01', value: 1000 }, { id: 2, customer: 'jan ', title: 'Laadpunt', date: '2026-02-10', value: 500 },
  { id: 3, customer: 'An', title: 'Laadpunt', date: '2026-01-05', value: 1000 }, { id: 4, customer: 'An', title: 'Batterij', date: '2026-01-20', value: 3000 }, { id: 5, customer: 'An', title: 'Keuring', date: '2026-06-01', value: null }];
const s = salesOf(deals, 2026, '2026-07-01');
assert.deepStrictEqual([s.orders, s.value, s.valueKnown, s.customers, s.avgOrder, s.avgCustomer], [4, 4500, 3, 2, 1500, 2250]);
assert.deepStrictEqual([s.fresh.customers, s.fresh.orders, s.fresh.value], [1, 2, 4000], 'binnen 30 dagen: nog dezelfde nieuwe klant');
assert.deepStrictEqual([s.returning.customers, s.returning.orders, s.returning.value], [2, 2, 500]);
assert.ok(s.months > 5.9 && s.months < 6.1); assert.strictEqual(s.activities[0].name, 'Batterijen'); assert.strictEqual(salesOf(deals, 2025, '2026-07-01').months, 12);
assert.deepStrictEqual(historyYears('2021-11-20', 2026), [2026, 2025, 2024, 2023, 2022], 'onvolledig eerste jaar telt niet mee');
assert.deepStrictEqual([historyYears('2025-01-03', 2026), historyYears('2026-05-01', 2026)], [[2026, 2025], [2026]]);
assert.deepStrictEqual(cleanGroup({ name: ' X ', years: { 2026: { net: '10', hack: 1, cash: 'abc', fees: 5 }, foo: { net: 1 } } }), { name: 'X', years: { 2026: { net: 10, fees: 5 } } });

// samentelling van beide vennootschappen (functie uit de cockpit zelf)
const html = fs.readFileSync(path.join(__dirname, '../../frontend/ecofinity-cockpit.html'), 'utf8');
const src = /function cpConsolidate\(E, I\)\{[\s\S]*?\n\}/.exec(html)[0]; const cons = new Function(`${src}; return cpConsolidate;`)(); // eslint-disable-line no-new-func
const E = { revenue: 1000, gross: 400, ebitda: 150, net: 100, cash: 50, debt: 20, equity: 300, assets: 600 };
const I = { revenue: 80, gross: 80, ebitda: 70, net: 60, cash: 40, debt: 100, equity: 200, assets: 350, tantiemes: 80, participation: 30, interco: 10 };
assert.deepStrictEqual(cons(E, I), { revenue: 1000, gross: 400, ebitda: 140, net: 80, cash: 90, debt: 120, equity: 470, assets: 910 }, 'tantièmes via resultaatverwerking: niet dubbel als winst');
// vergoeding 60 als kost + 20 tantièmes uit de winst: enkel de 20 zou dubbel tellen
assert.deepStrictEqual([cons(E, { ...I, fees: 60, tantiemes: 20 }).revenue, cons(E, { ...I, fees: 60, tantiemes: 20 }).net, cons(E, { ...I, fees: 60, tantiemes: 20 }).ebitda], [1000, 140, 200]);
// tweede vennootschap boekte nog maar 80 van de 100: de kost bij Ecofinity valt toch volledig weg
assert.deepStrictEqual([cons(E, { ...I, fees: 100, tantiemes: 0 }).revenue, cons(E, { ...I, fees: 100, tantiemes: 0 }).net], [1000, 180]);
assert.strictEqual(cons(E, { ...I, dividends: 25 }).net, 55); assert.strictEqual(cons(E, { net: 5 }).revenue, null, 'niet ingevuld: niet optellen');

// loonkost: arbeiders, bedienden en gemeenschappelijk tellen samen exact het totaal
const wages = new Function(`${/function cpWages\(rows\)\{.*\}/.exec(html)[0]}; return cpWages;`)(); // eslint-disable-line no-new-func
assert.deepStrictEqual(wages([{ name: 'Bezoldigingen arbeiders', amount: 100 }, { name: 'Werkgeversbijdragen RSZ bedienden', amount: 40 }, { name: 'Terug voorz vakgeld arbeiders', amount: -10 }, { name: 'Maaltijdcheques', amount: 5 }]), { workers: 90, staff: 40, shared: 5, total: 135 });
assert.strictEqual(wages(undefined).total, 0);
// FTE: percentage maal deel van het jaar in dienst; lopend jaar over de verstreken dagen
const fte = new Function(`${/function cpFte\(team, year, asOf\)\{[\s\S]*?\n\}/.exec(html)[0]}; return cpFte;`)(); // eslint-disable-line no-new-func
const staff = [{ kind: 'arbeider' }, { kind: 'arbeider', pct: 60, from: '2024-03-01' }, { kind: 'bediende', pct: 50, to: '2025-06-30' }, { kind: '', name: 'bestuurder' }];
const near = (o, w) => assert.ok(Object.keys(w).every((k) => Math.abs(o[k] - w[k]) < 0.005), JSON.stringify(o));
near(fte(staff, 2025, '2025-12-31'), { workers: 1.6, staff: 0.248, total: 1.848 }); near(fte(staff, 2026, '2026-12-31'), { workers: 1.6, staff: 0, total: 1.6 });
near(fte([{ kind: 'arbeider', from: '2026-02-01' }], 2026, '2026-02-28'), { workers: 28 / 59 }); assert.strictEqual(fte([{ name: 'x' }], 2026), null);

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
  const a = await svc.answers(); assert.deepStrictEqual(a.texts, { goals: 'groeien' }); assert.deepStrictEqual(a.team, [{ name: 'Jan', role: 'Technieker', form: '', time: '', kind: '', pct: null, from: '', to: '' }]);
  await svc.save({ patch: true, team: [{ name: 'An', kind: 'arbeider', pct: '60', from: '2024-01-01', to: 'x' }, { name: 'Jan', kind: 'baas', pct: 500 }] }); assert.deepStrictEqual((await svc.answers()).team.map((x) => [x.kind, x.pct, x.from, x.to]), [['arbeider', 60, '2024-01-01', ''], ['', null, '', '']]);
  await svc.save({ patch: true, team: [{ name: 'Jan', role: 'Technieker' }] });
  // automatisch bewaren: enkel wat meegestuurd is wijzigt, ook als twee bewaringen tegelijk binnenkomen
  await Promise.all([svc.save({ patch: true, texts: { usp: 'service' } }), svc.save({ patch: true, texts: { market: 'groeit' } })]);
  const pt = await svc.answers(); assert.deepStrictEqual(pt.texts, { goals: 'groeien', usp: 'service', market: 'groeit' }); assert.strictEqual(pt.team.length, 1);
  await svc.save({ patch: true, texts: { usp: ' ' }, team: [] }); assert.deepStrictEqual([(await svc.answers()).texts, (await svc.answers()).team], [{ goals: 'groeien', market: 'groeit' }, []]);
  // tweede vennootschap uit Yuki
  const { parseAdministrations } = require('../src/yuki/yukiClient');
  assert.deepStrictEqual(parseAdministrations('<x>&lt;Administrations&gt;&lt;Administration ID="a1"&gt;&lt;Name&gt;Hoofd &amp;amp; Co&lt;/Name&gt;&lt;/Administration&gt;&lt;/Administrations&gt;</x>').map((x) => x.id), ['a1']);
  const E1 = acc({ 700000: ['Omzet', -1000], 695000: ['Tantièmes', 80] }); const G1 = acc({ 740000: ['Tantièmes Ecofinity', -80], 610000: ['Kosten', 10], 550000: ['Bank', 60], 280000: ['Aandelen Ecofinity BV', 30], 416000: ['Te ontvangen Ecofinity', 80], 100000: ['Kapitaal', -100] });
  const mk = (admins, env = {}, savedGroup = null) => { const asked = []; const store = [];
    const p2 = { query: async (q, p) => { if (/INSERT INTO yuki/.test(q)) store.push(q.includes('group') ? 'groep' : 'eigen'); return { rows: /FROM settings/.test(q) && savedGroup ? [{ value: { group: savedGroup } }] : [] }; } };
    const zero = (d) => d.endsWith('-01-01') || !d.startsWith('2025');
    const s2 = new CompanyProfileService({ pool: p2, env, yuki: { configured: true, cached: async () => new Map(), client: { accessKey: 'k', administrationId: 'A1', balances: async (d) => (zero(d) ? [] : E1) } },
      makeClient: (o) => ({ ...o, administrations: async () => admins, balances: async function b2(d) { asked.push([o.accessKey, this.administrationId]); return zero(d) ? [] : G1; } }) });
    return { s2, asked, store }; };
  const two = [{ id: 'a1', name: 'Ecofinity BV' }, { id: 'B2', name: 'Voorbeeld BV' }];
  let t = mk(two); let r = await t.s2.group(2025);
  assert.ok(r.linked, r.error); assert.strictEqual(r.name, 'Voorbeeld BV'); assert.deepStrictEqual([...new Set(t.asked.map(String))], ['k,B2']); assert.deepStrictEqual([...new Set(t.store)].sort(), ['eigen', 'groep']);
  const y25 = r.years[2025]; assert.deepStrictEqual([y25.revenue, y25.net, y25.tantiemes, y25.participation, y25.interco, y25.fees, y25.known], [80, 70, 80, 30, 80, undefined, true]);
  r = await mk(two.slice(0, 1)).s2.group(2025); assert.ok(!r.linked && /eigen sleutel/.test(r.error));
  const three = [...two, { id: 'C3', name: 'Vreemde BV' }]; r = await mk(three).s2.group(2025); assert.ok(!r.linked && !/Vreemde/.test(r.error), 'geen namen van andere klanten tonen');
  assert.strictEqual((await mk(three, {}, { name: 'voorbeeld', years: {} }).s2.group(2025)).name, 'Voorbeeld BV');
  t = mk([], { YUKI_GROUP_API_KEY: 'k2', YUKI_GROUP_ADMIN_ID: 'Z9' }); assert.ok((await t.s2.group(2025)).linked); assert.deepStrictEqual(t.asked[0], ['k2', 'Z9']);
  // vergoeding als kost + tantièmes; de tweede vennootschap boekt alles op één omzetrekening
  const { groupFigures } = require('../src/billing/companyProfile');
  const yr = (own, b) => ({ own, acc: own, out: { pnl: require('../src/yuki/yukiService').pnl(own), balance: { cash: 0, equity: 0, total: 0 }, financialDebt: 0, ...b } });
  const mainY = yr(acc({ 618000: ['Bedrijfsleiderbezoldigingen', 180], 620300: ['Bezoldigingen arbeiders', 99], 695000: ['Tantièmes', 46], 484001: ['RC Voorbeeld BV', 145] }));
  const f1 = groupFigures(yr(acc({ 700000: ['Omzet', -226], 620000: ['Bezoldiging bestuurder', 60] })), mainY, 'Voorbeeld BV');
  assert.deepStrictEqual([f1.revenue, f1.fees, f1.tantiemes, f1.interco, f1.pay.length], [226, 180, 46, 145, 1]);
  assert.strictEqual(groupFigures(yr(acc({ 700000: ['Omzet', -180] })), mainY, 'Voorbeeld BV').tantiemes, 0, 'tantièmes nog niet ontvangen: niet aftrekken');
  // huur tussen beide: hoogstens wat Ecofinity als huur boekte; tantièmes pas in het jaar dat ze ontvangen zijn
  const mainH = yr(acc({ 618000: ['Bedrijfsleiderbezoldigingen', 180], 610000: ['Huur magazijn', 90], 695000: ['Tantièmes', 46] }));
  const f2 = groupFigures(yr(acc({ 700000: ['Omzet', -180], 700004: ['Huuropbrengsten Magazijn', -56], 744002: ['Huuropbrengsten machines', -50], 741100: ['Meerwaarde', -57] })), mainH, 'Voorbeeld BV');
  assert.deepStrictEqual([f2.revenue, f2.fees, f2.tantiemes], [286, 270, 0]);
  console.log('companyProfile.test.js OK');
})().catch((e) => { console.error(e); process.exit(1); });
