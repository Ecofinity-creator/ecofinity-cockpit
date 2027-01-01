const assert = require('assert');
const Svc = require('../src/quotes/quoteFollowupService');
const { buildMonths } = require('../src/quotes/quoteMonths');
const { extractContactInfo, addDaysIso, isRealFollowUp } = require('../src/quotes/quoteHelpers');

// adres via primary_address (vorm van de sideload / contacts.list)
const c = extractContactInfo({ telephones: [{ type: 'mobile', number: '0474' }], primary_address: { line_1: 'Kerkstraat 1', postal_code: '9660', city: 'Brakel' } });
assert.deepEqual(c.addresses.map((a) => a.text), ['Kerkstraat 1, 9660 Brakel']);
assert.equal(addDaysIso('2026-11-27T10:00:00+01:00', 3), '2026-11-30');
assert.equal(addDaysIso('2026-11-27T23:30:00Z', 3), '2026-12-01', 'Belgische datum telt (00:30 op 28/11)');
assert.equal(isRealFollowUp('note', '📞 Gebeld — niet bereikt'), false);
assert.equal(isRealFollowUp('note', '📞 Gebeld — bereikt: beslist volgende week'), true);
assert.equal(isRealFollowUp('note', 'Klant bestelt niet'), true);
assert.equal(isRealFollowUp('follow_up', 'x'), false);
assert.equal(isRealFollowUp('lost', ''), true);

function makePool(state) {
  return { query: async (sql, p = []) => {
    if (/SELECT deal_id FROM quote_auto_followup/.test(sql)) return { rows: [...state.auto.keys()].map((deal_id) => ({ deal_id })) };
    if (/INSERT INTO quote_auto_followup/.test(sql)) { if (!state.auto.has(p[0])) state.auto.set(p[0], { status: /baseline/.test(sql) ? 'baseline' : /skipped/.test(sql) ? 'skipped' : 'set', date: p[1] }); return { rows: [] }; }
    if (/FROM quote_followup_log ORDER BY created_at ASC/.test(sql)) return { rows: state.log };
    if (/SELECT \* FROM quote_outcomes/.test(sql)) return { rows: [...state.outcomes.values()] };
    if (/INSERT INTO quote_stats_daily/.test(sql)) { state.daily.set(p[0], { day: p[0], due: p[2], followed: p[3], won_count: p[4], won_value: p[5] }); return { rows: [] }; }
    if (/FROM quote_stats_daily/.test(sql)) return { rows: [...state.daily.values()] };
    if (/INSERT INTO quote_outcomes/.test(sql)) { state.outcomes.set(p[0], { deal_id: p[0], status: p[1], value: p[2], closed_at: p[4] }); return { rows: [] }; }
    return { rows: [] };
  } };
}
const wait = () => new Promise((r) => setTimeout(r, 20));

(async () => {
  // --- automatische opvolgdatum
  const state = { auto: new Map(), log: [], outcomes: new Map(), daily: new Map() };
  let deals = [{ id: 'old1', created_at: '2026-10-01' }];
  const updates = [];
  const api = {
    listOpenDeals: async () => ({ deals: deals.map((d) => ({ ...d })), included: [] }),
    listDealPhases: async () => [], listUsers: async () => [], listLostReasons: async () => [],
    getDealWithCustomer: async (id) => ({ deal: {
      new1: { quotations: [{ id: 'q1' }] }, new2: { quotations: [] }, newOld: { quotations: [{ id: 'q2' }] },
      won1: { status: 'won', estimated_value: { amount: 12000, currency: 'EUR' }, closed_at: '2026-11-20T10:00:00+00:00' },
      lost1: { status: 'lost', estimated_value: { amount: 5000 } },
    }[id] || { status: 'open' }, included: null }),
    getQuotation: async (id) => ({ id, created_at: id === 'q1' ? '2099-01-10T09:00:00+00:00' : '2026-01-01T09:00:00+00:00' }),
    setEstimatedClosingDate: async (id, d) => updates.push([id, d]),
  };
  const s = new Svc({ quotesApi: api, pool: makePool(state) });
  await s.listOpenQuotes({}); await wait();
  assert.equal(state.auto.get('old1').status, 'baseline'); assert.equal(updates.length, 0, 'bestaande deals niet aangeraakt');

  deals = [...deals, { id: 'new1', created_at: '2099-01-09' }, { id: 'new2', created_at: new Date().toISOString() }, { id: 'newOld', created_at: '2026-01-01' }];
  await s.listOpenQuotes({ refresh: true }); await wait();
  assert.deepEqual(updates.find((u) => u[0] === 'new1'), ['new1', '2099-01-13'], 'offertedatum + 3');
  assert.deepEqual(updates.find((u) => u[0] === 'newOld'), ['newOld', addDaysIso(new Date(), 0)], 'verleden -> vandaag');
  assert.ok(!state.auto.has('new2'), 'nog geen offerte: later opnieuw proberen');
  assert.equal(updates.length, 2);

  // --- scorebord
  const now = new Date('2026-11-29T12:00:00');
  deals = [{ id: 'a', created_at: '2026-11-01' }, { id: 'b', created_at: '2026-11-02' }, { id: 'c', created_at: '2026-11-28' }];
  state.log = [
    { deal_id: 'a', action: 'note', content: '📞 Gebeld — niet bereikt', created_at: '2026-11-10' },
    { deal_id: 'b', action: 'note', content: '📞 Gebeld — bereikt', created_at: '2026-11-10' },
    { deal_id: 'won1', action: 'note', content: 'Klant twijfelt nog', created_at: '2026-11-15' },
    { deal_id: 'lost1', action: 'lost', content: 'Elders besteld — heeft bij concurrent X besteld', created_at: '2026-11-16' },
    { deal_id: 'bare1', action: 'lost', content: 'Project gaat niet door', created_at: '2026-11-28' },
    { deal_id: 'bulk1', action: 'lost', content: 'Geen reactie — Geen reactie op offerte — afgesloten via cockpit-opvolging', created_at: '2026-11-28' },
    { deal_id: 'bulk2', action: 'lost', content: 'Geen reactie', extra: { bulk: true }, created_at: '2026-11-28' },
  ];
  const s2 = new Svc({ quotesApi: api, pool: makePool(state) });
  let st = await s2.getStats({ callAfterDays: 3, now });
  // te volgen: a, b (c te jong) + won1, lost1 (niet meer open) = 4; opgevolgd: b, won1, lost1 = 3
  assert.equal(st.due, 4); assert.equal(st.followed, 3); assert.equal(st.followedPct, 75);
  assert.equal(st.pendingOutcomes, 1, 'via cockpit verloren: niet opzoeken'); await wait();
  st = await s2.getStats({ callAfterDays: 3, now });
  assert.equal(st.wonCount, 1); assert.equal(st.wonValue, 12000); assert.equal(st.pendingOutcomes, 0);
  // cijfers bovenaan: van de 3 opgevolgde klanten beslisten er 2 (1 gewonnen, 1 verloren), 1 staat nog open
  assert.deepEqual([st.funnel.followed, st.funnel.decided, st.funnel.won, st.funnel.lost, st.funnel.stillOpen, st.funnel.pending], [3, 2, 1, 1, 1, 0]);
  assert.equal(st.funnel.conversionPct, 50); assert.equal(st.funnel.decidedPct, 67); assert.equal(st.funnel.wonValue, 12000);
  assert.equal(st.funnel.open.count, 3); assert.equal(st.funnel.open.notFollowed, 2, 'a (enkel niet bereikt) en c');
  // belroutine (zondag 29/11: deze week = vanaf ma 23/11)
  const f = s2._funnel({ deals: [{ id: 'x', created_at: '2026-07-01', estimated_value: { amount: 9000 } }, { id: 'y', created_at: '2026-09-15' }], openIds: new Set(['x', 'y']), firstReal: new Map(), lostViaCockpit: new Set(), outcomes: new Map(), now, logRows: [
    { deal_id: 'x', action: 'note', content: '📞 Gebeld — bereikt', created_at: '2026-11-24T09:00:00+01:00' },
    { deal_id: 'y', action: 'note', content: '📞 Gebeld — niet bereikt', created_at: '2026-11-24T09:10:00+01:00' },
    // zelfde telefoontje, ook gezet op een andere offerte van dezelfde klant: geen extra belpoging
    { deal_id: 'z', action: 'note', content: '📞 Gebeld — niet bereikt', extra: { sameCall: true }, created_at: '2026-11-24T09:10:01+01:00' },
    { deal_id: 'x', action: 'note', content: '📞 Gebeld — bereikt', created_at: '2026-11-27T14:00:00+01:00' },
    { deal_id: 'y', action: 'note', content: 'Mail gestuurd', created_at: '2026-11-27T14:00:00+01:00' },
    { deal_id: 'y', action: 'note', content: '📞 Gebeld — bereikt', created_at: '2026-11-18T10:00:00+01:00' },
  ] });
  assert.deepEqual(f.calls.thisWeek, { calls: 3, reached: 2, customers: 2, days: ['di', 'vr'] });
  assert.deepEqual(f.calls.lastWeek, { calls: 1, reached: 1, customers: 1, days: ['wo'] });
  assert.deepEqual(f.open.age, { lt30: 0, d30to90: 1, gt90: 1 }); assert.equal(f.open.totalValue, 9000);
  assert.equal(f.conversionPct, null, 'nog niets beslist');
  // per maand: som = scorebord, op besteldatum/verliesdatum
  assert.equal(st.months.length, 1);
  assert.deepEqual(st.months[0], { month: '2026-11', followed: 3, calls: 2, reached: 1, wonCount: 1, wonValue: 12000, lostCount: 1, due: 4, followedTotal: 3, followedPct: 75 });
  const ms = buildMonths({
    now: new Date('2027-01-01T08:00:00+01:00'),
    firstReal: new Map([['a', '2026-10-31T23:30:00Z'], ['b', '2026-10-05']]),
    won: [{ at: '2026-12-31T23:30:00Z', value: '100.50' }, { at: '2026-12-10', value: 200 }, { at: null, value: 50 }],
    lost: ['2026-12-02'], calls: [{ at: '2026-10-05', reached: true }, { at: '2026-10-06', reached: false }],
    snapshots: [{ day: '2026-12-31', due: 10, followed: 6 }, { day: '2026-12-01', due: 10, followed: 1 }],
  });
  assert.deepEqual(ms.map((m) => m.month), [null, '2026-10', '2026-11', '2026-12', '2027-01'], 'geen gaten, over de jaargrens');
  assert.deepEqual(ms.map((m) => m.wonValue), [50, 0, 0, 200, 100.5], 'Belgische datum: 31/12 23:30Z = januari');
  assert.deepEqual(ms.map((m) => m.followed), [0, 1, 1, 0, 0]);
  assert.deepEqual([ms[1].calls, ms[1].reached, ms[3].lostCount, ms[3].followedPct, ms[4].followedPct], [2, 1, 1, 60, null]);
  const hist = await s2.getStatsHistory();
  assert.equal(hist.length, 1, 'één punt per dag (laatste stand)');
  assert.deepEqual([hist[0].due, hist[0].followed, hist[0].followedPct, hist[0].wonValue], [4, 3, 75, 12000]);
  console.log('QUOTE STATS TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });
