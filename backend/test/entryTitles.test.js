const a = require('assert');
const { EntryTitles, matchTitles } = require('../src/billing/entryTitles');
const L = [{ type: 'contact', id: 'K' }];
const ev = (id, title, s, e, users, links = L) => ({ id, title, starts_at: s, ends_at: e, attendees: users.map((u) => ({ type: 'user', id: u })), links });
const E = [ev('1', 'Afwerken', '2026-03-24T07:00:00+01:00', '2026-03-24T12:00:00+01:00', ['j']), ev('2', 'Dichtplakken sleuven', '2026-03-24T13:00:00+01:00', '2026-03-24T17:00:00+01:00', ['j', 'p']),
  ev('3', 'Meerdaags', '2026-04-01T08:00:00+02:00', '2026-04-03T17:00:00+02:00', ['p'])];
const en = (id, userId, date, startedAt, endedAt, refs = []) => ({ id, userId, date, startedAt, endedAt, seconds: 3600, refs });
const r = matchTitles([en('a', 'j', '2026-03-24', '2026-03-24T12:30:00.000Z', '2026-03-24T15:00:00.000Z'), en('b', 'j', '2026-03-24', null, null), en('c', 'p', '2026-04-02', null, null), en('d', 'x', '2026-04-02', null, null), en('e', 'j', '2026-05-01', null, null), en('f', 'x', '2026-06-01', null, null, [{ type: 'event', id: '1' }])], E);
a.strictEqual(r.a.title, 'Dichtplakken sleuven'); a.ok(r.a.sure && r.a.check, 'duur past niet: nakijken'); a.strictEqual(r.b.title, 'Afwerken / Dichtplakken sleuven');
a.deepStrictEqual(r.c, { title: 'Meerdaags', sure: true }, 'afspraak over meerdere dagen'); a.deepStrictEqual(r.d, { title: 'Meerdaags', sure: false }, 'andere medewerker'); a.strictEqual(r.e, undefined); a.strictEqual(r.f.title, 'Afwerken');
// werkbon later gemaakt: de duur wijst de echte werkdag aan
const h = (id, date, hours, userId = 'j') => ({ id, userId, date, seconds: hours * 3600, refs: [] });
const q = matchTitles([h('ok', '2026-03-24', 5), h('laat', '2026-03-26', 4), h('oud', '2026-04-20', 4), h('niets', '2026-03-26', 1.5), h('anders', '2026-03-26', 4, 'z')], E);
a.deepStrictEqual(q.ok, { title: 'Afwerken', sure: true }, 'exacte duur beslist tussen twee afspraken');
a.deepStrictEqual(q.laat, { title: 'Dichtplakken sleuven', sure: true, day: '2026-03-24', others: [] }); a.strictEqual(q.oud, undefined, 'te lang geleden'); a.strictEqual(q.anders, undefined);
a.strictEqual(q.niets.title, null); a.ok(q.niets.check); a.strictEqual(q.niets.others.length, 2);
const two = matchTitles([h('x', '2026-03-25', 4)], [...E, ev('4', 'Korte klus', '2026-03-25T08:00:00+01:00', '2026-03-25T09:00:00+01:00', ['j'])]).x;
a.strictEqual(two.title, 'Korte klus'); a.ok(two.check && two.others.some((o) => o.fits && o.title === 'Dichtplakken sleuven'), 'afspraak die dag maar andere duur: niet zelf beslissen');
(async () => {
  const pool = { query: async () => ({ rows: [{ id: 'a', user_id: 'j', started_on: '2026-03-24', started_at: null, duration_seconds: 60, refs: L }] }) };
  const other = ev('9', 'Andere klant', '2026-03-24T07:00:00+01:00', '2026-03-24T12:00:00+01:00', ['j'], [{ type: 'contact', id: 'Z' }]);
  let calls = []; const mk = (fn) => new EntryTitles({ pool, client: { call: async (m, b) => { calls.push(b.filter || null); return { data: fn(b) }; } } });
  let s = mk((b) => (b.filter ? [E[0]] : [])); a.strictEqual((await s.forCustomer('K')).a.title, 'Afwerken'); await s.forCustomer('K'); a.strictEqual(calls.length, 1, 'bewaard');
  calls = []; s = mk((b) => (b.filter ? [other] : [other, E[0]])); a.strictEqual((await s.forCustomer('K')).a.title, 'Afwerken', 'filter genegeerd: zelf filteren'); a.strictEqual(calls.length, 2);
  s = new EntryTitles({ pool, client: { call: async () => { throw Object.assign(new Error('druk'), { status: 429 }); } } }); await a.rejects(() => s.forCustomer('K'), /druk/);
  console.log('entryTitles.test.js OK');
})().catch((e) => { console.error(e); process.exit(1); });
