const a = require('assert');
const { suggestHours: S, themes } = require('../src/billing/hourSuggest'); const { matchTitles } = require('../src/billing/entryTitles');
const P = (projectId, title, orderedOn, estHours = 0, hours = 0) => ({ projectId, dealId: `D${projectId}`, title, orderedOn, estHours, hours });
const E = (id, date, user, hours = 5, description = 'Werkbon') => ({ id, date, user, hours, description });
const pick = (r) => (r ? [r.projectId, r.level] : null);
const J = 'Jeffrey V'; const A = 'Arne D';
let r = S([E('1', '2026-06-09', J), E('2', '2026-06-09', A), E('3', '2026-06-10', J), E('4', '2026-05-01', J), E('5', '2026-06-11', J, 0.02, 'outgoing - +32')],
  { 1: { title: 'Plaatsen thuisbatterij', sure: true }, 2: { title: 'Plaatsen en aansluiten', sure: true }, 3: { title: 'Plaatsen zonnepanelen + batterij', sure: true } }, [P('pv', 'Zonnepanelen', '2026-05-07'), P('bat', 'Thuisbatterij', '2026-05-07')]);
a.deepStrictEqual([1, 2, 3, 4, 5].map((k) => pick(r[k])), [['bat', 'zeker'], ['pv', 'waarschijnlijk'], ['bat', 'waarschijnlijk'], null, ['bat', 'waarschijnlijk']], 'titel, ploeg, dubbele titel, vóór de bestelling, telefoon');
r = S([E('1', '2026-06-09', 'Matthias M'), E('2', '2026-06-09', 'Matthias M')], { 1: { title: 'Plaatsen batterij', sure: true }, 2: { title: 'x', sure: true, dealId: 'Dscha' } }, [P('scha', 'Schakelmateriaal', '2025-12-23'), P('wp', 'Lucht/lucht warmtepomp', '2025-12-23')]);
a.strictEqual(r[1].level, 'gok', 'titel noemt werk zonder project'); a.deepStrictEqual(pick(r[2]), ['scha', 'zeker'], 'afspraak hangt aan de deal');
r = S([E('1', '2026-06-09', J, 6), E('2', '2026-06-20', J, 6), E('3', '2026-06-21', J, 1)], { 1: { title: 'Plaatsen laadpunt', sure: true }, 2: { title: 'Afwerken', sure: true }, 3: { title: 'Bijplaatsen batterij', sure: true } }, [P('l', 'Laadpunt', '2026-05-07', 8), P('b', 'Thuisbatterij', '2026-05-07', 7), P('x', 'Extra batterij', '2026-06-01', 1)]);
a.deepStrictEqual([1, 2, 3].map((k) => pick(r[k])), [['l', 'zeker'], ['b', 'gok'], ['x', 'zeker']], 'gok houdt rekening met uren die al voorgesteld zijn');
r = S([E('1', '2026-06-09', J)], { 1: { title: 'Nakijken warmtepomp', sure: true } }, [P('o', 'Lucht/water warmtepomp', '2023-05-07')]); a.deepStrictEqual(pick(r[1]), ['o', 'waarschijnlijk'], 'oud project: niet zeker');
r = S([E('1', '2026-10-07', 'Matthias')], { 1: { title: 'Opstart uitbreiding HPDP-0701', sure: true } }, [P('a', 'Uitbreiding Rubis HPDP-0701', '2025-11-19'), P('b', 'GTS Gent', '2026-01-01')]); a.deepStrictEqual(pick(r[1]), ['a', 'zeker']);
a.deepStrictEqual([...themes('Warmtepompboiler 200L')], ['wpb']); a.deepStrictEqual([...themes('Airco koeling en verwarming')], ['wpll']); a.deepStrictEqual(S([], {}, []), {});
const ev = (id, deal) => ({ id, title: 'T', starts_at: '2026-06-09T08:00:00+02:00', ends_at: '2026-06-09T10:00:00+02:00', attendees: [], links: deal ? [{ type: 'deal', id: deal }] : [] });
a.strictEqual(matchTitles([{ id: 'q', userId: 'u', date: '2026-06-09', seconds: 7200, refs: [] }], [ev('1', 'D9')]).q.dealId, 'D9'); a.strictEqual(matchTitles([{ id: 'q', userId: 'u', date: '2026-06-09', seconds: 7200, refs: [] }], [ev('1', 'D9'), ev('2')]).q.dealId, undefined);
console.log('hourSuggest.test.js OK');
