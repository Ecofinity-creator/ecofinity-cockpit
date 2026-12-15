const assert = require('assert');
const { leavePeriods, currentPeriod, nextWorkday, decide, replyHtml, OutOfOfficeService } = require('../src/planning/outOfOfficeService');

// werkdagen
assert.strictEqual(nextWorkday('2026-12-18'), '2026-12-21'); // vr -> ma
assert.strictEqual(nextWorkday('2026-12-15'), '2026-12-16');
assert.strictEqual(nextWorkday('2026-12-24'), '2026-12-28'); // kerstmis overslaan
assert.strictEqual(nextWorkday('2027-03-26'), '2027-03-30'); // paasmaandag 29/03/2027
const { isHoliday } = require('../src/planning/outOfOfficeService');
assert.ok(isHoliday('2027-05-06') && isHoliday('2027-05-17') && !isHoliday('2027-05-07')); // hemelvaart, pinkstermaandag

// periodes: halve dag weg, aangevraagd weg, weekend ertussen samenvoegen
const blocks = [
  { date: '2026-12-21', endDate: '2026-12-24', start: '00:00', end: '23:59', status: 'approved' },
  { date: '2026-12-28', endDate: '2026-12-31', start: '00:00', end: '23:59', status: 'approved' },
  { date: '2026-12-16', endDate: '2026-12-16', start: '08:00', end: '12:00', status: 'approved' }, // halve dag
  { date: '2026-12-17', endDate: '2026-12-17', start: '00:00', end: '23:59', status: 'pending' },
  { date: '2026-12-18', endDate: '2026-12-18', start: '00:00', end: '23:59', status: 'approved' },
];
const ps = leavePeriods(blocks);
assert.deepStrictEqual(ps, [{ from: '2026-12-18', to: '2026-12-31' }]); // kerstdag + weekend ertussen -> één periode
// een gewone werkdag ertussen -> twee periodes
assert.strictEqual(leavePeriods([{ date: '2026-12-14', endDate: '2026-12-14', start: '00:00', end: '23:59' }, { date: '2026-12-16', endDate: '2026-12-16', start: '00:00', end: '23:59' }]).length, 2);

const now = new Date('2026-12-15T10:00:00Z');
const p = currentPeriod(ps, now);
assert.strictEqual(p.key, '2026-12-18|2026-12-31');
assert.strictEqual(p.back, '2027-01-04'); // 1/1 feestdag, dan weekend
assert.strictEqual(new Date(p.startMs).toISOString(), '2026-12-17T23:00:00.000Z');
assert.strictEqual(new Date(p.endMs).toISOString(), '2027-01-04T05:00:00.000Z');
assert.strictEqual(currentPeriod(ps, new Date('2027-01-05T10:00:00Z')), null);

// tekst + handtekening met eigen naam, geen reden
const html = replyHtml({ text: 'Ik ben met verlof tot en met {tot}. Terug op {terug}. {naam}', person: 'Arne Peeters', period: p, signature: null, logoUrl: 'https://x.be/logo.png' });
assert.ok(html.includes('31/12/2026') && html.includes('maandag 04/01/2027'));
assert.ok(html.includes('Arne Peeters') && !html.includes('Het Ecofinity-team'));
assert.ok(html.includes('src="https://x.be/logo.png"'));

// beslissen
const want = { key: p.key, startMs: p.startMs, endMs: p.endMs, hash: 'h1' };
const iso = (ms) => ({ dateTime: new Date(ms).toISOString().slice(0, 19) + '.0000000', timeZone: 'UTC' });
// niets ingesteld -> zetten
let d = decide({ status: 'disabled' }, null, want, now);
assert.strictEqual(d.action, 'set');
const st = d.state;
// staat al zo -> niets
const curOurs = { status: 'scheduled', scheduledStartDateTime: iso(st.startMs), scheduledEndDateTime: iso(st.endMs) };
assert.strictEqual(decide(curOurs, st, want, now).action, 'none');
// tekst gewijzigd -> opnieuw zetten
assert.strictEqual(decide(curOurs, st, { ...want, hash: 'h2' }, now).action, 'set');
// zelf ingestelde melding -> nooit overschrijven
assert.strictEqual(decide({ status: 'alwaysEnabled' }, null, want, now).action, 'none');
assert.strictEqual(decide({ status: 'scheduled', scheduledStartDateTime: iso(Date.parse('2026-12-10T00:00:00Z')), scheduledEndDateTime: iso(Date.parse('2026-12-30T00:00:00Z')) }, null, want, now).action, 'none');
// verlof geannuleerd -> uitzetten, maar enkel onze eigen melding
assert.strictEqual(decide(curOurs, st, null, now).action, 'disable');
assert.strictEqual(decide({ status: 'alwaysEnabled' }, st, null, now).action, 'none');
// verlof al begonnen: startmoment niet elke ronde verschuiven
const later = new Date('2026-12-20T10:00:00Z');
assert.strictEqual(decide(curOurs, st, want, later).action, 'none');

// volledige ronde met nep-Graph
(async () => {
  const store = new Map();
  const pool = { query: async (sql, params) => {
    if (/^SELECT value FROM settings/.test(sql)) return { rows: store.has(params[0]) ? [{ value: store.get(params[0]) }] : [] };
    if (/^INSERT INTO settings/.test(sql)) { store.set(params[0], JSON.parse(params[1])); return { rows: [] }; }
    return { rows: [] };
  } };
  const calls = [];
  const box = { 'arne@x.be': { status: 'disabled' }, 'eigen@x.be': { status: 'alwaysEnabled' } };
  const graph = { configured: true, request: async (method, path, body) => {
    calls.push([method, path]);
    const mail = decodeURIComponent(path.split('/')[2]);
    if (!(mail in box)) throw Object.assign(new Error('not found'), { status: 404 });
    if (method === 'GET') return box[mail];
    box[mail] = { ...box[mail], ...body.automaticRepliesSetting };
    return null;
  } };
  const agenda = {
    lookups: async () => ({ users: [{ id: 'u1', name: 'Arne', email: 'arne@x.be' }, { id: 'u2', name: 'Eigen', email: 'eigen@x.be' }, { id: 'u3', name: 'Zonder', email: 'zonder@x.be' }, { id: 'u4', name: 'Geen mail' }] }),
    _tlLeaves: async ([id]) => (id === 'u1' || id === 'u2' ? [{ date: '2026-12-21', endDate: '2026-12-24', start: '00:00', end: '23:59', status: 'approved' }] : []),
  };
  const svc = new OutOfOfficeService({ pool, graph, agenda, mailService: { getSettings: async () => ({ signature: null }) }, publicBaseUrl: 'https://b.be/' });
  const r = await svc.run({ now });
  assert.strictEqual(box['arne@x.be'].status, 'scheduled');
  assert.strictEqual(box['arne@x.be'].externalAudience, 'all');
  assert.ok(box['arne@x.be'].externalReplyMessage.includes('24/12/2026') && box['arne@x.be'].externalReplyMessage.includes('maandag 28/12/2026'));
  assert.strictEqual(box['eigen@x.be'].status, 'alwaysEnabled');
  assert.match(r.users.find((u) => u.id === 'u3').result, /postvak/);
  assert.match(r.users.find((u) => u.id === 'u4').result, /e-mailadres/);
  // tweede ronde: niets meer patchen
  calls.length = 0; svc._running = false;
  await svc.run({ now });
  assert.ok(!calls.some(([m]) => m === 'PATCH'));
  // verlof geannuleerd -> uitgezet
  agenda._tlLeaves = async () => [];
  await svc.run({ now });
  assert.strictEqual(box['arne@x.be'].status, 'disabled');
  // geen toestemming -> duidelijke melding
  graph.request = async () => { throw Object.assign(new Error('Access denied'), { status: 403 }); };
  const r2 = await svc.run({ now });
  assert.match(r2.error, /MailboxSettings\.ReadWrite/);
  console.log('outOfOffice OK');
})().catch((e) => { console.error(e); process.exit(1); });
