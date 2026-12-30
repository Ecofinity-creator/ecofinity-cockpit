const assert = require('assert');
const { buildDays, missingHours, cleanState, regieLines } = require('../src/regie/regieService');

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
const cs = cleanState({ off: { 'u:a': true, x: true, 'u:b': 'ja' }, trips: { '2026-11-05': 2, foo: 1, '2026-11-06': 99 }, rate: '65', kmPrice: '', mode: 'gek', vat: 0.06, route: { address: 'A', km: 12.44, min: 18 } });
assert.deepStrictEqual([cs.off, cs.trips, cs.rate, cs.kmPrice, cs.mode, cs.vat, cs.route, cs.perPerson], [{ 'u:a': true }, { '2026-11-05': 2 }, 65, null, 'vast', 0.06, { address: 'A', km: 12.4, min: 18 }, true]);

// factuurlijnen per dag: arbeid, km heen en terug, rijtijd heen en terug
const two = buildDays({ entries: entries.slice(0, 2), workOrders: [] }).days; const price = { rate: 60, kmPrice: 0.5, travelRate: null, perPerson: false, route: { km: 12, min: 18 } };
// op de factuur enkel voornamen; twee mensen met dezelfde voornaam blijven twee lijnen
{ const nm = regieLines([{ date: '2026-12-23', trips: 1, materials: [], rows: [{ key: 'u:1', user: 'Arne De Guchteneire', hours: 1.5, on: true }, { key: 'u:2', user: 'Jan Van Damme, Arne Peeters', hours: 1, on: true }] }], { rate: 65, kmPrice: 1, travelRate: 30, perPerson: true, route: { km: 5, min: 10 } }).lines.map((x) => x.description);
  assert.deepStrictEqual(nm, ['Werkuren Arne', 'Werkuren Jan', 'Werkuren Arne', 'Verplaatsing heen en terug', 'Verplaatsingstijd Arne heen en terug', 'Verplaatsingstijd Jan heen en terug', 'Verplaatsingstijd Arne heen en terug']); }
// minimum per technieker; werkbonuren (alle mannen samen) gelijk verdeeld; al gefactureerde dag geen tweede keer een minimum
{ const run = (rows, o = {}) => regieLines([{ date: '2027-01-05', trips: 0, materials: [], rows: rows.map((r) => ({ on: true, ...r })) }], { rate: 65, kmPrice: 1, travelRate: 30, minHours: 1, perPerson: true, route: null, ...o }).lines.map((x) => [x.description, x.quantity]);
  assert.deepStrictEqual(run([{ key: 'w:1', user: 'Arne A, Jan B', hours: 1 }]), [['Werkuren Arne (minimum 1 uur)', 1], ['Werkuren Jan (minimum 1 uur)', 1]]);
  assert.deepStrictEqual(run([{ key: 'w:1', user: 'Arne A, Jan B, An C', hours: 4 }]).map((x) => x[1]), [1.34, 1.33, 1.33], 'samen exact 4 uur');
  assert.deepStrictEqual(run([{ key: 'u:1', user: 'Arne A', hours: 0.25, billed: true }, { key: 'u:2', user: 'Arne A', hours: 0.5 }]), [['Werkuren Arne', 0.5]]);
  assert.deepStrictEqual(run([{ key: 'u:1', user: 'Arne A', hours: 0.5 }], { minHours: undefined }), [['Werkuren Arne', 0.5]], 'bestaande projecten: geen minimum'); }
let l = regieLines(two, { ...price, title: 'Elektriciteit' }); const show = (x) => [x.description, x.quantity, x.unit, x.amount];
assert.deepStrictEqual(l.lines.map(show), [['Werkuren An', 2.5, 'uur', 60], ['Werkuren Jan', 4, 'uur', 60], ['Verplaatsing heen en terug', 24, 'km', 0.5], ['Verplaatsingstijd heen en terug', 0.6, 'uur', 60]]);
assert.ok(l.lines.every((x) => x.section === 'Regiewerken Elektriciteit 05/11/2026')); assert.deepStrictEqual([l.total, l.keys], [438, ['u:b', 'u:a', 't:2026-11-05']]);
l = regieLines(two, { ...price, perPerson: true, travelRate: 40 }); assert.deepStrictEqual(l.lines.slice(3).map(show), [['Verplaatsingstijd An heen en terug', 0.6, 'uur', 40], ['Verplaatsingstijd Jan heen en terug', 0.6, 'uur', 40]]); assert.strictEqual(l.travel, 1.2);
const trip = (n) => regieLines(two.map((d) => ({ ...d, trips: n })), { ...price, perPerson: true }); assert.deepStrictEqual([trip(2).km, trip(2).travel, trip(3).travel], [48, 1.2, 1.8], 'elk met een eigen wagen: km per wagen, tijd per man');
l = regieLines(buildDays({ entries: entries.slice(0, 2), workOrders, billed: new Set(['u:a', 't:2026-11-05', 'm:7']) }).days, price);
assert.deepStrictEqual(l.keys, ['u:b', 'w:8'], 'al gefactureerd komt niet terug');

(async () => {
  const { RouteService } = require('../src/geo/routeService'); const seen = [];
  const mk = (ok) => new RouteService({ googleKey: 'k', osrmUrl: 'https://o', geo: { locate: async () => ({ lat: 1, lng: 2 }) }, fetchImpl: async (u) => { seen.push(u); return u.includes('google') ? { ok, status: ok ? 200 : 403, json: async () => (ok ? { routes: [{ distanceMeters: 12440, duration: '1021s' }] } : { error: { message: 'nee' } }) } : { ok: true, json: async () => ({ routes: [{ distance: 13000, duration: 900 }] }) }; } });
  assert.deepStrictEqual(await mk(true).between('a', 'b'), { km: 12.4, min: 18, source: 'Google Maps' }); assert.deepStrictEqual(await mk(false).between('a', 'b'), { km: 13, min: 15, source: 'OpenStreetMap', note: 'nee' });
  console.log('regie.test.js OK');
})().catch((e) => { console.error(e); process.exit(1); });
