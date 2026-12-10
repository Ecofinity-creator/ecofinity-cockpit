const assert = require('assert');
const { QuoteVisitService, buildSuggestions } = require('../src/quotes/quoteVisitService');

const now = new Date('2026-12-08T11:00:00+01:00');
const ev = (id, date, start, end, cust, extra = {}) => ({ id, title: `Bezoek ${id}`, date, endDate: date, start, end, userIds: ['u1'], customer: cust, ...extra });
const frank = { type: 'contact', id: 'c-frank', name: 'Frank Van den Bossche' };
const quotes = [
  { dealId: 'd1', title: 'Zonnepanelen', customer: 'Frank Van den Bossche', customerRef: { type: 'contact', id: 'c-frank' }, lastFeedback: null },
  { dealId: 'd2', title: 'Thuisbatterij', customer: 'Frank Van den Bossche', customerRef: { type: 'contact', id: 'c-frank' }, lastFeedback: { at: '2026-12-01T10:00:00Z' } },
  { dealId: 'd3', title: 'Airco', customer: 'Ander', customerRef: { type: 'contact', id: 'c-ander' }, lastFeedback: null },
];
const users = [{ id: 'u1', name: 'Steven' }];

// bezoek vanochtend bij Frank (voorbij) -> voorstel met beide offertes
let s = buildSuggestions({ events: [ev('e1', '2026-12-08', '08:30', '09:15', frank)], quotes, handled: new Set(), users, now });
assert.strictEqual(s.length, 1);
assert.deepStrictEqual(s[0].deals.map((d) => d.dealId), ['d1', 'd2']);
assert.deepStrictEqual(s[0].who, ['Steven']);
// nog niet voorbij (vandaag 14u) -> geen voorstel
assert.strictEqual(buildSuggestions({ events: [ev('e2', '2026-12-08', '14:00', '15:00', frank)], quotes, handled: new Set(), users, now }).length, 0);
// klant zonder openstaande offerte of zonder klant -> niets
assert.strictEqual(buildSuggestions({ events: [ev('e3', '2026-12-07', '08:00', '09:00', { type: 'contact', id: 'c-x' }), ev('e4', '2026-12-07', '08:00', '09:00', null)], quotes, handled: new Set(), users, now }).length, 0);
// al afgehandeld -> niets
assert.strictEqual(buildSuggestions({ events: [ev('e1', '2026-12-08', '08:30', '09:15', frank)], quotes, handled: new Set(['e1']), users, now }).length, 0);
// alle offertes al opgevolgd na het bezoek (met de hand) -> niets
const followed = quotes.map((q) => ({ ...q, lastFeedback: { at: '2026-12-08T10:00:00Z' } }));
assert.strictEqual(buildSuggestions({ events: [ev('e1', '2026-12-08', '08:30', '09:15', frank)], quotes: followed, handled: new Set(), users, now }).length, 0);
// twee bezoeken bij dezelfde klant -> enkel het laatste
s = buildSuggestions({ events: [ev('e5', '2026-12-02', '10:00', '11:00', frank), ev('e1', '2026-12-08', '08:30', '09:15', frank)], quotes, handled: new Set(), users, now });
assert.deepStrictEqual(s.map((x) => x.eventId), ['e1']);

// bezoek van vóór de offerte (plaatsbezoek) is geen opvolging; per offerte bekeken
const visit = [ev('e1', '2026-12-08', '08:30', '09:15', frank)];
const build = (dates) => buildSuggestions({ events: visit, quotes, handled: new Set(), users, now, quoteDates: new Map(dates) });
assert.strictEqual(build([['d1', '2026-12-08T09:00:00Z'], ['d2', null]]).length, 0);
assert.deepStrictEqual(build([['d1', '2026-12-08T07:00:00Z'], ['d2', '2026-12-08T09:00:00Z']])[0].deals.map((d) => d.dealId), ['d1']);
assert.strictEqual(buildSuggestions({ events: visit, quotes: [{ ...quotes[0], createdAt: '2026-12-08T09:00:00Z' }], handled: new Set(), users, now }).length, 0);

(async () => {
  // offertedatum uit Teamleader: deal bestond al vóór het bezoek, de offerte niet; daarna uit het geheugen
  const QuoteFollowupService = require('../src/quotes/quoteFollowupService');
  for (const [created, expected] of [['2026-12-08T15:00:00+01:00', 0], ['2026-12-05T10:00:00+01:00', 1]]) {
    let n = 0;
    const qs = new QuoteFollowupService({ pool: {}, quotesApi: {
      getDealWithCustomer: async () => { n += 1; return { deal: { quotations: [{ id: 'q1' }, { id: 'q2' }] } }; },
      getQuotation: async (id) => ({ created_at: id === 'q1' ? '2026-12-20T10:00:00+01:00' : created }) } });
    qs.listOpenQuotes = async () => ({ items: [{ ...quotes[0], createdAt: '2026-12-01T10:00:00Z' }] });
    const sv = new QuoteVisitService({ pool: { query: async () => ({ rows: [] }) }, quoteService: qs, agenda: { week: async () => ({ events: visit, users }) } });
    assert.strictEqual((await sv.list({ now })).items.length, expected);
    await sv.list({ now });
    assert.strictEqual(n, 1);
  }
  const fb = []; const fu = []; const db = [];
  const svc = new QuoteVisitService({
    pool: { query: async (sql, p) => { db.push([sql, p]); return { rows: [] }; } },
    quoteService: { addFeedback: async (id, b) => { fb.push([id, b]); }, setFollowUpDate: async (id, b) => { fu.push([id, b.date]); } },
    agenda: {},
  });
  const r = await svc.register('e1', { dealIds: ['d1', 'd2'], date: '2026-12-08', content: 'Klant twijfelt nog over de batterij', mood: 'positief', followDate: '2026-12-15' }, 'Steven');
  assert.deepStrictEqual(r.done, ['d1', 'd2']);
  assert.strictEqual(fb[0][1].content, '🚗 Bezoek 08/12/2026: Klant twijfelt nog over de batterij');
  assert.deepStrictEqual(fu, [['d1', '2026-12-15'], ['d2', '2026-12-15']]);
  assert.ok(db.some(([sql, p]) => /quote_visit_handled/.test(sql) && p[0] === 'e1'));
  await svc.dismiss('e9', 'Steven');
  assert.ok(db.some(([sql, p]) => /'dismissed'/.test(sql) && p[0] === 'e9'));
  await assert.rejects(() => svc.register('e1', { dealIds: [] }), /minstens één/);
  console.log('quoteVisits.test.js OK');
})().catch((e) => { console.error(e); process.exit(1); });
