const assert = require('assert');
const { COCKPIT_PHASES } = require('../src/phases/phaseModel');
const { AppointmentService } = require('../src/planning/appointmentService');

assert.deepStrictEqual(COCKPIT_PHASES['05b'], { base: '05', label: 'In uitvoering' });

// vervolgafspraak bij "In uitvoering": via de agenda, gekoppeld aan deal + klant, zelfde team als de uitvoering
(async () => {
  const q = [];
  const pool = {
    async query(sql, p) {
      q.push([sql, p]);
      if (/FROM settings/.test(sql)) return { rows: [{ value: { activityTypeId: 'a2' } }] };
      if (/FROM deals/.test(sql)) return { rows: [{ customer: 'Dirk Van Caester', title: 'Warmtepomp', customer_tl_id: 'c1', customer_tl_type: 'contact' }] };
      if (/SELECT \* FROM project_appointments/.test(sql)) return { rows: [{ project_id: 'p1', user_ids: ['u1', 'x3'] }] };
      if (/open_points|INTO project_installations/.test(sql)) return { rows: [] };
      throw new Error('onverwachte query ' + sql);
    },
  };
  const created = [];
  const agenda = { async create(body) { created.push(body); return { ok: true, id: 'ev9' }; } };
  const projectsRepo = { async getProjectRow(id) { return { project_id: id, deal_id: 'd1', project_title: 'Aanpassingen warmtepomp' }; } };
  const svc = new AppointmentService({ pool, client: {}, projectsRepo, agenda });
  const r = await svc.scheduleFollowUp('p1', { date: '2027-01-20', endDate: '2027-01-21', start: '08:00', end: '16:00', author: 'Steven' });
  assert.strictEqual(r.id, 'ev9');
  const b = created[0];
  assert.deepStrictEqual(b.userIds, ['u1', 'x3'], 'zelfde team als de uitvoering');
  assert.strictEqual(b.dealId, 'd1');
  assert.deepStrictEqual(b.customer, { type: 'contact', id: 'c1', name: 'Dirk Van Caester' });
  assert.ok(/\(vervolg\)$/.test(b.title));
  assert.strictEqual(b.endDate, '2027-01-21');
  assert.strictEqual(b.activityTypeId, 'a2');
  const inst = q.find(([sql]) => /INTO project_installations/.test(sql));
  assert.deepStrictEqual(inst[1].slice(0, 5), ['p1', '2027-01-20', '08:00', '16:00', 'ev9']);

  // niemand gekozen en geen vorige afspraak -> fout
  const pool2 = { async query(sql) { if (/project_appointments/.test(sql)) return { rows: [] }; return pool.query(sql); } };
  const svc2 = new AppointmentService({ pool: pool2, client: {}, projectsRepo, agenda });
  await assert.rejects(svc2.scheduleFollowUp('p1', { date: '2027-01-20' }), /wie verder werkt/);
  console.log('IN UITVOERING OK');
})().catch((e) => { console.error(e); process.exit(1); });

// geen voorstel/vervolg tijdens een sluitingsperiode
(async () => {
  const svc = new AppointmentService({ pool: { query: async () => ({ rows: [] }) }, client: {}, projectsRepo: {} });
  svc.closures = { list: async () => [{ from: '2026-12-19', to: '2027-01-04', label: 'kerstverlof' }] };
  await assert.rejects(svc.propose('p1', { date: '2027-01-04', start: '09:00', end: '12:00', userIds: ['u1'] }), /gesloten van 19\/12\/2026 tot en met 04\/01\/2027/);
  await assert.rejects(svc.scheduleFollowUp('p1', { date: '2027-01-02', endDate: '2027-01-06', userIds: ['u1'] }), /gesloten/);
  await svc._assertNotClosed({ date: '2027-01-05', endDate: null });
  await svc._assertNotClosed({ date: '2026-12-23', endDate: null }, true); // bewust toch inplannen
  console.log('SLUITING OK');
})().catch((e) => { console.error(e); process.exit(1); });
