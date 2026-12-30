const assert = require('assert');
const { RegieWeekService, lastSunday } = require('../src/regie/regieWeek');
assert.deepStrictEqual(['2027-01-04', '2027-01-10', '2027-01-08'].map(lastSunday), ['2027-01-03', '2027-01-03', '2027-01-03']);
(async () => {
  if (!process.env.TEST_DATABASE_URL) { console.log('REGIE WEEK TESTS OK (zonder database)'); return; }
  const { Pool } = require('pg'); const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const { RegieService } = require('../src/regie/regieService'); const { RegieProjectService } = require('../src/regie/regieProjectService');
  const ProjectsRepo = require('../src/db/repositories/projectsRepo'); const SE = require('../src/sync/syncEngine'); const SyncEngine = SE.SyncEngine || SE;
  const wipe = async () => { for (const q of ["DELETE FROM tl_invoices WHERE id LIKE 'rw-%'", "DELETE FROM invoice_project_links WHERE invoice_id LIKE 'rw-%'", "DELETE FROM regie_invoices WHERE invoice_id LIKE 'rw-%'", "DELETE FROM work_orders WHERE customer_id = 'rw-c'", "DELETE FROM time_entries WHERE id LIKE 'rw-%'",
    "DELETE FROM project_regie WHERE project_id IN (SELECT p.project_id FROM projects p JOIN deals d ON d.deal_id = p.deal_id WHERE d.customer_id = 'rw-c')", "DELETE FROM deals WHERE customer_id = 'rw-c'"]) await pool.query(q); }; // eslint-disable-line no-await-in-loop
  await wipe();
  const client = { call: async (e) => (e === 'contacts.info' ? { data: { first_name: 'An', last_name: 'Test' } } : { data: { id: 'x' } }), listAll: async () => [] };
  const projectsRepo = new ProjectsRepo(pool); const syncEngine = new SyncEngine({ dealsApi: {}, projectsApi: {}, dealsRepo: {}, projectsRepo, settingsRepo: { getPhaseAliases: async () => [] } });
  const rps = new RegieProjectService({ pool, projectsRepo, syncEngine, client }); const drafts = [];
  const billing = { deliveryInfo: async () => ({ customerAddress: 'Straat 1, 9000 Gent' }), draftRegie: async (id, d) => { drafts.push(JSON.parse(JSON.stringify(d))); return { invoiceId: `rw-${drafts.length}`, warnings: [] }; } };
  const regie = new RegieService({ pool, client, timeService: { userList: async () => [{ id: 'u1', name: 'Arne A' }] }, workOrders: {}, billing, routes: { between: async () => ({ km: 10, min: 30, source: 'Google Maps' }) } });
  const p = await rps.create({ customerId: 'rw-c', customer: { type: 'contact', id: 'rw-c' }, title: 'Regie lek', vat: 0.21, stage: 'gepland', rates: { rate: 65, kmPrice: 1, travelRate: 30, minHours: 1 } }, 'S');
  await pool.query(`INSERT INTO time_entries (id, user_id, started_on, duration_seconds, description, customer_id, manual_project_id) VALUES ('rw-1','u1','2027-01-05',7200,'x','rw-c',$1), ('rw-2','u1','2027-01-12',3600,'x','rw-c',$1)`, [p.projectId]);
  await pool.query(`INSERT INTO work_orders (source, event_id, work_date, customer_id, project_id, text, hours, travel, technicians, materials) VALUES ('planning','rw-e','2027-01-05','rw-c',$1,'w',2,TRUE,'Arne A','[{"desc":"Kraan","qty":2}]')`, [p.projectId]);
  let reset = 0; const check = { invalidate: () => { reset += 1; }, _data: async () => ({ rows: [{ key: 'e:a', state: 'verslag', visitType: 'werk', endDate: '2027-01-06', date: '2027-01-06', customer: { id: 'rw-c' }, title: 'Vervolg', who: 'Arne' }, { key: 'e:b', state: 'verslag', visitType: 'werk', endDate: '2027-01-13', date: '2027-01-13', customer: { id: 'rw-c' } }] }) };
  const tickets = { preview: async () => ({ parts: [{ lines: [{ description: 'a', quantity: 1, amount: 5 }] }], total: 5, blocked: null, warnings: [] }), invoice: async (id, o) => ({ invoiceId: `t${id}`, total: o.expected, warnings: [] }) };
  const week = new RegieWeekService({ pool, regie, ticketBilling: tickets, check }); const now = new Date('2027-01-14T10:00:00Z'); const key = `p:${p.projectId}`;
  const mine = async (until) => { const l = await week.list({ until, now }); return { ...l, item: l.items.find((i) => i.key === key) }; };

  let l = await mine(); assert.strictEqual(l.until, '2027-01-10'); assert.deepStrictEqual([l.item.hours, l.item.from, l.item.to, l.item.open.map((o) => o.key), l.missing], [2, '2027-01-05', '2027-01-05', ['e:a'], 1]);
  assert.strictEqual((await mine('2027-01-14')).item.hours, 3); assert.strictEqual((await mine('2030-01-01')).until, '2027-01-14', 'nooit in de toekomst');
  // losse factuur zonder project sinds het eerste werk: melden; ouder of al gekoppeld: niet
  await pool.query("INSERT INTO tl_invoices (id, status, number, invoice_date, excl, customer_id, project_ref) VALUES ('rw-a','draft',NULL,'2027-01-13',95,'rw-c',NULL), ('rw-b','booked','1','2026-12-01',9,'rw-c',NULL), ('rw-d','booked','2','2027-01-13',9,'rw-c','pr'), ('rw-e','booked','3','2027-01-13',9,'rw-c',NULL)");
  await pool.query("INSERT INTO invoice_project_links (invoice_id, project_id) VALUES ('rw-e', $1)", [p.projectId]);
  l = await mine(); assert.deepStrictEqual([l.item.loose.map((i) => i.id), l.item.old, l.item.ids], [['rw-a'], false, undefined]);
  const d = await week.detail({ key, now }); assert.deepStrictEqual(d.lines.map((x) => [x.quantity, x.amount]), [[2, 65], [20, 1], [1, 30], [2, 0]]); assert.deepStrictEqual([d.total, d.blocked, d.vat], [180, null, 0.21]);
  // dag uit- en weer aanvinken: uren, rit en materiaal samen
  assert.deepStrictEqual(d.days, [{ date: '2027-01-05', on: true, hours: 2, who: 'Arne' }]); assert.ok(d.lines.every((x) => x.date === '2027-01-05'));
  const u = await week.day({ key, date: '2027-01-05', on: false }, 'S', now); assert.deepStrictEqual([u.lines, u.total, u.days[0].on, u.days[0].hours], [[], 0, false, 2]); assert.ok(u.blocked); assert.ok(!(await mine()).item);
  const again = await week.day({ key, date: '2027-01-05', on: true }, 'S', now); assert.deepStrictEqual([again.lines, again.total, again.vat], [d.lines, 180, 0.21], 'exact zoals voordien, niets dubbel');
  for (const b of [{ key, date: 'x', on: true }, { key, date: '2027-01-05' }, { key: 't:1', date: '2027-01-05', on: true }]) await assert.rejects(week.day(b, 'S', now), (e) => e.status === 400); // eslint-disable-line no-await-in-loop
  await assert.rejects(week.day({ key, date: '2027-01-06', on: false }, 'S', now), (e) => e.status === 404); reset = 0;
  // bedrag gewijzigd, foute prijs: geen factuur
  await assert.rejects(week.invoice({ key, expected: 179 }, 'S', now), (e) => e.status === 409); await assert.rejects(week.invoice({ key }, 'S', now), (e) => e.status === 400);
  for (const prices of [{ 3: -1 }, { 3: 'x' }, { 0: 5 }, { 99: 5 }]) await assert.rejects(week.invoice({ key, expected: 180, prices }, 'S', now), (e) => e.status === 400); // eslint-disable-line no-await-in-loop
  assert.strictEqual(drafts.length, 0);
  const r = await week.invoice({ key, expected: 180, prices: { 3: 12.5 } }, 'S', now); assert.deepStrictEqual([r.total, drafts[0].lines[3].amount, drafts[0].lastDay, r.warnings, reset], [205, 12.5, '2027-01-05', [], 1]);
  assert.strictEqual(Number((await pool.query("SELECT amount_excl AS a FROM regie_invoices WHERE invoice_id = 'rw-1'")).rows[0].a), 205);
  // niets dubbel: weg uit de lijst, een tweede poging geeft niets, het latere werk blijft klaarstaan
  l = await mine(); assert.ok(!l.item && l.later.includes('An Test')); await assert.rejects(week.invoice({ key, expected: 180 }, 'S', now), (e) => e.status === 409); assert.strictEqual((await mine('2027-01-14')).item.hours, 1); assert.strictEqual(drafts.length, 1);
  // uren naar een ander project (andere klant): weg bij dit project, erbij op het andere; wat gefactureerd is, blijft
  regie.time._regieDate = async () => {};
  const p2 = await rps.create({ customerId: 'rw-c', customer: { type: 'contact', id: 'rw-c' }, title: 'Ander werk', vat: 0.21, stage: 'klaar' }, 'S'); await pool.query("UPDATE deals SET customer_tl_id = NULL WHERE deal_id = $1", [p2.dealId]);
  for (const [b, st] of [[{ keys: [], to: p2.projectId }, 400], [{ keys: ['x'], to: p2.projectId }, 400], [{ keys: ['u:rw-2'], to: p.projectId }, 400], [{ keys: ['u:rw-2'], to: 'bestaat-niet' }, 404], [{ keys: ['u:rw-1', 'u:rw-2'], to: p2.projectId }, 409], [{ keys: ['u:rw-2', 'u:weg'], to: p2.projectId }, 409]]) await assert.rejects(regie.move(p.projectId, b, 'S'), (e) => e.status === st); // eslint-disable-line no-await-in-loop
  const at = async (id) => (await pool.query('SELECT manual_project_id AS m FROM time_entries WHERE id = $1', [id])).rows[0].m; assert.strictEqual(await at('rw-2'), p.projectId, 'alles of niets');
  const mv = await regie.move(p.projectId, { keys: ['u:rw-2'], to: p2.projectId }, 'S'); assert.deepStrictEqual([mv.moved, mv.to.title, mv.overview.days.some((x) => x.date === '2027-01-12'), await at('rw-2'), await at('rw-1')], [1, 'Ander werk', false, p2.projectId, p.projectId]);
  assert.strictEqual((await regie.get(p2.projectId)).totals.hours, 1);
  // via een ticket
  assert.strictEqual((await week.detail({ key: 't:7' })).total, 5); assert.strictEqual((await week.invoice({ key: 't:7', expected: 5 }, 'S')).invoiceId, 't7');
  await wipe(); await pool.end(); console.log('REGIE WEEK TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });
