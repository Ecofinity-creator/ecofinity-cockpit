const assert = require('assert');
const { scheduleOff, AgendaService, TeamleaderAgendaSource, validateEventInput, validateRange, toItem, overlaps, leaveConflicts, leaveFromTl } = require('../src/planning/agendaService');

// --- invoer ---
assert.throws(() => validateEventInput({}), /titel/);
assert.throws(() => validateEventInput({ title: 'x', date: '2026-12-10', userIds: [] , activityTypeId: 't1' }), /medewerker/);
assert.throws(() => validateEventInput({ title: 'x', date: '2026-12-10', userIds: ['u1'] }), /soort afspraak/);
assert.throws(() => validateEventInput({ title: 'x', date: '2026-12-10', start: '10:00', end: '09:00', userIds: ['u1'], activityTypeId: 't1' }), /einduur/);
assert.throws(() => validateEventInput({ title: 'x', date: '2026-12-10', endDate: '2026-12-09', userIds: ['u1'], activityTypeId: 't1' }), /einddatum/);
const ok = validateEventInput({ title: '  Plaatsen  warmtepomp ', date: '2026-12-10', endDate: '2026-12-11', start: '08:00', end: '12:00', userIds: ['u1', 'bad id!'], activityTypeId: 't1', customer: { type: 'contact', id: 'c1' }, dealId: 'd1' });
assert.deepStrictEqual(ok.userIds, ['u1']);
assert.strictEqual(ok.title, 'Plaatsen warmtepomp');
assert.deepStrictEqual(ok.links, [{ type: 'contact', id: 'c1' }, { type: 'deal', id: 'd1' }]);
// meerdaags mag een vroeger einduur hebben dan het beginuur
assert.ok(validateEventInput({ title: 'x', date: '2026-12-10', endDate: '2026-12-11', start: '14:00', end: '10:00', userIds: ['u1'], activityTypeId: 't1' }));
// bij wijzigen is het soort afspraak niet verplicht
assert.ok(validateEventInput({ title: 'x', date: '2026-12-10', userIds: ['u1'] }, { requireType: false }));
assert.throws(() => validateRange('2026-12-10', '2026-12-01'), /voor het begin/);
assert.throws(() => validateRange('2026-01-01', '2026-06-01'), /Maximaal/);

// --- Teamleader-event -> agenda-item (Brusselse tijd) ---
const it = toItem({ id: 'e1', title: 'Uitvoering Peeters (voorstel)', starts_at: '2026-12-10T07:00:00+00:00', ends_at: '2026-12-10T15:30:00+00:00',
  attendees: [{ type: 'user', id: 'u1' }, { type: 'contact', id: 'x' }], links: [{ type: 'contact', id: 'c1' }, { type: 'deal', id: 'd1' }], activity_type: { id: 't1' } });
assert.strictEqual(it.date, '2026-12-10');
assert.strictEqual(it.start, '08:00');
assert.strictEqual(it.end, '16:30');
assert.deepStrictEqual(it.userIds, ['u1']);
assert.strictEqual(it.dealId, 'd1');
assert.strictEqual(it.customer.id, 'c1');
assert.strictEqual(it.proposal, true);
assert.ok(overlaps(it, '2026-12-07', '2026-12-13'));
assert.ok(!overlaps(it, '2026-12-14', '2026-12-20'));
// over middernacht (UTC) -> juiste Belgische dag
assert.strictEqual(toItem({ id: 'e2', starts_at: '2026-12-09T23:30:00+00:00', ends_at: '2026-12-10T00:30:00+00:00' }).date, '2026-12-10');

// --- service met nep-Teamleader ---
(async () => {
  const calls = [];
  const events = [
    { id: 'e1', title: 'Plaatsen', starts_at: '2026-12-08T07:00:00+00:00', ends_at: '2026-12-08T11:00:00+00:00', attendees: [{ type: 'user', id: 'u1' }], links: [{ type: 'contact', id: 'c1' }] },
    { id: 'e2', title: 'Oud', starts_at: '2021-03-01T07:00:00+00:00', ends_at: '2021-03-01T08:00:00+00:00', attendees: [], links: [] },
    { id: 'e3', title: 'Bedrijf', starts_at: '2026-12-09T07:00:00+00:00', ends_at: '2026-12-09T08:00:00+00:00', attendees: [{ type: 'user', id: 'u2' }], links: [{ type: 'company', id: 'co1' }] },
  ];
  const client = {
    async listAll(res, opts) {
      calls.push([`${res}.list`, opts]);
      if (res === 'users') return [{ id: 'u2', first_name: 'Tom' }, { id: 'u1', first_name: 'Jonas', last_name: 'V' }];
      if (res === 'activityTypes') return [{ id: 't1', name: 'Plaatsing' }];
      return [];
    },
    async call(action, body) {
      calls.push([action, body]);
      if (action === 'events.list') return { data: body.page.number === 1 ? events : [] }; // filter genegeerd: de service filtert zelf
      if (action === 'companies.list') return { data: [{ id: 'co1', name: 'Bakkerij Bv' }] };
      if (action === 'contacts.list') return { data: [] };
      if (action === 'events.create') return { data: { id: 'new1' } };
      return {};
    },
  };
  const db = [];
  const pool = { async query(sql, p) { db.push([sql, p]); if (/FROM deals/.test(sql)) return { rows: [{ customer_tl_id: 'c1', customer: 'Familie Peeters' }] }; return { rows: [] }; } };
  const agenda = new AgendaService({ pool, source: new TeamleaderAgendaSource(client) });
  const w = await agenda.week('2026-12-07', '2026-12-13');
  assert.deepStrictEqual(w.events.map((e) => e.id), ['e1', 'e3']);
  assert.strictEqual(w.events[0].customer.name, 'Familie Peeters'); // uit de eigen database
  assert.strictEqual(w.events[1].customer.name, 'Bakkerij Bv'); // uit Teamleader
  assert.ok(!calls.some(([a, b]) => a === 'contacts.list')); // contact al gekend -> geen aanroep
  assert.deepStrictEqual(w.users.map((u) => u.name), ['Jonas V', 'Tom']);
  const listCall = calls.find(([a]) => a === 'events.list');
  assert.deepStrictEqual(listCall[1].sort, [{ field: 'starts_at', order: 'desc' }]);
  assert.strictEqual(listCall[1].page.size, 100);
  // cache: tweede keer geen nieuwe events.list
  const before = calls.filter(([a]) => a === 'events.list').length;
  await agenda.week('2026-12-07', '2026-12-13');
  assert.strictEqual(calls.filter(([a]) => a === 'events.list').length, before);

  // aanmaken -> events.create met Brusselse tijd en koppelingen; cache leeg
  const r = await agenda.create({ title: 'Nazicht', date: '2026-12-10', start: '09:00', end: '10:30', userIds: ['u1'], activityTypeId: 't1', customer: { type: 'company', id: 'co1' } }, 'Steven');
  assert.strictEqual(r.id, 'new1');
  const cr = calls.find(([a]) => a === 'events.create')[1];
  assert.strictEqual(cr.starts_at, '2026-12-10T08:00:00+00:00');
  assert.strictEqual(cr.ends_at, '2026-12-10T09:30:00+00:00');
  assert.deepStrictEqual(cr.attendees, [{ type: 'user', id: 'u1' }]);
  assert.deepStrictEqual(cr.links, [{ type: 'company', id: 'co1' }]);
  assert.strictEqual(agenda._cache.size, 0);

  // wijzigen -> events.update + uitvoeringsafspraak in de cockpit mee verzet
  await agenda.update('e1', { title: 'Plaatsen', date: '2026-12-11', start: '08:00', end: '16:00', userIds: ['u1', 'u2'] }, 'Steven');
  const up = calls.find(([a]) => a === 'events.update')[1];
  assert.strictEqual(up.id, 'e1');
  assert.ok(!('activity_type_id' in up));
  assert.ok(db.some(([sql, p]) => /UPDATE project_appointments/.test(sql) && p[0] === 'e1' && p[1] === '2026-12-11'));

  // annuleren -> events.cancel
  await agenda.cancel('e3', 'Steven');
  assert.deepStrictEqual(calls.find(([a]) => a === 'events.cancel')[1], { id: 'e3' });
  await assert.rejects(() => agenda.cancel('x y'), /Ongeldige/);

  console.log('agenda.test.js OK');
})().catch((e) => { console.error(e); process.exit(1); });

// --- paginering: nieuwste eerst, stoppen zodra de pagina vóór de periode zit ---
(async () => {
  const mk = (n, date) => Array.from({ length: n }, (_, i) => ({ id: `${date}-${i}`, starts_at: `${date}T08:00:00+00:00`, ends_at: `${date}T09:00:00+00:00` }));
  const pages = { 1: mk(100, '2027-03-01'), 2: mk(100, '2026-12-08'), 3: mk(100, '2026-10-01'), 4: mk(100, '2021-01-01') };
  const asked = [];
  const src = new TeamleaderAgendaSource({ async call(a, b) { asked.push(b.page.number); return { data: pages[b.page.number] || [] }; } });
  const got = await src.list('2026-12-07');
  assert.deepStrictEqual(asked, [1, 2, 3]); // pagina 3 ligt vóór de periode -> stop
  assert.strictEqual(got.length, 300);
  console.log('agenda paginering OK');
})().catch((e) => { console.error(e); process.exit(1); });

// --- verlof + extra teamleden ---
{
  // extra teamlid samen met Teamleader-gebruiker; verlof enkel voor extra teamleden
  const v = validateEventInput({ title: 'x', date: '2026-12-10', userIds: ['u1', 'x3', 'x3'], activityTypeId: 't1' });
  assert.deepStrictEqual(v.tlUserIds, ['u1']); assert.deepStrictEqual(v.extraIds, [3]);
  assert.ok(validateEventInput({ title: 'Stage', date: '2026-12-10', userIds: ['x3'] })); // geen soort nodig zonder Teamleader
  assert.throws(() => validateEventInput({ kind: 'verlof', date: '2026-12-10', userIds: ['u1'] }), /Teamleader/);
  const vl = validateEventInput({ kind: 'verlof', date: '2026-12-10', endDate: '2026-12-12', start: '00:00', end: '23:59', userIds: ['x3'], customer: { type: 'contact', id: 'c1' } });
  assert.strictEqual(vl.title, 'Verlof'); assert.strictEqual(vl.customer, null);

  // botsingen
  const leave = [{ memberId: 'u1', status: 'approved', date: '2026-12-10', start: '13:00', endDate: '2026-12-10', end: '17:00', label: 'Verlof' },
    { memberId: 'u2', status: 'pending', date: '2026-12-10', start: '08:00', endDate: '2026-12-10', end: '17:00', label: 'Verlof' }];
  const ev = (start, end, date = '2026-12-10', endDate = date) => ({ date, endDate, start, end });
  assert.strictEqual(leaveConflicts(ev('08:00', '12:00'), ['u1'], leave).length, 0); // voormiddag vrij
  assert.strictEqual(leaveConflicts(ev('11:00', '14:00'), ['u1'], leave).length, 1);
  assert.strictEqual(leaveConflicts(ev('08:00', '17:00'), ['u2'], leave).length, 0); // aangevraagd blokkeert niet
  assert.strictEqual(leaveConflicts(ev('08:00', '12:00', '2026-12-09', '2026-12-11'), ['u1'], leave).length, 0); // elke dag 8-12
  assert.strictEqual(leaveConflicts(ev('14:00', '10:00', '2026-12-09', '2026-12-11'), ['u1'], leave).length, 1); // doorlopend
  assert.strictEqual(leaveFromTl({ id: 'd1', starts_at: '2026-12-10T08:00:00+00:00', ends_at: '2026-12-10T17:00:00+00:00', leave_type: { id: 'lt' }, status: 'approved' }, 'u1', new Map([['lt', 'Ziekte']])).label, 'Ziekte');
}
(async () => {
  const calls = [];
  const client = {
    async listAll(res) { if (res === 'users') return [{ id: 'u1', first_name: 'Jonas' }]; return []; },
    async call(action, body) {
      calls.push([action, body]);
      if (action === 'users.listDaysOff') return { data: [{ id: 'd1', starts_at: '2026-12-10T07:00:00+00:00', ends_at: '2026-12-10T16:00:00+00:00', leave_type: { id: 'lt' }, status: 'approved' }] };
      if (action === 'dayOffTypes.list') return { data: [{ id: 'lt', name: 'Verlof' }] };
      if (action === 'events.list') return { data: [] };
      if (action === 'events.create') return { data: { id: 'tl9' } };
      return {};
    },
  };
  const db = [];
  const pool = { async query(sql, p) {
    db.push([sql, p]);
    if (/INSERT INTO agenda_local_events/.test(sql)) return { rows: [{ id: 7 }] };
    if (/FROM agenda_members WHERE active/.test(sql)) return { rows: [{ id: 3, name: 'Stagiair Lotte', role: 'stagiair', active: true }] };
    if (/FROM agenda_members WHERE id/.test(sql)) return { rows: [{ id: 3, name: 'Stagiair Lotte' }] };
    return { rows: [] };
  } };
  const agenda = new AgendaService({ pool, source: new TeamleaderAgendaSource(client) });
  const w = await agenda.week('2026-12-07', '2026-12-13');
  assert.deepStrictEqual(w.users.map((u) => u.id), ['u1', 'x3']);
  const tlLeave = w.leave.filter((l) => l.source === 'teamleader');
  assert.strictEqual(tlLeave.length, 1); assert.strictEqual(tlLeave[0].memberId, 'u1'); assert.strictEqual(tlLeave[0].start, '08:00');
  // extra teamlid zonder werkdagen ingesteld: ma-vr -> za + zo grijs
  assert.deepStrictEqual(w.leave.filter((l) => l.source === 'rooster').map((l) => l.date), ['2026-12-12', '2026-12-13']);
  assert.deepStrictEqual(calls.find(([a]) => a === 'users.listDaysOff')[1].filter, { starts_after: '2026-08-09', ends_before: '2027-04-12' }); // ruime marge: verlof over de weekgrens heen
  // inplannen op een verlofdag -> geweigerd
  await assert.rejects(() => agenda.create({ title: 'Plaatsen', date: '2026-12-10', start: '09:00', end: '12:00', userIds: ['u1'], activityTypeId: 't1' }), (e) => e.status === 409 && /Jonas heeft verlof/.test(e.message));
  // enkel een extra teamlid -> enkel in de cockpit, niet naar Teamleader
  const r = await agenda.create({ title: 'Stage', date: '2026-12-11', start: '08:00', end: '12:00', userIds: ['x3'] }, 'Steven');
  assert.strictEqual(r.id, 'L7');
  assert.ok(!calls.some(([a]) => a === 'events.create'));
  // samen met een Teamleader-gebruiker -> Teamleader + koppeling extra teamlid
  const r2 = await agenda.create({ title: 'Plaatsen', date: '2026-12-11', start: '08:00', end: '12:00', userIds: ['u1', 'x3'], activityTypeId: 't1' });
  assert.strictEqual(r2.id, 'tl9');
  assert.ok(db.some(([sql, p]) => /INSERT INTO agenda_event_extras/.test(sql) && p[0] === 'tl9' && p[1] === 3));
  // Teamleader-gebruiker eraf -> annuleren in Teamleader, verder in de cockpit
  const r3 = await agenda.update('tl9', { title: 'Plaatsen', date: '2026-12-11', start: '08:00', end: '12:00', userIds: ['x3'] });
  assert.strictEqual(r3.id, 'L7');
  assert.deepStrictEqual(calls.filter(([a]) => a === 'events.cancel').pop()[1], { id: 'tl9' });
  console.log('agenda verlof + extra teamleden OK');
})().catch((e) => { console.error(e); process.exit(1); });

// --- afgewerkt + werkbon ---
(async () => {
  const past = new Date(Date.now() - 864e5); const d = past.toISOString().slice(0, 10);
  const evs = [
    { id: 'a', title: 'Afgewerkt', starts_at: `${d}T08:00:00+00:00`, ends_at: `${d}T09:00:00+00:00`, attendees: [{ type: 'user', id: 'u1' }] },
    { id: 'b', title: 'Open', starts_at: `${d}T10:00:00+00:00`, ends_at: `${d}T11:00:00+00:00`, attendees: [{ type: 'user', id: 'u1' }] },
  ];
  let ignoreFilter = false;
  const infos = [];
  const client = {
    async listAll(res) { return res === 'users' ? [{ id: 'u1', first_name: 'Jonas' }] : []; },
    async call(action, body) {
      if (action === 'events.list') {
        if (body.page.number > 1) return { data: [] };
        if (body.filter && body.filter.done === false && !ignoreFilter) return { data: evs.filter((e) => e.id === 'b') };
        return { data: evs };
      }
      if (action === 'events.info') { infos.push(body.id); return { data: { links: body.id === 'a' ? [{ type: 'work_order', id: 'w1' }] : [] } }; }
      return {};
    },
  };
  const agenda = new AgendaService({ pool: null, source: new TeamleaderAgendaSource(client) });
  const mon = new Date(`${d}T12:00:00Z`); const from = new Date(mon - ((mon.getUTCDay() + 6) % 7) * 864e5).toISOString().slice(0, 10);
  const to = new Date(Date.parse(from) + 6 * 864e5).toISOString().slice(0, 10);
  let w = await agenda.week(from, to);
  assert.deepStrictEqual(w.events.map((e) => [e.id, e.done]), [['a', true], ['b', false]]);
  await new Promise((r) => setTimeout(r, 20)); // werkbon-check loopt op de achtergrond
  w = await agenda.week(from, to);
  assert.deepStrictEqual(w.events.map((e) => [e.id, e.workOrder]), [['a', true], ['b', false]]);
  assert.deepStrictEqual(infos.sort(), ['a', 'b']);
  await agenda.week(from, to); await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(infos.length, 2); // onthouden, niet opnieuw opgevraagd
  // filter genegeerd -> niets als afgewerkt tonen
  ignoreFilter = true;
  w = await agenda.week(from, to, { fresh: true });
  assert.ok(w.events.every((e) => !e.done));
  console.log('agenda afgewerkt + werkbon OK');
})().catch((e) => { console.error(e); process.exit(1); });

// --- vaste werkdagen ---
{
  const koen = { id: 'x1', workDays: [0, 1, 2] }; // ma-wo
  assert.deepStrictEqual(scheduleOff(koen, '2026-12-07', '2026-12-13').map((l) => l.date), ['2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13']);
  const miel = { id: 'x2', workDays: [2, 3, 4] }; // wo-vr
  assert.deepStrictEqual(scheduleOff(miel, '2026-12-07', '2026-12-09').map((l) => l.date), ['2026-12-07', '2026-12-08']);
  assert.strictEqual(leaveConflicts({ date: '2026-12-10', endDate: '2026-12-10', start: '08:00', end: '12:00' }, ['x1'], scheduleOff(koen, '2026-12-10', '2026-12-10')).length, 1);
  console.log('agenda werkdagen OK');
}

// --- afgeschermde agenda's (Isabel, Steven) ---
{
  const { redactWeek, isHidden, viewerIds, defaultPrivateIds } = require('../src/planning/agendaService');
  const people = [{ id: 'u-steven', name: 'Steven de Guchteneire', email: 'steven@x.be' }, { id: 'u-isa', name: 'Isabel V', email: 'isabel@x.be' }, { id: 'u-arne', name: 'Arne', email: 'arne@x.be' }, { id: 'x3', name: 'Koen', userId: 7 }];
  assert.deepStrictEqual(defaultPrivateIds(people), ['u-steven', 'u-isa']);
  const priv = new Set(['u-steven', 'u-isa']);
  assert.deepStrictEqual(viewerIds({ id: 7, name: 'Koen', email: 'koen@x.be' }, people), ['x3']);
  assert.deepStrictEqual(viewerIds({ id: 2, name: 'Arne B', email: 'ARNE@x.be' }, people), ['u-arne']);
  assert.strictEqual(isHidden(['u-steven'], priv, ['u-arne']), true);
  assert.strictEqual(isHidden(['u-steven', 'u-arne'], priv, ['x3']), false); // Steven gaat mee met Arne -> zichtbaar
  assert.strictEqual(isHidden(['u-isa'], priv, ['u-isa']), false); // eigen agenda
  assert.strictEqual(isHidden(['u-arne'], priv, ['x3']), false);
  assert.strictEqual(isHidden(['u-steven'], new Set(), ['x3']), false);
  const week = {
    events: [
      { id: 'e1', date: '2026-12-15', endDate: '2026-12-15', start: '09:00', end: '10:00', userIds: ['u-steven'], title: 'Gesprek bank', description: 'geheim', customer: { id: 'c', name: 'Bank' }, dealId: 'd1', source: 'teamleader' },
      { id: 'e2', date: '2026-12-15', endDate: '2026-12-15', start: '09:00', end: '12:00', userIds: ['u-arne'], title: 'Plaatsing', customer: { id: 'c2', name: 'Peeters' }, source: 'teamleader' },
    ],
    leave: [{ id: 'l1', memberId: 'u-isa', label: 'Dokter', date: '2026-12-16', endDate: '2026-12-16', start: '00:00', end: '23:59' }, { id: 'l2', memberId: 'u-arne', label: 'Verlof', date: '2026-12-16', endDate: '2026-12-16' }],
  };
  const r = redactWeek(week, { privateIds: priv, mine: ['x3'] });
  assert.strictEqual(r.events[0].title, 'Bezet');
  assert.strictEqual(r.events[0].private, true);
  assert.strictEqual(r.events[0].customer, null);
  assert.strictEqual(r.events[0].description, '');
  assert.strictEqual(r.events[0].dealId, null);
  assert.ok(!JSON.stringify(r).includes('geheim') && !JSON.stringify(r).includes('Gesprek bank') && !JSON.stringify(r).includes('Dokter'));
  assert.strictEqual(r.events[0].start, '09:00');
  assert.strictEqual(r.events[1].title, 'Plaatsing');
  assert.strictEqual(r.leave[0].label, 'Afwezig');
  assert.strictEqual(r.leave[1].label, 'Verlof');
  console.log('agenda afscherming OK');
}

// events.update: "attendees must be valid" -> ongewijzigde deelnemers: opnieuw zonder attendees
(async () => {
  const { TeamleaderAgendaSource } = require('../src/planning/agendaService');
  const calls = [];
  const client = { async call(m, b) {
    calls.push([m, b]);
    if (m === 'events.update' && b.attendees) throw new Error('Teamleader API-fout op events.update: attendees must be valid (HTTP 400)');
    if (m === 'events.info') return { data: { attendees: [{ type: 'user', id: 'u1' }, { type: 'contact', id: 'c1' }] } };
    return {};
  } };
  const src = new TeamleaderAgendaSource(client);
  const ev = { title: 'Taak', date: '2026-12-21', endDate: '2026-12-21', start: '11:30', end: '12:30', userIds: ['u1'] };
  await src.update('e1', ev);
  assert.ok(calls.some(([m, b]) => m === 'events.update' && !b.attendees && b.starts_at), JSON.stringify(calls));
  await assert.rejects(() => src.update('e1', { ...ev, userIds: ['u2'] }), /aanvaardt deze medewerkers niet/);
  console.log('agenda attendees-fallback OK');
})().catch((e) => { console.error(e); process.exit(1); });
