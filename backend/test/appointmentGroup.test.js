const assert = require('assert');
const { AppointmentService } = require('../src/planning/appointmentService');

// gezamenlijk voorstel voor 2 projecten van dezelfde klant: bevestiging van één geldt voor beide
(async () => {
  const ap = new Map();
  const phases = { p1: '05', p2: '05', p3: '05' };
  const pool = {
    async query(sql, p) {
      if (/FROM settings/.test(sql)) return { rows: [] };
      if (/INTO settings/.test(sql)) return { rows: [] };
      if (/FROM deals/.test(sql)) return { rows: [{ customer: 'Dirk Van Caester', title: 'Warmtepomp', customer_tl_id: 'c1', customer_tl_type: 'contact' }] };
      if (/SELECT \* FROM project_appointments/.test(sql)) return { rows: ap.has(p[0]) ? [ap.get(p[0])] : [] };
      if (/INSERT INTO project_appointments/.test(sql)) {
        const cur = ap.get(p[0]) || {};
        ap.set(p[0], { ...cur, project_id: p[0], install_date: p[1], start_time: p[2], end_time: p[3], event_id: p[4] || cur.event_id, confirmed_at: null, user_ids: p[6] });
        return { rows: [] };
      }
      if (/SET group_id/.test(sql)) { ap.get(p[0]).group_id = p[1]; return { rows: [] }; }
      if (/SELECT a.project_id FROM project_appointments a JOIN projects/.test(sql)) {
        return { rows: [...ap.values()].filter((x) => x.group_id === p[0] && x.project_id !== p[1] && phases[x.project_id] === '05' && (x.confirmed_at == null) === p[2]).map((x) => ({ project_id: x.project_id })) };
      }
      if (/UPDATE project_appointments SET confirmed_at/.test(sql)) { Object.assign(ap.get(p[0]), { confirmed_at: p[1], confirmed_by: p[2] }); return { rows: [] }; }
      if (/project_installations|open_points|UPDATE project_appointments SET event_id/.test(sql)) return { rows: [] };
      throw new Error('onverwachte query ' + sql);
    },
  };
  let n = 0;
  const client = { async call(ep) { return ep === 'events.create' ? { data: { id: `ev${++n}` } } : null; }, async listAll() { return []; } };
  const projectsRepo = { async getProjectRow(id) { return { project_id: id, deal_id: `d-${id}`, project_title: id }; } };
  const svc = new AppointmentService({ pool, client, projectsRepo });

  const slot = { date: '2027-01-12', start: '08:00', end: '16:00', activityTypeId: 'a2', userIds: ['u1'], author: 'Steven' };
  await svc.propose('p1', { ...slot, groupId: 'p1' });
  await svc.propose('p2', { ...slot, groupId: 'p1' });
  await svc.propose('p3', { ...slot }); // los voorstel, geen groep
  assert.strictEqual(ap.get('p2').group_id, 'p1');
  assert.strictEqual(ap.get('p3').group_id, undefined);

  await svc.setConfirmed('p1', { confirmed: true, author: 'klant via mail' });
  assert.ok(ap.get('p1').confirmed_at && ap.get('p2').confirmed_at, 'groep mee bevestigd');
  assert.strictEqual(ap.get('p2').confirmed_by, 'klant via mail');
  assert.ok(!ap.get('p3').confirmed_at, 'los project niet');

  await svc.setConfirmed('p2', { confirmed: false, author: 'Steven' });
  assert.ok(!ap.get('p1').confirmed_at && !ap.get('p2').confirmed_at, 'intrekken geldt ook voor de groep');

  // apart nieuw voorstel voor p2 (groupId null) haalt het uit de groep
  await svc.propose('p2', { ...slot, date: '2027-01-14', groupId: null });
  await svc.setConfirmed('p1', { confirmed: true, author: 'Steven' });
  assert.ok(!ap.get('p2').confirmed_at, 'losgekoppeld na apart voorstel');
  console.log('APPOINTMENT GROUP OK');
})().catch((e) => { console.error(e); process.exit(1); });
