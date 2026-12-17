const assert = require('assert');
const { planRound, timesForOrder, prefWindow, prefLabel, estimateMatrix } = require('../src/inspections/roundPlanner');
const { parsePref } = require('../src/inspections/inspectionService');
const { InspectionDayService, missingDataText } = require('../src/inspections/inspectionDayService');
const T = require('../src/mail/mailTemplates');

// --- ontbrekend rijksregisternummer/EAN in de mail met het uur ---
assert.strictEqual(missingDataText({ rrn_ok: true, ean_ok: true }, () => 'x'), null);
assert.strictEqual(missingDataText({ rrn_ok: false, rrn_pending: '85073003328', ean_ok: true }, () => 'x'), null, 'ingevuld, nog niet in Teamleader: niet opnieuw vragen');
{ const t = missingDataText({ rrn_ok: false, ean_ok: true, token: 'abc' }, (k) => `https://x/keuring/${k}`);
  assert.ok(/rijksregisternummer/.test(t) && !/EAN-code/.test(t) && /https:\/\/x\/keuring\/abc/.test(t)); }
{ const t = missingDataText({ rrn_ok: false, ean_ok: false, token: null }, null); assert.ok(/EAN-code/.test(t) && /antwoorden/.test(t)); }
assert.ok(!/\[/.test(T.render('a {keuringsgegevens} b', {})), 'leeg = optioneel, geen [invullen]');

// --- voorkeuren ---
assert.deepStrictEqual(prefWindow({ kind: 'vm' }), { from: 0, until: 720 });
assert.deepStrictEqual(prefWindow({ kind: 'na', time: '10:00' }), { from: 600, until: 1440 });
assert.strictEqual(prefLabel({ kind: 'voor', time: '09:30' }), 'ten laatste 9:30');
assert.deepStrictEqual(parsePref({ pref: 'na', prefTimeNa: '10:30', prefTimeVoor: '12:00' }), { kind: 'na', time: '10:30' });
assert.deepStrictEqual(parsePref({ pref: 'vm', prefTimeNa: '10:30' }), { kind: 'vm', time: null });
assert.deepStrictEqual(parsePref({ pref: 'x' }), { kind: 'geen', time: null });

// --- punten op een lijn (oost-west), vertrek in het westen ---
const pts = [{ lat: 50.8, lng: 3.70 }, { lat: 50.8, lng: 3.80 }, { lat: 50.8, lng: 3.90 }, { lat: 50.8, lng: 4.00 }, { lat: 50.8, lng: 4.10 }];
const matrix = estimateMatrix(pts); // index 0 = vertrekpunt
const stops = ['A', 'B', 'C', 'D'].map((id) => ({ id, pref: { kind: 'geen' } }));

// zonder voorkeuren: gewoon van dichtbij naar ver
let r = planRound({ stops: [stops[2], stops[0], stops[3], stops[1]], matrix: { ...matrix, min: reorder(matrix.min, [0, 3, 1, 4, 2]), km: reorder(matrix.km, [0, 3, 1, 4, 2]) }, hasStart: true, returnHome: false, startTime: '08:30', slotMinutes: 45 });
assert.deepStrictEqual(r.order.map((o) => o.id), ['A', 'B', 'C', 'D'], 'kortste rit: A-B-C-D');
assert.strictEqual(r.order[0].time, '8:30', 'eerste keuring op het startuur');
assert.ok(r.lateMinutes === 0);

// D wil voormiddag, A pas na 13:00 -> volgorde draait om, voorkeuren gerespecteerd
const s2 = [{ id: 'A', pref: { kind: 'na', time: '13:00' } }, { id: 'B', pref: { kind: 'geen' } }, { id: 'C', pref: { kind: 'geen' } }, { id: 'D', pref: { kind: 'vm' } }];
r = planRound({ stops: s2, matrix, hasStart: true, startTime: '08:30', slotMinutes: 45 });
const pos = (id) => r.order.findIndex((o) => o.id === id);
assert.ok(pos('D') < pos('A'), 'voormiddag voor namiddag');
assert.strictEqual(r.lateMinutes, 0, 'geen voorkeur geschonden');
const tA = r.order.find((o) => o.id === 'A').time;
assert.ok(Number(tA.split(':')[0]) >= 13, `A pas na 13u (${tA})`);
r.order.forEach((o) => assert.strictEqual(Number(o.time.split(':')[1]) % 15, 0, 'afgerond op een kwartier'));

// vast uur wordt gerespecteerd
r = planRound({ stops: [{ id: 'A', pref: { kind: 'geen' } }, { id: 'B', pref: { kind: 'geen' }, fixedTime: '11:00' }], matrix: { ...matrix, min: sub(matrix.min, [0, 1, 2]), km: sub(matrix.km, [0, 1, 2]) }, hasStart: true });
assert.strictEqual(r.order.find((o) => o.id === 'B').time, '11:00');

// grote ronde (> 8): lokale zoektocht, alle adressen erin, geen dubbels
const big = []; const bigPts = [{ lat: 50.8, lng: 3.8 }];
for (let i = 0; i < 12; i += 1) { big.push({ id: `S${i}`, pref: { kind: i % 3 === 0 ? 'vm' : 'geen' } }); bigPts.push({ lat: 50.7 + (i % 4) * 0.05, lng: 3.6 + Math.floor(i / 4) * 0.1 }); }
r = planRound({ stops: big, matrix: estimateMatrix(bigPts), hasStart: true, slotMinutes: 30 });
assert.strictEqual(new Set(r.order.map((o) => o.id)).size, 12);

// zelf gekozen volgorde: uren herrekend
const t = timesForOrder({ order: ['B', 'A'], stops: stops.slice(0, 2), matrix: { ...matrix, min: sub(matrix.min, [0, 1, 2]), km: sub(matrix.km, [0, 1, 2]) }, hasStart: true, startTime: '09:00', slotMinutes: 60 });
assert.deepStrictEqual(t.order.map((o) => o.id), ['B', 'A']);
assert.strictEqual(t.order[0].time, '9:00');
assert.ok(t.order[1].time >= '10:00');

function sub(m, idx) { return idx.map((i) => idx.map((j) => m[i][j])); }
function reorder(m, idx) { return sub(m, idx); }

// --- dagfiche + mail-uur (fake pool) ---
(async () => {
  const reqs = [
    { project_id: 'p1', status: 'confirmed', chosen_day: '2099-01-10', proposed_day: '2099-01-10', customer: 'Janssens', project_title: 'Laadpunt', deal_id: 'd1', customer_tl_id: 'c1', customer_tl_type: 'contact', address: null, lat: null, lng: null, pref_kind: 'vm', pref_time: null, planned_time: null },
    { project_id: 'p2', status: 'confirmed', chosen_day: '2099-01-10', proposed_day: '2099-01-10', customer: 'Peeters', project_title: 'Laadpunt', deal_id: 'd2', customer_tl_id: 'c2', customer_tl_type: 'company', address: 'Markt 1, 9660 Brakel', lat: 50.80, lng: 3.76, pref_kind: null, planned_time: null },
    { project_id: 'p3', status: 'sent', chosen_day: null, proposed_day: '2099-01-10', customer: 'Claeys', project_title: 'PV', deal_id: 'd3' },
  ];
  const dayRow = { day: '2099-01-10', capacity: 6, note: null, start_time: null, slot_minutes: null, start_address: null };
  const pool = { async query(sql, p = []) {
    if (/FROM settings/.test(sql)) return { rows: [] };
    if (/FROM inspection_days WHERE day/.test(sql)) return { rows: [dayRow] };
    if (/FROM inspection_requests q LEFT JOIN projects/.test(sql)) return { rows: reqs.map((x) => ({ ...x })) };
    if (/SET address = \$2/.test(sql)) { reqs.find((x) => x.project_id === p[0]).address = p[1]; return { rows: [] }; }
    if (/SET lat = \$2/.test(sql)) { Object.assign(reqs.find((x) => x.project_id === p[0]), { lat: p[1], lng: p[2], geo_error: p[3] }); return { rows: [] }; }
    if (/SET planned_order = \$2, planned_time = \$3/.test(sql)) { Object.assign(reqs.find((x) => x.project_id === p[0]), { planned_order: p[1], planned_time: p[2] }); return { rows: [] }; }
    if (/UPDATE inspection_days SET planned_at/.test(sql) || /INSERT INTO inspection_days/.test(sql)) return { rows: [] };
    if (/SELECT status, proposed_day, chosen_day, planned_time/.test(sql)) return { rows: [reqs.find((x) => x.project_id === p[0])] };
    if (/SET time_mailed = planned_time/.test(sql)) { const x = reqs.find((y) => y.project_id === p[0]); x.time_mailed = x.planned_time; return { rows: [] }; }
    throw new Error('onverwachte query: ' + sql.slice(0, 80));
  } };
  const client = { async call(ep, b) { assert.strictEqual(ep, 'contacts.info'); assert.strictEqual(b.id, 'c1'); return { data: { addresses: [{ type: 'primary', address: { line_1: 'Kerkstraat 5', postal_code: '9600', city: 'Ronse' } }] } }; } };
  const geo = { async locate(a) { return /Ronse/.test(a) ? { lat: 50.75, lng: 3.6 } : null; } };
  const svc = new InspectionDayService({ pool, client, geo, osrmUrl: '' });

  const sheet = await svc.sheet('2099-01-10');
  assert.strictEqual(sheet.stops.length, 2, 'enkel bevestigde klanten op de fiche');
  assert.strictEqual(sheet.waiting.length, 1, 'wacht nog op antwoord apart');
  assert.strictEqual(sheet.stops.find((s) => s.projectId === 'p1').address, 'Kerkstraat 5, 9600 Ronse', 'adres uit Teamleader');
  assert.ok(sheet.stops.every((s) => s.located));
  assert.strictEqual(sheet.stops.find((s) => s.projectId === 'p1').prefLabel, 'voormiddag');

  await assert.rejects(() => svc.mailExtra('p1'), (e) => e.status === 409, 'zonder uur geen mail');
  const prop = await svc.propose('2099-01-10');
  assert.strictEqual(prop.order.length, 2);
  assert.strictEqual(prop.source, 'schatting');
  const times = Object.fromEntries(prop.order.map((o) => [o.id, o.time]));
  await svc.apply('2099-01-10', { order: prop.order.map((o) => o.id), times });
  assert.ok(reqs[0].planned_time && reqs[1].planned_time);
  const ex = await svc.mailExtra('p1');
  assert.ok(/januari 2099/.test(ex.keuringsdatum) && /^\d{1,2}:\d{2}$/.test(ex.keuringsuur));
  await svc.markTimeMailed('p1');
  const s2b = await svc.sheet('2099-01-10');
  assert.strictEqual(s2b.toMail, 1, 'nog één klant zonder mail met het uur');
  console.log('INSPECTION ROUND OK');
})().catch((e) => { console.error(e); process.exit(1); });

// uitnodiging: enkel vragen wat niet in Teamleader staat
{
  const { askText } = require('../src/inspections/inspectionService');
  assert.strictEqual(askText({ rrn: false, ean: false }), '');
  assert.ok(/rijksregisternummer/.test(askText({ rrn: true, ean: false })) && !/EAN/.test(askText({ rrn: true, ean: false })));
  assert.ok(/EAN/.test(askText(null)) && /rijksregister/.test(askText(null)), 'onbekend: alles vragen');
  const T2 = require('../src/mail/mailTemplates');
  const oldBody = 'Wilt u via onderstaande link laten weten of die dag past (of een andere keuringsdag kiezen)?' + T2.OLD_KP_ASK + '\n\n{keuringslink}';
  const fixed = oldBody.replace(T2.OLD_KP_ASK, '{keuringsvraag}');
  assert.strictEqual(T2.render(fixed, { keuringsvraag: '', keuringslink: 'L' }), 'Wilt u via onderstaande link laten weten of die dag past (of een andere keuringsdag kiezen)?\n\nL');
  console.log('KEURINGSVRAAG OK');
}

// laatste keuring ten laatste om 14.30
{
  const pts = [{ lat: 50.75, lng: 3.76 }, ...Array.from({ length: 9 }, (_, i) => ({ lat: 50.75 + i * 0.01, lng: 3.76 }))];
  const st = Array.from({ length: 9 }, (_, i) => ({ id: `S${i}`, pref: { kind: 'geen' } }));
  const r1 = planRound({ stops: st, matrix: estimateMatrix(pts), hasStart: true, startTime: '08:00', slotMinutes: 45, lastTime: '14:30' });
  assert.ok(r1.afterLast >= 1, 'te veel keuringen: gemeld'); assert.ok(r1.order.some((o) => o.afterLast));
  const r2 = planRound({ stops: st.slice(0, 5), matrix: estimateMatrix(pts.slice(0, 6)), hasStart: true, startTime: '08:00', slotMinutes: 45, lastTime: '14:30' });
  assert.strictEqual(r2.afterLast, 0); assert.ok(r2.order.every((o) => toMinT(o.time) <= 14 * 60 + 30));
  // klant met voorkeur "namiddag" mag niet na 14.30 geduwd worden als het anders kan
  const r3 = planRound({ stops: [{ id: 'N', pref: { kind: 'nm' } }, ...st.slice(0, 4)], matrix: estimateMatrix(pts.slice(0, 6)), hasStart: true, startTime: '08:00', slotMinutes: 45, lastTime: '14:30' });
  assert.strictEqual(r3.afterLast, 0);
  console.log('LAATSTE UUR OK');
}
function toMinT(t) { const [h, m] = t.split(':').map(Number); return h * 60 + m; }
