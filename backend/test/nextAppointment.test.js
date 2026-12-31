const assert = require('assert');
const { pickNext, byDay, siteAddress } = require('../src/workorders/nextAppointment');

const at = (s) => new Date(`${s}:00+01:00`); // Brussel, wintertijd
const ev = (id, date, start, end, x = {}) => ({ id, date, endDate: date, start, end, visitType: 'werk', report: false, ...x });
const day = [ev('a', '2027-01-04', '08:00', '10:00'), ev('b', '2027-01-04', '10:30', '12:00'), ev('c', '2027-01-04', '13:00', '16:00'), ev('d', '2027-01-05', '08:00', '16:00')];
const cur = (list, s) => { const r = pickNext(list, at(s)); return r.current && r.current.id; };

// schuift door in de loop van de dag
assert.equal(cur(day, '2027-01-02T09:00'), 'a', 'ook al dagen ervoor');
assert.equal(cur(day, '2027-01-04T07:00'), 'a');
assert.equal(cur(day, '2027-01-04T09:59'), 'a');
assert.equal(pickNext(day, at('2027-01-04T09:00')).current.running, true);
assert.equal(cur(day, '2027-01-04T10:00'), 'b');
assert.equal(cur(day, '2027-01-04T12:30'), 'c');
assert.equal(cur(day, '2027-01-04T16:00'), 'd', 'morgen');
assert.equal(cur(day, '2027-01-05T17:00'), null);
assert.deepEqual(pickNext(day, at('2027-01-04T08:30')).later.map((e) => e.id), ['b', 'c'], 'enkel dezelfde dag');
// werkbon gemaakt: meteen de volgende; niet gemaakt: blijft gemeld
assert.equal(cur(day.map((e) => (e.id === 'a' ? { ...e, report: true } : e)), '2027-01-04T09:15'), 'b');
assert.deepEqual(pickNext(day, at('2027-01-04T12:30')).missing.map((e) => e.id), ['b', 'a'], 'laatste eerst');
// taak: pas weg als ze klaar gezet is
assert.equal(cur([ev('t', '2027-01-04', '08:00', '17:00', { visitType: 'taak' })], '2027-01-04T09:00'), 't');
assert.equal(cur([ev('t', '2027-01-04', '08:00', '17:00', { visitType: 'taak', done: true, doneBy: 'Arne' })], '2027-01-04T09:00'), null);
assert.equal(pickNext([ev('t', '2027-01-04', '08:00', '09:00', { visitType: 'taak' })], at('2027-01-04T10:00')).missing.length, 0);
// lange taak op de achtergrond: de klant die nu begint gaat voor, daarna komt de taak terug
const bg = [ev('t', '2027-01-04', '08:00', '17:00', { visitType: 'taak' }), ev('k', '2027-01-04', '10:00', '11:00')];
assert.equal(cur(bg, '2027-01-04T09:00'), 't');
assert.equal(cur(bg, '2027-01-04T10:05'), 'k');
assert.equal(cur(bg, '2027-01-04T11:00'), 't');
// meerdaags: elke dag terug, ook met een werkbon van dag 1
const multi = [ev('m', '2027-01-04', '08:00', '16:00', { endDate: '2027-01-06', report: true })];
assert.equal(pickNext(multi, at('2027-01-04T17:00')).current.day, '2027-01-05');
assert.equal(pickNext(multi, at('2027-01-06T07:00')).current.day, '2027-01-06');
assert.equal(cur(multi, '2027-01-06T16:30'), null);
assert.equal(cur([ev('n', '2027-01-04', '22:00', '02:00', { endDate: '2027-01-05' })], '2027-01-05T01:00'), 'n', 'over de nacht');
assert.deepEqual(pickNext([], new Date()), { current: null, later: [], missing: [] });

// agenda per dag: meerdaags op elke dag, lege dagen niet
assert.deepEqual(byDay([ev('m', '2027-01-03', '08:00', '16:00', { endDate: '2027-01-05' }), ev('a', '2027-01-04', '07:00', '08:00'), ev('z', '2027-01-08', '07:00', '08:00')], '2027-01-04', 3)
  .map((d) => [d.day, d.items.map((e) => e.id).join()]), [['2027-01-04', 'a,m'], ['2027-01-05', 'm']]);

// adres
const A = (type, line_1, city = 'Brakel') => ({ type, address: { line_1, postal_code: '9660', city, country: 'BE' } });
const customer = { addresses: [A('invoicing', 'Kantoor 1'), A('primary', 'Thuis 2'), A('delivery', 'Werf 3')] };
assert.deepEqual(siteAddress({ customer }), { address: 'Thuis 2, 9660 Brakel', source: 'klantfiche', other: 'Werf 3, 9660 Brakel' });
assert.equal(siteAddress({ customer, project: { line_1: 'Nieuwbouw 4', postal_code: '9620', city: 'Zottegem', country: 'BE' } }).address, 'Nieuwbouw 4, 9620 Zottegem');
assert.equal(siteAddress({ customer, intervention: 'Dorp 5, 9660 Brakel' }).address, 'Dorp 5, 9660 Brakel');
assert.equal(siteAddress({ customer: { addresses: [A('delivery', 'Werf 3')] } }).other, null);
assert.equal(siteAddress({}).address, null);
console.log('NEXT APPOINTMENT OK');
