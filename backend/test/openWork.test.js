const assert = require('assert');
const { splitKeys } = require('../src/regie/openWorkService');
const { deriveVisitType } = require('../src/planning/visitTypes');
const { linkRawEvents } = require('../src/planning/eventProject');

(async () => {
  assert.deepStrictEqual(splitKeys(['u:ab-1', 'w:12']), { u: ['ab-1'], w: [12] });
  for (const bad of [null, ['x:1'], ['w:abc'], ["u:1'"]]) assert.throws(() => splitKeys(bad), (e) => e.status === 400);
  assert.equal(deriveVisitType({ title: 'Meeting', customer: { id: 'c' }, dealId: 'regie-1' }, {}).type, 'werk', 'regie = werkbon');
  const raw = await linkRawEvents(async () => ({ rows: [{ event_id: 'e1', deal_id: 'regie-1' }] }), [{ id: 'e1', links: [{ type: 'contact', id: 'c' }] }, { id: 'e2', links: [] }]);
  assert.deepStrictEqual(raw.map((e) => e.links.length), [2, 0]);

  if (!process.env.TEST_DATABASE_URL) { console.log('OPEN WORK TESTS OK (zonder database)'); return; }
  const { Pool } = require('pg'); const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const { OpenWorkService } = require('../src/regie/openWorkService'); const { RegieProjectService } = require('../src/regie/regieProjectService'); const { RegieService } = require('../src/regie/regieService');
  const { TimeTrackingService } = require('../src/billing/timeTrackingService'); const { AgendaService } = require('../src/planning/agendaService'); const { WorkOrderService } = require('../src/workorders/workOrderService');
  await pool.query("DELETE FROM time_entries; DELETE FROM work_orders; DELETE FROM work_ignored; DELETE FROM regie_invoices; DELETE FROM agenda_local_events; DELETE FROM agenda_event_project; DELETE FROM agenda_tl_status; DELETE FROM deals WHERE customer_id IN ('OW1','OW2')");
  await pool.query("INSERT INTO agenda_members (id, name, work_days) VALUES (9902, 'Koen', '{0,1,2,3,4,5,6}') ON CONFLICT (id) DO UPDATE SET work_days = EXCLUDED.work_days");
  const day = (n) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
  const client = { call: async (a, b) => (a === 'contacts.list' ? { data: (b.filter.ids || []).map((id) => ({ id, first_name: 'Klant', last_name: id })) } : a === 'contacts.info' ? { data: { id: b.id, first_name: 'Klant', last_name: b.id } }
    : a === 'events.list' ? { data: [{ id: 'ev1', title: 'Lek herstellen', starts_at: `${day(5)}T08:00:00+00:00`, ends_at: `${day(5)}T12:00:00+00:00`, links: [{ type: 'contact', id: 'OW1' }], attendees: [{ type: 'user', id: 'U1' }] }] } : { data: [] }),
  listAll: async (a) => (a === 'users' ? [{ id: 'U1', first_name: 'Arne' }] : []) };
  const te = (id, user, n, cust = 'OW1', text = 'Werkbon') => pool.query('INSERT INTO time_entries (id, user_id, started_on, duration_seconds, description, refs, customer_id) VALUES ($1,$2,$3,14400,$4,$5,$6)', [id, user, day(n), text, JSON.stringify([{ type: 'contact', id: cust }]), cust]);
  await te('t1', 'U1', 5); await te('t2', 'U1', 4); await te('t3', 'U1', 3, 'OW2'); await te('t4', 'U1', 3, 'OW2', 'Incoming - +32470000000'); await te('t5', 'UX', 3, 'OW2'); await te('t6', 'U1', 200);
  const time = new TimeTrackingService({ client, pool }); const sync = { saveProjectSnapshot: async () => {} }; const repo = { setCockpitPhase: async () => {} };
  const regieProjects = new RegieProjectService({ pool, projectsRepo: repo, syncEngine: sync, client }); const ow = new OpenWorkService({ pool, client, timeService: time, regieProjects });
  const source = { list: async () => [], notDoneIds: async () => new Set(), users: async () => [], activityTypes: async () => [], dayOffTypes: async () => [], daysOff: async () => [], customerNames: async () => new Map() };
  const agenda = new AgendaService({ pool, source }); const workOrders = new WorkOrderService({ pool, getAgenda: () => agenda, client });
  const cust = { type: 'contact', id: 'OW1', name: 'Klant OW1' }; const ev = (o = {}) => ({ title: 'Afwerking', date: day(2), start: '08:00', end: '09:00', userIds: ['x9902'], customer: cust, ...o });
  const e1 = (await agenda.create(ev(), 'test')).id; await workOrders.saveForEvent(e1, { text: 'Kraan vervangen', hours: 1, materials: [{ desc: 'Kraan', qty: 1 }] }, { name: 'Koen' });

  { // volgende keer niet vergeten: via de werkbon bij de open punten van de klant
    const { OpenPointsService } = require('../src/planning/openPointsService'); await pool.query('DELETE FROM open_points');
    const w2 = new WorkOrderService({ pool, getAgenda: () => agenda, client, openPoints: new OpenPointsService({ pool }) });
    const s = await w2.saveForEvent(e1, { text: 'Kraan vervangen', hours: 1, materials: [{ desc: 'Kraan', qty: 1 }], nextTime: { text: 'Afvoer dichten', material: 'silicone' } }, { name: 'Koen' });
    assert.ok(!s.nextError, s.nextError); assert.deepStrictEqual((({ text, material, status, customerKey }) => [text, material, status, customerKey])((await w2.forEvent(e1)).workOrder.nextTime), ['Afvoer dichten', 'silicone', 'open', 'contact:OW1']);
    await w2.saveForEvent(e1, { text: 'Kraan vervangen', hours: 1, materials: [{ desc: 'Kraan', qty: 1 }] }, { name: 'Koen' }); // oude app zonder het veld
    assert.equal((await w2.list({ q: 'Kraan' }))[0].nextTime.text, 'Afvoer dichten'); await pool.query('DELETE FROM open_points');
  }

  let l = await ow.list({ days: 60, excluded: ['UX'] });
  assert.deepStrictEqual(l.customers.map((c) => [c.customer, c.rows.map((r) => r.key.slice(0, 3))]), [['Klant OW1', ['w:' + (await pool.query('SELECT id FROM work_orders')).rows[0].id, 'u:t', 'u:t'].map((x) => x.slice(0, 3))], ['Klant OW2', ['u:t']]], 'oproep, uitgesloten medewerker en oude uren niet');
  assert.equal((await ow.titles({ days: 60 })).titles['u:t1'].title, 'Lek herstellen');
  const wkey = l.customers[0].rows[0].key;
  await ow.ignore({ keys: ['u:t3'] }, 'Steven'); l = await ow.list({ excluded: ['UX'] }); assert.equal(l.customers.length, 1); assert.equal(l.ignored, 1);
  assert.equal((await ow.list({ ignored: true })).customers[0].customerId, 'OW2'); await ow.ignore({ keys: ['u:t3'], on: false });

  // regieproject met de aangevinkte regels; klant kende nog geen deal
  const p = await ow.create({ customerId: 'OW1', customer: cust, title: 'Regie lek', vat: 0.06, stage: 'klaar', keys: ['u:t1', wkey] }, 'Steven');
  assert.deepStrictEqual([p.assigned, p.skipped], [2, 0]);
  assert.equal((await pool.query('SELECT deal_closed_at::text d FROM deals WHERE deal_id = $1', [p.dealId])).rows[0].d, day(5), 'datum = eerste werk');
  const regie = new RegieService({ pool, client, timeService: time, workOrders, routes: null });
  const loaded = await regie._load(await regie._project(p.projectId));
  assert.deepStrictEqual([loaded.entries.length, loaded.wos.length], [1, 1]);
  assert.deepStrictEqual((await ow.list({ excluded: ['UX'] })).customers.find((c) => c.customerId === 'OW1').rows.map((r) => r.key), ['u:t2'], 'niet aangevinkt blijft staan');
  // tussentijdse factuur bij "volledig in regie": gefactureerde uren komen niet terug op de eindfactuur
  const drafts = []; regie.billing = { draftRegie: async (id, d) => { drafts.push(d); return { invoiceId: 'INV1', warnings: [] }; } };
  await regie.save(p.projectId, { mode: 'volledig', vat: 0.06, rate: 55, kmPrice: 1, travelRate: 30, route: { address: 'Werf 1', km: 2, min: 6 } }, 'Steven');
  const inv = await regie.invoice(p.projectId, 'Steven');
  assert.ok(inv.created && drafts[0].hours >= 4 && drafts[0].total > 0); assert.equal(inv.overview.state.mode, 'volledig');
  assert.deepStrictEqual([inv.overview.draft.hours, inv.overview.invoices.length], [0, 1]);
  await assert.rejects(regie.invoice(p.projectId, 'Steven'), (e) => e.status === 409, 'niet twee keer');
  await te('t7', 'U1', 1); await time.assignEntries([{ entryId: 't7', projectId: p.projectId }]);
  assert.equal((await regie.part(p.projectId)).hours, 4, 'enkel de nieuwe uren blijven over');
  await regie.save(p.projectId, { mode: 'vast' }, 'Steven'); await assert.rejects(regie.invoice(p.projectId), /vaste prijs/); await regie.save(p.projectId, { mode: 'volledig', vat: 0.06 }, 'Steven');
  await pool.query("DELETE FROM time_entries WHERE id = 't7'");
  // werkbon later aanpassen: blijft op het project
  await workOrders.saveForEvent(e1, { text: 'Kraan vervangen, getest', hours: 1.5 }, { name: 'Koen' });
  assert.equal((await pool.query('SELECT project_id FROM work_orders WHERE event_id = $1', [e1])).rows[0].project_id, p.projectId);
  await assert.rejects(ow.assign({ projectId: p.projectId, keys: ['u:t3'] }), (e) => e.status === 409, 'andere klant');

  // regie aangevinkt in de Planning (via de echte route)
  const express = require('express'); const app = express(); app.use('/a', require('../src/api/agendaRoutes')({ agenda, notices: null, allowedOrigins: [], regieProjects, openWork: ow }));
  const srv = app.listen(0); const url = `http://127.0.0.1:${srv.address().port}/a/events`;
  const send = async (method, u, body) => { const r = await fetch(u, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return [r.status, await r.json()]; };
  const n0 = Number((await pool.query("SELECT count(*) n FROM projects WHERE deal_id LIKE 'regie-%'")).rows[0].n);
  const count = async () => Number((await pool.query("SELECT count(*) n FROM projects WHERE deal_id LIKE 'regie-%'")).rows[0].n) - n0;
  assert.equal((await send('POST', url, ev({ regie: { title: 'x', vat: 0.5 } })))[0], 400); assert.equal((await send('POST', url, ev({ customer: null, regie: { title: 'x', vat: 0.06 } })))[0], 400);
  const create = agenda.create; agenda.create = async () => { throw Object.assign(new Error('Teamleader weigert'), { status: 400 }); };
  assert.equal((await send('POST', url, ev({ regie: { title: 'x', vat: 0.06 } })))[0], 400); agenda.create = create; assert.equal(await count(), 0, 'mislukte afspraak laat geen project achter');
  const [st, out] = await send('POST', url, ev({ date: day(0), regie: { title: 'Regie tuin', vat: 0.21 } })); assert.equal(st, 200); assert.equal(await count(), 1);
  const wk = (await agenda.week(day(0), day(0), { fresh: true })).events.find((e) => e.id === out.id); assert.deepStrictEqual([wk.dealId, wk.visitType], [out.regieProject.dealId, 'werk']);
  await workOrders.saveForEvent(out.id, { text: 'Tuinkraan', hours: 2 }, { name: 'Koen' });
  assert.equal((await pool.query('SELECT project_id FROM work_orders WHERE event_id = $1', [out.id])).rows[0].project_id, out.regieProject.projectId, 'werkbon komt vanzelf op het regieproject');
  assert.equal((await pool.query('SELECT current_phase_code c FROM projects WHERE project_id = $1', [out.regieProject.projectId])).rows[0].c, '05');
  // Teamleader-afspraak: koppeling enkel in de cockpit
  const tl = { id: 'tl-event-1', title: 'T', starts_at: `${day(0)}T09:00:00+00:00`, ends_at: `${day(0)}T10:00:00+00:00`, links: [{ type: 'contact', id: 'OW1' }], attendees: [{ type: 'user', id: 'U1' }] };
  source.create = async () => tl.id; source.update = async () => {}; source.list = async () => [tl]; source.client = { call: async () => ({ data: tl }) };
  await agenda.create(ev({ date: day(0), userIds: ['U1'], activityTypeId: 'at', dealId: out.regieProject.dealId }), 'test');
  const get = async () => (await agenda.week(day(0), day(0), { fresh: true })).events.find((e) => e.id === tl.id).dealId;
  assert.equal(await get(), out.regieProject.dealId); assert.equal((await workOrders._event(tl.id)).dealId, out.regieProject.dealId);
  await agenda.update(tl.id, ev({ date: day(0), userIds: ['U1'], dealId: null }), 'test'); assert.equal(await get(), null, 'regie uitgevinkt');
  // regie aanvinken op een afspraak met uren in Teamleader: enkel die dag, klant en medewerker komen mee
  await te('h1', 'U1', 9); await te('h2', 'U2', 9); await te('h3', 'U1', 8); const tl2 = { ...tl, id: 'tl-event-2' }; source.create = async () => tl2.id;
  const [sh, oh] = await send('POST', url, ev({ date: day(9), userIds: ['U1'], activityTypeId: 'at', regie: { title: 'Wifi', vat: 0.06 } })); assert.equal(sh, 200); assert.deepStrictEqual(oh.regieHours, { entries: 1, hours: 4 });
  assert.strictEqual((await pool.query('SELECT data FROM project_regie WHERE project_id = $1', [oh.regieProject.projectId])).rows[0].data.travelRate, 30, 'rijtijdtarief van het vorige project ingevuld');
  const lm = await regie._load(await regie._project(oh.regieProject.projectId)); assert.ok(lm.open.some((e) => e.id === 'h3') && !lm.open.some((e) => e.id === 'h1'), 'uren van de klant zonder project zijn op het regieproject te koppelen');
  const [, on] = await send('POST', url, ev({ date: day(9), regie: { title: 'Zonder uren', vat: 0.06 } })); assert.equal((await pool.query('SELECT deal_closed_at::text d FROM deals WHERE deal_id = $1', [on.regieProject.dealId])).rows[0].d, day(9), 'datum van de afspraak');
  assert.equal((await pool.query("SELECT manual_project_id m FROM time_entries WHERE id = 'h1'")).rows[0].m, oh.regieProject.projectId); assert.equal((await pool.query("SELECT count(*) n FROM time_entries WHERE id IN ('h2','h3') AND manual_project_id IS NULL")).rows[0].n, '2');
  await pool.query("DELETE FROM time_entries WHERE id IN ('h1','h2','h3')");
  // herstart van de server + Teamleader antwoordt niet: afgewerkt en werkbon blijven gekend
  source.hasWorkOrder = async () => true; tl.starts_at = `${day(0)}T00:00:00+00:00`;
  await agenda.week(day(0), day(0), { fresh: true }); await new Promise((r) => { setTimeout(r, 200); });
  const again = new AgendaService({ pool, source: { ...source, notDoneIds: async () => { throw new Error('429'); }, hasWorkOrder: async () => { throw new Error('429'); } } });
  const re = (await again.week(day(0), day(0))).events.find((e) => e.id === tl.id); assert.deepStrictEqual([re.done, re.workOrder], [true, true]);
  srv.close();

  assert.equal(await regieProjects.remove(p.projectId), true);
  assert.equal((await ow.list({ excluded: ['UX'] })).customers.find((c) => c.customerId === 'OW1').rows.length, 3, 'na verwijderen terug in de lijst');
  // uren op de verkeerde klant geboekt: bewust op een project van een andere klant zetten
  await pool.query("DELETE FROM time_entries WHERE id = 'zz-other'"); await pool.query("INSERT INTO time_entries (id, user_id, customer_id, started_on, duration_seconds) VALUES ('zz-other', 'U1', 'ANDERE-KLANT', CURRENT_DATE, 3600)");
  const own = await regieProjects.create({ customerId: 'OW1', title: 'Juiste klant', vat: 0.21, stage: 'klaar' });
  await assert.rejects(ow.assign({ projectId: own.projectId, keys: ['u:zz-other'] }), /andere klant/);
  assert.strictEqual((await ow.assign({ projectId: own.projectId, keys: ['u:zz-other'], otherCustomer: true })).assigned, 1);
  assert.ok((await regie._load(await regie._project(own.projectId))).entries.some((e) => e.id === 'zz-other'), 'telt mee op het project van de andere klant');
  await regieProjects.remove(own.projectId); await pool.query("DELETE FROM time_entries WHERE id = 'zz-other'");
  await pool.end(); console.log('OPEN WORK TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });
