const assert = require('assert');
const { AppointmentService, brusselsToUtc, validateSlot, appointmentView } = require('../src/planning/appointmentService');
const T = require('../src/mail/mailTemplates');

// --- tijdzone: winter +1, zomer +2 ---
assert.strictEqual(brusselsToUtc('2026-12-10', '08:00'), '2026-12-10T07:00:00+00:00');
assert.strictEqual(brusselsToUtc('2026-07-10', '08:00'), '2026-07-10T06:00:00+00:00');
assert.throws(() => validateSlot({ date: '' }), /uitvoeringsdatum/);
assert.throws(() => validateSlot({ date: '2026-12-10', start: '12:00', end: '10:00' }), /einduur/);
assert.deepStrictEqual(validateSlot({ date: '2026-12-10' }), { date: '2026-12-10', start: '08:00', end: '17:00', endDate: null });

// --- mailteksten ---
assert.ok(T.MAIL_PHASES.some((p) => p.code === '05v'));
const v = T.render(T.DEFAULT_TEMPLATES['05v'].body, { aanspreking: 'Beste Jan', projecttype: 'Warmtepomp', uitvoeringsdatum: '10 december 2026', uur: ' van 8:00 tot 16:00' });
assert.ok(/op 10 december 2026 van 8:00 tot 16:00\./.test(v));
assert.ok(/Past deze datum voor u\?/.test(v));
const c = T.render(T.DEFAULT_TEMPLATES['05'].body, { aanspreking: 'Beste Jan', projecttype: 'Warmtepomp', uitvoeringsdatum: '10 december 2026', uur: '' });
assert.ok(/definitief ingepland op 10 december 2026\./.test(c));
assert.deepStrictEqual(T.missingFields(c), []);

// --- voorstel + bevestiging met nep-Teamleader en nep-database ---
(async () => {
  const db = { appointments: new Map(), installs: new Map(), settings: new Map() };
  const pool = {
    async query(sql, p) {
      if (/FROM settings/.test(sql)) return { rows: db.settings.has(p[0]) ? [{ value: db.settings.get(p[0]) }] : [] };
      if (/INTO settings/.test(sql)) { db.settings.set(p[0], JSON.parse(p[1])); return { rows: [] }; }
      if (/FROM deals/.test(sql)) return { rows: [{ customer: 'Jan Peeters', title: 'Warmtepomp', customer_tl_id: 'c1', customer_tl_type: 'contact' }] };
      if (/SELECT \* FROM project_appointments/.test(sql)) return { rows: db.appointments.has(p[0]) ? [db.appointments.get(p[0])] : [] };
      if (/INSERT INTO project_appointments/.test(sql)) {
        const cur = db.appointments.get(p[0]);
        db.appointments.set(p[0], { project_id: p[0], install_date: p[1], start_time: p[2], end_time: p[3], event_id: p[4] || (cur && cur.event_id), proposal_count: cur ? cur.proposal_count + 1 : 1, confirmed_at: null, user_ids: p[6], user_names: p[7] });
        return { rows: [] };
      }
      if (/UPDATE project_appointments SET proposed_at = \$2/.test(sql)) { Object.assign(db.appointments.get(p[0]), { proposed_at: p[1], proposal_count: p[3], confirmed_at: p[4], confirmed_by: p[5], reply_at: p[6] }); return { rows: [] }; }
      if (/UPDATE project_appointments SET event_id/.test(sql)) return { rows: [] };
      if (/UPDATE project_appointments/.test(sql)) { Object.assign(db.appointments.get(p[0]), { confirmed_at: p[1], confirmed_by: p[2] }); return { rows: [] }; }
      if (/INTO project_installations/.test(sql)) { db.installs.set(p[0], { install_date: p[1], start_time: p[2] }); return { rows: [] }; }
      throw new Error('onverwachte query ' + sql);
    },
  };
  const calls = [];
  const client = {
    async call(ep, body) { calls.push({ ep, body }); return ep === 'events.create' ? { data: { id: 'ev1', type: 'event' } } : null; },
    async listAll(r) { return r === 'activityTypes' ? [{ id: 'a1', name: 'Telefoon' }, { id: 'a2', name: 'Uitvoering' }] : [{ id: 'u1', first_name: 'Tom', last_name: 'Tech', status: 'active' }]; },
  };
  const projectsRepo = { async getProjectRow(id) { return { project_id: id, deal_id: 'd1', project_title: 'L/W warmtepomp' }; } };
  const svc = new AppointmentService({ pool, client, projectsRepo });

  const opt = await svc.options();
  assert.strictEqual(opt.activityTypeId, 'a2'); // "Uitvoering" herkend
  assert.strictEqual(opt.users[0].name, 'Tom Tech');

  await assert.rejects(svc.propose('p9', { date: '2026-12-10', activityTypeId: 'a2', userIds: [] }), /voor wie/);
  const r1 = await svc.propose('p1', { date: '2026-12-10', start: '08:00', end: '16:00', activityTypeId: 'a2', userIds: ['u1'], author: 'Steven' });
  assert.deepStrictEqual(r1.event, { created: true, id: 'ev1' });
  const create = calls.find((x) => x.ep === 'events.create').body;
  assert.strictEqual(create.starts_at, '2026-12-10T07:00:00+00:00');
  assert.strictEqual(create.ends_at, '2026-12-10T15:00:00+00:00');
  assert.deepStrictEqual(create.links, [{ type: 'deal', id: 'd1' }, { type: 'contact', id: 'c1' }]);
  assert.deepStrictEqual(create.attendees, [{ type: 'user', id: 'u1' }]);
  assert.ok(/\(voorstel\)$/.test(create.title));
  assert.strictEqual(db.installs.get('p1').install_date, '2026-12-10');

  await svc.setConfirmed('p1', { confirmed: true, author: 'Steven' });
  assert.ok(db.appointments.get('p1').confirmed_at);
  const upd = calls.filter((x) => x.ep === 'events.update').pop().body;
  assert.ok(!/voorstel/.test(upd.title));
  assert.ok(/^Datum bevestigd door de klant op \d{2}\/\d{2}\/\d{4} \(aangevinkt door Steven\)\.$/.test(upd.description), upd.description);
  assert.ok(!/wacht op bevestiging/.test(upd.description));

  // nieuwe datum: afspraak verzet (geen tweede afspraak), bevestiging terug weg
  const r2 = await svc.propose('p1', { date: '2026-12-14', start: '09:00', end: '12:00', author: 'Steven' });
  assert.deepStrictEqual(r2.event, { updated: true, id: 'ev1' });
  assert.strictEqual(calls.filter((x) => x.ep === 'events.create').length, 1);
  assert.strictEqual(db.appointments.get('p1').confirmed_at, null);
  assert.strictEqual(db.appointments.get('p1').proposal_count, 2);
  // zelfde technieker behouden bij een nieuwe datum
  assert.deepStrictEqual(calls.filter((x) => x.ep === 'events.update')[1].body.attendees, [{ type: 'user', id: 'u1' }]);
  assert.strictEqual(db.appointments.get('p1').user_names, 'Tom Tech');

  const view = appointmentView({ install_date: new Date('2026-12-14T00:00:00Z'), start_time: '09:00:00', end_time: '12:00:00', proposal_count: 2, confirmed_at: null });
  assert.deepStrictEqual([view.date, view.start, view.end, view.confirmedAt], ['2026-12-14', '09:00', '12:00', null]);
  // --- extra teamleden zonder Teamleader-account (Koen = x7) ---
  const agCalls = [];
  const agenda = {
    async members() { return [{ id: 'x7', name: 'Koen', extra: true }]; },
    async _assertNoLeave(ev) { agCalls.push(['check', ev.extraIds]); if (ev.date === '2026-12-17') { const e = new Error('Koen werkt niet op donderdag'); e.status = 409; throw e; } },
    async create(b) { agCalls.push(['create', b]); return { ok: true, id: 'L5' }; },
    async update(id, b) { agCalls.push(['update', id, b]); return { ok: true, id: b.userIds.some((u) => !/^x/.test(u)) ? 'ev9' : id }; },
    async _setExtras(id, nums) { agCalls.push(['extras', id, nums]); },
    invalidate() {},
  };
  const svc2 = new AppointmentService({ pool, client, projectsRepo, agenda });
  const opt2 = await svc2.options();
  assert.ok(opt2.users.some((u) => u.id === 'x7' && u.extra));
  // Tom (Teamleader) + Koen: Teamleader-afspraak enkel met Tom, Koen gekoppeld in de cockpit
  calls.length = 0;
  await svc2.propose('p2', { date: '2026-12-15', activityTypeId: 'a2', userIds: ['u1', 'x7'], author: 'Steven' });
  assert.deepStrictEqual(calls.find((x) => x.ep === 'events.create').body.attendees, [{ type: 'user', id: 'u1' }]);
  assert.deepStrictEqual(agCalls.find((x) => x[0] === 'extras'), ['extras', 'ev1', [7]]);
  assert.strictEqual(db.appointments.get('p2').user_names, 'Tom Tech, Koen');
  // enkel Koen: afspraak in de cockpit-agenda, niets in Teamleader
  calls.length = 0;
  await svc2.propose('p3', { date: '2026-12-16', activityTypeId: 'a2', userIds: ['x7'], author: 'Steven' });
  assert.ok(!calls.some((x) => x.ep === 'events.create'));
  const cr = agCalls.find((x) => x[0] === 'create')[1];
  assert.deepStrictEqual(cr.userIds, ['x7']);
  assert.deepStrictEqual(cr.customer, { type: 'contact', id: 'c1', name: 'Jan Peeters' });
  assert.strictEqual(cr.dealId, 'd1');
  assert.strictEqual(db.appointments.get('p3').event_id, 'L5');
  // vaste werkdagen: Koen werkt niet op donderdag -> geweigerd, niets weggeschreven
  await assert.rejects(svc2.propose('p4', { date: '2026-12-17', activityTypeId: 'a2', userIds: ['x7'] }), /donderdag/);
  assert.ok(!db.appointments.has('p4'));
  // --- enkel team wijzigen: bevestiging blijft, Koen erbij ---
  await svc2.setConfirmed('p2', { confirmed: true, author: 'Steven' });
  const before = { ...db.appointments.get('p2') };
  calls.length = 0; agCalls.length = 0;
  await svc2.changeTeam('p2', { userIds: ['u1', 'x7'], author: 'Steven' });
  const after = db.appointments.get('p2');
  assert.ok(after.confirmed_at, 'bevestiging blijft');
  assert.strictEqual(after.proposal_count, before.proposal_count);
  assert.deepStrictEqual(after.user_ids, ['u1', 'x7']);
  const lastUpd = calls.filter((x) => x.ep === 'events.update').pop();
  assert.ok(lastUpd && !/voorstel/.test(lastUpd.body.title), 'titel zonder (voorstel)');
  console.log('APPOINTMENT TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });
