const assert = require('assert');
const { buildDays, missingHours, cleanState } = require('../src/regie/regieService');

const entries = [
  { id: 'a', userId: 'u1', user: 'Jan', date: '2026-11-05', start: '08:00', end: '12:00', hours: 4, text: 'Kabels' }, { id: 'b', userId: 'u2', user: 'An', date: '2026-11-05', start: '08:00', end: '10:30', hours: 2.5, text: '' },
  { id: 'c', userId: 'u1', user: 'Jan', date: '2026-10-26', hours: 1.5, text: 'Bekijken', invoiceable: false }];
const workOrders = [{ id: 7, ref: 'WB-0007', eventId: 'e3', date: '2026-11-05', hours: 6, travel: true, text: 'Bord', materials: [{ desc: 'Automaat', qty: 2 }] }, { id: 8, ref: 'WB-0008', eventId: null, date: '2026-12-17', hours: 3, travel: false, text: 'Aanpassen', materials: [] }];
let r = buildDays({ entries, workOrders });
assert.deepStrictEqual(r.days.map((d) => [d.date, d.hours, d.trips]), [['2026-10-26', 0, 0], ['2026-11-05', 6.5, 1], ['2026-12-17', 3, 0]], 'werkbonuren niet dubbel, verplaatsing volgens de werkbon');
assert.deepStrictEqual([r.totals.hours, r.totals.trips, r.totals.days, r.totals.materials], [9.5, 1, 2, 1]);
assert.deepStrictEqual(r.totals.users.slice(0, 1), [{ name: 'Jan', hours: 4 }]);
r = buildDays({ entries, workOrders, state: { off: { 'u:c': false, 'w:7': false }, trips: { '2026-12-17': 2 } } });
assert.deepStrictEqual(r.days.map((d) => [d.hours, d.trips]), [[1.5, 1], [12.5, 1], [3, 2]], 'niet factureerbaar aangevinkt, toch meegeteld, eigen aantal verplaatsingen');
const calls = buildDays({ entries: [{ id: 'z', user: 'Jan', date: '2026-11-20', hours: 0.01, text: 'incoming - +32400000000', invoiceable: false }, { id: 'y', user: 'Jan', date: '2026-11-21', hours: 1, text: 'Werkbon', invoiceable: true }] });
assert.deepStrictEqual(calls.days.map((d) => [d.date, d.rows[0].text]), [['2026-11-21', '']], 'telefoongesprekken weg');
const ev = (id, date, userIds, x = {}) => ({ id, date, endDate: date, title: id, userIds, ...x });
assert.deepStrictEqual(missingHours([ev('e1', '2026-11-05', ['u1', 'u3']), ev('e2', '2026-11-06', ['u1']), ev('e3', '2026-11-07', ['u1']), ev('e4', '2026-12-30', ['u1']), ev('e5', '2026-11-08', ['u1'], { proposal: true })], entries, workOrders, '2026-12-26').map((x) => [x.id, x.userIds]), [['e1', ['u3']], ['e2', ['u1']]]);
assert.deepStrictEqual(cleanState({ off: { 'u:a': true, x: true, 'u:b': 'ja' }, trips: { '2026-11-05': 2, foo: 1, '2026-11-06': 99 }, rate: '65', tripPrice: '' }), { off: { 'u:a': true }, trips: { '2026-11-05': 2 }, rate: 65, tripPrice: null });
console.log('regie.test.js OK');
