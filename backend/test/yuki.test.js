const assert = require('assert');
const { parseBalances } = require('../src/yuki/yukiClient');
const { YukiService, pnl, balanceRatios, isoWeek } = require('../src/yuki/yukiService');

// parser: gewone en ge-escapete XML
const xml = `<soap:Envelope><soap:Body><GLAccountBalanceResponse xmlns="http://www.theyukicompany.com/"><GLAccountBalanceResult>
<GLAccountBalance><GLAccount Code="700000" BalanceType="W"><Description>Omzet</Description><Amount>-1000.50</Amount></GLAccount>
<GLAccount Code="604000" BalanceType="W"><Description>Aankoop</Description><Amount>600</Amount></GLAccount></GLAccountBalance>
</GLAccountBalanceResult></GLAccountBalanceResponse></soap:Body></soap:Envelope>`;
const b = parseBalances(xml);
assert.deepEqual(b.map((x) => [x.code, x.amount]), [['700000', -1000.5], ['604000', 600]]);
assert.equal(parseBalances(xml.replace(/</g, '&lt;').replace(/>/g, '&gt;').replace('&lt;soap:Envelope&gt;', '<soap:Envelope>')).length, 2);

// resultaat
const p = pnl([{ code: '700000', amount: -10000 }, { code: '604000', amount: 6000 }, { code: '612000', amount: 1000 }, { code: '620000', amount: 1500 }, { code: '630000', amount: 300 }, { code: '650000', amount: 50 }, { code: '670000', amount: 200 }]);
assert.equal(p.revenue, 10000); assert.equal(p.gross, 4000); assert.equal(p.ebitda, 1500); assert.equal(p.ebit, 1200); assert.equal(p.net, 950);

// balans
const r = balanceRatios([{ code: '400000', amount: 5000 }, { code: '550000', amount: 3000 }, { code: '300000', amount: 2000 }, { code: '440000', amount: -4000 }, { code: '100000', amount: -6000 }], { net: 0, revenue: 36500, purchases: 18250, services: 0 }, 365);
assert.equal(r.currentRatio, 2.5); assert.equal(r.quickRatio, 2); assert.equal(r.solvency, 60); assert.equal(r.dso, 50); assert.equal(r.dpo, 80);

// afgesloten jaar: verdeelde winst (69) niet nog eens bij het eigen vermogen; debet op 48 is een tegoed
const closed = [{ code: '700000', amount: -100 }, { code: '695000', amount: 100 }, { code: '470000', amount: -100 }, { code: '100000', amount: -300 }, { code: '550000', amount: 150 }, { code: '489000', amount: 250 }];
const rc = balanceRatios(closed, pnl(closed), 365);
assert.deepEqual([balanceRatios([{ code: '494000', amount: 80 }, { code: '494100', amount: -30 }], pnl([]), 1).total, balanceRatios([{ code: '494100', amount: -30 }], pnl([]), 1).currentLiabilities], [50, 30], 'btw samen: tegoed of schuld');
assert.deepEqual([rc.equity, rc.total, rc.solvency, rc.currentLiabilities, rc.claims], [300, 400, 75, 100, 250]);

assert.equal(isoWeek('2026-12-03'), 49); assert.equal(isoWeek('2026-01-01'), 1);
const ds = YukiService.datesFor(2026, '2026-02-10');
assert.ok(ds.includes('2025-12-31') && ds.includes('2026-01-01') && ds.includes('2026-01-04') && ds.includes('2026-01-31') && ds.includes('2026-02-10'));

// samenvatting met nep-saldi: weken en maanden tellen op tot het jaar
(async () => {
  const store = new Map();
  const fake = { configured: true, balances: async (d) => {
    const days = Math.max(0, Math.round((new Date(`${d}T12:00:00Z`) - new Date('2026-01-01T12:00:00Z')) / 864e5) + 1);
    if (d < '2026-01-01') return [{ code: '700000', amount: -999999 }];
    return [{ code: '700000', amount: -100 * days }, { code: '604000', amount: 60 * days }, { code: '550000', amount: 5000 }, { code: '440000', amount: -1000 }];
  } };
  const pool = { query: async (sql, args) => {
    if (/^SELECT/.test(sql)) return { rows: args[0].filter((d) => store.has(d)).map((d) => ({ d, accounts: store.get(d), fetched_at: new Date() })) };
    store.set(args[0], JSON.parse(args[1])); return { rows: [] };
  } };
  const svc = new YukiService({ pool, client: fake });
  const realToday = Intl.DateTimeFormat;
  await svc.refresh(2026);
  const s = await svc.summary(2026);
  assert.equal(s.configured, true);
  const sumW = s.weeks.reduce((t, w) => t + w.revenue, 0);
  const sumM = s.months.reduce((t, m) => t + m.revenue, 0);
  assert.ok(Math.abs(sumW - s.ytd.revenue) < 0.01, 'weken = jaar');
  assert.ok(Math.abs(sumM - s.ytd.revenue) < 0.01, 'maanden = jaar');
  assert.equal(s.ytd.grossPct, 40);
  assert.equal(s.weeks[0].from, '2026-01-01');
  console.log('YUKI OK', s.weeks.length, 'weken', s.months.length, 'maanden');
})().catch((e) => { console.error(e); process.exit(1); });
